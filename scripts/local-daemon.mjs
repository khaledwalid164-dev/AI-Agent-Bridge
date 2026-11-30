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

async function log(message) {
  await mkdirDefault(root, { recursive: true });
  await appendFile(logPath, `${new Date().toISOString()} ${message}\n`, 'utf8');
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
  let ok = false; let output = ''; let provider = null; let error = '';
  try {
    const modeAliases = { code: 'router', research: 'parallel-research', review: 'builder-reviewer' };
    const requestedMode = job.decision?.mode ?? 'router';
    const mode = modeAliases[requestedMode] ?? requestedMode;
    const run = options.routeTask ?? (async text => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./bridge-router.mjs', import.meta.url)), '--mode', mode, '--task', text], {
        cwd: options.cwd ?? process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TEMP: root, TMP: root },
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
      const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
      if (code !== 0) throw new Error(stderr.slice(-500) || `router exit ${code}`);
      const parsed = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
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
    await makeDir(options.outputDir ?? outputDir, { recursive: true });
    const safeName = job.idempotency_key.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);
    await saveFile(path.join(options.outputDir ?? outputDir, `${safeName}.md`), `# Bridge task result\n\nTask: ${task}\n\n${output}\n`, 'utf8');
    ok = true;
  } catch (cause) { error = String(cause?.message ?? cause).slice(0, 500); }
  await call('/jobs/complete', secret, { idempotency_key: job.idempotency_key, ok, output: ok ? output : '', provider: ok ? provider : null, error, task });
  await log(`job=${job.idempotency_key} result=${ok ? 'succeeded' : 'failed'} attempts=${job.attempts}${ok ? '' : ` diagnostic=${safeDiagnostic(error)}`}`);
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
  for (;;) {
    try { if (!await processOne(secret)) await sleep(15000); }
    catch (error) { await log(`poll error: ${String(error?.message ?? error).replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')}`); await sleep(15000); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(async error => { await log(`fatal: ${String(error?.message ?? error)}`); process.exitCode = 1; });
}
