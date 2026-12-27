#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Secret NAMES only — zero values ever live in this file or in hook output.
// Covers all 8 scoped bridge tokens from src/scoped-tokens.mjs, FREELLMAPI_UNIFIED_KEY,
// and the legacy secret-and-safety-gate keys (A2A_JWS_PRIVATE_JWK, CF_OAUTH_OWNER_PIN).
export const BLOCKED_SECRET_NAMES = Object.freeze([
  'A2A_JWS_PRIVATE_JWK',
  'CF_OAUTH_OWNER_PIN',
  'BRIDGE_DAEMON_TOKEN',
  'BRIDGE_INTERNAL_DO_TOKEN',
  'BRIDGE_INTERNAL_MCP_TOKEN',
  'BRIDGE_JOB_CALLBACK_TOKEN',
  'CLOUD_CALLBACK_SECRET',
  'BRIDGE_MESH_RELAY_TOKEN',
  'OPENCLAW_API_TOKEN',
  'BRIDGE_MASTER_TOKEN',
  'FREELLMAPI_UNIFIED_KEY',
]);

export const HARNESS_SETS = Object.freeze({
  'agent-live-sync': new Set([
    'antigravity',
    'codex',
    'dsh',
    'powershell',
    'goose',
    'claude-code',
    'muse',
    'copilot',
    'github-copilot',
    'opencode',
    'openbot',
    'gemini',
    'cli',
    'ci',
  ]),
  'drift-guardian': new Set([
    'codex',
    'antigravity',
    'goose',
    'dsh',
    'claude-code',
    'muse',
    'powershell',
    'git',
    'ci',
    'cli',
  ]),
});

const TARGET_SCRIPTS = Object.freeze({
  'agent-live-sync': 'scripts/agent-live-sync.mjs',
  'drift-guardian': 'scripts/drift-guardian.mjs',
});

const ESCAPED_SECRET_NAMES = BLOCKED_SECRET_NAMES.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
const SECRET_ASSIGNMENT_RE = new RegExp(
  `(?:^|[\\s;|&'"\`(:])(?:\\$env:)?(${ESCAPED_SECRET_NAMES})\\s*=\\s*(?:['"][^'"]+['"]|[^\\s'"\`)}]+)`,
  'i',
);

const STRICT_HARNESS_TARGETS = new Set(['agent-live-sync']);

export function resolveHarness(target, { explicit = '', env = process.env } = {}) {
  const allowed = HARNESS_SETS[target];
  const candidates = [explicit, env?.BRIDGE_HARNESS];
  for (const raw of candidates) {
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!normalized) continue;
    if (!allowed || allowed.has(normalized)) return normalized;
  }
  // Never collapse cursor-bearing sync hooks onto a shared ambiguous "cli" identity.
  if (STRICT_HARNESS_TARGETS.has(target)) return null;
  return 'cli';
}

function extractCommandText(rawInput) {
  const raw = typeof rawInput === 'string' ? rawInput : '';
  if (!raw.trim()) return '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      const parts = [
        parsed.command,
        parsed.tool_input?.command,
        parsed.tool_input?.cmd,
        parsed.tool_input?.script,
      ].filter(part => typeof part === 'string' && part.length > 0);
      if (parts.length > 0) return parts.join('\n');
      if (parsed.tool_input !== undefined) return JSON.stringify(parsed.tool_input);
    }
  } catch {
    // Raw command fallback when stdin is not JSON.
  }
  return raw;
}

export function checkSecretAssignment(rawInput) {
  const text = extractCommandText(rawInput);
  const match = SECRET_ASSIGNMENT_RE.exec(text);
  if (!match) return { decision: 'allow' };
  const secretName = match[1].toUpperCase();
  return {
    decision: 'deny',
    reason: `Blocked inline secret assignment (${secretName})`,
  };
}

function parseArgs(argv) {
  const target = argv[0] && !argv[0].startsWith('--') ? argv[0] : '';
  const rest = target ? argv.slice(1) : argv.slice();
  let explicitHarness = '';
  const forwarded = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith('--harness=')) {
      explicitHarness = arg.slice('--harness='.length);
      continue;
    }
    if (arg === '--harness') {
      explicitHarness = rest[i + 1] ?? '';
      i += 1;
      continue;
    }
    forwarded.push(arg);
  }
  return { target, explicitHarness, forwarded };
}

function readStdinBounded(timeoutMs = 250, maxBytes = 1_048_576) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', chunk => {
      if (size < maxBytes) {
        const part = Buffer.from(chunk).subarray(0, maxBytes - size);
        chunks.push(part);
        size += part.length;
      }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function main() {
  const { target, explicitHarness, forwarded } = parseArgs(process.argv.slice(2));
  if (target === 'secret-guard') {
    const stdin = await readStdinBounded(2000);
    process.stdout.write(`${JSON.stringify(checkSecretAssignment(stdin))}\n`);
    process.exitCode = 0;
    return;
  }

  if (target === 'stop-check') {
    const scriptPath = path.join(ROOT, 'scripts/drift-guardian.mjs');
    const result = spawnSync(
      process.execPath,
      [scriptPath, '--mode=brief'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      },
    );
    const out = result.status === 0
      ? { decision: 'allow' }
      : { decision: 'continue', reason: 'drift-guardian brief failed' };
    process.stdout.write(`${JSON.stringify(out)}\n`);
    process.exitCode = 0;
    return;
  }

  const relScript = TARGET_SCRIPTS[target];
  if (!relScript) {
    process.stderr.write(`[run-hook] Unknown hook target: ${target || '(missing)'}\n`);
    process.exitCode = 1;
    return;
  }

  const harness = resolveHarness(target, { explicit: explicitHarness, env: process.env });
  if (!harness) {
    process.stderr.write(`[run-hook] Explicit harness identity is required for ${target} (--harness or BRIDGE_HARNESS)\n`);
    process.exitCode = 1;
    return;
  }
  const stdin = await readStdinBounded(250);
  const scriptPath = path.join(ROOT, relScript);
  const result = spawnSync(
    process.execPath,
    [scriptPath, `--harness=${harness}`, ...forwarded],
    {
      input: stdin,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, BRIDGE_HARNESS: harness },
    },
  );
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
