#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { appendFile, mkdir as mkdirDefault, readFile, rename as renameDefault, rm as rmDefault, stat, writeFile as writeFileDefault } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readDaemonSecret, resolveDaemonCredentials } from './lib/vault-secret.mjs';
import { formatBridgeJobTask, sanitizeProviderError } from '../local/lib/resilience.mjs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { readBoundedJsonBody } from '../src/security.mjs'; // round12 capped bridge body

const endpoint = process.env.BRIDGE_WORKER_URL ?? 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const defaultWorkspace = process.platform === 'win32' ? 'E:\\AI-Workspace' : path.join(os.homedir(), 'ai-workspace');
function configuredWorkspaceDir(variable, leaf) {
  const fallback = path.join(defaultWorkspace, leaf);
  const configured = process.env[variable];
  if (!configured || process.platform !== 'win32') return configured ?? fallback;
  const resolved = path.win32.resolve(configured);
  const relative = path.win32.relative(defaultWorkspace, resolved);
  return relative === '' || (!relative.startsWith('..\\') && relative !== '..' && !path.win32.isAbsolute(relative)) ? resolved : fallback;
}
const root = configuredWorkspaceDir('BRIDGE_CONNECT_DIR', 'connect');
const logDir = configuredWorkspaceDir('BRIDGE_LOG_DIR', 'logs');
const stateDir = configuredWorkspaceDir('BRIDGE_STATE_DIR', 'state');
const tempDir = configuredWorkspaceDir('BRIDGE_TEMP_DIR', 'tmp');
const outputDir = configuredWorkspaceDir('BRIDGE_OUTPUT_DIR', 'outputs');
const npmCacheDir = configuredWorkspaceDir('NPM_CONFIG_CACHE', 'npm-cache');
const logPath = path.join(logDir, 'daemon.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
const MAX_LOG_BACKUPS = 3;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export const RUNTIME_FAILURE_RE = /The local execution helper exited with status|local execution helper exited|exited with status \d+ before Node started|No command stderr was captured|CreateProcessWithLogonW failed|setup refresh had errors|app runtime provisioning service is unavailable|provisioning service is unavailable|authentication required|please sign in|failed to initialize runtime|\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|^Traceback \(most recent call last\):|\bError:\s*ENOENT\b|\bENOENT:\s*no such file or directory\b|\bSyntaxError:\s*Unexpected token|\bcommand not found\b|is not recognized as an internal or external command/im;

const modeAliases = Object.freeze({
  code: 'router',
  ops: 'router',
  linear: 'router',
  research: 'parallel-research',
  review: 'builder-reviewer',
});

async function rotateLogsIfNeeded() {
  try {
    const info = await stat(logPath);
    if (info.size < MAX_LOG_BYTES) return;
    for (let i = MAX_LOG_BACKUPS - 1; i >= 1; i -= 1) {
      const src = `${logPath}.${i}`;
      const dst = `${logPath}.${i + 1}`;
      if (existsSync(src)) await renameDefault(src, dst).catch(() => {});
    }
    await renameDefault(logPath, `${logPath}.1`).catch(() => {});
  } catch {}
}

async function log(message) {
  await mkdirDefault(logDir, { recursive: true });
  await rotateLogsIfNeeded();
  await appendFile(logPath, `${new Date().toISOString()} ${message}\n`, 'utf8');
}

function safeDiagnostic(value, secrets = []) {
  return sanitizeProviderError(value ?? 'unknown', [
    ...secrets,
    process.env.BRIDGE_SECRET,
    process.env.BRIDGE_MASTER_TOKEN,
    process.env.OPENAI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.ZAI_API_KEY,
    process.env.GROQ_API_KEY,
    process.env.COHERE_API_KEY,
    process.env.OPENROUTER_API_KEY,
    process.env.CLOUDFLARE_AI_API_TOKEN,
    process.env.FREELLMAPI_UNIFIED_KEY,
  ], 2048).trim();
}

function parseRouterJson(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  throw new Error('Router did not emit valid JSON output');
}

function terminateProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  child.kill('SIGTERM');
}

