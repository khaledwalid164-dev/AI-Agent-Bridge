#!/usr/bin/env node
// MIT License — Zero-dependency self-host initializer for AI-Agent-Bridge.
// Generates a clean gitignored wrangler.local.jsonc with zero personal owner IDs or secrets.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_TEMPLATE = path.join(REPO_ROOT, 'wrangler.selfhost.example.jsonc');
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const FORBIDDEN_PATTERNS = [
  /khaledwalid164/i,
  /C0CML04BXS6/i,
  /4271aa68f3c581/i,
  /[A-Za-z0-9._%+-]+@gmail\.com/i,
];

function stripJsoncComments(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseArgs(argv) {
  const opts = { name: 'my-ai-agent-bridge', out: 'wrangler.local.jsonc', nonInteractive: false, selfTest: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--self-test') opts.selfTest = true;
    else if (arg === '--non-interactive') opts.nonInteractive = true;
    else if (arg === '--name' && argv[i + 1]) { opts.name = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--name=')) opts.name = arg.slice('--name='.length);
    else if (arg === '--out' && argv[i + 1]) { opts.out = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--out=')) opts.out = arg.slice('--out='.length);
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function validateCleanConfig(content, parsed) {
  for (const re of FORBIDDEN_PATTERNS) {
    if (re.test(content)) throw new Error(`Forbidden owner identifier detected: ${re}`);
  }
  if (!parsed || typeof parsed !== 'object' || !parsed.name || !parsed.main) {
    throw new Error('Generated config missing required Worker fields (name, main)');
  }
}

export function generateSelfHostConfig({ name = 'my-ai-agent-bridge', outPath, templatePath = DEFAULT_TEMPLATE } = {}) {
  const cleanName = String(name || '').trim();
  if (!WORKER_NAME_RE.test(cleanName)) {
    throw new Error(`Invalid worker name "${cleanName}". Must match ${WORKER_NAME_RE}`);
  }
  if (!existsSync(templatePath)) throw new Error(`Template not found: ${templatePath}`);
  const raw = readFileSync(templatePath, 'utf8');
  const parsed = JSON.parse(stripJsoncComments(raw));
  parsed.name = cleanName;
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  validateCleanConfig(serialized, parsed);

  const resolvedOut = path.resolve(outPath);
  mkdirSync(path.dirname(resolvedOut), { recursive: true });
  const tmpFile = `${resolvedOut}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, serialized, 'utf8');
  try {
    renameSync(tmpFile, resolvedOut);
  } catch (err) {
    try { unlinkSync(tmpFile); } catch { /* ignore cleanup failure */ }
    throw err;
  }
  return { outPath: resolvedOut, name: cleanName, bytes: Buffer.byteLength(serialized, 'utf8') };
}

function checkRuntime() {
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 24;
  const wRes = process.platform === 'win32'
    ? spawnSync(process.env.COMSPEC || 'cmd.exe', ['/d', '/s', '/c', 'npx.cmd wrangler --version'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    : spawnSync('npx', ['wrangler', '--version'], {
      encoding: 'utf8',
      shell: false,
      timeout: 8000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  const wranglerAvailable = wRes.status === 0;
  return { nodeVersion: process.versions.node, nodeOk, wranglerAvailable };
}

function printNextSteps(outRel, name) {
  console.log(`\n[init-selfhost] Generated ${outRel} for Worker "${name}" (zero owner IDs, gitignored).`);
  console.log('\nNext 3 steps:');
  console.log(`1. Bind required secret NAMES (values prompted securely by Wrangler, never pasted in git):`);
  console.log(`   npx wrangler secret put BRIDGE_MASTER_TOKEN -c ${outRel}`);
  console.log(`   npx wrangler secret put BRIDGE_DAEMON_TOKEN -c ${outRel}`);
  console.log(`   npx wrangler secret put TELEGRAM_BOT_TOKEN -c ${outRel}   # optional Telegram channel`);
  console.log(`   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET -c ${outRel}`);
  console.log(`   npx wrangler secret put GEMINI_API_KEY -c ${outRel}       # optional $0 cloud LLM`);
  console.log(`2. Deploy to your own Cloudflare Workers account ($0 free tier):`);
  console.log(`   npx wrangler deploy -c ${outRel}`);
  console.log(`3. Connect Telegram webhook (replace placeholders locally):`);
  console.log(`   curl -X POST "https://api.telegram.org/bot<YOUR_BOT_TOKEN>/setWebhook" -d "url=https://${name}.<YOUR_SUBDOMAIN>.workers.dev/webhooks/telegram" -d "secret_token=<YOUR_WEBHOOK_SECRET>"`);
}

function runSelfTest() {
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-init-selftest-'));
  try {
    const outPath = path.join(dir, 'wrangler.local.jsonc');
    const result = generateSelfHostConfig({ name: 'demo-bridge-2026', outPath });
    const raw = readFileSync(result.outPath, 'utf8');
    const parsed = JSON.parse(raw);
    validateCleanConfig(raw, parsed);
    if (parsed.name !== 'demo-bridge-2026') throw new Error('Worker name mismatch');
    if (parsed.main !== 'src/worker.mjs') throw new Error('Unexpected main entrypoint');

    let rejectedInvalid = false;
    try {
      generateSelfHostConfig({ name: 'BAD NAME!', outPath });
    } catch {
      rejectedInvalid = true;
    }
    if (!rejectedInvalid) throw new Error('Expected invalid worker name to fail');

    console.log(JSON.stringify({
      ok: true,
      checked: 4,
      checks: ['jsonc_parse_clean', 'zero_personal_ids_or_emails', 'custom_worker_name', 'invalid_name_rejected'],
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: node scripts/init-selfhost.mjs [--non-interactive] [--name <worker-name>] [--out <path>] [--self-test]');
    return;
  }
  if (opts.selfTest) {
    runSelfTest();
    return;
  }
  const runtime = checkRuntime();
  if (!runtime.nodeOk) {
    console.warn(`[init-selfhost] Warning: Node.js ${runtime.nodeVersion} detected; Node.js >= 24 required.`);
  }
  const result = generateSelfHostConfig({ name: opts.name, outPath: opts.out });
  if (!opts.nonInteractive) {
    console.log(`[init-selfhost] Node=${runtime.nodeVersion} wrangler=${runtime.wranglerAvailable ? 'available' : 'install via npx'}`);
  }
  printNextSteps(opts.out, result.name);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`[init-selfhost] ERROR: ${err?.message ?? err}`);
    process.exit(1);
  }
}
