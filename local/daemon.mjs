import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename as renameDefault, rm as rmDefault, stat, writeFile as writeFileDefault } from 'node:fs/promises';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createJobSandbox, collectSandboxArtifactsDetailed, resolveWorkspaceRoot, MAX_SANDBOX_ARTIFACTS, MAX_SANDBOX_ARTIFACT_BYTES } from './lib/job-sandbox.mjs';
import { verifyIdempotentCompletionAck } from '../deploy/cloud-runner-contract.mjs';
import { readDaemonSecret, resolveDaemonCredentials } from '../scripts/lib/vault-secret.mjs';
import { routeLocalTask } from './bridge-router.mjs';
import { readBoundedJsonBody } from '../src/security.mjs'; // round12 capped bridge body
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { buildDiagnosticErrorDetails, CLOUD_ONLY_TARGET_AGENTS, formatBridgeJobTask, isHelperFailureOutput, isTerminalProviderError, sanitizeProviderError } from './lib/resilience.mjs';
import { consumeQueuedMediaEntry, extractMediaQueueEntries, formatQueuedMediaProof, mediaQueueEntryConfigured, pruneOldOutputs } from './daemon-media-queue.mjs';
export { pruneOldOutputs };

function resolveWorkspace(configured, platform = process.platform, env = process.env) {
  try {
    return resolveWorkspaceRoot(configured, { platform, env });
  } catch {
    return resolveWorkspaceRoot(undefined, { platform, env });
  }
}
const workspace = resolveWorkspace(process.env.AI_BRIDGE_WORKSPACE);
export function resolveBridgeEndpoint(env = process.env) {
  const raw = String(env?.BRIDGE_WORKER_URL ?? env?.BRIDGE_URL ?? '').trim().replace(/\/+$/, '');
  if (!raw) {
    throw new Error('BRIDGE_WORKER_URL is required; refusing to fall back to a default host');
  }
  const parsed = new URL(raw);
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
  if (parsed.username || parsed.password || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback))) {
    throw new Error('BRIDGE_WORKER_URL must be an HTTPS origin (or loopback HTTP)');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}
export function extractExpectedFileName(job) {
  const explicit = job?.decision?.expected_filename ?? job?.decision?.output_contract?.filename ?? job?.payload?.expected_filename ?? null;
  if (typeof explicit === 'string' && explicit.trim()) {
    return path.basename(explicit.trim().normalize('NFC'));
  }
  const taskText = String(job?.payload?.task ?? job?.decision?.task ?? '').trim();
  const cmdMatch = /^\/file\s+("([^"]+)"|'([^']+)'|([^\s]+))/i.exec(taskText);
  if (cmdMatch) {
    const candidate = (cmdMatch[2] ?? cmdMatch[3] ?? cmdMatch[4] ?? '').trim().normalize('NFC');
    if (candidate) return path.basename(candidate);
  }
  return null;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const fullJitterBackoff = (attempt, baseMs = 1000, capMs = 60000, rand = Math.random) => Math.max(250, Math.floor(rand() * Math.min(capMs, baseMs * (2 ** Math.min(attempt, 10)))));

const execFileAsync = promisify(execFile);
const SUPPORTED_MODES = new Set(['ask', 'solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline', 'plan', 'review', 'code', 'build', 'file', 'ops', 'agent', 'video']);

const INTERNAL_BANNER_PREFIX_RE = /^(?:\s*\[(?:Cloud fallback|Local fallback|Bridge fallback|Fallback|Bridge|Router|Provider|Route|System|Internal|Debug)\s*:[^\]]*\]\s*)+/i;

export function stripCloudFallbackPrefix(output) {
  return String(output ?? '')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .trim()
    .replace(INTERNAL_BANNER_PREFIX_RE, '')
    .trim();
}

export function formatTelegramReplyText(output, isTelegram = false) {
  let text = stripCloudFallbackPrefix(output);
  if (!isTelegram) return text;
  text = text.replace(/^#\s*Bridge task result\s*\r?\n+/i, '');
  return text.replace(/(?:\r?\n){3,}/g, '\n\n').trim();
}

function isFalseLikeFlag(val) {
  return val === false || (typeof val === 'string' && val.trim().toLowerCase() === 'false');
}

function parseProviderOutputEnvelope(output) {
  const text = stripCloudFallbackPrefix(output);
  try {
    const fenced = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
    const raw = fenced?.[1] ?? text;
    const value = JSON.parse(raw);
    if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) {
      return { __empty_json__: true };
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const entries = Object.entries(value);
      if (entries.length === 0) return { __empty_json__: true };
      return Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v]));
    }
    return null;
  } catch {
    return null;
  }
}

function providerEnvelopeFailure(envelope) {
  if (!envelope) return null;
  if (envelope.__empty_json__) return 'Provider returned empty JSON payload';
  const errorText = typeof envelope.error === 'string'
    ? envelope.error.trim()
    : (typeof envelope.error === 'boolean' || typeof envelope.error === 'number')
      ? String(envelope.error)
      : (envelope.error && typeof envelope.error === 'object')
        ? JSON.stringify(envelope.error)
        : '';
  if (errorText) return errorText;

  if (typeof envelope.exit_code === 'number' && envelope.exit_code !== 0) {
    return `Provider output reported exit_code=${String(envelope.exit_code)}`;
  }

  const state = String(envelope.verdict ?? envelope.status ?? '').trim().toLowerCase();
  if (['failure', 'failed', 'error', 'errored', 'rejected', 'cancelled', 'canceled'].includes(state)) {
    return `Provider output reported ${state}`;
  }
  return null;
}