export function fullJitterBackoff(attempt, baseMs = 1000, capMs = 60000, rand = Math.random) {
  const exp = Math.min(capMs, baseMs * (2 ** Math.min(attempt, 10)));
  return Math.max(250, Math.floor(rand() * exp));
}

async function request(route, secret, body = {}) {
  const response = await fetch(`${endpoint}${route}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  await log(`${route} HTTP ${response.status}`);
  const value = await readBoundedJsonBody(response, 1_048_576).catch(() => ({}));
  if (!response.ok) throw new Error(`${route} HTTP ${response.status}`);
  return value;
}

// N132 parity: daemon validates with the same shared classifier as
// cloud/worker/router — no daemon-only shape list.
export function validateDaemonOutput(output) {
  const cleaned = String(output ?? '').replace(/^(?:\[Cloud fallback:[^\]]+\]\s*)+/i, '').trim();
  if (!cleaned) return { invalid: true, reason: 'empty_output' };
  if (RUNTIME_FAILURE_RE.test(cleaned)) return { invalid: true, reason: 'runtime_error_in_output' };
  return detectFalseSuccessOutput(cleaned);
}

export async function processOne(secret, options = {}) {
  const diagnostic = value => safeDiagnostic(value, [secret]);
  const call = options.request ?? request;
  const makeDir = options.mkdir ?? mkdirDefault;
  const saveFile = options.writeFile ?? writeFileDefault;
  const renameFile = options.rename ?? renameDefault;
  const removeFile = options.rm ?? rmDefault;
  const writeLog = options.log ?? log;
  const scheduleInterval = options.setInterval ?? setInterval;
  const cancelInterval = options.clearInterval ?? clearInterval;
  const targetAgent = options.targetAgent ?? process.env.BRIDGE_AGENT_NAME ?? null;
  const claimBody = targetAgent ? { target_agent: targetAgent } : {};
  const claimed = await call('/jobs/claim-next', secret, claimBody);
  if (!claimed.job) return false;
  const job = claimed.job;
  const startedAt = Date.now();
  const task = formatBridgeJobTask(job);
  const heartbeatMs = Math.max(5000, Number(options.heartbeatMs ?? 60_000));
  let heartbeatInFlight = false;
  let leaseLost = false;
  let consecutiveHeartbeatFailures = 0;
  const sendHeartbeat = async () => {
    if (heartbeatInFlight || leaseLost || job.lease_token === undefined || job.lease_token === null) return;
    heartbeatInFlight = true;
    try {
      const renewed = await call('/jobs/heartbeat', secret, { job_id: job.idempotency_key, lease_token: job.lease_token, extend_seconds: 180 });
      if (renewed?.ok === true) {
        consecutiveHeartbeatFailures = 0;
      } else {
        leaseLost = true;
      }
    } catch (hbErr) {
      consecutiveHeartbeatFailures += 1;
      const hbMsg = String(hbErr?.message ?? hbErr ?? '');
      if (consecutiveHeartbeatFailures >= 2 || /\b(?:401|403|404|409)\b|invalid[_ ]?lease|lease_token/i.test(hbMsg)) {
        leaseLost = true;
      }
    } finally {
      heartbeatInFlight = false;
    }
  };
  const hbTimer = job.lease_token !== undefined && job.lease_token !== null
    ? scheduleInterval(() => { void sendHeartbeat(); }, heartbeatMs)
    : null;
  let ok = false;
  let blocked = false;
  let output = '';
  let provider = null;
  let error = '';
  let errorDetails = null;
  try {
    const requestedMode = String(job.decision?.mode ?? 'router').toLowerCase();
    const mode = modeAliases[requestedMode] ?? requestedMode;
    const jobTargetAgent = job.target_agent ?? job.decision?.target_agent ?? 'auto';
    const timeoutMs = Math.max(5000, Number(options.timeoutMs ?? process.env.BRIDGE_ROUTER_TIMEOUT_MS ?? 240000));
    const run = options.routeTask ?? (async text => {
      await makeDir(tempDir, { recursive: true });
      await makeDir(stateDir, { recursive: true });
      const routerArgs = [fileURLToPath(new URL('./bridge-router.mjs', import.meta.url)), '--mode', mode, '--task', text];
      if (jobTargetAgent && jobTargetAgent !== 'auto') routerArgs.push('--target-agent', jobTargetAgent);
      const child = spawn(process.execPath, routerArgs, {
        cwd: options.cwd ?? process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(TOKEN|SECRET|PASSWORD|_PIN$)/i.test(k))),
          ...(process.platform === 'win32' && !process.env.CODEX_HOME ? { CODEX_HOME: 'E:\\AI-Workspace\\codex-home' } : {}),
          TEMP: tempDir,
          TMP: tempDir,
          BRIDGE_STATE_DIR: stateDir,
          BRIDGE_TEMP_DIR: tempDir,
          NPM_CONFIG_CACHE: npmCacheDir,
        },
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        terminateProcessTree(child);
      }, timeoutMs);
      const MAX_CHILD_OUTPUT = 1024 * 1024;
      let outputOverflow = false;
      const appendCapped = (current, chunk) => {
        const next = current + chunk;
        if (next.length > MAX_CHILD_OUTPUT && !outputOverflow) { outputOverflow = true; terminateProcessTree(child); }
        return next.slice(0, MAX_CHILD_OUTPUT);
      };
      child.stdout.on('data', chunk => { stdout = appendCapped(stdout, chunk); });
      child.stderr.on('data', chunk => { stderr = appendCapped(stderr, chunk); });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      }).finally(() => clearTimeout(timer));
      if (outputOverflow) throw new Error('Router output exceeded 1MiB cap');
      if (timedOut) throw new Error(`Router timed out after ${timeoutMs}ms`);
      if (code !== 0) throw new Error(stderr.slice(-500) || `router exit ${code}`);
      return parseRouterJson(stdout);
    });
    const routed = await run(task, {
      source: job.source ?? job.payload?.source ?? job.payload?.sender ?? job.decision?.source ?? (job.payload?.muse ? 'muse' : null),
      replyTarget: job.reply_target ?? job.decision?.reply_target ?? job.payload?.reply_target ?? null,
      correlationId: job.decision?.correlation_id ?? job.payload?.correlation_id ?? null,
    });
    if (routed && typeof routed === 'object') {
      output = String(routed.output ?? '');
      provider = typeof routed.provider === 'string' ? routed.provider : null;
      const exitCode = routed.exit_code ?? routed.exitCode;
      if (exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0) {
        errorDetails = { provider, stage: 'local-exec', exit_code: Number(exitCode), stderr_tail: diagnostic(routed.stderr ?? output).slice(0, 800) };
        throw new Error(diagnostic(routed.error || `Provider exited with status ${exitCode}: ${output}`));
      }
      if (routed.ok === false || routed.approved === false || routed.success === false || ['blocked', 'failed', 'fail', 'denied', 'rejected', 'error'].includes(String(routed.status ?? '').toLowerCase())) {
        throw new Error(String(routed.error ?? routed.feedback ?? 'Provider did not approve the task'));
      }
    } else {
      output = String(routed ?? '');
    }
    if (!output.trim()) throw new Error('Router returned empty output');
    const verdict = validateDaemonOutput(output);
    if (verdict.invalid) {
      throw new Error(`Router returned provider runtime error: provider envelope declined (${verdict.reason}): ${diagnostic(output)}`);
    }
    ok = true;
  } catch (cause) {
    error = diagnostic(cause?.message ?? cause);
    blocked = /No diff was produced|did not approve|refusing implicit approval|runtime provisioning service/i.test(error);
  } finally {
    if (hbTimer) cancelInterval(hbTimer);
  }
  while (heartbeatInFlight) await sleep(10);
  if (leaseLost) return false;
  const resolvedOutDir = options.outputDir ?? outputDir;
  let safeName = job.idempotency_key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  if (!safeName || safeName === '.' || safeName === '..') safeName = 'job_output';
  const finalFile = path.join(resolvedOutDir, `${safeName}.md`);
  const useAtomicPending = ok && !options.writeFile;
  // N135: never write the lease token into an on-disk filename.
  const pendingTag = createHash('sha256').update(String(job.lease_token ?? 'none')).digest('hex').slice(0, 16);
  const pendingFile = useAtomicPending ? `${finalFile}.${pendingTag}.pending` : finalFile;
  if (ok) {
    try {
      await makeDir(resolvedOutDir, { recursive: true });
      await saveFile(pendingFile, `# Bridge task result\n\nTask: ${task}\n\n${output}\n`, 'utf8');
    } catch (ioErr) {
      ok = false;
      error = diagnostic(ioErr?.message ?? ioErr);
    }
  }
  const latencyMs = Date.now() - startedAt;
  try {
    const completion = await call('/jobs/complete', secret, {
      idempotency_key: job.idempotency_key,
      ok,
      blocked,
      output: ok ? output : '',
      provider,
      error,
      ...(errorDetails ? { error_details: errorDetails } : {}),
      isTerminalProviderError: errorDetails?.exit_code !== undefined && errorDetails?.exit_code !== null && Number(errorDetails.exit_code) !== 0,
      terminal: errorDetails?.exit_code !== undefined && errorDetails?.exit_code !== null && Number(errorDetails.exit_code) !== 0,
      task,
      ...(job.lease_token !== undefined ? { lease_token: job.lease_token } : {}),
      execution_plane: 'local-daemon',
      latency_ms: latencyMs,
    });
    const expectedStatuses = ok ? ['succeeded'] : (blocked ? ['blocked'] : ['retry_wait', 'dead_letter']);
    const statusAccepted = completion?.status ? expectedStatuses.includes(completion.status) : completion?.updated === true;
    if (!statusAccepted) {
      throw new Error(`Bridge rejected job completion (${completion?.status ?? 'unacknowledged'})`);
    }
  } catch (completeErr) {
    const message = String(completeErr?.message ?? completeErr);
    const status = Number(completeErr?.status ?? /HTTP\s+(\d{3})\b/i.exec(message)?.[1]);
    const rejected = (status >= 400 && status < 500) || /Bridge rejected job completion|Bridge did not acknowledge the expected job completion/.test(message);
    if (rejected && useAtomicPending) await removeFile(pendingFile, { force: true }).catch(() => {});
    if (useAtomicPending) {
      if (rejected) {
        completeErr.status = 'completion_rejected';
        throw completeErr;
      }
      const result = { idempotency_key: job.idempotency_key, status: 'completion_unconfirmed', error: diagnostic(message) };
      await writeLog(`job=${String(job.idempotency_key).replace(/[\r\n]+/g, ' ')} result=${result.status} diagnostic=${result.error.replace(/[\r\n]+/g, ' ')}`);
      return result;
    }
    throw completeErr;
  }
  if (useAtomicPending && ok) {
    try {
      await renameFile(pendingFile, finalFile);
    } catch (promotionError) {
      await removeFile(pendingFile, { force: true }).catch(() => {});
      throw new Error(`Bridge accepted completion but output promotion failed: ${diagnostic(promotionError?.message ?? promotionError)}`);
    }
  }
  const safeKey = String(job.idempotency_key ?? '').replace(/[\r\n]+/g, ' ');
  await writeLog(`job=${safeKey} result=${ok ? 'succeeded' : 'failed'} attempts=${job.attempts} latency_ms=${latencyMs}${ok ? '' : ` diagnostic=${diagnostic(error).replace(/[\r\n]+/g, ' ')}`}`);
  return true;
}

