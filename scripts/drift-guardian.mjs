#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function parseCliArgs(argv) {
  let mode = 'brief';
  let harness = 'cli';
  let rootDir = process.cwd();
  let offline = process.env.DRIFT_GUARDIAN_OFFLINE === '1';
  let command = null;

  for (const arg of argv) {
    if (arg.startsWith('--mode=')) mode = arg.slice('--mode='.length);
    else if (arg.startsWith('--harness=')) harness = arg.slice('--harness='.length);
    else if (arg.startsWith('--root=')) rootDir = path.resolve(arg.slice('--root='.length));
    else if (arg.startsWith('--command=')) command = arg.slice('--command='.length);
    else if (arg === '--offline') offline = true;
  }
  return { mode, harness, rootDir, offline, command };
}

export async function drainStdinSafely(stdin = process.stdin, { maxBytes = 65536, timeoutMs = 250 } = {}) {
  if (!stdin || stdin.isTTY) return '';
  return await new Promise(resolve => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onEnd);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      total += buf.byteLength;
      if (total <= maxBytes) chunks.push(buf);
      else finish();
    };
    const onEnd = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('error', onEnd);
    if (typeof stdin.resume === 'function') stdin.resume();
  });
}

export function loadInvariants(rootDir) {
  const filePath = path.join(rootDir, '.agents', 'target-invariants.json');
  if (!existsSync(filePath)) {
    throw new Error(`Missing invariants file: ${filePath}`);
  }
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

export function validateRequiredFiles(rootDir, invariants) {
  const violations = [];
  for (const rel of invariants.requiredFiles ?? []) {
    const abs = path.join(rootDir, rel);
    if (!existsSync(abs)) {
      violations.push({ code: 'MISSING_REQUIRED_FILE', message: `Required file missing: ${rel}` });
    }
  }

  const memPath = path.join(rootDir, '.agents', 'PROJECT_MEMORY.md');
  if (existsSync(memPath)) {
    const lines = readFileSync(memPath, 'utf8').split(/\r?\n/).length;
    const maxLines = invariants.projectMemoryMaxLines ?? 150;
    if (lines > maxLines) {
      violations.push({ code: 'PROJECT_MEMORY_TOO_LONG', message: `.agents/PROJECT_MEMORY.md has ${lines} lines (max ${maxLines})` });
    }
  }

  const agentsPath = path.join(rootDir, 'AGENTS.md');
  if (existsSync(agentsPath)) {
    const size = statSync(agentsPath).size;
    const maxBytes = invariants.agentsMd?.maxBytes ?? 8192;
    if (size > maxBytes) {
      violations.push({ code: 'AGENTS_MD_TOO_LARGE', message: `AGENTS.md is ${size} bytes (max ${maxBytes})` });
    }
    const content = readFileSync(agentsPath, 'utf8');
    for (const req of invariants.agentsMd?.requiredSubstrings ?? []) {
      if (!content.includes(req)) {
        violations.push({ code: 'AGENTS_MD_MISSING_POINTER', message: `AGENTS.md must reference "${req}"` });
      }
    }
  }
  return violations;
}

export function validateWranglerConfig(rootDir, invariants) {
  const violations = [];
  const wranglerPath = path.join(rootDir, 'wrangler.jsonc');
  if (!existsSync(wranglerPath)) return violations;
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(wranglerPath, 'utf8'));
  } catch (err) {
    violations.push({ code: 'WRANGLER_INVALID_JSON', message: `wrangler.jsonc parse failed: ${err.message}` });
    return violations;
  }

  const obs = cfg.observability ?? {};
  const wantedObs = invariants.wrangler?.observability ?? {};
  if (wantedObs.logsInvocationLogs === false && obs.logs?.invocation_logs !== false) {
    violations.push({ code: 'WRANGLER_INVOCATION_LOGS_DRIFT', message: 'wrangler.jsonc observability.logs.invocation_logs must be false ($0 guardrail)' });
  }
  if (wantedObs.tracesEnabled === false && obs.traces?.enabled !== false) {
    violations.push({ code: 'WRANGLER_TRACES_ENABLED_DRIFT', message: 'wrangler.jsonc observability.traces.enabled must be false ($0 guardrail)' });
  }
  if (wantedObs.tracesPersist === false && obs.traces?.persist !== false) {
    violations.push({ code: 'WRANGLER_TRACES_PERSIST_DRIFT', message: 'wrangler.jsonc observability.traces.persist must be false ($0 guardrail)' });
  }
  for (const key of invariants.wrangler?.forbiddenTopLevelKeys ?? []) {
    if (Object.hasOwn(cfg, key)) {
      violations.push({ code: 'WRANGLER_FORBIDDEN_BINDING', message: `wrangler.jsonc forbids "${key}" under $0 budget` });
    }
  }
  const doNames = new Set((cfg.durable_objects?.bindings ?? []).map(b => b.class_name));
  for (const reqDo of invariants.wrangler?.requiredDurableObjects ?? []) {
    if (!doNames.has(reqDo)) {
      violations.push({ code: 'WRANGLER_MISSING_DO', message: `wrangler.jsonc missing required Durable Object "${reqDo}"` });
    }
  }
  return violations;
}