export function createDaemonWebSocketClient({ workerUrl = undefined, env = process.env, secret, WebSocketImpl = globalThis.WebSocket, onWake = () => {}, onState = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, now = Date.now, random = Math.random, pingIntervalMs = 25_000, watchdogMs = 60_000 } = {}) {
  if (!secret) throw new Error('Bridge secret is required');
  const resolvedUrl = workerUrl ? String(workerUrl).trim().replace(/\/+$/, '') : resolveBridgeEndpoint(env);
  let socket = null, stopped = false, connected = false, attempt = 0, lastPong = now(), reconnectTimer = null;
  let pingTimer = null;
  const wsUrl = resolvedUrl.replace(/^http/i, 'ws') + '/ws/daemon';
  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    connected = false; onState({ connected: false });
    reconnectTimer = setTimer(() => { reconnectTimer = null; connect(); }, fullJitterBackoff(attempt++, 1000, 60_000, random));
  };
  const connect = () => {
    if (stopped || socket || typeof WebSocketImpl !== 'function') return;
    try {
      // Node/undici global WebSocket treats arg2 as protocols and
      // silently ignores {headers}; carry the daemon credential as a
      // base64url subprotocol token the Worker verifies (never logged).
      const authProtocol = `bridge-daemon-auth.${Buffer.from(String(secret), 'utf8').toString('base64url')}`;
      const ws = new WebSocketImpl(wsUrl, ['bridge-daemon-v1', authProtocol]); socket = ws;
      const add = (type, fn) => ws.addEventListener ? ws.addEventListener(type, fn) : ws.on?.(type, fn);
      add('open', () => { connected = true; attempt = 0; lastPong = now(); onState({ connected: true }); onWake('connected'); });
      add('message', event => {
        const data = event?.data ?? event;
        if (data === 'pong' || data?.toString?.() === 'pong') { lastPong = now(); return; }
        try { if (JSON.parse(String(data))?.type === 'job_available') onWake('job_available'); } catch {}
      });
      const closed = () => { if (socket !== ws) return; socket = null; connected = false; scheduleReconnect(); };
      add('close', closed); add('error', closed);
    } catch { socket = null; scheduleReconnect(); }
  };
  const ping = () => {
    if (stopped) return;
    if (connected && socket) {
      if (now() - lastPong > watchdogMs) { const stale = socket; socket = null; connected = false; try { stale.terminate?.(); stale.close?.(); } catch {} scheduleReconnect(); }
      else try { socket.send('ping'); } catch { const stale = socket; socket = null; connected = false; try { stale.terminate?.(); stale.close?.(); } catch {} scheduleReconnect(); }
    }
    pingTimer = setTimer(ping, pingIntervalMs);
  };
  connect(); pingTimer = setTimer(ping, pingIntervalMs);
  return { get connected() { return connected; }, get url() { return wsUrl; }, reconnect: connect, close() { stopped = true; clearTimer(pingTimer); if (reconnectTimer) clearTimer(reconnectTimer); try { socket?.close?.(); } catch {} socket = null; connected = false; } };
}

export function prepareRuntimeEnvironment(env = process.env, platform = process.platform, base = workspace) {
  const paths = platform === 'win32' ? path.win32 : path;
  base = resolveWorkspace(base, platform);
  const configuredHome = env.CODEX_HOME && paths.resolve(env.CODEX_HOME);
  const relativeHome = configuredHome && paths.relative(paths.resolve(base), configuredHome);
  env.CODEX_HOME = configuredHome && relativeHome !== '..' && !relativeHome.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relativeHome)
    ? configuredHome : paths.join(base, 'codex-home');
  env.TEMP = paths.join(base, 'tmp');
  env.TMP = paths.join(base, 'tmp');
  env.NPM_CONFIG_CACHE = paths.join(base, 'npm-cache');
  env.BRIDGE_STATE_DIR = paths.join(base, 'state');
  env.BRIDGE_TEMP_DIR = paths.join(base, 'tmp');
  if (platform === 'win32') {
    const defaultGooseDir = existsSync('E:\\Downloads\\Goose\\resources\\bin') ? 'E:\\Downloads\\Goose\\resources\\bin' : '';
    const cliGooseDir = env.GOOSE_BIN_DIR || defaultGooseDir;
    const additions = [
      cliGooseDir,
      paths.join(base, 'npm-global'),
      paths.join(env.APPDATA ?? '', 'npm'),
    ];
    const trailing = [paths.join(env.USERPROFILE ?? '', '.local', 'bin')];
    const seen = new Set();
    env.PATH = [...additions, ...(env.PATH ?? '').split(';'), ...trailing].filter(dir => {
      if (!dir || seen.has(dir.toLowerCase())) return false;
      seen.add(dir.toLowerCase());
      return true;
    }).join(';');
  }
  return env;
}

export async function readBridgeSecret({ env = process.env, platform = process.platform } = {}) {
  try {
    return readDaemonSecret({ env, platform }); // N133 daemon surface
  } catch {
    throw new Error('Bridge secret is unavailable from process environment or DPAPI vault');
  }
}
// Scoped split: WS presents daemon-purpose, /jobs/* presents
// job-callback. Legacy single secret only while purpose tokens are
// unissued (see resolveDaemonCredentials).
export function readBridgeCredentials({ env = process.env, platform = process.platform } = {}) {
  return resolveDaemonCredentials({ env, platform });
}

