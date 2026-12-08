#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { appendFile, mkdir as mkdirDefault, readFile, rename as renameDefault, rm as rmDefault, stat, writeFile as writeFileDefault } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVaultSecret } from './lib/vault-secret.mjs';

const endpoint = process.env.BRIDGE_WORKER_URL ?? 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const defaultWorkspace = process.platform === 'win32' ? 'E:\\AI-Workspace' : path.join(os.homedir(), 'ai-workspace');
const root = process.env.BRIDGE_CONNECT_DIR ?? path.join(defaultWorkspace, 'connect');
const logDir = process.env.BRIDGE_LOG_DIR ?? path.join(defaultWorkspace, 'logs');
const stateDir = process.env.BRIDGE_STATE_DIR ?? path.join(defaultWorkspace, 'state');
const tempDir = process.env.BRIDGE_TEMP_DIR ?? path.join(defaultWorkspace, 'tmp');
const outputDir = process.env.BRIDGE_OUTPUT_DIR ?? path.join(defaultWorkspace, 'outputs');
const npmCacheDir = process.env.NPM_CONFIG_CACHE ?? path.join(defaultWorkspace, 'npm-cache');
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

function safeDiagnostic(value) {
  return String(value ?? 'unknown')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:xapp|xox[baprs])-[A-Za-z0-9-]+/g, '[SLACK_TOKEN_REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{20,}/g, '[API_KEY_REDACTED]')
    .replace(/\b(?:ghp_|github_pat_|ntn_|sk-)[A-Za-z0-9_-]{16,}/g, '[TOKEN_REDACTED]')
    .replace(/\b[\da-f]{32,}\b/gi, '[HEX_SECRET_REDACTED]')
    .replace(/(api[_-]?key|secret|token)(\s*[=:]\s*)[^\s,;]+/gi, '$1$2[REDACTED]')
    .trim()
    .slice(-2048);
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
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${route} HTTP ${response.status}`);
  return value;
}

export async function processOne(secret, options = {}) {
  const call = options.request ?? request;
  const makeDir = options.mkdir ?? mkdirDefault;
  const saveFile = options.writeFile ?? writeFileDefault;
  const renameFile = options.rename ?? renameDefault;
  const removeFile = options.rm ?? rmDefault;
  const writeLog = options.log ?? log;
  const targetAgent = options.targetAgent ?? process.env.BRIDGE_AGENT_NAME ?? null;
  const claimBody = targetAgent ? { target_agent: targetAgent } : {};
  const claimed = await call('/jobs/claim-next', secret, claimBody);
  if (!claimed.job) return false;
  const job = claimed.job;
  const startedAt = Date.now();
  const task = String(job.payload?.task ?? job.payload?.text ?? job.decision?.task ?? '');
  const heartbeatMs = Math.max(5000, Number(options.heartbeatMs ?? 60_000));
  let heartbeatInFlight = false;
  let leaseLost = false;
  const sendHeartbeat = async () => {
    if (heartbeatInFlight || leaseLost || job.lease_token === undefined || job.lease_token === null) return;
    heartbeatInFlight = true;
    try {
      await call('/jobs/heartbeat', secret, { job_id: job.idempotency_key, lease_token: job.lease_token, extend_seconds: 180 });
    } catch {
      leaseLost = true;
    } finally {
      heartbeatInFlight = false;
    }
  };
  const hbTimer = job.lease_token !== undefined && job.lease_token !== null
    ? setInterval(() => { void sendHeartbeat(); }, heartbeatMs)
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
          ...process.env,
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
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      }).finally(() => clearTimeout(timer));
      if (timedOut) throw new Error(`Router timed out after ${timeoutMs}ms`);
      if (code !== 0) throw new Error(stderr.slice(-500) || `router exit ${code}`);
      return parseRouterJson(stdout);
    });
    const routed = await run(task);
    if (routed && typeof routed === 'object') {
      output = String(routed.output ?? '');
      provider = typeof routed.provider === 'string' ? routed.provider : null;
      const exitCode = routed.exit_code ?? routed.exitCode;
      if (exitCode !== undefined && exitCode !== null && Number(exitCode) !== 0) {
        errorDetails = { provider, stage: 'local-exec', exit_code: Number(exitCode), stderr_tail: safeDiagnostic(routed.stderr ?? output).slice(0, 800) };
        throw new Error(safeDiagnostic(routed.error || `Provider exited with status ${exitCode}: ${output}`));
      }
      if (routed.ok === false || routed.approved === false || routed.status === 'blocked') {
        throw new Error(String(routed.error ?? routed.feedback ?? 'Provider did not approve the task'));
      }
    } else {
      output = String(routed ?? '');
    }
    if (!output.trim()) throw new Error('Router returned empty output');
    const cleanedOut = output.replace(/^(?:\[Cloud fallback:[^\]]+\]\s*)+/i, '').trim();
    if (RUNTIME_FAILURE_RE.test(cleanedOut) || /^\s*(?:CRITICAL_FAILURE|ERROR_CODE)\s*:\s*\S/im.test(cleanedOut) || /\b(?:VERDICT|STATUS)\s*:\s*REJECTED\b/i.test(cleanedOut)) {
      throw new Error(`Router returned provider runtime error: ${safeDiagnostic(cleanedOut)}`);
    }
    const fencedJson = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(cleanedOut);
    const envelopeText = (fencedJson?.[1] ?? cleanedOut).trim();
    try {
      const parsedOut = JSON.parse(envelopeText);
      if (parsedOut === null || parsedOut === '' || (Array.isArray(parsedOut) && parsedOut.length === 0) || (typeof parsedOut === 'object' && !Array.isArray(parsedOut) && (Object.keys(parsedOut).length === 0 || parsedOut.approved === false || parsedOut.ok === false || (parsedOut.error != null && parsedOut.error !== false && String(parsedOut.error).trim() !== '')))) {
        throw new Error(`Provider envelope declined or reported failure: ${safeDiagnostic(envelopeText)}`);
      }
    } catch (jsonErr) {
      if (jsonErr instanceof Error && jsonErr.message.startsWith('Provider envelope')) throw jsonErr;
    }
    ok = true;
  } catch (cause) {
    error = safeDiagnostic(cause?.message ?? cause);
    blocked = /No diff was produced|did not approve|refusing implicit approval|runtime provisioning service/i.test(error);
  } finally {
    if (hbTimer) clearInterval(hbTimer);
  }
  while (heartbeatInFlight) await sleep(10);
  if (leaseLost) return false;
  const resolvedOutDir = options.outputDir ?? outputDir;
  let safeName = job.idempotency_key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
  if (!safeName || safeName === '.' || safeName === '..') safeName = 'job_output';
  const finalFile = path.join(resolvedOutDir, `${safeName}.md`);
  const useAtomicPending = ok && !options.writeFile;
  const pendingFile = useAtomicPending ? `${finalFile}.${job.lease_token ?? 'none'}.pending` : finalFile;
  if (ok) {
    try {
      await makeDir(resolvedOutDir, { recursive: true });
      await saveFile(pendingFile, `# Bridge task result\n\nTask: ${task}\n\n${output}\n`, 'utf8');
    } catch (ioErr) {
      ok = false;
      error = safeDiagnostic(ioErr?.message ?? ioErr);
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
      task,
      ...(job.lease_token !== undefined ? { lease_token: job.lease_token } : {}),
      execution_plane: 'local-daemon',
      latency_ms: latencyMs,
    });
    const expectedStatuses = ok ? ['succeeded'] : (blocked ? ['blocked'] : ['retry_wait', 'dead_letter']);
    if (completion?.updated !== true || (completion.status && !expectedStatuses.includes(completion.status))) {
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
      const result = { idempotency_key: job.idempotency_key, status: 'completion_unconfirmed', error: safeDiagnostic(message) };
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
      throw new Error(`Bridge accepted completion but output promotion failed: ${safeDiagnostic(promotionError?.message ?? promotionError)}`);
    }
  }
  const safeKey = String(job.idempotency_key ?? '').replace(/[\r\n]+/g, ' ');
  await writeLog(`job=${safeKey} result=${ok ? 'succeeded' : 'failed'} attempts=${job.attempts} latency_ms=${latencyMs}${ok ? '' : ` diagnostic=${safeDiagnostic(error).replace(/[\r\n]+/g, ' ')}`}`);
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
  const secret = readVaultSecret('BRIDGE_MASTER_TOKEN');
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
      const ws = new WebSocket(wsUrl, { headers: { authorization: `Bearer ${secret}` } });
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
      log(`wss init error: ${safeDiagnostic(err?.message ?? err)}; retrying in ${delay}ms`).catch(() => {});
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
        await log(`drain error: ${safeDiagnostic(error?.message ?? error)}`);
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