export function validateForbiddenPaths(paths, invariants) {
  const violations = [];
  const allowed = new Set((invariants.allowedEnvFiles ?? []).map(p => p.toLowerCase()));
  const forbiddenExact = invariants.forbiddenPaths ?? [];
  const forbiddenExts = invariants.forbiddenPathExtensions ?? [];

  for (const raw of paths) {
    const normalized = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^"|"$/g, '');
    if (!normalized) continue;
    const base = path.posix.basename(normalized).toLowerCase();
    if (allowed.has(base) || allowed.has(normalized.toLowerCase())) continue;

    for (const rule of forbiddenExact) {
      if (rule.startsWith('*.')) {
        if (normalized.toLowerCase().endsWith(rule.slice(1).toLowerCase())) {
          violations.push({ code: 'FORBIDDEN_PATH', message: `Forbidden secret/state path detected: ${normalized}` });
        }
      } else if (
        normalized === rule ||
        normalized.startsWith(`${rule}/`) ||
        normalized.endsWith(`/${rule}`) ||
        normalized.includes(`/${rule}/`)
      ) {
        violations.push({ code: 'FORBIDDEN_PATH', message: `Forbidden path detected: ${normalized}` });
      }
    }
    for (const ext of forbiddenExts) {
      if (base.endsWith(ext.toLowerCase()) && !allowed.has(base)) {
        violations.push({ code: 'FORBIDDEN_ENV_FILE', message: `Forbidden .env file detected in git tree: ${normalized}` });
      }
    }
  }
  return violations;
}

export function scanDiffText(diffText, invariants) {
  const violations = [];
  if (!diffText) return violations;
  const rules = (invariants.forbiddenDiffPatterns ?? []).map(r => ({
    name: r.name,
    regex: new RegExp(r.pattern, 'i'),
  }));

  const isUnified = /^diff --git /m.test(diffText) || /^\+\+\+ /m.test(diffText);
  let currentFile = '';
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim().replace(/\\/g, '/');
      continue;
    }
    if (line.startsWith('diff --git ')) {
      const m = line.match(/ b\/(.+)$/);
      if (m) currentFile = m[1].trim().replace(/\\/g, '/');
      continue;
    }
    if (isUnified) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
    }
    const content = isUnified ? line.slice(1) : line;
    const isInvariantSpec = currentFile === '.agents/target-invariants.json';
    for (const rule of rules) {
      if (isInvariantSpec && (rule.name === 'paid_openrouter_drift' || rule.name === 'c_drive_workspace_leak' || rule.name === 'deprecated_workflows_path')) {
        continue;
      }
      if (rule.regex.test(content)) {
        violations.push({
          code: 'FORBIDDEN_DIFF_PATTERN',
          message: `Blocked "${rule.name}" in ${currentFile || 'diff'}: ${content.trim().slice(0, 120)}`,
        });
      }
    }
  }
  return violations;
}