const REDACTED_ENV_KEYS = [
  'GEMINI_API_KEY',
  'ZAI_API_KEY',
  'NVIDIA_NIM_API_KEY',
  'SAMBANOVA_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'COHERE_API_KEY',
  'CLOUDFLARE_AI_API_TOKEN',
  'FREELLMAPI_UNIFIED_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'BRIDGE_SECRET',
  'BRIDGE_MASTER_TOKEN',
  'BRIDGE_DAEMON_TOKEN',
  'BRIDGE_INGRESS_TOKEN',
  'BRIDGE_READ_TOKEN',
  'BRIDGE_JOB_CALLBACK_TOKEN',
  'CF_HMAC_SECRET',
  'HF_TOKEN',
  'LINEAR_API_KEY',
  'NOTION_TOKEN',
  'SLACK_BOT_TOKEN',
  'SLACK_APP_TOKEN',
  'OLLAMA_API_KEY',
  'OPENCODE_API_KEY',
  'TELEGRAM_BOT_TOKEN',
];

export function collectRedactionSecrets(secret, env = process.env) {
  const seen = new Set();
  const list = [];
  const add = val => {
    if (typeof val === 'string' && val.length > 0 && !seen.has(val)) {
      seen.add(val);
      list.push(val);
    }
  };
  add(secret);
  for (const key of REDACTED_ENV_KEYS) {
    add(env?.[key]);
    add(process.env?.[key]);
  }
  return list;
}
export async function bridgeRequest(route, secret, body = {}, request = fetch, { endpoint = undefined, env = process.env } = {}) {
  const baseUrl = endpoint ? String(endpoint).trim().replace(/\/+$/, '') : resolveBridgeEndpoint(env);
  const response = await request(baseUrl + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await readBoundedJsonBody(response, 1_048_576).catch(() => ({}));
  if (!response.ok) {
    const err = new Error(`${route} HTTP ${response.status}`);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function processClaimedJob({ secret, job: suppliedJob = null, request = bridgeRequest, route = routeLocalTask, outputDir = path.join(workspace, 'outputs'), sandboxRoot = null, heartbeatMs = 60_000, io = {}, timers = {}, env = process.env, fetchImpl = undefined, consumeMediaQueue = consumeQueuedMediaEntry } = {}) {
  const writeFile = io.writeFile ?? writeFileDefault;
  const rename = io.rename ?? renameDefault;
  const rm = io.rm ?? rmDefault;
  const mkdirIo = io.mkdir ?? mkdir;
  if (!secret) throw new Error('Bridge secret is required');
  const job = suppliedJob ?? (await request('/jobs/claim-next', secret)).job;
  if (!job) return null;
  const key = job.idempotency_key;
  const leaseGeneration = job.lease_generation ?? null;
  if (job.target_agent !== 'muse' && CLOUD_ONLY_TARGET_AGENTS.has(job.target_agent)) {
    if (job.lease_token != null) {
      await request('/jobs/complete', secret, {
        idempotency_key: key,
        lease_token: job.lease_token,
        ...(leaseGeneration != null ? { lease_generation: leaseGeneration } : {}),
        ok: false,
        terminal: true,
        error: `Cloud-only target_agent ${job.target_agent} cannot run on local daemon`,
        provider: job.target_agent,
        execution_plane: 'local-daemon',
      }).catch(() => {});
    }
    return { idempotency_key: key, status: 'skipped_cloud_only', skipped: true, target_agent: job.target_agent };
  }
  const payloadMedia = job.payload?.media;
  const isTelegramJob = Boolean(
    (typeof job.reply_target === 'string' && job.reply_target.startsWith('telegram:')) ||
    String(job.source ?? job.payload?.source ?? job.decision?.source ?? '').toLowerCase() === 'telegram'
  );
  const hasAttachedMedia = (payloadMedia && typeof payloadMedia === 'object' && payloadMedia.type && payloadMedia.type !== 'text') ||
    (job.payload?.media_type && job.payload.media_type !== 'text');
  const hasMediaContent = Boolean(
    job.payload?.transcript ||
    job.payload?.image_description ||
    job.payload?.document_excerpt ||
    payloadMedia?.transcript ||
    payloadMedia?.image_description ||
    payloadMedia?.document_excerpt
  );
  // Expand-2102 queue consumer: a configured queued reference is
  // downloaded on this laptop (under the heartbeat below) instead of
  // bouncing cloud->daemon->cloud unread. Unconfigured = old guard.
  const queueEntries = extractMediaQueueEntries(job);
  const queueEntry = queueEntries.find(entry => mediaQueueEntryConfigured(entry, env)) ?? null;
  // Expand-2203: consume up to 3 configured entries per job (was first
  // only, rest labelled queued_unread forever on multi-link jobs).
  const queueToConsume = queueEntries.filter(entry => mediaQueueEntryConfigured(entry, env)).slice(0, 3);
  if (isTelegramJob && hasAttachedMedia && !hasMediaContent && !queueEntry) {
    if (job.lease_token != null) {
      await request('/jobs/complete', secret, {
        idempotency_key: key,
        lease_token: job.lease_token,
        ok: false,
        terminal: false,
        error: 'Telegram media requires multimodal cloud processing',
        error_details: {
          stage: 'media-guard',
          rootCause: 'Telegram media missing downloaded content/description on local daemon',
          cloud_failover_eligible: true,
          retry_on_cloud: true,
        },
        provider: 'multimodal',
        execution_plane: 'local-daemon',
      }).catch(() => {});
    }
    return {
      idempotency_key: key,
      status: 'failed_to_cloud',
      cloudFailoverEligible: true,
      error: 'Telegram media requires multimodal cloud processing',
    };
  }
  const lease = job.lease_token;
  let task = formatBridgeJobTask(job);
  const requestedMode = String(job.decision?.mode ?? 'ask').toLowerCase();
  const mode = SUPPORTED_MODES.has(requestedMode) ? requestedMode : 'ask';
  const provider = job.target_agent && job.target_agent !== 'auto' ? job.target_agent : 'auto';
  const started = Date.now();
  const abortController = new AbortController();
  let heartbeatInFlight = false;
  let heartbeatFailures = 0;
  let leaseLost = false;
  const heartbeat = async () => {
    if (heartbeatInFlight || leaseLost || lease == null) return;
    heartbeatInFlight = true;
    try {
      const renewed = await request('/jobs/heartbeat', secret, { job_id: key, lease_token: lease, extend_seconds: 180, ...(leaseGeneration != null ? { lease_generation: leaseGeneration } : {}) });
      if (renewed?.ok !== true) {
        // Explicit ok:false is authoritative (stale/fenced lease);
        // only transport/5xx throws get the 2-strike tolerance below.
        if (renewed?.ok === false) { leaseLost = true; abortController.abort(); }
        const msg = String(renewed?.error || renewed?.reason || '');
        if (msg.includes('stale_lease_generation') || renewed?.fenced === true || renewed?.updated === false) {
          leaseLost = true;
          abortController.abort();
        }
        throw new Error(`Lease renewal rejected${renewed?.error ? `: ${renewed.error}` : ''}`);
      }
      heartbeatFailures = 0;
    } catch (err) {
      heartbeatFailures += 1;
      const explicitInvalid = /\b(?:404|409|410)\b|lease_mismatch|expired|stale_lease_generation/i.test(String(err?.message || ''));
      if (explicitInvalid || heartbeatFailures >= 2) {
        leaseLost = true;
        abortController.abort();
      }
    }
    finally { heartbeatInFlight = false; }
  };
  let timer = null;
  const secrets = collectRedactionSecrets(secret, env);
  const source = job.source ?? job.payload?.source ?? job.payload?.sender ?? job.decision?.source ?? (job.payload?.muse ? 'muse' : null);
  const replyTarget = job.reply_target ?? job.decision?.reply_target ?? job.payload?.reply_target ?? null;
  const isTelegramReply = Boolean((typeof replyTarget === 'string' && replyTarget.startsWith('telegram:')) || String(source ?? '').toLowerCase() === 'telegram');
  let result;
  let sandbox = null;
  let artifacts = [];
  let cloudFailoverEligible = false;
  let localExhausted = false;
  try {
    sandbox = await createJobSandbox(key, { sandboxRoot, mode });
    timer = (timers.setInterval ?? setInterval)(() => { void heartbeat(); }, heartbeatMs);
    if (queueEntry) {
      // Download first (heartbeat timer already running); a coded
      // consumer failure lands in the catch below as a failed job
      // (retry_wait/dead_letter, no cloud failover — cloud cannot
      // download >19.5MiB either, bouncing was the root bug).
      const proofs = [];
      for (const entry of queueToConsume) {
        proofs.push(await consumeMediaQueue({
          entry, jobKey: key, outputDir, env, fetchImpl,
        }));
      }
      const remaining = queueEntries.length - proofs.length;
      task = `${task}\n\n${proofs.map((proof, i) => formatQueuedMediaProof(proof, i === proofs.length - 1 ? remaining : 0)).join('\n\n')}`;
    }
    if (mode === 'video' || job.payload?.media_gen_kind === 'video') {
      const clipScript = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'lib', 'pillow-clip.py');
      const clipOut = path.join(sandbox.jobDir, 'visual-clip.gif');
      const ALLOW_PILLOW_ENV = ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'PYTHONPATH', 'PYTHONHOME', 'PYTHONUTF8'];
      const sourceEnv = env ?? process.env;
      const pillowEnv = Object.fromEntries(ALLOW_PILLOW_ENV.filter(k => sourceEnv[k] !== undefined).map(k => [k, sourceEnv[k]]));
      await execFileAsync(sourceEnv.PYTHON_BIN || 'python', [clipScript, '--prompt', String(task).slice(0, 400), '--out', clipOut], { cwd: sandbox.jobDir, env: pillowEnv, timeout: 30_000, windowsHide: true });
      result = {
        status: 'succeeded',
        provider: 'pillow-clip',
        model: 'pillow-gif-storyboard',
        output: 'Animated visual clip generated locally via Pillow ($0 storyboard GIF, not Sora/Veo video synthesis).',
      };
    } else {
      result = await route(task, {
        provider, mode, signal: abortController.signal,
        cwd: sandbox.jobDir,
        source,
        replyTarget,
        correlationId: job.decision?.correlation_id ?? job.payload?.correlation_id ?? null,
      });
    }
    const exitCode = result.exit_code ?? result.exitCode;
    if (exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0) {
      const error = new Error(result.error || 'Provider command exited unsuccessfully');
      error.exitCode = exitCode;
      error.stderr = result.stderr ?? '';
      error.stdout = result.stdout ?? result.output ?? '';
      throw error;
    }
    const strippedOutput = stripCloudFallbackPrefix(result.output);
    if (result.status === 'succeeded' && isHelperFailureOutput(strippedOutput)) {
      throw new Error(String(result.output ?? '').trim() || 'Provider returned empty output');
    }
    if (result.status === 'succeeded') {
      const verdict = parseProviderOutputEnvelope(result.output);
      if (isFalseLikeFlag(verdict?.approved) || isFalseLikeFlag(verdict?.ok) || /"(?:approved|ok)"\s*:\s*(?:false\b|"false")/i.test(strippedOutput)) {
        result = { status: 'blocked', provider: result.provider ?? provider, reason: 'Provider output declined approval' };
      } else {
        // Expand-2051 C: explicit-indicator/refusal/verdict/exit checks
        // were daemon-only subsets of the shared classifier; the one
        // classifier verdict is the authority (no drift surface).
        const sharedClassifier = detectFalseSuccessOutput(strippedOutput, { expectedAgent: result.provider ?? provider }); // expand-1417 daemon parity
        const failure = providerEnvelopeFailure(verdict)
          || (sharedClassifier.invalid ? `False-success classifier: ${sharedClassifier.reason}` : null);
        if (failure) {
          result = {
            status: 'failed',
            provider: result.provider ?? provider,
            error: sanitizeProviderError(failure, secrets),
            error_details: buildDiagnosticErrorDetails({
              provider: result.provider ?? provider,
              stage: 'provider-output',
              mode,
              rootCause: failure,
              stdout: result.output ?? '',
              secrets,
            }),
          };
        } else {
          result = {
            ...result,
            output: formatTelegramReplyText(strippedOutput, isTelegramReply),
          };
        }
      }
    } else if (result.status === 'failed') {
      cloudFailoverEligible = Boolean(
        mode !== 'builder-reviewer' && (
          result.cloudFailoverEligible === true
          || result.error_details?.cloud_failover_eligible === true
          || /No local or HTTP provider completed|Muse local execution exhausted|quota|rate[_ ]?limit|429|resource[_ ]?exhausted|circuit open/i.test(String(result.error ?? ''))
        )
      );
      const baseDetails = result.error_details ?? buildDiagnosticErrorDetails({
        provider: result.provider ?? provider,
        stage: 'local-exec',
        mode,
        rootCause: result.error ?? 'Provider failed',
        secrets,
      });
      result = {
        ...result,
        error: sanitizeProviderError(result.error ?? 'Provider failed', secrets),
        error_details: cloudFailoverEligible ? { ...baseDetails, cloud_failover_eligible: true } : baseDetails,
      };
    }
  } catch (error) {
    const rawMsg = error?.message ?? error;
    localExhausted = Boolean(error?.localExhausted);
    cloudFailoverEligible = Boolean(
      mode !== 'builder-reviewer' && (
        error?.cloudFailoverEligible === true
        || localExhausted
        || /No local or HTTP provider completed|Muse local execution exhausted|quota|rate[_ ]?limit|429|resource[_ ]?exhausted|circuit open/i.test(String(rawMsg))
      )
    );
    const details = buildDiagnosticErrorDetails({
      provider: result?.provider ?? provider,
      stage: 'local-exec',
      mode,
      exitCode: error?.exitCode ?? null,
      rootCause: rawMsg,
      stderr: error?.stderr ?? '',
      stdout: error?.stdout ?? '',
      secrets,
    });
    if (cloudFailoverEligible) {
      details.cloud_failover_eligible = true;
      if (Array.isArray(error?.failedProviders) && error.failedProviders.length > 0) {
        details.failed_providers = error.failedProviders;
      }
    }
    result = {
      status: 'failed',
      provider: result?.provider ?? provider,
      error: sanitizeProviderError(rawMsg, secrets),
      error_details: details,
    };
  } finally { if (timer !== null) (timers.clearInterval ?? clearInterval)(timer); }
  while (heartbeatInFlight) await sleep(10);
  if (leaseLost) return { idempotency_key: key, status: 'stale_lease' };
  let pendingFile = null;
  let finalFile = null;
  if (result.status === 'succeeded') {
    const label = key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 78) || 'job';
    const digest = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const filename = `${label}-${digest}.md`;
    finalFile = path.join(outputDir, filename);
    pendingFile = path.join(outputDir, `${filename}.${createHash('sha256').update(String(lease ?? 'none')).digest('hex').slice(0, 16)}.pending`); // never raw lease token in filename
    try {
      await mkdirIo(outputDir, { recursive: true });
      await writeFile(pendingFile, `# Bridge task result\n\n${result.output}\n`, 'utf8');
    } catch (error) {
      await rm(pendingFile, { force: true }).catch(() => {});
      pendingFile = null;
      const rootCause = `Could not write task output: ${error?.message ?? error}`;
      const selectedProvider = result.provider ?? provider;
      result = {
        status: 'failed',
        provider: selectedProvider,
        error: sanitizeProviderError(rootCause, secrets),
        error_details: buildDiagnosticErrorDetails({ provider: selectedProvider, stage: 'output-write', mode, rootCause, secrets }),
      };
    }
  }
  if (result.status === 'succeeded' && sandbox && (sandbox.isWriteMode || mode === 'video' || job.payload?.media_gen_kind === 'video')) {
    const collected = await collectSandboxArtifactsDetailed(sandbox.jobDir, { beforeFiles: sandbox.beforeFiles }).catch(() => ({
      artifacts: [],
      tooLargeFiles: [],
      emptyFiles: [],
      extraFiles: 0,
      totalValidFiles: 0,
    }));
    artifacts = collected.artifacts;
    if (mode === 'file') {
      const expectedFilename = extractExpectedFileName(job);
      let contractError = null;
      let contractCode = null;
      if (collected.tooLargeFiles.length > 0) {
        const first = collected.tooLargeFiles[0];
        contractCode = 'too_large';
        contractError = `too_large: Artifact ${first.filename} (${first.size} bytes) exceeds max ${MAX_SANDBOX_ARTIFACT_BYTES} bytes; split the output or compress it`;
      } else if (collected.extraFiles > 0) {
        contractCode = 'too_many_artifacts';
        contractError = `too_many_artifacts: File job produced ${collected.totalValidFiles} files (max ${MAX_SANDBOX_ARTIFACTS})`;
      } else if (artifacts.length === 0) {
        contractCode = 'missing_artifact';
        contractError = collected.emptyFiles.length > 0
          ? `missing_artifact: Artifact ${collected.emptyFiles[0].filename} is empty (0 bytes)`
          : 'missing_artifact: File mode completed without creating a non-empty artifact';
      } else if (expectedFilename) {
        const targetLower = expectedFilename.toLowerCase();
        const matched = artifacts.some(a => path.basename(String(a.filename ?? '').normalize('NFC')).toLowerCase() === targetLower);
        if (!matched) {
          contractCode = 'missing_artifact';
          contractError = `missing_artifact: Expected artifact "${expectedFilename}" not found (got: ${artifacts.map(a => a.filename).join(', ')})`;
        }
      }
      if (contractError) {
        if (pendingFile) { await rm(pendingFile, { force: true }).catch(() => {}); pendingFile = null; }
        artifacts = [];
        const selectedProvider = result.provider ?? provider;
        result = {
          status: 'failed',
          provider: selectedProvider,
          error: sanitizeProviderError(contractError, secrets),
          error_details: {
            ...buildDiagnosticErrorDetails({ provider: selectedProvider, stage: 'artifact-contract', mode, rootCause: contractError, secrets }),
            code: contractCode,
          },
        };
      }
    }
  }
  const succeeded = result.status === 'succeeded';
  let completed;
  try {
    const isTerminal = result.status === 'failed'
      && !localExhausted
      && isTerminalProviderError(`${result.error ?? ''}\n${JSON.stringify(result.error_details ?? {})}`);
    completed = await request('/jobs/complete', secret, {
      idempotency_key: key,
      lease_token: lease,
      ...(leaseGeneration != null ? { lease_generation: leaseGeneration } : {}),
      ok: succeeded,
      blocked: result.status === 'blocked',
      terminal: isTerminal,
      ...(cloudFailoverEligible && !succeeded ? { cloud_failover_eligible: true } : {}),
      output: succeeded ? result.output : '',
      ...(succeeded && artifacts.length > 0 ? { artifacts } : {}),
      error: succeeded ? '' : result.error ?? result.reason ?? 'Provider did not complete',
      error_details: succeeded ? null : (result.error_details ?? null),
      provider: result.provider ?? provider,
      execution_plane: 'local-daemon',
      latency_ms: Date.now() - started,
      executor: {
        intended_agent: job.target_agent ?? null,
        actual_provider: result.provider ?? provider,
        actual_model: result.model ?? null,
        adapter: 'local-daemon',
        fallback_used: Boolean(job.target_agent && job.target_agent !== 'auto'
          && (result.provider ?? provider) && (result.provider ?? provider) !== job.target_agent
          && result.fallback_used === true),
      },
    });
    if (completed?.reason === 'stale_lease_generation' || completed?.fenced === true) {
      if (pendingFile) await rm(pendingFile, { force: true }).catch(() => {});
      return { idempotency_key: key, status: 'stale_lease' };
    }
    const expectedStatuses = succeeded ? ['succeeded'] : result.status === 'blocked' ? ['blocked'] : ['retry_wait', 'dead_letter'];
    const ackCheck = succeeded
      ? verifyIdempotentCompletionAck(completed, { idempotency_key: key, lease_token: lease, ok: true, output: result.output }, { authOk: true })
      : { accepted: completed?.updated === true, idempotent: false };
    if (!ackCheck.accepted || !expectedStatuses.includes(completed?.status)) {
      throw new Error('Bridge did not acknowledge the expected job completion');
    }
  } catch (error) {
    const message = String(error?.message ?? error);
    const status = Number(error?.status ?? /HTTP\s+(\d{3})\b/i.exec(message)?.[1]);
    const rejected = (status >= 400 && status < 500) || message.includes('Bridge did not acknowledge the expected job completion');
    if (rejected && pendingFile) await rm(pendingFile, { force: true }).catch(() => {});
    if (error?.data?.reason === 'stale_lease_generation' || error?.data?.fenced === true || /stale_lease_generation/i.test(message)) {
      if (pendingFile) await rm(pendingFile, { force: true }).catch(() => {});
      return { idempotency_key: key, status: 'stale_lease' };
    }
    return { idempotency_key: key, status: rejected ? 'completion_rejected' : 'completion_unconfirmed', error: sanitizeProviderError(message, secrets) };
  }
  if (pendingFile) {
    try { await rename(pendingFile, finalFile); }
    catch (error) { return { idempotency_key: key, status: 'succeeded_backup_failed', error: sanitizeProviderError(error?.message ?? error, secrets) }; }
  }
  return {
    idempotency_key: key,
    status: completed.status,
    ...(cloudFailoverEligible && !succeeded ? { cloud_failover_eligible: true } : {}),
  };
}