async function drainQueue(secret) {
  let draining = true;
  while (draining) {
    draining = await processOne(secret);
  }
}

function hydrateWindowsUserEnv() {
  if (process.platform !== 'win32') return;
  for (const name of ['GEMINI_API_KEY', 'GROQ_API_KEY']) {
    if (process.env[name]) continue;
    const r = spawnSync('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) {
      const m = r.stdout.match(new RegExp(`${name}\\s+REG_\\w+\\s+(.+)`));
      if (m?.[1]?.trim()) process.env[name] = m[1].trim();
    }
  }
}

async function main() {
  hydrateWindowsUserEnv();
  await mkdirDefault(root, { recursive: true });
  await mkdirDefault(logDir, { recursive: true });
  await mkdirDefault(stateDir, { recursive: true });
  await mkdirDefault(tempDir, { recursive: true });
  await mkdirDefault(outputDir, { recursive: true });
  if (process.platform === 'win32') {
    const inherited = (process.env.PATH ?? '').split(path.delimiter);
    const additions = [
      process.env.GOOSE_BIN_DIR ?? 'E:\\Downloads\\Goose\\resources\\bin',
      process.env.BRIDGE_NPM_GLOBAL ?? 'E:\\AI-Workspace\\npm-global',
      path.join(process.env.APPDATA ?? '', 'npm'),
    ];
    const trailing = [path.join(process.env.USERPROFILE ?? '', '.local', 'bin')];
    const seen = new Set();
    process.env.PATH = [...additions, ...inherited, ...trailing].filter(dir => {
      if (!dir) return false;
      const key = dir.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).join(path.delimiter);
  }
  const credentials = resolveDaemonCredentials();
  const secret = credentials.jobCallback; // /jobs/* lifecycle (job-callback purpose)
  await log('daemon started (v3.0 hibernating-ws + 60s safety fallback)');

  const wsUrl = endpoint.replace(/^http/i, 'ws') + '/ws/daemon';
  let activeWs = null;
  let wsConnected = false;
  let reconnectAttempt = 0;
  let wakeRequested = true;
  let lastTick = Date.now();
  let lastPing = 0;
  let lastPong = Date.now();
  let lastFallbackPoll = 0;

  const connectWs = () => {
    try {
      // Node global WebSocket ignores {headers}; server (src/ingress daemonAuthorized)
      // accepts bridge-daemon-auth.<base64url> subprotocol + echoes bridge-daemon-v1.
      const ws = new WebSocket(wsUrl, ['bridge-daemon-v1', `bridge-daemon-auth.${Buffer.from(String(credentials.daemon), 'utf8').toString('base64url')}`]);
      activeWs = ws;
      ws.addEventListener('open', async () => {
        wsConnected = true;
        reconnectAttempt = 0;
        lastPong = Date.now();
        wakeRequested = true;
        await log(`wss connected to ${wsUrl}`);
      });
      ws.addEventListener('message', event => {
        if (event.data === 'pong') {
          lastPong = Date.now();
          return;
        }
        try {
          const msg = JSON.parse(String(event.data));
          if (msg?.type === 'job_available') wakeRequested = true;
        } catch {}
      });
      ws.addEventListener('close', async () => {
        if (activeWs !== ws) return;
        wsConnected = false;
        activeWs = null;
        const delay = fullJitterBackoff(reconnectAttempt);
        reconnectAttempt += 1;
        await log(`wss closed; reconnecting in ${delay}ms (attempt ${reconnectAttempt})`);
        setTimeout(connectWs, delay);
      });
      ws.addEventListener('error', async () => {
        await log('wss connection error');
      });
    } catch (err) {
      const delay = fullJitterBackoff(reconnectAttempt);
      reconnectAttempt += 1;
      log(`wss init error: ${safeDiagnostic(err?.message ?? err, [secret, credentials.daemon])}; retrying in ${delay}ms`).catch(() => {});
      setTimeout(connectWs, delay);
    }
  };

  connectWs();

  for (;;) {
    const now = Date.now();
    if (now - lastTick > 15000) {
      await log(`clock jump detected (${now - lastTick}ms); forcing drain and ws refresh`);
      wakeRequested = true;
      if (!wsConnected && activeWs == null) connectWs();
    }
    lastTick = now;

    if (wsConnected && activeWs && now - lastPong > 60000) {
      await log('wss pong watchdog expired; resetting stale socket');
      const stale = activeWs;
      wsConnected = false;
      activeWs = null;
      try { stale.terminate?.(); stale.close?.(); } catch {}
      connectWs();
    } else if (wsConnected && activeWs && now - lastPing >= 25000) {
      try { activeWs.send('ping'); lastPing = now; } catch {
        const stale = activeWs;
        wsConnected = false;
        activeWs = null;
        try { stale.terminate?.(); stale.close?.(); } catch {}
      }
    }

    if (wakeRequested || now - lastFallbackPoll >= 60000) {
      wakeRequested = false;
      lastFallbackPoll = now;
      try {
        await drainQueue(secret);
      } catch (error) {
        await log(`drain error: ${safeDiagnostic(error?.message ?? error, [secret, credentials.daemon])}`);
      }
    }
    await sleep(5000);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async error => {
    await log(`fatal: ${safeDiagnostic(error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