export function extractCommandFromInput(rawStdin, explicitCommand = null) {
  if (explicitCommand) return explicitCommand;
  const trimmed = String(rawStdin ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    return String(
      parsed?.tool_input?.command ??
      parsed?.tool_input?.CommandLine ??
      parsed?.input?.command ??
      parsed?.command ??
      trimmed
    );
  } catch {
    return trimmed;
  }
}

export function validatePreToolCommand(commandText, invariants) {
  const violations = [];
  const cmd = String(commandText ?? '').trim();
  if (!cmd) return violations;

  for (const rule of invariants.forbiddenCommandPatterns ?? []) {
    const rx = new RegExp(rule.pattern, 'i');
    if (rx.test(cmd)) {
      violations.push({ code: 'FORBIDDEN_COMMAND', message: `Pre-tool policy blocked (${rule.name}): ${cmd.slice(0, 140)}` });
    }
  }
  if (/(A2A_JWS_PRIVATE_JWK|CF_OAUTH_OWNER_PIN|CF_WEBHOOK_SHARED_SECRET|BRIDGE_MASTER_TOKEN)\s*=\s*[^\s]/i.test(cmd)) {
    violations.push({ code: 'INLINE_SECRET_ASSIGNMENT', message: 'Blocked inline secret assignment in shell command; use use-vault-secret.ps1.' });
  }
  return violations;
}

export function validateWindowsEnv(invariants, env = process.env, platform = process.platform) {
  const violations = [];
  if (platform !== 'win32') return violations;
  const prefix = (invariants.windowsEnv?.requiredPrefix ?? 'E:\\AI-Workspace').toLowerCase();
  for (const name of invariants.windowsEnv?.checkedVars ?? []) {
    const val = env?.[name];
    if (typeof val === 'string' && val.trim() && !val.trim().toLowerCase().startsWith(prefix)) {
      violations.push({ code: 'WINDOWS_ENV_NOT_ON_E', message: `Env var ${name}="${val}" violates ${invariants.windowsEnv?.requiredPrefix} isolation` });
    }
  }
  return violations;
}

function runGit(rootDir, args) {
  const res = spawnSync('git', args, {
    cwd: rootDir,
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return res.status === 0 ? (res.stdout ?? '') : '';
}

function collectRepoPaths(rootDir) {
  const statusOut = runGit(rootDir, ['status', '--porcelain', '-uall']);
  const trackedOut = runGit(rootDir, ['ls-files']);
  const paths = new Set();
  for (const line of statusOut.split(/\r?\n/)) {
    if (line.length > 3) paths.add(line.slice(3).trim());
  }
  for (const line of trackedOut.split(/\r?\n/)) {
    if (line.trim()) paths.add(line.trim());
  }
  return [...paths];
}

function collectGitDiff(rootDir, mode) {
  const parts = [];
  const unstaged = runGit(rootDir, ['diff', '--unified=0']);
  if (unstaged) parts.push(unstaged);
  const staged = runGit(rootDir, ['diff', '--cached', '--unified=0']);
  if (staged) parts.push(staged);
  if (mode === 'pre-push' || mode === 'ci') {
    const branchDiff = runGit(rootDir, ['diff', 'origin/main...HEAD', '--unified=0']);
    if (branchDiff) parts.push(branchDiff);
  }
  return parts.join('\n');
}

export async function probeLiveEndpoints(invariants, fetchImpl = fetch) {
  const violations = [];
  for (const url of invariants.liveEndpoints ?? []) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        violations.push({ code: 'LIVE_ENDPOINT_ERROR', message: `Live endpoint ${url} returned HTTP ${res.status}` });
        continue;
      }
      const data = await res.json().catch(() => null);
      if (url.endsWith('/health') && data?.ok !== true) {
        violations.push({ code: 'LIVE_HEALTH_INVALID', message: `Live endpoint ${url} did not return ok:true` });
      }
      if (url.endsWith('/jwks.json') && (!Array.isArray(data?.keys) || data.keys.length === 0)) {
        violations.push({ code: 'LIVE_JWKS_INVALID', message: `Live endpoint ${url} returned empty JWKS keys` });
      }
    } catch (err) {
      violations.push({ code: 'LIVE_ENDPOINT_UNREACHABLE', message: `Live endpoint ${url} failed: ${err?.message ?? err}` });
    }
  }
  return violations;
}