export async function drainConcurrentJobs({ secret, request = bridgeRequest, processJob = processClaimedJob, maxConcurrent = 5, onResult = async () => {} } = {}) {
  if (!secret) throw new Error('Bridge secret is required');
  const limit = Math.min(5, Math.max(1, Math.floor(Number(maxConcurrent) || 1)));
  const active = new Set();
  const observerErrors = [];
  let claimed = 0;
  try {
  for (;;) {
    while (active.size < limit) {
      const { job } = await request('/jobs/claim-next', secret);
      if (!job) break;
      claimed += 1;
      const running = Promise.resolve().then(() => processJob({ secret, request, job }))
        .then(result => onResult(result), error => onResult({ idempotency_key: job.idempotency_key, status: 'error', error }))
        .catch(error => { observerErrors.push(error); })
        .finally(() => active.delete(running));
      active.add(running);
    }
    if (!active.size) break;
    await Promise.race(active);
  }
  } finally {
    // A failed claim must not release the drain guard while providers still run.
    await Promise.allSettled([...active]);
  }
  if (observerErrors.length) throw new AggregateError(observerErrors, 'Daemon result observer failed');
  return claimed;
}

// Single-instance guard (root0919 Track C): two daemons on one
// workspace double-claim jobs and race output promotion. Lock file
// is created exclusively ('wx'); a lock whose pid is dead is stale
// and reclaimed once, a live pid refuses startup. Windows proof
// UNPROVEN (no Windows host in CI) — pid liveness via kill(pid,0).
export async function acquireDaemonInstanceLock({
  lockPath = path.join(workspace, 'state', 'daemon.lock'),
  pid = process.pid,
  emptyStaleMs = 10_000,
  now = Date.now,
  isAlive = p => { try { process.kill(p, 0); return true; } catch (e) { return e?.code === 'EPERM'; } },
} = {}) {
  await mkdir(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let handle = null;
    try {
      const lockToken = `${pid}\n`;
      handle = await open(lockPath, 'wx');
      try {
        await handle.writeFile(lockToken);
        await handle.sync().catch(() => {});
      } catch (writeErr) {
        await handle.close().catch(() => {});
        handle = null;
        await rmDefault(lockPath, { force: true }).catch(() => {});
        throw writeErr;
      } finally {
        if (handle) {
          await handle.close().catch(() => {});
          handle = null;
        }
      }
      const ownStat = await stat(lockPath).catch(() => null);
      let released = false;
      const isOwnLock = (current, info) => (
        current === lockToken
        && (!ownStat || !info || (info.size === ownStat.size && (!ownStat.ino || info.ino === ownStat.ino)))
      );
      return {
        lockPath, pid,
        async release() {
          if (released) return;
          released = true;
          // Only remove our own lock (a reclaimer may own it now).
          const [current, info] = await Promise.all([
            readFile(lockPath, 'utf8').catch(() => ''),
            stat(lockPath).catch(() => null),
          ]);
          if (isOwnLock(current, info)) await rmDefault(lockPath, { force: true }).catch(() => {});
        },
        releaseSync() {
          if (released) return;
          released = true;
          try {
            const current = readFileSync(lockPath, 'utf8');
            if (current === lockToken) rmSync(lockPath, { force: true });
          } catch {}
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const infoBefore = await stat(lockPath).catch(() => null);
      const raw = await readFile(lockPath, 'utf8').catch(() => '');
      const holder = Number.parseInt(raw, 10);
      // Reap 0-byte/unparseable lock remnant only once older than emptyStaleMs;
      // fresh empty locks indicate a creator mid-write.
      if (!holder || !Number.isFinite(holder)) {
        if (infoBefore && infoBefore.size === 0 && (now() - infoBefore.mtimeMs) >= emptyStaleMs) {
          const infoAfter = await stat(lockPath).catch(() => null);
          if (
            infoAfter
            && infoAfter.size === 0
            && infoAfter.mtimeMs === infoBefore.mtimeMs
            && (!infoBefore.ino || infoAfter.ino === infoBefore.ino)
          ) {
            await rmDefault(lockPath, { force: true }).catch(() => {});
            continue;
          }
        }
        if (attempt === 0) { await new Promise(r => setTimeout(r, 50)); continue; }
        throw new Error(`daemon_already_running: lock ${lockPath} is being created`);
      }
      if (holder === pid) throw new Error(`daemon_already_running: pid ${holder} already holds ${lockPath}`);
      if (isAlive(holder)) {
        throw new Error(`daemon_already_running: pid ${holder} holds ${lockPath}`);
      }
      // Stale reclaim: guard against concurrent lock replacement with content + mtime + size + PID + ino check.
      const infoAfter = await stat(lockPath).catch(() => null);
      const again = await readFile(lockPath, 'utf8').catch(() => '');
      if (
        !infoBefore || !infoAfter
        || again !== raw
        || Number.parseInt(again, 10) !== holder
        || infoAfter.mtimeMs !== infoBefore.mtimeMs
        || infoAfter.size !== infoBefore.size
        || (infoBefore.ino && infoAfter.ino !== infoBefore.ino)
        || isAlive(holder)
      ) continue;
      await rmDefault(lockPath, { force: true });
    }
  }
  throw new Error(`daemon_already_running: could not acquire ${lockPath}`);
}

// Log rotation ported from the retired scripts daemon (Track C shim
// must not silently drop it): 5MiB cap, 3 backups, best-effort.
export const DAEMON_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const DAEMON_LOG_MAX_BACKUPS = 3;
export async function rotateDaemonLogIfNeeded(logPath, { maxBytes = DAEMON_LOG_MAX_BYTES, maxBackups = DAEMON_LOG_MAX_BACKUPS } = {}) {
  try {
    const info = await stat(logPath);
    if (info.size < maxBytes) return false;
    for (let i = maxBackups - 1; i >= 1; i -= 1) {
      const src = `${logPath}.${i}`;
      if (existsSync(src)) await renameDefault(src, `${logPath}.${i + 1}`).catch(() => {});
    }
    await renameDefault(logPath, `${logPath}.1`).catch(() => {});
    return true;
  } catch { return false; }
}
export async function appendDaemonLog(logPath, line) {
  await rotateDaemonLogIfNeeded(logPath);
  await appendFile(logPath, line);
}

export async function safeAppendDaemonLog(logPath, line, secrets = []) {
  try {
    await appendDaemonLog(logPath, line);
  } catch (err) {
    try {
      process.stderr.write(`daemon log write failed: ${sanitizeProviderError(err?.message ?? err, secrets)}\n`);
    } catch {}
  }
}

export async function shutdownDaemonGracefully({
  activeDrainPromise = null,
  wsClient = null,
  instanceLock = null,
  timeoutMs = 12_000,
  onStopped = () => {},
} = {}) {
  onStopped();
  try { wsClient?.close?.(); } catch {}
  if (activeDrainPromise) {
    let timer = null;
    try {
      await Promise.race([
        Promise.resolve(activeDrainPromise).catch(() => {}),
        new Promise(resolve => {
          timer = setTimeout(resolve, Math.max(0, Number(timeoutMs) || 12_000));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  await instanceLock?.release?.();
}

export async function runDaemonMain() {
  prepareRuntimeEnvironment();
  const instanceLock = process.env.BRIDGE_DAEMON_ALLOW_MULTIPLE === '1'
    ? null
    : await acquireDaemonInstanceLock();
  process.once('exit', () => { instanceLock?.releaseSync(); });
  await mkdir(process.env.CODEX_HOME, { recursive: true });
  await Promise.all(['tmp', 'npm-cache', 'state', 'outputs'].map(dir => mkdir(path.join(workspace, dir), { recursive: true })));
  const credentials = readBridgeCredentials();
  const secret = credentials.jobCallback; // /jobs/* lifecycle
  const redactionSecrets = [secret, credentials.daemon].filter(Boolean);
  const logDir = path.join(workspace, 'logs');
  await mkdir(logDir, { recursive: true });
  let wakeRequested = true;
  let draining = false;
  let stopped = false;
  let lastPoll = 0;
  let lastPruneMs = 0;
  const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
  let activeDrainPromise = null;
  let shutdownPromise = null;
  const wsClient = createDaemonWebSocketClient({ secret: credentials.daemon, onWake: () => { wakeRequested = true; } });
  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = shutdownDaemonGracefully({
      activeDrainPromise,
      wsClient,
      instanceLock,
      timeoutMs: 12_000,
      onStopped: () => { stopped = true; },
    });
    return shutdownPromise;
  };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  const runDrain = () => {
    if (draining || stopped) return activeDrainPromise ?? Promise.resolve();
    draining = true;
    const p = (async () => {
      try {
        const count = await drainConcurrentJobs({ secret, onResult: async result => {
          const safeKey = String(result.idempotency_key ?? '').replace(/[\r\n]+/g, ' ');
          const error = result.error ? ` error=${sanitizeProviderError(result.error.message ?? result.error, redactionSecrets).replace(/[\r\n]+/g, ' ')}` : '';
          await appendDaemonLog(path.join(logDir, 'local-daemon.log'), `${new Date().toISOString()} job=${safeKey} status=${result.status}${error}\n`);
        } });
        if (count === 0) lastPoll = Date.now();
      } finally {
        draining = false;
        if (activeDrainPromise === p) activeDrainPromise = null;
      }
    })();
    activeDrainPromise = p;
    return p;
  };
  while (!stopped) {
    try {
      const now = Date.now();
      if (now - lastPruneMs >= PRUNE_INTERVAL_MS) {
        lastPruneMs = now;
        void pruneOldOutputs({ outputDir: path.join(workspace, 'outputs'), nowMs: now }).catch(() => {});
      }
      const pollIntervalMs = wsClient.connected === true ? 600_000 : 60_000;
      if (wakeRequested || now - lastPoll >= pollIntervalMs) {
        wakeRequested = false;
        lastPoll = now;
        void runDrain().catch(error => safeAppendDaemonLog(path.join(logDir, 'local-daemon.log'), `${new Date().toISOString()} error=${sanitizeProviderError(error?.message ?? error, redactionSecrets)}\n`, redactionSecrets));
      }
      await sleep(1000);
    } catch (error) {
      await safeAppendDaemonLog(path.join(logDir, 'local-daemon.log'), `${new Date().toISOString()} error=${sanitizeProviderError(error?.message ?? error, redactionSecrets)}\n`, redactionSecrets);
      await sleep(5000);
    }
  }
  if (shutdownPromise) await shutdownPromise;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runDaemonMain().catch(error => { process.stderr.write(`${sanitizeProviderError(error?.message ?? error)}\n`); process.exitCode = 1; });
}
