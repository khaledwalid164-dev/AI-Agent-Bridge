#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MODES = new Set(['session-start', 'pre-tool', 'stop', 'pre-commit', 'pre-push', 'ci', 'brief']);
const HARNESSES = new Set(['codex', 'antigravity', 'goose', 'dsh', 'claude-code', 'muse', 'powershell', 'git', 'ci', 'cli']);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const result = { mode: 'brief', harness: 'cli', repo: ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const match = /^--(mode|harness|repo)(?:=|$)(.*)$/.exec(item);
    if (match) {
      if (match[2]) result[match[1]] = match[2];
      else { result[match[1]] = argv[i + 1] || ''; i += 1; }
    }
  }
  return result;
}

function runGit(repo, args) {
  try {
    const stdout = execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: false,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 12_000,
      windowsHide: true,
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function safeGit(repo, args) {
  return runGit(repo, args).stdout;
}

function compilePattern(source, flags) {
  const insensitive = source.startsWith('(?i)');
  return new RegExp(insensitive ? source.slice(4) : source, insensitive && !flags.includes('i') ? `${flags}i` : flags);
}

function parseJsonc(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  let lastNonWs = '';
  const peekNextCodeChar = (startIdx) => {
    for (let j = startIdx; j < raw.length; j += 1) {
      const c = raw[j];
      const n = raw[j + 1];
      if (c === '/' && n === '/') {
        while (j < raw.length && raw[j] !== '\n') j += 1;
        continue;
      }
      if (c === '/' && n === '*') {
        j += 2;
        while (j < raw.length && !(raw[j] === '*' && raw[j + 1] === '/')) j += 1;
        j += 1;
        continue;
      }
      if (/\s/.test(c)) continue;
      return c;
    }
    return '';
  };
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') {
        inString = false;
        lastNonWs = '"';
      }
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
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
    if (ch === ',') {
      const nextToken = peekNextCodeChar(i + 1);
      if ((nextToken === '}' || nextToken === ']') && lastNonWs !== ',' && lastNonWs !== '{' && lastNonWs !== '[' && lastNonWs !== '') {
        continue;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) lastNonWs = ch;
  }
  return JSON.parse(out);
}

function readInput() {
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
    const timer = setTimeout(finish, 100);
    timer.unref?.();
    process.stdin.on('data', chunk => {
      if (size < 1_048_576) {
        const part = Buffer.from(chunk).subarray(0, 1_048_576 - size);
        chunks.push(part);
        size += part.length;
      }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume(); // Continue draining even after the bounded buffer is full.
  });
}

function walkFiles(root, relative = '', out = []) {
  let entries;
  try { entries = readdirSync(path.join(root, relative), { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const rel = path.posix.join(relative.replaceAll('\\', '/'), entry.name);
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.wrangler') continue;
    if (entry.isDirectory()) {
      out.push(...walkFiles(root, rel, []));
    } else out.push(rel);
  }
  return out;
}

function checkPaths(repo, invariant, errors) {
  const files = walkFiles(repo);
  const normalized = files.map(file => file.replaceAll('\\', '/'));
  for (const required of invariant.requiredFiles ?? []) {
    if (!normalized.includes(required)) errors.push(`Required file missing: ${required}`);
  }
  for (const forbidden of invariant.forbiddenPaths ?? []) {
    const matcher = forbidden.includes('*')
      ? new RegExp(`^${forbidden.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')
      : null;
    const found = normalized.find(file => matcher ? matcher.test(file) : file === forbidden || file.startsWith(`${forbidden}/`));
    const forbiddenDir = forbidden === '.agents/workflows' && statSync(path.join(repo, '.agents', 'workflows'), { throwIfNoEntry: false })?.isDirectory();
    if (found || forbiddenDir) errors.push(`Forbidden path present: ${found || forbidden}`);
  }
}

function checkWrangler(repo, invariant, errors) {
  let config;
  try { config = parseJsonc(readFileSync(path.join(repo, 'wrangler.jsonc'), 'utf8')); }
  catch { errors.push('wrangler.jsonc is missing or invalid JSONC'); return; }
  const spec = invariant.wrangler ?? {};
  if (config.observability?.logs?.invocation_logs !== spec['logs.invocation_logs']) errors.push('wrangler.jsonc observability.logs.invocation_logs must be false');
  if (config.observability?.traces?.enabled !== spec['traces.enabled']) errors.push('wrangler.jsonc observability.traces.enabled must be false');
  if (config.observability?.traces?.persist !== spec['traces.persist']) errors.push('wrangler.jsonc observability.traces.persist must be false');
  if (spec.forbidKvNamespaces && Object.hasOwn(config, 'kv_namespaces')) errors.push('wrangler.jsonc must not declare kv_namespaces');
  const bindings = config.durable_objects?.bindings ?? [];
  if (!bindings.some(binding => binding.class_name === spec.durableObjectClass)) errors.push(`wrangler.jsonc must bind Durable Object ${spec.durableObjectClass}`);
}

function checkAgents(repo, errors) {
  const agentsPath = path.join(repo, 'AGENTS.md');
  try {
    const data = readFileSync(agentsPath);
    const content = data.toString('utf8');
    if (data.byteLength >= 8192) errors.push('AGENTS.md must be smaller than 8 KB');
    for (const pointer of ['.agents/PROJECT_MEMORY.md', '.agents/target-invariants.json', 'node scripts/drift-guardian.mjs --mode=stop']) {
      if (!content.includes(pointer)) errors.push(`AGENTS.md missing required pointer: ${pointer}`);
    }
  } catch { errors.push('AGENTS.md is missing or unreadable'); }
}

function checkWindowsEnv(invariant, env, errors) {
  if (process.platform !== 'win32') return;
  const prefix = (invariant.windowsWorkspacePrefix ?? 'E:\\AI-Workspace\\').replace(/\//g, '\\').toLowerCase();
  const rootDir = prefix.replace(/\\+$/, '');
  for (const name of invariant.windowsWorkspaceEnv ?? []) {
    const value = env[name];
    if (!value) continue;
    const resolved = path.win32.resolve(value).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    if (resolved !== rootDir && !resolved.startsWith(`${rootDir}\\`)) {
      errors.push(`${name} must point under E:\\AI-Workspace`);
    }
  }
}

function changedText(repo, mode, env, errors) {
  const strictGitMode = mode === 'pre-commit' || mode === 'pre-push' || mode === 'ci';
  const chunks = [];
  if (mode === 'pre-commit') {
    const res = runGit(repo, ['diff', '--cached', '--no-ext-diff', '--unified=0', '--']);
    if (!res.ok) errors.push('Git diff failed in pre-commit mode');
    else chunks.push(res.stdout);
  } else if (mode === 'pre-push' || mode === 'ci') {
    const wt = runGit(repo, ['rev-parse', '--is-inside-work-tree']);
    if (!wt.ok || wt.stdout.trim() !== 'true') {
      errors.push(`Git worktree unavailable in ${mode} mode`);
      return '';
    }
    const before = env.GITHUB_EVENT_BEFORE && !/^0+$/.test(env.GITHUB_EVENT_BEFORE) ? env.GITHUB_EVENT_BEFORE : '';
    const base = env.GITHUB_BASE_REF ? `origin/${env.GITHUB_BASE_REF}` : (env.GITHUB_BASE_SHA || before || 'origin/main');
    const hasBase = runGit(repo, ['rev-parse', '--verify', `${base}^{commit}`]).ok;
    if (hasBase) {
      const res = runGit(repo, ['diff', '--no-ext-diff', '--unified=0', `${base}...HEAD`, '--']);
      if (!res.ok) errors.push(`Git diff failed for ${base}...HEAD in ${mode} mode`);
      else chunks.push(res.stdout);
    } else if (runGit(repo, ['rev-parse', '--verify', 'HEAD~1^{commit}']).ok) {
      const res = runGit(repo, ['diff', '--no-ext-diff', '--unified=0', 'HEAD~1', 'HEAD', '--']);
      if (!res.ok) errors.push(`Git diff failed for HEAD~1..HEAD in ${mode} mode`);
      else chunks.push(res.stdout);
    } else {
      const isShallow = runGit(repo, ['rev-parse', '--is-shallow-repository']);
      if (isShallow.ok && isShallow.stdout.trim() === 'true') {
        const wtDiff = runGit(repo, ['diff', '--no-ext-diff', '--unified=0', 'HEAD', '--']);
        const idxDiff = runGit(repo, ['diff', '--cached', '--no-ext-diff', '--unified=0', '--']);
        if (!wtDiff.ok || !idxDiff.ok) errors.push(`Git diff failed in shallow ${mode} mode`);
        else { chunks.push(wtDiff.stdout); chunks.push(idxDiff.stdout); }
      } else {
        const res = runGit(repo, ['show', '--format=', '--no-ext-diff', '--unified=0', 'HEAD', '--']);
        if (!res.ok) errors.push(`Git show HEAD failed in ${mode} mode`);
        else chunks.push(res.stdout);
      }
    }
  } else {
    chunks.push(safeGit(repo, ['diff', '--no-ext-diff', '--unified=0', 'HEAD', '--']));
    chunks.push(safeGit(repo, ['diff', '--cached', '--no-ext-diff', '--unified=0', '--']));
  }
  if (strictGitMode && !runGit(repo, ['rev-parse', '--verify', 'HEAD^{commit}']).ok) {
    errors.push(`Git HEAD verification failed in ${mode} mode`);
  }
  const raw = chunks.filter(Boolean).join('\n');
  return raw.split(/\r?\n/).filter(l => l.startsWith('+') && !l.startsWith('+++ ')).join('\n')
    .replace(/(?:^|\s)(?:2>&1|\*>)(?=\s|$)/g, ' ');
}

function checkDiff(repo, mode, invariant, env, errors) {
  let diff = changedText(repo, mode, env, errors);
  // Include untracked text files in stop/brief scans without modifying them.
  if (mode === 'stop' || mode === 'brief' || mode === 'pre-tool') {
    const untracked = safeGit(repo, ['ls-files', '--others', '--exclude-standard']);
    for (const rel of untracked.split(/\r?\n/).filter(Boolean)) {
      if (rel.endsWith('.dpapi')) continue;
      const abs = path.join(repo, rel);
      try {
        const st = statSync(abs, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.size > 1_048_576) continue;
        const buf = readFileSync(abs);
        if (buf.includes(0)) continue;
        diff += `\n${buf.toString('utf8')}`;
      } catch { /* binary or unreadable file */ }
    }
  }
  for (const source of invariant.forbiddenDiffRegexes ?? []) {
    let expression;
    try { expression = compilePattern(source, 'g'); } catch { errors.push('Invalid forbidden diff expression in target invariants'); continue; }
    if (expression.test(diff)) errors.push(`Forbidden diff pattern detected (${source})`);
  }
}

function preToolCheck(input, invariant, errors) {
  let command = input;
  try {
    const parsed = JSON.parse(input || '{}');
    command = [parsed.command, parsed.tool_input?.command, parsed.tool_input?.cmd, JSON.stringify(parsed.tool_input ?? '')].filter(Boolean).join('\n');
  } catch { /* raw command fallback */ }
  for (const source of invariant.riskyCommandRegexes ?? []) {
    try { if (compilePattern(source, 'i').test(command)) errors.push('Risky command blocked by target invariants'); }
    catch { errors.push('Invalid risky-command expression in target invariants'); }
  }
}

async function checkLive(invariant, fetchImpl, errors) {
  for (const endpoint of invariant.liveEndpoints ?? []) {
    try {
      const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(6000) });
      if (!response.ok) errors.push(`Live endpoint failed (${response.status}): ${new URL(endpoint).pathname}`);
      await response.body?.cancel();
    } catch { errors.push(`Live endpoint unreachable: ${new URL(endpoint).pathname}`); }
  }
}

function checkSecurityCodeInvariants(repo, mode, errors, { strictSecurityFiles = false } = {}) {
  const checks = [
    ['src/false-success-trigger.mjs', /CREATE TRIGGER\s+(?:IF NOT EXISTS\s+)?trg_no_false_success_update/i, 'Missing trg_no_false_success_update false-success trigger'],
    ['scripts/bridge-router-core.mjs', /['"]--sandbox['"],\s*['"]read-only['"]/, 'Missing --sandbox read-only guard in scripts/bridge-router-core.mjs'],
    ['local/bridge-router.mjs', /read-only|sandbox/i, 'Missing read-only sandbox guard in local/bridge-router.mjs'],
    ['src/mcp.mjs', /\bhasRequiredScope\b/, 'Missing per-tool hasRequiredScope check in src/mcp.mjs'],
    ['src/security.mjs', /(?=[\s\S]*\bassertPublicUrl\b)(?=[\s\S]*0xfe00)/, 'Missing assertPublicUrl or IPv6 ULA 0xfe00 guard in src/security.mjs'],
  ];
  const strictMode = strictSecurityFiles
    || ((mode === 'ci' || mode === 'pre-push' || mode === 'pre-commit')
      && (statSync(path.join(repo, 'src'), { throwIfNoEntry: false })?.isDirectory()
        || statSync(path.join(repo, 'package.json'), { throwIfNoEntry: false })?.isFile()));
  for (const [rel, pattern, message] of checks) {
    const abs = path.join(repo, rel);
    if (!statSync(abs, { throwIfNoEntry: false })?.isFile()) {
      if (strictMode) errors.push(`Required security invariant file missing: ${rel}`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    if (!pattern.test(text)) errors.push(message);
  }
  const providersDir = path.join(repo, 'local', 'providers');
  if (statSync(providersDir, { throwIfNoEntry: false })?.isDirectory()) {
    for (const rel of walkFiles(repo, 'local/providers')) {
      if (!/\.(?:mjs|cjs|js)$/.test(rel)) continue;
      const text = readFileSync(path.join(repo, rel), 'utf8');
      if (/\b(?:exec|spawn|execFile)\s*\(/.test(text) && !/read-only|sandbox/i.test(text)) errors.push(`Provider may lack read-only guard: ${rel}`);
    }
  }
}

function extractTomlWorkspaceVersion(raw) {
  let inSection = false;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) {
      inSection = /^\[workspace\.package\]\s*(?:#.*)?$/.test(trimmed);
      continue;
    }
    if (inSection) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(trimmed);
      if (m) return m[1];
    }
  }
  return '';
}

function checkVersionParity(repo, errors) {
  const found = [];
  const pkgPath = path.join(repo, 'package.json');
  if (statSync(pkgPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (typeof pkg.version === 'string' && pkg.version.trim()) found.push(['package.json', pkg.version.trim()]);
      else errors.push('Version parity: package.json missing version string');
    } catch { errors.push('Version parity: package.json unreadable or invalid JSON'); }
  }
  const cargoPath = path.join(repo, 'Cargo.toml');
  if (statSync(cargoPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const cargoVer = extractTomlWorkspaceVersion(readFileSync(cargoPath, 'utf8'));
      if (cargoVer) found.push(['Cargo.toml', cargoVer]);
      else errors.push('Version parity: Cargo.toml [workspace.package] missing version');
    } catch { errors.push('Version parity: Cargo.toml unreadable'); }
  }
  const briefPath = path.join(repo, 'src', 'project-brief.mjs');
  if (statSync(briefPath, { throwIfNoEntry: false })?.isFile()) {
    try {
      const m = /export\s+const\s+BRIDGE_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(briefPath, 'utf8'));
      if (m?.[1]) found.push(['src/project-brief.mjs', m[1].trim()]);
      else errors.push('Version parity: src/project-brief.mjs missing BRIDGE_VERSION');
    } catch { errors.push('Version parity: src/project-brief.mjs unreadable'); }
  }
  if (found.length < 2) return;
  const [baseName, baseVer] = found[0];
  for (const [name, ver] of found.slice(1)) {
    if (ver !== baseVer) errors.push(`Version parity mismatch: ${name} (${ver}) !== ${baseName} (${baseVer})`);
  }
}

export async function evaluate({ repo = ROOT, mode = 'brief', harness = 'cli', input = '', env = process.env, fetchImpl = fetch, strictSecurityFiles = false } = {}) {
  const errors = [];
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (!Number.isInteger(nodeMajor) || nodeMajor < 20) errors.push('Drift Guardian requires Node.js 20 or newer');
  if (!MODES.has(mode)) errors.push(`Unknown mode: ${mode}`);
  if (!HARNESSES.has(harness)) errors.push(`Unknown harness: ${harness}`);
  let invariant;
  try { invariant = JSON.parse(readFileSync(path.join(repo, '.agents', 'target-invariants.json'), 'utf8')); }
  catch { return { errors: ['Unable to load .agents/target-invariants.json'], pass: false }; }

  if (mode === 'pre-tool') {
    checkAgents(repo, errors);
    checkWrangler(repo, invariant, errors);
    checkWindowsEnv(invariant, env, errors);
    preToolCheck(input, invariant, errors);
    return { errors, pass: errors.length === 0 };
  }

  checkPaths(repo, invariant, errors);
  checkAgents(repo, errors);
  checkWrangler(repo, invariant, errors);
  checkWindowsEnv(invariant, env, errors);
  checkSecurityCodeInvariants(repo, mode, errors, { strictSecurityFiles });
  checkVersionParity(repo, errors);
  checkDiff(repo, mode, invariant, env, errors);
  if (mode === 'pre-push' || mode === 'ci') await checkLive(invariant, fetchImpl, errors);
  return { errors, pass: errors.length === 0 };
}

function emit({ result, mode, harness }) {
  if (harness === 'antigravity' && mode === 'pre-tool') {
    const payload = result.pass ? { allow_tool: true } : { allow_tool: false, deny_reason: `[DRIFT-GUARDIAN BLOCKED] ${result.errors.join('; ')}` };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return 0;
  }
  if (!result.pass) {
    const headline = '[DRIFT-GUARDIAN REMINDER / BLOCKED]';
    process.stderr.write(`${headline}\n${result.errors.map(error => `- ${error}`).join('\n')}\n`);
    if (harness === 'codex' || harness === 'goose') return 2;
    if (harness === 'git' || harness === 'ci') return 1;
    return 1;
  }
  if (mode === 'brief') process.stdout.write('[DRIFT-GUARDIAN] PASS — memory, policy, Worker guardrails, paths, environment, and diff checks are aligned.\n');
  return 0;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const input = await readInput();
  const result = await evaluate({ ...args, input });
  process.exitCode = emit({ result, mode: args.mode, harness: args.harness });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