export async function runGuardian({
  mode = 'brief',
  harness = 'cli',
  rootDir = process.cwd(),
  offline = false,
  rawStdin = '',
  command = null,
  env = process.env,
  platform = process.platform,
  fetchImpl = fetch,
} = {}) {
  let invariants;
  try {
    invariants = loadInvariants(rootDir);
  } catch (err) {
    return {
      ok: false,
      mode,
      harness,
      violations: [{ code: 'INVARIANTS_LOAD_FAILED', message: err.message }],
    };
  }

  const violations = [];

  if (mode === 'pre-tool') {
    const cmdText = extractCommandFromInput(rawStdin, command);
    violations.push(...validatePreToolCommand(cmdText, invariants));
  } else {
    violations.push(...validateRequiredFiles(rootDir, invariants));
    violations.push(...validateWranglerConfig(rootDir, invariants));
    violations.push(...validateWindowsEnv(invariants, env, platform));
    if (existsSync(path.join(rootDir, '.git'))) {
      violations.push(...validateForbiddenPaths(collectRepoPaths(rootDir), invariants));
      if (mode !== 'session-start') {
        violations.push(...scanDiffText(collectGitDiff(rootDir, mode), invariants));
      }
    }
    if ((mode === 'pre-push' || mode === 'ci') && !offline) {
      violations.push(...await probeLiveEndpoints(invariants, fetchImpl));
    }
  }

  return {
    ok: violations.length === 0,
    mode,
    harness,
    violations,
  };
}

export function formatHarnessResult(result) {
  const { ok, mode, harness, violations } = result;
  const reminder = ok
    ? `[DRIFT-GUARDIAN OK] mode=${mode} harness=${harness} (0 violations)`
    : `[DRIFT-GUARDIAN REMINDER / BLOCKED]\n` +
      violations.map(v => `- [${v.code}] ${v.message}`).join('\n');

  if (harness === 'antigravity') {
    if (mode === 'pre-tool') {
      return {
        exitCode: 0,
        stdout: JSON.stringify(ok ? { allow_tool: true } : { allow_tool: false, deny_reason: reminder }),
        stderr: ok ? '' : `${reminder}\n`,
      };
    }
    if (mode === 'session-start') {
      return {
        exitCode: 0,
        stdout: '{}',
        stderr: ok ? '' : `${reminder}\n`,
      };
    }
    if (mode === 'stop') {
      return {
        exitCode: ok ? 0 : 1,
        stdout: JSON.stringify(ok ? { decision: 'allow' } : { decision: 'block', reason: reminder }),
        stderr: ok ? '' : `${reminder}\n`,
      };
    }
  }

  if (harness === 'codex' || harness === 'goose') {
    if (!ok) {
      return { exitCode: 2, stdout: '', stderr: `${reminder}\n` };
    }
    if (mode === 'session-start' || mode === 'pre-tool') {
      return { exitCode: 0, stdout: '{}', stderr: '' };
    }
    return { exitCode: 0, stdout: `${reminder}\n`, stderr: '' };
  }

  return {
    exitCode: ok ? 0 : 1,
    stdout: ok ? `${reminder}\n` : '',
    stderr: ok ? '' : `${reminder}\n`,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const rawStdin = parsed.mode === 'pre-tool' || parsed.mode === 'session-start' || parsed.mode === 'stop'
    ? await drainStdinSafely(process.stdin)
    : '';
  const result = await runGuardian({ ...parsed, rawStdin });
  const formatted = formatHarnessResult(result);
  if (formatted.stdout) process.stdout.write(formatted.stdout);
  if (formatted.stderr) process.stderr.write(formatted.stderr);
  process.exitCode = formatted.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(err => {
    process.stderr.write(`[DRIFT-GUARDIAN REMINDER / BLOCKED]\n- [INTERNAL_ERROR] ${err?.message ?? err}\n`);
    process.exitCode = 1;
  });
}
