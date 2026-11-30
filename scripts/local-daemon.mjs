#!/usr/bin/env node
import { appendFile, mkdir as mkdirDefault, readFile, writeFile as writeFileDefault } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const endpoint = process.env.BRIDGE_WORKER_URL ?? 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const root = process.env.BRIDGE_CONNECT_DIR ?? 'E:\\AI-Workspace\\connect';
const outputDir = process.env.BRIDGE_OUTPUT_DIR ?? 'E:\\AI-Workspace\\outputs';
const secretPath = process.env.BRIDGE_SECRET_FILE ?? path.join(process.env.USERPROFILE ?? '', '.config', 'ai-agent-bridge', 'bridge-secret.txt');
const logPath = path.join(root, 'daemon.log');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const TASK_TIMEOUT_MS = 180_000;

function terminateProcessTree(child) {
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.once('error', () => child.kill());
    return;
  }
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 2000);
  force.unref?.();
}

async function log(message) {
  await mkdirDefault(root, { recursive: true });
  await appendFile(logPath, `${new Date().toISOString()} ${message}\n`, 'utf8');
}

function providerBlockReason(output) {
  if (/app runtime provisioning service is unavailable/i.test(output)) return 'Provider runtime provisioning unavailable';
  if (/builder-reviewer requires an explicit diff collector and reviewer/i.test(output)) return 'Builder–Reviewer is not configured with a real reviewer';
  const marker = String(output).match(/^\\s*(?:BLOCKED|NOT_EXECUTED)\\s*:\\s*(.{1,300})$/im);
  return marker?.[1]?.trim() ?? null;
}

function safeDiagnostic(value) {
  return String(value ?? 'unknown')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:xapp|xoxb)-[A-Za-z0-9-]+/g, '[SLACK_TOKEN_REDACTED]')
    .replace(/(api[_-]?key|secret|token)(\s*[=:]\s*)[^\s,;]+/gi, '$1$2[REDACTED]')
    .slice(0, 400);
}

async function request(route, secret, body = {}) {
  const response = await fetch(`${endpoint}${route}`, {
    method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000),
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
  const claimed = await call('/jobs/claim-next', secret);
  if (!claimed.job) return false;
  const job = claimed.job;
  const task = String(job.payload?.task ?? job.payload?.text ?? job.decision?.task ?? '');
  let ok = false; let blocked = false; let output = ''; let provider = null; let error = '';
  try {
    const modeAliases = { code: 'router', research: 'parallel-research', review: 'builder-reviewer' };
    const requestedMode = job.decision?.mode ?? 'router';
    const mode = modeAliases[requestedMode] ?? requestedMode;
    const run = options.routeTask ?? (async text => {
      const spawnProcess = options.spawn ?? spawn;
      const child = spawnProcess(process.execPath, [fileURLToPath(new URL('./bridge-router.mjs', import.meta.url)), '--mode', mode, '--task', text], {
        cwd: options.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEMP: root, TMP: root },
      });
      let stdout = ''; let stderr = ''; let timedOut = false;
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      const code = await new Promise((resolve, reject) => {
        const timeoutMs = options.timeoutMs ?? TASK_TIMEOUT_MS;
        const timer = setTimeout(() => {
          timedOut = true;
          (options.terminateProcessTree ?? terminateProcessTree)(child);
        }, timeoutMs);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('close', code => {
          clearTimeout(timer);
          if (timedOut) reject(new Error(`router timed out after ${timeoutMs}ms`));
          else resolve(code);
        });
      });
      if (code !== 0) throw new Error(stderr.slice(-500) || `router exit ${code}`);
      const parsed = JSON.parse(stdout.trim().split(/\\r?\\n/).at(-1));
      return parsed;
    });
    const routed = await run(task);
    if (routed && typeof routed === 'object') {
      output = String(routed.output ?? '');
      provider = typeof routed.provider === 'string' ? routed.provider : null;
    } else {
      output = String(routed ?? '');
    }
    if (!output.trim()) throw new Error('Router returned empty output');
    const blockReason = providerBlockReason(output);
    await makeDir(options.outputDir ?? outputDir, { recursive: true });
    const safeName = job.idempotency_key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
    await saveFile(path.join(options.outputDir ?? outputDir, `${safeName}.md`), `# Bridge task result\n\nTask: ${task}\n\n${output}\n`, 'utf8');
    if (blockReason) { blocked = true; error = blockReason; }
    else ok = true;
  } catch (cause) {
    error = String(cause?.message ?? cause).slice(0, 500);
    const blockReason = providerBlockReason(error);
    if (blockReason) {
      blocked = true;
      error = blockReason;
      output = `BLOCKED: ${blockReason}`;
      try {
        await makeDir(options.outputDir ?? outputDir, { recursive: true });
        const safeName = job.idempotency_key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
        await saveFile(path.join(options.outputDir ?? outputDir, `${safeName}.md`), `# Bridge task result\n\nTask: ${task}\n\n${output}\n`, 'utf8');
      } catch {}
    }
  }
  await call('/jobs/complete', secret, { idempotency_key: job.idempotency_key, claim_token: job.claim_token ?? null, ok, blocked, output: ok || blocked ? output : '', provider: ok || blocked ? provider : null, error, task });
  await log(`job=${job.idempotency_key} result=${blocked ? 'blocked' : ok ? 'succeeded' : 'failed'} attempts=${job.attempts}${ok ? '' : ` diagnostic=${safeDiagnostic(error)}`}`);
  return true;
}

async function main() {
  await mkdirDefault(root, { recursive: true }); await mkdirDefault(outputDir, { recursive: true });
  if (process.platform === 'win32') {
    const inherited = (process.env.PATH ?? '').split(path.delimiter);
    const additions = [
      'E:\\Downloads\\Goose\\resources\\bin',
      'E:\\AI-Workspace\\npm-global',
      path.join(process.env.USERPROFILE ?? '', '.local', 'bin'),
      path.join(process.env.APPDATA ?? '', 'npm'),
    ];
    process.env.PATH = [...additions.filter(dir => dir && !inherited.some(existing => existing.toLowerCase() === dir.toLowerCase())), ...inherited].join(path.delimiter);
  }
  const secret = (await readFile(secretPath, 'utf8')).trim();
  if (!secret) throw new Error('Bridge secret file is empty');
  await log('daemon started');
  const concurrency = Math.max(1, Math.min(4, Number.parseInt(process.env.BRIDGE_DAEMON_CONCURRENCY ?? '2', 10) || 2));
  for (;;) {
    try {
      const results = await Promise.allSettled(Array.from({ length: concurrency }, () => processOne(secret)));
      if (!results.some(result => result.status === 'fulfilled' && result.value === true)) await sleep(15000);
      for (const result of results) if (result.status === 'rejected') await log(`poll error: ${String(result.reason?.message ?? result.reason).replace(/Bearer\\s+\\S+/gi, 'Bearer [REDACTED]')}`);
    } catch (error) { await log(`poll error: ${String(error?.message ?? error).replace(/Bearer\\s+\\S+/gi, 'Bearer [REDACTED]')}`); await sleep(15000); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async error => {
    await log(`fatal: ${safeDiagnostic(error?.message ?? error)}`);
    process.exitCode = 1;
  });
}
