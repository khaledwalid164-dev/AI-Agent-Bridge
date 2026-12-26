#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { mkdir, open, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withFileMutex } from './lib/live-sync-mutex.mjs';
export { withFileMutex } from './lib/live-sync-mutex.mjs';
import { codexHookEvent, codexHookOutput } from './lib/codex-hook-output.mjs';
import { readVaultSecret } from './lib/vault-secret.mjs';
import { readBoundedJsonBody } from '../src/security.mjs'; // round14 capped remote body
import { validateCatchupPayload } from '../src/sync-catchup.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DPAPI_VAULT_PATH = 'E:\\AI-Workspace\\secrets\\master-keys.dpapi';
const DEFAULT_STATE_DIR = process.env.BRIDGE_STATE_DIR ?? 'E:\\AI-Workspace\\state';
const WORKSPACE_HEADER_RE = /^[A-Za-z0-9_-]{1,48}$/;
const MAX_CURSOR_SCOPES = 50;
const MAX_SEEN_EPOCHS = 32;
let cachedDpapiEdgeToken = null;
let cachedDpapiEdgeAttempted = false;
let cachedDpapiEdgeUrl = null;
let cachedDpapiEdgeUrlAttempted = false;
const outboxTransientStreaks = new Map();
const MODES = new Set(['session-start', 'pre-tool', 'stop', 'lock', 'unlock', 'brief']);
const HARNESSES = new Set(['antigravity', 'codex', 'dsh', 'powershell', 'goose', 'claude-code', 'muse', 'copilot', 'github-copilot', 'opencode', 'openbot', 'gemini', 'cli', 'ci']);
const TEAM_HARNESSES = new Set(['antigravity', 'codex', 'dsh', 'goose', 'claude-code', 'muse', 'copilot', 'github-copilot', 'powershell', 'opencode', 'openbot', 'gemini']);
const LOCK_TTL_MS = 30 * 60 * 1000;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const STDIN_TIMEOUT_MS = 40;
const MUTATING_GIT_OR_FS_RE = /\b(?:git\s+(?:add|commit|push|merge|rebase|checkout|switch|reset|cherry-pick|am)|npm(?:\.cmd)?\s+(?:install|ci)|wrangler\s+deploy|Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|rm\b|mv\b|cp\b)\b|(?:>|>>|2>&1|\*>)\s*\S+/i;

function parseArgs(argv) {
  const out = { mode: 'session-start', harness: 'cli', repo: '', target: '', task: '', mcp: false, writeState: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--mcp') { out.mcp = true; continue; }
    if (argv[i] === '--write-state') { out.writeState = true; continue; }
    if (argv[i] === '--quiet') { out.quiet = true; continue; }
    const m = /^--(mode|harness|repo|target|task)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    out[m[1]] = m[2] !== undefined ? m[2] : (argv[i + 1] ?? '');
    if (m[2] === undefined) i += 1;
  }
  return out;
}

function isValidWorkspaceDir(dir) {
  if (!dir) return false;
  const resolved = path.resolve(dir);
  if (existsSync(path.join(resolved, '.git'))) return true;
  const norm = resolved.toLowerCase();
  // Never treat DSH Electron profile subdirectories with only cached .agents state as a separate git workspace.
  if (norm.includes(`${path.sep}.dsh${path.sep}profiles${path.sep}`)) return false;
  return existsSync(path.join(resolved, '.agents', 'HANDOFF_LOG.md')) || existsSync(path.join(resolved, '.agents', 'PROJECT_MEMORY.md'));
}

function resolveDefaultRepo(explicitRepo) {
  if (explicitRepo) {
    const candidate = path.resolve(explicitRepo);
    if (existsSync(path.join(candidate, '.git'))) return candidate;
    const isPhantomSubdir = !path.isAbsolute(explicitRepo) && !existsSync(candidate);
    if (!isPhantomSubdir && !candidate.toLowerCase().includes(`${path.sep}.dsh${path.sep}profiles${path.sep}`)) {
      return candidate;
    }
    return DEFAULT_ROOT;
  }
  const cwd = process.cwd();
  if (isValidWorkspaceDir(cwd)) return cwd;
  return DEFAULT_ROOT;
}

function readInputNonBlocking(timeoutMs = STDIN_TIMEOUT_MS) {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise(resolve => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      process.stdin.removeAllListeners('error');
      process.stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    process.stdin.on('data', chunk => {
      if (size < 262_144) {
        const part = Buffer.from(chunk).subarray(0, 262_144 - size);
        chunks.push(part);
        size += part.length;
      }
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.resume();
  });
}

async function safeGit(repo, args) {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      shell: false,
      timeout: 3000,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return '';
  }
}

async function safeReadText(filePath, fallback = '', { maxBytes = 1_048_576, fromTail = false } = {}) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return fallback;
    if (info.size === 0) return '';
    if (info.size <= maxBytes) return await readFile(filePath, 'utf8');
    const fh = await open(filePath, 'r');
    try {
      const readSize = Math.min(info.size, maxBytes);
      const offset = fromTail ? Math.max(0, info.size - readSize) : 0;
      const buf = Buffer.allocUnsafe(readSize);
      const { bytesRead } = await fh.read(buf, 0, readSize, offset);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      if (fromTail && offset > 0) {
        const nl = text.indexOf('\n');
        return nl >= 0 ? text.slice(nl + 1) : text;
      }
      return text;
    } finally {
      await fh.close();
    }
  } catch {
    return fallback;
  }
}

async function safeReadLockFile(filePath, fallback = '[]') {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return await readFile(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return fallback;
      if (RENAME_RETRY_CODES.has(err?.code) && attempt < 4) {
        await new Promise(r => setTimeout(r, 10 * (attempt + 1)));
        continue;
      }
      return fallback;
    }
  }
  return fallback;
}

async function resolvePrimaryRepoFast(activeRepo) {
  const dotGit = path.join(activeRepo, '.git');
  try {
    const st = await stat(dotGit);
    if (st.isDirectory()) return activeRepo;
    if (st.isFile()) {
      const raw = await readFile(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(raw.trim());
      if (m) {
        const gitDir = path.resolve(activeRepo, m[1].trim());
        const commonDirRaw = await safeReadText(path.join(gitDir, 'commondir'), '');
        if (commonDirRaw.trim()) {
          return path.dirname(path.resolve(gitDir, commonDirRaw.trim()));
        }
        const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
        const idx = gitDir.toLowerCase().indexOf(marker.toLowerCase());
        if (idx > 0) return gitDir.slice(0, idx);
      }
    }
  } catch {}
  return activeRepo;
}

async function readBranchFast(activeRepo) {
  const dotGit = path.join(activeRepo, '.git');
  try {
    const st = await stat(dotGit);
    let headPath = '';
    if (st.isDirectory()) {
      headPath = path.join(dotGit, 'HEAD');
    } else if (st.isFile()) {
      const raw = await readFile(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(raw.trim());
      if (m) headPath = path.join(path.resolve(activeRepo, m[1].trim()), 'HEAD');
    }
    if (headPath) {
      const headRaw = (await readFile(headPath, 'utf8')).trim();
      const refMatch = /^ref:\s*refs\/heads\/(.+)$/i.exec(headRaw);
      return refMatch ? refMatch[1].trim() : 'detached';
    }
  } catch {}
  return 'detached';
}

export async function atomicWriteAndRename(target, content, { renameFile = rename, platform = process.platform, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    await writeFile(temp, content, 'utf8');
    for (let attempt = 0; ; attempt += 1) {
      try { await renameFile(temp, target); return; }
      catch (error) {
        if (platform !== 'win32' || !RENAME_RETRY_CODES.has(error?.code) || attempt >= 8) throw error;
        await wait(40 * (attempt + 1));
      }
    }
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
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

function parseWorktrees(raw) {
  const items = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      if (cur) items.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9).trim(), head: '', branch: '' };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim().slice(0, 7);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line === 'detached') {
      cur.branch = 'detached';
    }
  }
  if (cur) items.push(cur);
  return items;
}

function parseHandoffLines(raw, limit = 10) {
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('- ')) entries.push(trimmed.slice(2).trim());
  }
  return entries.slice(-limit);
}

function parseVaultKeyNames(raw) {
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed.keys) ? parsed.keys : [];
    return list.map(k => ({ name: String(k.name), configured: Boolean(k.configured) }));
  } catch {
    return [];
  }
}

async function listDirNames(dirPath, filterFn = () => true) {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries.filter(filterFn).map(e => e.name).sort();
  } catch {
    return [];
  }
}

function checkWranglerGuardrails(raw) {
  try {
    const cfg = parseJsonc(raw);
    const logsOff = cfg.observability?.logs?.invocation_logs === false;
    const tracesOff = cfg.observability?.traces?.enabled === false;
    const persistOff = cfg.observability?.traces?.persist === false;
    const noKv = !Object.hasOwn(cfg, 'kv_namespaces');
    const hasDo = (cfg.durable_objects?.bindings ?? []).some(b => b.class_name === 'BridgeState');
    return {
      zero_cost_ok: logsOff && tracesOff && persistOff && noKv && hasDo,
      invocation_logs: cfg.observability?.logs?.invocation_logs ?? null,
      traces_enabled: cfg.observability?.traces?.enabled ?? null,
      traces_persist: cfg.observability?.traces?.persist ?? null,
      kv_namespaces: Object.hasOwn(cfg, 'kv_namespaces'),
      durable_object_bridge: hasDo,
    };
  } catch {
    return { zero_cost_ok: false, error: 'wrangler.jsonc missing or invalid' };
  }
}

function normalizeLocks(rawJson, nowMs) {
  if (!String(rawJson ?? '').trim()) return [];
  try {
    const parsed = JSON.parse(rawJson);
    const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.locks) ? parsed.locks : []);
    return arr.filter(lock => {
      if (!lock || typeof lock !== 'object') return false;
      const exp = lock.expires_at ? Date.parse(lock.expires_at) : (Date.parse(lock.updated_at || lock.created_at || '') + LOCK_TTL_MS);
      return Number.isFinite(exp) && exp > nowMs;
    });
  } catch {
    // Fail closed when a non-empty lock file is corrupt so concurrent work cannot proceed unguarded.
    return [{ owner: 'corrupt-lock-file', target: '*', task: 'Corrupt ACTIVE_LOCKS.json', expires_at: new Date(nowMs + LOCK_TTL_MS).toISOString() }];
  }
}

function partnerOf(harness) {
  if (harness === 'antigravity') return 'codex';
  if (harness === 'codex') return 'antigravity';
  if (TEAM_HARNESSES.has(harness)) return 'antigravity';
  return null;
}

function inferLastPartnerActivity(commits, handoffs, harness) {
  const partner = partnerOf(harness);
  const currentTag = `(${String(harness || '').toLowerCase()})`;
  const matchingHandoff = partner
    ? [...handoffs].reverse().find(h => h.toLowerCase().includes(partner))
    : [...handoffs].reverse().find(h => !h.toLowerCase().includes(currentTag));
  return {
    latest_commit: commits[0] || 'none',
    latest_handoff: matchingHandoff || handoffs.at(-1) || 'none',
  };
}

function parsePendingTasks(projectMemoryRaw) {
  const pending = [];
  for (const line of projectMemoryRaw.split(/\r?\n/)) {
    if (/\|\s*(?:PARTIAL|DISABLED)\s*\|/.test(line)) {
      const cells = line.split('|').map(s => s.trim()).filter(Boolean);
      if (cells.length >= 3) pending.push(`${cells[1]} (${cells[2]})`);
    }
  }
  return pending.slice(0, 8);
}

function parseToolPayload(inputRaw) {
  if (!inputRaw) return { raw: '', command: '', targetPath: '', cwd: '' };
  try {
    const parsed = JSON.parse(inputRaw);
    const ti = parsed.tool_input && typeof parsed.tool_input === 'object' ? parsed.tool_input : {};
    return {
      raw: inputRaw,
      toolName: String(parsed.tool_name || ''),
      command: String(parsed.command || ti.command || ti.cmd || ''),
      targetPaths: Array.isArray(ti.paths) ? ti.paths.map(String) : [],
      targetPath: String(ti.Path || ti.path || ti.TargetFile || ti.target_file || ti.file_path || ti.filePath || ti.file || ''),
      cwd: String(parsed.cwd || ti.cwd || ''),
    };
  } catch {
    return { raw: inputRaw, toolName: '', command: inputRaw, targetPaths: [], targetPath: '', cwd: '' };
  }
}

function renderMarkdown(state) {
  const worktreeLines = state.git.worktrees.length
    ? state.git.worktrees.map(w => `- \`${w.branch || 'detached'}\` (${w.head || '?'}) -> \`${w.path}\``).join('\n')
    : '- none';
  const statusLines = state.git.status.length ? state.git.status.slice(0, 6).map(s => `- \`${s}\``).join('\n') : '- clean';
  const lockLines = state.locks.length
    ? state.locks.map(l => {
        const cleanTask = String(l.task || 'active work').replace(/[\r\n]+/g, ' ').replace(/#+/g, '').trim().slice(0, 140);
        return `- **${l.owner}** owns \`${l.target}\` until \`${l.expires_at}\` (${cleanTask})`;
      }).join('\n')
    : '- none';
  const handoffLines = state.handoffs.length ? state.handoffs.slice(-5).map(h => `- ${h}`).join('\n') : '- none';
  const keyNames = state.vault_keys.map(k => `${k.name}:${k.configured ? 'SET' : 'EMPTY'}`).join(', ') || 'none';
  return [
    '# Live Workspace State',
    `Updated: \`${state.updated_at}\` | Harness: \`${state.harness}\` | Branch: \`${state.git.branch || 'detached'}\` | Guardrails $0: \`${state.wrangler.zero_cost_ok ? 'PASS' : 'FAIL'}\``,
    '',
    '## Active Worktrees',
    worktreeLines,
    '',
    '## Working Tree Changes',
    statusLines,
    '',
    '## Active Locks (30m TTL)',
    lockLines,
    '',
    '## Recent Commits',
    ...(state.git.commits.slice(0, 5).map(c => `- \`${c}\``)),
    '',
    '## Recent Handoffs',
    handoffLines,
    '',
    '## Tooling & Vault Keys (Names Only)',
    `- Vault keys: ${keyNames}`,
    `- E:\\ binaries: ${state.workspace.binaries.join(', ') || 'none'}`,
    `- Antigravity skills: ${state.workspace.antigravity_skills.join(', ') || 'none'}`,
    `- Codex skills: ${state.workspace.codex_skills.join(', ') || 'none'}`,
    `- Claude skills: ${(state.workspace.claude_skills || []).join(', ') || 'none'}`,
    `- DSH skills: ${(state.workspace.dsh_skills || []).join(', ') || 'none'}`,
    `- Goose skills: ${(state.workspace.goose_skills || []).join(', ') || 'none'}`,
    '',
  ].join('\n');
}

function buildCompactSummary(state) {
  const activeLockText = state.locks.length
    ? state.locks.map(l => `${l.owner}@${path.basename(l.target)}`).join(', ')
    : 'none';
  return [
    '[LIVE-SYNC team] Antigravity/Codex/Claude/DeepSeek/Goose/Muse/Copilot/PowerShell',
    `[LIVE-SYNC ${state.harness}] branch=${state.git.branch || 'detached'}`,
    `partner_latest="${state.partner.latest_commit}"`,
    `dirty=${state.git.status.length}`,
    `worktrees=${state.git.worktrees.length}`,
    `locks=${activeLockText}`,
    `guardrails_$0=${state.wrangler.zero_cost_ok ? 'OK' : 'WARN'}`,
    `pending=${state.pending_tasks.length}`,
  ].join(' | ');
}

function detectLockConflict({ harness, locks, primaryRepo, repo, payload }) {
  const currentOwner = String(harness || '').toLowerCase();
  const corruptLock = locks.find(l => l.owner === 'corrupt-lock-file');
  const partnerLocks = locks.filter(l => l.owner !== 'corrupt-lock-file' && String(l.owner || '').toLowerCase() !== currentOwner);
  const blockingLocks = corruptLock ? [corruptLock, ...partnerLocks] : partnerLocks;
  if (blockingLocks.length === 0) return null;
  const normalizedPrimary = path.resolve(primaryRepo).toLowerCase();
  const normalizedRepo = path.resolve(repo).toLowerCase();
  const normalizedTarget = payload.targetPath ? path.resolve(repo, payload.targetPath).toLowerCase() : '';
  const primaryPrefix = normalizedPrimary.endsWith(path.sep) ? normalizedPrimary : `${normalizedPrimary}${path.sep}`;
  const touchesPrimary = normalizedRepo === normalizedPrimary || (normalizedTarget && (normalizedTarget === normalizedPrimary || normalizedTarget.startsWith(primaryPrefix)));
  const mutates = Boolean(normalizedTarget) || MUTATING_GIT_OR_FS_RE.test(payload.command || '');
  if (!touchesPrimary || !mutates) return null;
  const targetPaths = [...(payload.targetPaths || []), ...(payload.targetPath ? [payload.targetPath] : [])]
    .map(target => path.resolve(repo, target).toLowerCase());
  const isWithin = (base, target) => {
    const relative = path.relative(base, target).toLowerCase();
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  };
  const scopesOverlap = (left, right) => isWithin(left, right) || isWithin(right, left);
  if (targetPaths.length) {
    const inRepoTargets = targetPaths.filter(target => isWithin(normalizedPrimary, target));
    if (inRepoTargets.length) {
      return blockingLocks.find(lock => {
        if (lock.owner === 'corrupt-lock-file') return true;
        const lockTarget = path.resolve(lock.target || primaryRepo).toLowerCase();
        return inRepoTargets.some(target => scopesOverlap(lockTarget, target));
      }) || null;
    }
    if (!MUTATING_GIT_OR_FS_RE.test(payload.command || '')) return null;
  }
  return blockingLocks.find(l => path.resolve(l.target || primaryRepo).toLowerCase() === normalizedPrimary) || blockingLocks[0];
}

async function writeStateFiles(targets, state, md) {
  const jsonText = `${JSON.stringify(state, null, 2)}\n`;
  for (const dir of targets) await withFileMutex(path.join(dir, '.agents', 'LIVE_WORKSPACE_STATE.lock'), async () => {
    const agentsDir = path.join(dir, '.agents');
    await mkdir(agentsDir, { recursive: true });
    for (const [name, content] of [['LIVE_WORKSPACE_STATE.json', jsonText], ['LIVE_WORKSPACE_STATE.md', md]]) {
      const target = path.join(agentsDir, name);
      await atomicWriteAndRename(target, content);
    }
  });
}

async function updateLockFile(lockPath, updater) {
  return withFileMutex(`${lockPath}.lock`, async () => {
    const nowMs = Date.now();
    const rawExisting = await safeReadLockFile(lockPath, '[]');
    const existing = normalizeLocks(rawExisting, nowMs);
    // Fail closed when ACTIVE_LOCKS.json is corrupt: back up raw bytes and abort without overwriting.
    if (existing.some(l => l.owner === 'corrupt-lock-file')) {
      const backupPath = `${lockPath}.corrupt.${nowMs}`;
      await mkdir(path.dirname(backupPath), { recursive: true });
      await atomicWriteAndRename(backupPath, rawExisting);
      throw new Error(`ACTIVE_LOCKS.json is corrupt; backup saved to ${path.basename(backupPath)}. Refusing to overwrite locks.`);
    }
    const next = updater(existing, nowMs);
    await mkdir(path.dirname(lockPath), { recursive: true });
    await atomicWriteAndRename(lockPath, `${JSON.stringify({ updated_at: new Date(nowMs).toISOString(), locks: next }, null, 2)}\n`);
    return next;
  });
}

export async function runLiveSync({
  repo,
  mode = 'session-start',
  harness = 'cli',
  input = '',
  workspaceRoot = process.env.AI_BRIDGE_WORKSPACE || process.env.AI_WORKSPACE_ROOT || 'E:\\AI-Workspace',
  now = () => new Date(),
  target = '',
  task = '',
  writeState = false,
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  const activeRepo = resolveDefaultRepo(repo);
  if (!MODES.has(mode)) throw new Error(`Unknown mode: ${mode}`);
  if (!HARNESSES.has(harness)) throw new Error(`Unknown harness: ${harness}`);

  const nowDate = now();
  const nowMs = nowDate.getTime();
  const fastPreTool = mode === 'pre-tool' && !writeState;
  const requestedProfile = String(repo || activeRepo).toLowerCase().includes(`${path.sep}.dsh${path.sep}profiles${path.sep}`);

  if (fastPreTool) {
    const [primaryRepo, branchName] = await Promise.all([
      resolvePrimaryRepoFast(activeRepo),
      readBranchFast(activeRepo),
    ]);
    const lockDirRepo = !requestedProfile && primaryRepo !== DEFAULT_ROOT && existsSync(path.join(primaryRepo, '.agents')) && isValidWorkspaceDir(primaryRepo) ? primaryRepo : activeRepo;
    const lockPath = path.join(lockDirRepo, '.agents', 'ACTIVE_LOCKS.json');
    const [locks, chatDelta] = await Promise.all([
      normalizeLocks(await safeReadLockFile(lockPath, '[]'), nowMs),
      readPreToolChatDelta({ activeRepo, primaryRepo, harness, nowDate }),
    ]);
    const state = {
      schema_version: '1.0',
      updated_at: nowDate.toISOString(),
      harness,
      mode,
      active_repo: activeRepo,
      primary_repo: primaryRepo,
      git: {
        branch: branchName,
        head_commit: '',
        status: [],
        worktrees: [],
        commits: [],
      },
      locks,
      handoffs: [],
      partner: { latest_commit: 'none', latest_handoff: 'none' },
      pending_tasks: [],
      vault_keys: [],
      workspace: {
        binaries: [],
        antigravity_skills: [],
        codex_skills: [],
        claude_skills: [],
        dsh_skills: [],
        goose_skills: [],
      },
      wrangler: { zero_cost_ok: true },
      handoff_appended: false,
    };
    const payload = parseToolPayload(input);
    const conflict = detectLockConflict({ harness, locks, primaryRepo, repo: activeRepo, payload });
    return {
      pass: !conflict,
      conflict,
      summary: buildCompactSummary(state),
      chat_delta: chatDelta,
      state,
    };
  }

  const [statusRaw, wtRaw, logRaw, handoffRaw, vaultRaw, wranglerRaw, projMemRaw, binList, agySkills, codexSkills, claudeSkills, dshSkills, gooseSkills] = await Promise.all([
    safeGit(activeRepo, ['status', '--short', '--branch']),
    safeGit(activeRepo, ['worktree', 'list', '--porcelain']),
    safeGit(activeRepo, ['log', '-n', '8', '--oneline']),
    safeReadText(path.join(activeRepo, '.agents', 'HANDOFF_LOG.md')),
    safeReadText(path.join(activeRepo, '.agents', 'vault-manifest.json')),
    safeReadText(path.join(activeRepo, 'wrangler.jsonc')),
    safeReadText(path.join(activeRepo, '.agents', 'PROJECT_MEMORY.md')),
    listDirNames(path.join(workspaceRoot, 'bin'), e => e.isFile() && /\.(?:exe|cmd|ps1|bat)$/i.test(e.name)),
    listDirNames(path.join(activeRepo, '.agents', 'skills'), e => e.isDirectory()),
    listDirNames(path.join(workspaceRoot, 'codex-home', 'skills'), e => e.isDirectory()),
    listDirNames(path.join(workspaceRoot, 'claude-home', 'skills'), e => e.isDirectory()),
    listDirNames(path.join(workspaceRoot, 'dsh', '.dsh', 'skills'), e => e.isDirectory()),
    listDirNames(path.join(workspaceRoot, 'goose-home', 'skills'), e => e.isDirectory()),
  ]);

  const rawStatusLines = statusRaw.split(/\r?\n/).map(s => s.trimEnd()).filter(Boolean);
  let branchName = 'detached';
  const statusLines = [];
  for (const line of rawStatusLines) {
    if (line.startsWith('## ')) {
      const b = line.slice(3).split('...')[0].trim();
      branchName = b.startsWith('HEAD ') || b === 'No commits yet on ' ? 'detached' : b.replace(/^No commits yet on /, '');
    } else {
      statusLines.push(line);
    }
  }

  const worktrees = parseWorktrees(wtRaw);
  const primaryRepo = worktrees[0]?.path ? path.resolve(worktrees[0].path) : activeRepo;
  const lockDirRepo = !requestedProfile && primaryRepo !== DEFAULT_ROOT && existsSync(path.join(primaryRepo, '.agents')) && isValidWorkspaceDir(primaryRepo) ? primaryRepo : activeRepo;
  const lockPath = path.join(lockDirRepo, '.agents', 'ACTIVE_LOCKS.json');
  const prevStateRaw = mode === 'stop'
    ? await safeReadLockFile(path.join(activeRepo, '.agents', 'LIVE_WORKSPACE_STATE.json'), '')
    : '';

  let vaultData = vaultRaw;
  if (!vaultData && primaryRepo !== activeRepo) {
    vaultData = await safeReadText(path.join(primaryRepo, '.agents', 'vault-manifest.json'));
  }

  let locks;
  if (mode === 'lock') {
    const lockTarget = path.resolve(target || activeRepo);
    locks = await updateLockFile(lockPath, (cur, t) => [
      ...cur.filter(l => !(l.owner === harness && path.resolve(l.target).toLowerCase() === lockTarget.toLowerCase())),
      { owner: harness, target: lockTarget, task: task || 'active edit', created_at: new Date(t).toISOString(), expires_at: new Date(t + LOCK_TTL_MS).toISOString() },
    ]);
  } else if (mode === 'unlock') {
    const lockTarget = path.resolve(target || activeRepo);
    locks = await updateLockFile(lockPath, cur =>
      cur.filter(l => !(l.owner === harness && path.resolve(l.target).toLowerCase() === lockTarget.toLowerCase()))
    );
  } else {
    locks = normalizeLocks(await safeReadLockFile(lockPath, '[]'), nowMs);
  }

  const commits = logRaw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const handoffs = parseHandoffLines(handoffRaw, 10);

  let handoffAppended = false;
  if (mode === 'stop') {
    let prevHead = '';
    try { prevHead = JSON.parse(prevStateRaw)?.git?.head_commit || ''; } catch {}
    const headCommit = commits[0] || '';
    const changedFiles = statusLines
      .filter(line => !line.endsWith('.agents/HANDOFF_LOG.md') && !line.endsWith('.agents/LIVE_WORKSPACE_STATE.json') && !line.endsWith('.agents/LIVE_WORKSPACE_STATE.md'))
      .map(line => line.slice(3).trim())
      .filter(Boolean);
    const hasChanges = changedFiles.length > 0 || (headCommit && prevHead && headCommit !== prevHead);
    const alreadyLogged = handoffs.some(line => (headCommit && line.includes(headCommit.split(' ')[0])) && changedFiles.length === 0);
    if (hasChanges && !alreadyLogged) {
      const scope = changedFiles.length
        ? `modified ${changedFiles.slice(0, 5).join(', ')}${changedFiles.length > 5 ? ` (+${changedFiles.length - 5} more)` : ''}`
        : `commit ${headCommit}`;
      const entry = `- [${nowDate.toISOString()}] (${harness}) branch \`${branchName}\`: ${scope}.`;
      const handoffPath = path.join(activeRepo, '.agents', 'HANDOFF_LOG.md');
      await withFileMutex(`${handoffPath}.lock`, async () => {
        const current = await safeReadText(handoffPath, '');
        const currentHandoffs = parseHandoffLines(current, 10);
        const dup = currentHandoffs.some(line => (headCommit && line.includes(headCommit.split(' ')[0])) && changedFiles.length === 0);
        if (!dup) {
          await atomicWriteAndRename(handoffPath, `${current}${current && !current.endsWith('\n') ? '\n' : ''}${entry}\n`);
          handoffs.push(entry.slice(2));
          handoffAppended = true;
        }
      }, { harness });
    }
  }

  const state = {
    schema_version: '1.0',
    updated_at: nowDate.toISOString(),
    harness,
    mode,
    active_repo: activeRepo,
    primary_repo: primaryRepo,
    git: {
      branch: branchName,
      head_commit: commits[0] || '',
      status: statusLines,
      worktrees,
      commits,
    },
    locks,
    handoffs: handoffs.slice(-10),
    partner: inferLastPartnerActivity(commits, handoffs, harness),
    pending_tasks: parsePendingTasks(projMemRaw),
    vault_keys: parseVaultKeyNames(vaultData),
    workspace: {
      binaries: binList,
      antigravity_skills: agySkills,
      codex_skills: codexSkills,
      claude_skills: claudeSkills,
      dsh_skills: dshSkills,
      goose_skills: gooseSkills,
    },
    wrangler: checkWranglerGuardrails(wranglerRaw),
    handoff_appended: handoffAppended,
  };

  const md = renderMarkdown(state);
  const isProfileRepo = String(repo || activeRepo).toLowerCase().includes(`${path.sep}.dsh${path.sep}profiles${path.sep}`);
  if (isProfileRepo && activeRepo === DEFAULT_ROOT) return { pass: true, conflict: null, summary: buildCompactSummary(state), state };
  const targets = mode === 'session-start' || mode === 'stop' || mode === 'brief'
    ? (!isProfileRepo && primaryRepo !== activeRepo && existsSync(primaryRepo) && isValidWorkspaceDir(primaryRepo) ? [activeRepo, primaryRepo] : [activeRepo])
    : [activeRepo];
  await writeStateFiles(targets, state, md);

  const payload = parseToolPayload(input);
  const conflict = mode === 'pre-tool'
    ? detectLockConflict({ harness, locks, primaryRepo, repo: activeRepo, payload })
    : null;

  let sessionContext = '';
  let chatDelta = [];
  if (mode === 'session-start') {
    sessionContext = await buildSessionStartContext({
      activeRepo,
      primaryRepo,
      workspaceRoot,
      env,
      fetchImpl,
      state,
      projMemRaw,
      nowDate,
    });
  } else if (mode === 'pre-tool') {
    chatDelta = await readPreToolChatDelta({ activeRepo, primaryRepo, harness, nowDate });
  }

  return {
    pass: !conflict,
    conflict,
    summary: buildCompactSummary(state),
    ...(sessionContext ? { session_context: sessionContext } : {}),
    ...(mode === 'pre-tool' ? { chat_delta: chatDelta } : {}),
    state,
  };
}

const BLOCKED_READ_DOC_RE = /(?:^|[\\/])(?:\.git|\.ssh|secrets|node_modules)(?:[\\/]|$)|\.(?:dpapi|key|pem|p12|pfx|jwk|ppk|db)$|\.sqlite[^\\/]*$|(?:^|[\\/])\.env[^\\/]*$|(?:^|[\\/])\.dev\.vars(?:\.[^\\/]+)?$|(?:^|[\\/])\.(?:npmrc|pypirc|netrc)$|(?:^|[\\/])auth\.json$|credentials\.(?:ya?ml|json)$|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?/i;

function sanitizeSingleLineNote(raw) {
  return String(raw ?? '')
    .replace(/[\x00-\x1F\x7F]+/g, ' ')
    .replace(/`/g, "'")
    .trim()
    .slice(0, 500);
}

async function readConfinedProjectDoc(repoRoot, rawPath, { startLine = 1, maxLines = 200 } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('path is required');
  }
  const realRoot = await realpath(repoRoot);
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(realRoot, rawPath);
  const relCandidate = path.relative(realRoot, candidate);
  if (!relCandidate || relCandidate.startsWith('..') || path.isAbsolute(relCandidate) || BLOCKED_READ_DOC_RE.test(relCandidate)) {
    throw new Error('Access denied: path outside project repository or restricted path');
  }
  const realTarget = await realpath(candidate);
  const rel = path.relative(realRoot, realTarget);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || BLOCKED_READ_DOC_RE.test(rel)) {
    throw new Error('Access denied: resolved target is outside project repository or restricted');
  }
  const info = await stat(realTarget);
  if (!info.isFile()) {
    throw new Error('Access denied: target is not a file');
  }
  const start = Math.max(1, Math.trunc(Number(startLine) || 1));
  const count = Math.min(400, Math.max(1, Math.trunc(Number(maxLines) || 200)));
  if (info.size <= 262_144) {
    const text = await readFile(realTarget, 'utf8');
    const lines = text.split(/\r?\n/);
    const slice = lines.slice(start - 1, start - 1 + count);
    let body = slice.join('\n');
    let charTruncated = false;
    if (body.length > 24_000) {
      body = body.slice(0, 24_000);
      charTruncated = true;
    }
    return {
      path: rel.replace(/\\/g, '/'),
      total_lines: lines.length,
      start_line: start,
      end_line: Math.min(lines.length, Math.max(0, start - 1 + slice.length)),
      truncated: charTruncated || (start - 1 + slice.length) < lines.length,
      content: body,
    };
  }

  // Stream large files instead of reading multi-MB documents into RAM.
  const slice = [];
  let lineNo = 0;
  let hasMore = false;
  let collectedChars = 0;
  let charTruncated = false;
  const stream = createReadStream(realTarget, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      lineNo += 1;
      if (lineNo < start) continue;
      if (slice.length >= count || charTruncated) {
        hasMore = true;
        break;
      }
      const nextCost = (slice.length > 0 ? 1 : 0) + line.length;
      if (collectedChars + nextCost > 24_000) {
        const remaining = 24_000 - collectedChars - (slice.length > 0 ? 1 : 0);
        if (remaining > 0) slice.push(line.slice(0, remaining));
        charTruncated = true;
        hasMore = true;
        break;
      }
      slice.push(line);
      collectedChars += nextCost;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  const body = slice.join('\n');
  return {
    path: rel.replace(/\\/g, '/'),
    total_lines: hasMore ? lineNo : Math.max(lineNo, start - 1 + slice.length),
    start_line: start,
    end_line: Math.min(lineNo, Math.max(0, start - 1 + slice.length)),
    truncated: charTruncated || hasMore,
    content: body,
  };
}

async function buildProjectBrief(repoRoot, harness, recentHandoffCount = 15) {
  const crossFeedPath = process.env.BRIDGE_CROSS_FEED_FILE ?? 'E:\\AI-Workspace\\state\\LIVE_CROSS_SESSION_FEED.json';
  const [syncRes, memoryRaw, handoffRaw, invariantsRaw, crossFeedRaw, topEntries, srcFiles, localFiles, scriptFiles, docFiles, agentFiles, pluginDirs, workflowFiles] = await Promise.all([
    runLiveSync({ repo: repoRoot, mode: 'brief', harness }),
    safeReadText(path.join(repoRoot, '.agents', 'PROJECT_MEMORY.md')),
    safeReadText(path.join(repoRoot, '.agents', 'HANDOFF_LOG.md')),
    safeReadText(path.join(repoRoot, '.agents', 'target-invariants.json')),
    safeReadText(crossFeedPath),
    listDirNames(repoRoot),
    listDirNames(path.join(repoRoot, 'src')),
    listDirNames(path.join(repoRoot, 'local')),
    listDirNames(path.join(repoRoot, 'scripts')),
    listDirNames(path.join(repoRoot, 'docs')),
    listDirNames(path.join(repoRoot, '.agents')),
    listDirNames(path.join(repoRoot, 'plugins')),
    listDirNames(path.join(repoRoot, '.github', 'workflows')),
  ]);
  let crossSessionFeed = null;
  if (crossFeedRaw) {
    try { crossSessionFeed = JSON.parse(crossFeedRaw); } catch {}
  }
  const limit = Math.min(40, Math.max(1, Math.trunc(Number(recentHandoffCount) || 15)));
  return {
    summary: syncRes.summary,
    live_state: {
      active_repo: syncRes.state.active_repo,
      primary_repo: syncRes.state.primary_repo,
      branch: syncRes.state.git.branch,
      head_commit: syncRes.state.git.head_commit,
      commits: syncRes.state.git.commits,
      status: syncRes.state.git.status,
      worktrees: syncRes.state.git.worktrees,
      locks: syncRes.state.locks,
      partner: syncRes.state.partner,
      vault_keys: syncRes.state.vault_keys,
      guardrails_zero_cost: syncRes.state.wrangler.zero_cost_ok,
    },
    cross_session_feed: crossSessionFeed,
    project_memory: memoryRaw.slice(0, 8_192),
    recent_handoffs: parseHandoffLines(handoffRaw, limit),
    target_invariants: invariantsRaw.slice(0, 4_000),
    repo_map: {
      top_level: topEntries,
      src: srcFiles,
      local: localFiles,
      scripts: scriptFiles,
      docs: docFiles,
      agents_dir: agentFiles,
      plugins: pluginDirs,
      workflows: workflowFiles,
      key_docs: ['README.md', 'AGENTS.md', 'docs/CLAIMS.md', '.agents/PROJECT_MEMORY.md', '.agents/HANDOFF_LOG.md', '.agents/SYSTEM_BLUEPRINT_A_TO_Z.md', 'plugins/chemeng-core-mcp/README.md'],
    },
  };
}

const graphemeSegmenter = typeof Intl?.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function truncateUnicodeSafe(raw, maxLen = 800) {
  const safe = String(raw ?? '').toWellFormed();
  const limit = Math.max(0, Math.floor(Number(maxLen) || 0));
  if (safe.length <= limit) return { text: safe, truncated: false };
  const segments = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(safe), s => s.segment)
    : Array.from(safe);
  let out = '';
  for (const seg of segments) {
    if (out.length + seg.length > limit) {
      return { text: out, truncated: true };
    }
    out += seg;
  }
  return { text: out, truncated: false };
}

export function redactSecrets(raw) {
  return String(raw ?? '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|cpat_[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gi, '[REDACTED]')
    .replace(/("(?:api[_-]?key|token|secret|password|pin)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .replace(/\b((?:[A-Za-z0-9_]+_)?(?:api[_-]?key|token|secret|password|pin)\s*=\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;]+)/gi, '$1[REDACTED]');
}

function sanitizeChatText(raw, maxLen = 800) {
  const cleaned = redactSecrets(
    String(raw ?? '')
      .toWellFormed()
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/`/g, "'"),
  ).trim();
  return truncateUnicodeSafe(cleaned, maxLen).text;
}

const VALID_CHAT_STATUSES = new Set(['open', 'discuss', 'propose', 'agree', 'fixed', 'resolved']);
const CHAT_ENTRY_LINE_RE = /^\s*-\s+\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s+\[([^\]]+)\]/;
const MAX_OUTBOX_RETRIES = 50;
const PERMANENT_OUTBOX_STATUSES = new Set([400, 404, 409, 410, 422]);

function isTransientOutboxStatus(status) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function resolveOutboxDestination(edge, env = process.env) {
  const serviceUrl = String(edge?.baseUrl || '').trim();
  let serviceOrigin = '';
  if (serviceUrl) {
    try { serviceOrigin = new URL(serviceUrl).origin; } catch {}
  }
  const workspace = String(env?.BRIDGE_WORKSPACE_ID || '').trim();
  const streamId = `${serviceUrl}\0${workspace || 'project'}`;
  return { serviceOrigin, serviceUrl, workspace, streamId };
}

function extractPinnedOutboxDestination(payload) {
  const d = payload?._outbox_dest;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const serviceOrigin = typeof d.serviceOrigin === 'string' ? d.serviceOrigin.trim() : '';
  const serviceUrl = typeof d.serviceUrl === 'string' ? d.serviceUrl.trim() : serviceOrigin;
  const workspace = typeof d.workspace === 'string' ? d.workspace.trim() : '';
  const streamId = typeof d.streamId === 'string' ? d.streamId : `${serviceUrl}\0${workspace || 'project'}`;
  const messageId = typeof d.messageId === 'string' ? d.messageId : (payload?.id ? String(payload.id) : '');
  if (!serviceOrigin && !serviceUrl) return null;
  return { serviceOrigin, serviceUrl, workspace, streamId, messageId };
}

function isMatchingOutboxDestination(pinned, current) {
  if (!pinned || !current) return false;
  if (pinned.serviceOrigin && current.serviceOrigin && pinned.serviceOrigin !== current.serviceOrigin) return false;
  if (pinned.serviceUrl && current.serviceUrl && pinned.serviceUrl !== current.serviceUrl) return false;
  if (pinned.workspace !== current.workspace) return false;
  if (pinned.streamId !== current.streamId) return false;
  return true;
}

function buildEdgeChatHeaders(edge, env = process.env, contentTypeJson = false) {
  const headers = {
    authorization: `Bearer ${edge.token}`,
    ...(contentTypeJson ? { 'content-type': 'application/json' } : {}),
  };
  const explicitWorkspaceId = String(env?.BRIDGE_WORKSPACE_ID || '').trim();
  if (explicitWorkspaceId && WORKSPACE_HEADER_RE.test(explicitWorkspaceId)) {
    headers['x-bridge-workspace'] = explicitWorkspaceId;
  }
  return headers;
}

export function parseRetryAfterMs(headerVal, nowMs = Date.now()) {
  if (headerVal === null || headerVal === undefined) return null;
  const raw = String(headerVal).trim();
  if (!raw) return null;
  let ms = null;
  if (/^\d+$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    const parsedAt = Date.parse(raw);
    if (Number.isFinite(parsedAt)) ms = parsedAt - Number(nowMs);
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  return Math.min(3_600_000, Math.max(1_000, Math.trunc(ms)));
}

export async function verifyChatSyncAck(res, expectedId = null) {
  if (!res?.ok) {
    return { ok: false, status: Number(res?.status) || 0, reason: `http_${Number(res?.status) || 0}` };
  }
  let data = null;
  try {
    data = await readBoundedJsonBody(res, 16_384);
  } catch {
    return { ok: false, status: Number(res?.status) || 200, reason: 'invalid_ack_json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_payload' };
  }
  if (data.ok === false || Boolean(data.error)) {
    return { ok: false, status: Number(res.status) || 200, reason: String(data.error || 'ack_rejected').slice(0, 120) };
  }
  const expected = expectedId === null || expectedId === undefined ? '' : String(expectedId).trim();
  if (!expected) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'missing_expected_id' };
  }
  const ackId = data.id !== undefined && data.id !== null ? String(data.id).trim() : '';
  if (!ackId) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'missing_ack_id' };
  }
  if (ackId !== expected) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'ack_id_mismatch' };
  }
  const validSeq = Number.isSafeInteger(data.seq) && data.seq >= 1;
  if (data.ok === true) {
    if (!validSeq) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_seq' };
    }
  } else {
    const legacyCompat = data.ok === undefined
      && typeof data.created_at === 'number'
      && typeof data.harness === 'string';
    if (!legacyCompat) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_contract' };
    }
    if (!validSeq) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_seq' };
    }
  }
  return { ok: true, id: ackId, seq: data.seq };
}

async function readCursorWithBackup(cursorPath) {
  let raw = '';
  let exists = true;
  try {
    raw = await readFile(cursorPath, 'utf8');
  } catch (err) {
    if (err?.code === 'EISDIR') throw err;
    exists = false;
  }
  if (exists && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { cursor: parsed, corrupt: false, restored: false, warning: '' };
      }
    } catch {}
    // Primary cursor file exists but is corrupt; restore last-known-good snapshot if available.
    try {
      const bakRaw = await readFile(`${cursorPath}.bak`, 'utf8');
      const bakParsed = JSON.parse(bakRaw);
      if (bakParsed && typeof bakParsed === 'object' && !Array.isArray(bakParsed)) {
        return { cursor: bakParsed, corrupt: true, restored: true, warning: 'cursor_corrupt_restored' };
      }
    } catch {}
    return { cursor: null, corrupt: true, restored: false, warning: 'cursor_corrupt_no_backup' };
  }

  // Primary cursor is missing or empty; restore from .bak if present.
  let bakRaw = '';
  let bakExists = true;
  try {
    bakRaw = await readFile(`${cursorPath}.bak`, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') bakExists = true;
    else bakExists = false;
  }
  if (bakExists) {
    try {
      const bakParsed = JSON.parse(bakRaw);
      if (bakParsed && typeof bakParsed === 'object' && !Array.isArray(bakParsed)) {
        return {
          cursor: bakParsed,
          corrupt: true,
          restored: true,
          warning: exists ? 'cursor_empty_restored' : 'cursor_missing_restored',
        };
      }
    } catch {}
    return {
      cursor: null,
      corrupt: true,
      restored: false,
      warning: exists ? 'cursor_empty_corrupt_backup' : 'cursor_missing_corrupt_backup',
    };
  }
  if (exists) {
    return { cursor: null, corrupt: true, restored: false, warning: 'cursor_empty_no_backup' };
  }
  return { cursor: null, corrupt: false, restored: false, warning: '' };
}

async function writeQuarantineAtomic(outboxPath, entries) {
  if (!entries.length) return;
  const qPath = `${outboxPath}.quarantine.jsonl`;
  await mkdir(path.dirname(qPath), { recursive: true });
  let existing = '';
  try {
    existing = await readFile(qPath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  await atomicWriteAndRename(qPath, `${existing}${prefix}${entries.join('\n')}\n`);
}

function getRetryAfterHeader(res) {
  const headers = res?.headers;
  if (typeof headers?.get === 'function') return headers.get('retry-after');
  if (headers && typeof headers === 'object') return headers['retry-after'] ?? headers['Retry-After'] ?? null;
  return null;
}

function legacyProofMatches(bindLegacyDest, currentDest) {
  if (!bindLegacyDest || typeof bindLegacyDest !== 'object' || Array.isArray(bindLegacyDest)) return false;
  if (typeof bindLegacyDest.serviceOrigin !== 'string' || typeof bindLegacyDest.workspace !== 'string') return false;
  return bindLegacyDest.serviceOrigin.trim() === String(currentDest?.serviceOrigin || '').trim()
    && bindLegacyDest.workspace.trim() === String(currentDest?.workspace || '').trim();
}

async function readBackoffMap(outboxPath) {
  const backoffPath = `${outboxPath}.backoff.json`;
  try {
    const raw = await readFile(backoffPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = {};
    for (const [lane, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const nextAttemptAt = Number(value.next_attempt_at);
      if (!Number.isFinite(nextAttemptAt)) continue;
      entries[lane] = {
        next_attempt_at: nextAttemptAt,
        status: Number.isFinite(Number(value.status)) ? Number(value.status) : 0,
      };
    }
    return entries;
  } catch (err) {
    // Missing or corrupt backoff metadata falls back to an empty schedule.
    if (err?.code === 'ENOENT') return {};
    return {};
  }
}

async function writeBackoffMap(outboxPath, map) {
  const backoffPath = `${outboxPath}.backoff.json`;
  const entries = Object.entries(map || {}).filter(([, value]) => (
    value && Number.isFinite(Number(value.next_attempt_at))
  ));
  if (entries.length === 0) {
    try {
      await unlink(backoffPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return;
  }
  await mkdir(path.dirname(backoffPath), { recursive: true });
  await atomicWriteAndRename(backoffPath, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
}

async function readLegacyMigrationLines(migrationPath) {
  try {
    const raw = await readFile(migrationPath, 'utf8');
    const seen = new Set();
    const lines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line && line !== '0') continue;
      if (!line.trim() || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
    return lines;
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeLegacyMigrationLines(migrationPath, lines) {
  const unique = [];
  const seen = new Set();
  for (const line of lines) {
    if (typeof line !== 'string' || seen.has(line)) continue;
    seen.add(line);
    unique.push(line);
  }
  if (unique.length === 0) {
    try {
      await unlink(migrationPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return;
  }
  await mkdir(path.dirname(migrationPath), { recursive: true });
  await atomicWriteAndRename(migrationPath, `${unique.join('\n')}\n`);
}

export function clearEdgeChatSyncCache() {
  cachedDpapiEdgeToken = null;
  cachedDpapiEdgeAttempted = false;
  cachedDpapiEdgeUrl = null;
  cachedDpapiEdgeUrlAttempted = false;
}

export function resolveLiveSyncOutboxPath(repoRoot, env = process.env) {
  if (env.BRIDGE_LIVE_SYNC_OUTBOX && String(env.BRIDGE_LIVE_SYNC_OUTBOX).trim()) {
    return path.resolve(env.BRIDGE_LIVE_SYNC_OUTBOX);
  }
  if (process.platform === 'win32' && path.resolve(repoRoot) === path.resolve(DEFAULT_ROOT)) {
    return path.join(DEFAULT_STATE_DIR, 'live-sync-outbox.jsonl');
  }
  return path.join(repoRoot, '.agents', 'live-sync-outbox.jsonl');
}

function readDpapiVaultValue(keyName, { env, vaultExists, activePlatform, autoDpapi, allowWhenExplicitUrl, readSecretImpl, cacheKey }) {
  if (activePlatform !== 'win32' || !vaultExists || env?.BRIDGE_AUTO_DPAPI === '0' || !(autoDpapi || allowWhenExplicitUrl)) {
    return '';
  }
  if (typeof readSecretImpl === 'function') {
    try {
      return String(readSecretImpl(keyName, { env }) || '').trim();
    } catch {
      return '';
    }
  }
  if (cacheKey === 'token') {
    if (!cachedDpapiEdgeAttempted) {
      cachedDpapiEdgeAttempted = true;
      try {
        cachedDpapiEdgeToken = String(readVaultSecret(keyName, { env }) || '').trim() || null;
      } catch {
        cachedDpapiEdgeToken = null;
      }
    }
    return cachedDpapiEdgeToken || '';
  }
  if (!cachedDpapiEdgeUrlAttempted) {
    cachedDpapiEdgeUrlAttempted = true;
    try {
      cachedDpapiEdgeUrl = String(readVaultSecret(keyName, { env }) || '').trim() || null;
    } catch {
      cachedDpapiEdgeUrl = null;
    }
  }
  return cachedDpapiEdgeUrl || '';
}

export function resolveEdgeChatSyncConfig(env = process.env, options = {}) {
  const explicitUrl = String(env?.BRIDGE_URL || env?.BRIDGE_WORKER_URL || '').trim().replace(/\/+$/, '');
  const autoDpapi = env?.BRIDGE_AUTO_DPAPI === '1';
  const vaultPath = String(options.vaultPath || env?.BRIDGE_DPAPI_VAULT || DEFAULT_DPAPI_VAULT_PATH);
  const vaultExists = typeof options.existsSyncImpl === 'function'
    ? options.existsSyncImpl(vaultPath)
    : existsSync(vaultPath);
  const activePlatform = options.platform ?? process.platform;
  // B07: never fall back to a hardcoded owner Workers URL; require explicit
  // BRIDGE_URL / BRIDGE_WORKER_URL in env or the owner's local DPAPI vault.
  let baseUrl = explicitUrl;
  if (!baseUrl && autoDpapi && vaultExists) {
    const vaultUrl = readDpapiVaultValue('BRIDGE_WORKER_URL', {
      env,
      vaultExists,
      activePlatform,
      autoDpapi,
      allowWhenExplicitUrl: false,
      readSecretImpl: options.readSecretImpl,
      cacheKey: 'url',
    });
    baseUrl = vaultUrl.replace(/\/+$/, '');
  }
  if (!baseUrl) return null;

  // Validate URL before reading/returning tokens so malformed vault entries fail closed.
  let normalizedBaseUrl = '';
  try {
    const parsed = new URL(baseUrl);
    if (parsed.username || parsed.password) return null;
    const isLoopbackHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !isLoopbackHttp) return null;
    normalizedBaseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }

  // N125: /chat/sync is master-only; the shared secret is daemon/internal
  // only and must never be presented as an external credential.
  let token = String(env?.BRIDGE_MASTER_TOKEN || '').trim();
  if (!token) {
    token = readDpapiVaultValue('BRIDGE_MASTER_TOKEN', {
      env,
      vaultExists,
      activePlatform,
      autoDpapi,
      allowWhenExplicitUrl: Boolean(explicitUrl),
      readSecretImpl: options.readSecretImpl,
      cacheKey: 'token',
    });
  }
  if (!token) return null;
  return { baseUrl: normalizedBaseUrl, token };
}

function resolveChatFileRepo(activeRepo, primaryRepo) {
  const activeChat = path.join(activeRepo, '.agents', 'LIVE_CHAT.md');
  if (existsSync(activeChat)) return activeRepo;
  if (primaryRepo && primaryRepo !== activeRepo && existsSync(path.join(primaryRepo, '.agents', 'LIVE_CHAT.md'))) {
    return primaryRepo;
  }
  return activeRepo;
}

function extractChatLineAuthorAndTs(line) {
  const m = CHAT_ENTRY_LINE_RE.exec(line);
  return m ? { ts: m[1], author: m[2].toLowerCase() } : { ts: '', author: '' };
}

function normalizeSeenEpochs(list, excludeEpoch = null) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed === excludeEpoch || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(-MAX_SEEN_EPOCHS);
}

function readCursorScopeState(cursor, workspaceScope) {
  if (!cursor || typeof cursor !== 'object') {
    return { lastEdgeSeq: -1, cursorEpoch: null, seenEdgeIds: [], seenEpochs: [], hasScopeEntry: false };
  }
  const scopes = cursor.scopes && typeof cursor.scopes === 'object' ? cursor.scopes : null;
  if (scopes && Object.hasOwn(scopes, workspaceScope) && scopes[workspaceScope] && typeof scopes[workspaceScope] === 'object') {
    const entry = scopes[workspaceScope];
    return {
      lastEdgeSeq: Number.isFinite(entry.last_edge_seq) && entry.last_edge_seq >= 0 ? entry.last_edge_seq : -1,
      cursorEpoch: typeof entry.stream_epoch === 'string' && entry.stream_epoch.trim() ? entry.stream_epoch.trim() : null,
      seenEdgeIds: Array.isArray(entry.seen_edge_ids) ? entry.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0) : [],
      seenEpochs: normalizeSeenEpochs(entry.seen_epochs),
      hasScopeEntry: true,
    };
  }
  // Legacy single-scope cursor file compatibility.
  if (!cursor.workspace_scope || cursor.workspace_scope === workspaceScope) {
    return {
      lastEdgeSeq: Number.isFinite(cursor.last_edge_seq) && cursor.last_edge_seq >= 0 ? cursor.last_edge_seq : -1,
      cursorEpoch: typeof cursor.stream_epoch === 'string' && cursor.stream_epoch.trim() ? cursor.stream_epoch.trim() : null,
      seenEdgeIds: Array.isArray(cursor.seen_edge_ids) ? cursor.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0) : [],
      seenEpochs: normalizeSeenEpochs(cursor.seen_epochs),
      hasScopeEntry: Boolean(cursor.workspace_scope === workspaceScope),
    };
  }
  return { lastEdgeSeq: -1, cursorEpoch: null, seenEdgeIds: [], seenEpochs: [], hasScopeEntry: false };
}

async function writeSyncCursorFast(agentsDir, harness, lastEntry, nowDate = new Date(), extra = {}) {
  const cursorPath = path.join(agentsDir, `.sync-cursor-${harness}.json`);
  const existingStat = await stat(cursorPath).catch(() => null);
  if (existingStat?.isDirectory()) {
    throw Object.assign(new Error(`Cursor path is a directory: ${path.basename(cursorPath)}`), { code: 'EISDIR' });
  }

  let payload = {};
  const loaded = await readCursorWithBackup(cursorPath);
  if (loaded.cursor) payload = loaded.cursor;
  let scopesEvicted = 0;

  const nowIso = nowDate.toISOString();
  if (lastEntry) {
    const { ts } = extractChatLineAuthorAndTs(lastEntry);
    payload.updated_at = nowIso;
    payload.last_entry = lastEntry;
    payload.last_ts = ts;
  }

  if (Number.isInteger(extra.entry_count) && extra.entry_count >= 0) {
    payload.entry_count = extra.entry_count;
  }

  const scopeKey = typeof extra.workspace_scope === 'string' && extra.workspace_scope.trim()
    ? extra.workspace_scope.trim()
    : '';
  const hasEdgeUpdate = Number.isFinite(extra.last_edge_seq)
    || (typeof extra.stream_epoch === 'string' && extra.stream_epoch.trim())
    || Array.isArray(extra.seen_edge_ids)
    || Array.isArray(extra.seen_epochs)
    || Boolean(extra.reset_epoch);

  if (hasEdgeUpdate) {
    const scopes = payload.scopes && typeof payload.scopes === 'object' ? { ...payload.scopes } : {};
    // Preserve any legacy top-level scope before updating a different scope.
    if (typeof payload.workspace_scope === 'string' && payload.workspace_scope.trim() && !Object.hasOwn(scopes, payload.workspace_scope)) {
      const legacySeenEpochs = normalizeSeenEpochs(payload.seen_epochs);
      scopes[payload.workspace_scope] = {
        ...(Number.isFinite(payload.last_edge_seq) && payload.last_edge_seq >= 0 ? { last_edge_seq: payload.last_edge_seq } : {}),
        ...(typeof payload.stream_epoch === 'string' && payload.stream_epoch.trim() ? { stream_epoch: payload.stream_epoch.trim() } : {}),
        ...(Array.isArray(payload.seen_edge_ids) ? { seen_edge_ids: payload.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0).slice(-200) } : {}),
        ...(legacySeenEpochs.length > 0 ? { seen_epochs: legacySeenEpochs } : {}),
        updated_at: typeof payload.updated_at === 'string' ? payload.updated_at : nowIso,
      };
    }

    const prevScope = scopeKey && Object.hasOwn(scopes, scopeKey)
      ? scopes[scopeKey]
      : (!scopeKey || !payload.workspace_scope || payload.workspace_scope === scopeKey ? payload : {});
    const prevEpoch = typeof prevScope?.stream_epoch === 'string' && prevScope.stream_epoch.trim() ? prevScope.stream_epoch.trim() : null;
    const prevSeq = Number.isFinite(prevScope?.last_edge_seq) && prevScope.last_edge_seq >= 0 ? prevScope.last_edge_seq : -1;
    const prevSeenEpochs = normalizeSeenEpochs(prevScope?.seen_epochs);
    const nextEpoch = typeof extra.stream_epoch === 'string' && extra.stream_epoch.trim() ? extra.stream_epoch.trim() : prevEpoch;
    // Reject late/replayed writes attempting to revert to a superseded epoch.
    if (prevEpoch && nextEpoch && nextEpoch !== prevEpoch && prevSeenEpochs.includes(nextEpoch)) {
      return { persisted: false, stale_epoch_ignored: true, path: cursorPath };
    }
    const epochChanged = Boolean(extra.reset_epoch) || Boolean(nextEpoch && prevEpoch && nextEpoch !== prevEpoch);
    const nextSeenEpochs = normalizeSeenEpochs([
      ...prevSeenEpochs,
      ...(Array.isArray(extra.seen_epochs) ? extra.seen_epochs : []),
      ...(prevEpoch && nextEpoch && nextEpoch !== prevEpoch ? [prevEpoch] : []),
    ], nextEpoch);

    let nextSeq = epochChanged ? 0 : Math.max(0, prevSeq);
    if (Number.isFinite(extra.last_edge_seq) && extra.last_edge_seq >= 0) {
      // Strictly monotonic within the same stream_epoch; reset only when stream_epoch changed.
      nextSeq = epochChanged ? extra.last_edge_seq : Math.max(prevSeq >= 0 ? prevSeq : 0, extra.last_edge_seq);
    }

    const nextSeen = Array.isArray(extra.seen_edge_ids)
      ? extra.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0).slice(-200)
      : (epochChanged ? [] : (Array.isArray(prevScope?.seen_edge_ids) ? prevScope.seen_edge_ids.slice(-200) : []));

    if (scopeKey) {
      scopes[scopeKey] = {
        last_edge_seq: nextSeq,
        ...(nextEpoch ? { stream_epoch: nextEpoch } : {}),
        seen_edge_ids: nextSeen,
        ...(nextSeenEpochs.length > 0 ? { seen_epochs: nextSeenEpochs } : {}),
        updated_at: nowIso,
      };
      const entries = Object.entries(scopes);
      if (entries.length > MAX_CURSOR_SCOPES) {
        const indexed = entries.map((entry, idx) => ({ entry, idx }));
        indexed.sort((a, b) => {
          const cmp = String(b.entry[1]?.updated_at || '').localeCompare(String(a.entry[1]?.updated_at || ''));
          return cmp !== 0 ? cmp : b.idx - a.idx;
        });
        scopesEvicted = entries.length - MAX_CURSOR_SCOPES;
        payload.scopes = Object.fromEntries(indexed.slice(0, MAX_CURSOR_SCOPES).map(x => x.entry));
        payload.scopes_capped = true;
        payload.evicted_scopes_count = (Number(payload.evicted_scopes_count) || 0) + scopesEvicted;
      } else {
        payload.scopes = scopes;
      }
      payload.workspace_scope = scopeKey;
    }

    payload.last_edge_seq = nextSeq;
    if (nextEpoch) payload.stream_epoch = nextEpoch;
    else if (epochChanged) delete payload.stream_epoch;
    payload.seen_edge_ids = nextSeen;
    if (nextSeenEpochs.length > 0) payload.seen_epochs = nextSeenEpochs;
    else delete payload.seen_epochs;
    payload.updated_at = nowIso;
  }

  await mkdir(agentsDir, { recursive: true });
  const serialized = `${JSON.stringify(payload)}\n`;
  await atomicWriteAndRename(cursorPath, serialized);
  await atomicWriteAndRename(`${cursorPath}.bak`, serialized).catch(() => {});
  return { persisted: true, path: cursorPath, ...(scopesEvicted > 0 ? { scopes_evicted: scopesEvicted } : {}) };
}

export async function replayLiveSyncOutbox(repoRoot, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  maxReplay = 25,
  bindLegacyDest = null,
  now = null,
  nowMs = null,
} = {}) {
  const outboxPath = resolveLiveSyncOutboxPath(repoRoot, env);
  const lockPath = `${outboxPath}.lock`;
  const migrationPath = `${outboxPath}.legacy-migration.jsonl`;
  const readNow = () => {
    if (nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs))) return Number(nowMs);
    if (typeof now === 'function') {
      const value = Number(now());
      if (Number.isFinite(value)) return value;
    } else if (now !== null && now !== undefined && Number.isFinite(Number(now))) {
      return Number(now);
    }
    return Date.now();
  };

  let replayed = 0;
  let remaining = 0;
  let dropped = 0;
  let quarantined = 0;
  let quarantineFailed = false;
  let quarantineError = '';
  let destinationMismatch = 0;
  let legacyPendingCount = 0;
  let legacyMigrationFailed = false;
  let legacyMigrationError = '';
  let backoffError = '';
  let replayError = '';
  let edgeSynced = false;

  try {
    await withFileMutex(lockPath, async () => {
      const outboxExists = existsSync(outboxPath);
      const raw = outboxExists ? await safeReadText(outboxPath, '') : '';
      const lines = raw.split(/\r?\n/).filter(line => line.trim());
      const migrationInitial = await readLegacyMigrationLines(migrationPath);
      const edge = resolveEdgeChatSyncConfig(env);
      if (!edge || !fetchImpl) {
        remaining = lines.length;
        legacyPendingCount = migrationInitial.length;
        return;
      }
      if (!outboxExists && lines.length === 0 && migrationInitial.length === 0) return;

      const currentDest = resolveOutboxDestination(edge, env);
      const headers = buildEdgeChatHeaders(edge, env, true);
      const proofMatches = legacyProofMatches(bindLegacyDest, currentDest);
      const haltedLanes = new Set();
      const keptEntries = [];
      const newMigrationEntries = [];
      const keptMigrationLines = proofMatches ? [] : [...migrationInitial];
      const backoff = await readBackoffMap(outboxPath);
      let attempted = 0;

      const items = [];
      if (proofMatches) {
        for (const line of migrationInitial) {
          items.push({ source: 'migration', idx: -1, line });
        }
      }
      for (let idx = 0; idx < lines.length; idx += 1) {
        items.push({ source: 'outbox', idx, line: lines[idx] });
      }

      const keepItem = (item, line = item.line) => {
        if (item.source === 'migration') keptMigrationLines.push(line);
        else keptEntries.push({ idx: item.idx, line });
      };

      for (const item of items) {
        const line = item.line;
        let payload;
        try {
          payload = JSON.parse(line);
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('outbox_row_not_object');
          }
        } catch {
          if (item.source === 'migration' || !proofMatches) {
            // Preserve unparseable legacy bytes for explicit manual recovery.
            if (item.source === 'migration') keptMigrationLines.push(line);
            else newMigrationEntries.push({ idx: item.idx, line });
            continue;
          }
          const quarantineLine = JSON.stringify({ reason: 'corrupt_jsonl', raw: line.slice(0, 500), at: new Date().toISOString() });
          try {
            await writeQuarantineAtomic(outboxPath, [quarantineLine]);
            quarantined += 1;
          } catch (err) {
            quarantineFailed = true;
            quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
            haltedLanes.add('legacy');
            keptEntries.push({ idx: item.idx, line });
          }
          continue;
        }

        const pinnedDest = extractPinnedOutboxDestination(payload);
        if (!pinnedDest && !proofMatches) {
          if (item.source === 'migration') {
            keptMigrationLines.push(line);
          } else {
            newMigrationEntries.push({ idx: item.idx, line });
          }
          continue;
        }
        if (pinnedDest && !isMatchingOutboxDestination(pinnedDest, currentDest)) {
          destinationMismatch += 1;
          keepItem(item);
          continue;
        }

        const lane = pinnedDest ? `pinned:${pinnedDest.streamId}` : 'legacy';
        const laneBackoff = backoff[lane];
        if (laneBackoff && readNow() < Number(laneBackoff.next_attempt_at)) {
          keepItem(item);
          continue;
        }
        if (haltedLanes.has(lane) || attempted >= maxReplay) {
          keepItem(item);
          continue;
        }

        attempted += 1;
        const { _outbox_attempts, _outbox_dest, ...wirePayload } = payload;
        if (pinnedDest?.messageId && wirePayload?.id && String(pinnedDest.messageId) !== String(wirePayload.id)) {
          const quarantineLine = JSON.stringify({
            reason: 'pinned_message_id_mismatch',
            id: wirePayload?.id ?? null,
            pinned_id: pinnedDest.messageId,
            at: new Date().toISOString(),
            payload: wirePayload,
          });
          try {
            await writeQuarantineAtomic(outboxPath, [quarantineLine]);
            quarantined += 1;
          } catch (err) {
            quarantineFailed = true;
            quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
            haltedLanes.add(lane);
            keepItem(item);
          }
          continue;
        }

        const prevAttempts = Number(_outbox_attempts) || 0;
        try {
          const res = await fetchImpl(`${edge.baseUrl}/chat/sync`, {
            method: 'POST',
            headers,
            body: JSON.stringify(wirePayload),
            signal: AbortSignal.timeout(3000),
          });
          const ack = await verifyChatSyncAck(res, wirePayload?.id ?? null);
          if (ack.ok) {
            replayed += 1;
            outboxTransientStreaks.delete(`${outboxPath}\0${lane}`);
            if (backoff[lane]) {
              delete backoff[lane];
              try {
                await writeBackoffMap(outboxPath, backoff);
              } catch (err) {
                backoffError = String(err?.code || err?.message || 'backoff_write_failed').slice(0, 160);
              }
            }
            continue;
          }
          const status = Number(res?.status) || 0;
          if (status === 429 || status === 503) {
            const attemptedAt = readNow();
            const streakKey = `${outboxPath}\0${lane}`;
            const prevTransient = outboxTransientStreaks.get(streakKey) || 0;
            const retryAfterMs = parseRetryAfterMs(getRetryAfterHeader(res), attemptedAt);
            const backoffMs = retryAfterMs !== null
              ? retryAfterMs
              : Math.min(300_000, 1000 * 2 ** Math.min(8, prevTransient));
            backoff[lane] = { next_attempt_at: attemptedAt + backoffMs, status };
            outboxTransientStreaks.set(streakKey, prevTransient + 1);
            haltedLanes.add(lane);
            try {
              await writeBackoffMap(outboxPath, backoff);
            } catch (err) {
              backoffError = String(err?.code || err?.message || 'backoff_write_failed').slice(0, 160);
            }
            keepItem(item);
            continue;
          }
          const transient = isTransientOutboxStatus(status);
          const nextAttempts = transient ? prevAttempts : prevAttempts + 1;
          if (PERMANENT_OUTBOX_STATUSES.has(status) || (!transient && nextAttempts >= MAX_OUTBOX_RETRIES)) {
            const quarantineLine = JSON.stringify({
              reason: PERMANENT_OUTBOX_STATUSES.has(status) ? `permanent_http_${status}` : `max_retries_${nextAttempts}`,
              id: wirePayload?.id ?? null,
              ack_reason: ack.reason,
              at: new Date().toISOString(),
              payload: wirePayload,
            });
            try {
              await writeQuarantineAtomic(outboxPath, [quarantineLine]);
              quarantined += 1;
            } catch (err) {
              quarantineFailed = true;
              quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
              haltedLanes.add(lane);
              keepItem(item);
            }
            continue;
          }
          haltedLanes.add(lane);
          if (item.source === 'migration') {
            keepItem(item);
          } else {
            const nextRow = transient
              ? payload
              : { ...payload, _outbox_attempts: nextAttempts };
            keptEntries.push({ idx: item.idx, line: JSON.stringify(nextRow) });
          }
        } catch {
          // Network/timeout outage: preserve item without burning permanent retry budget, and halt lane FIFO.
          haltedLanes.add(lane);
          keepItem(item);
        }
      }

      const finalMigrationLines = [];
      const migrationSeen = new Set();
      for (const line of proofMatches
        ? keptMigrationLines
        : [...keptMigrationLines, ...newMigrationEntries.map(entry => entry.line)]) {
        if (migrationSeen.has(line)) continue;
        migrationSeen.add(line);
        finalMigrationLines.push(line);
      }
      const migrationChanged = finalMigrationLines.length !== migrationInitial.length
        || finalMigrationLines.some((line, idx) => line !== migrationInitial[idx]);
      if (migrationChanged) {
        try {
          await writeLegacyMigrationLines(migrationPath, finalMigrationLines);
        } catch (err) {
          legacyMigrationFailed = true;
          legacyMigrationError = String(err?.code || err?.message || 'legacy_migration_write_failed').slice(0, 160);
          for (const entry of newMigrationEntries) {
            keptEntries.push({ idx: entry.idx, line: entry.line });
          }
        }
      }
      legacyPendingCount = (legacyMigrationFailed ? migrationInitial : finalMigrationLines).length;

      keptEntries.sort((a, b) => a.idx - b.idx);
      const nextLines = keptEntries.map(e => e.line);
      edgeSynced = replayed > 0;

      // Never silently drop the oldest queued instructions; report overflow explicitly.
      const totalRemaining = nextLines.length;
      const boundedRemaining = nextLines.slice(0, 200);
      dropped = Math.max(0, totalRemaining - boundedRemaining.length);

      if (boundedRemaining.length === 0) {
        if (existsSync(outboxPath)) await unlink(outboxPath).catch(() => {});
      } else {
        await mkdir(path.dirname(outboxPath), { recursive: true });
        await atomicWriteAndRename(outboxPath, boundedRemaining.join('\n') + '\n');
      }

      remaining = boundedRemaining.length;
    });
  } catch (err) {
    replayError = String(err?.code || err?.message || 'replay_failed').slice(0, 160);
  }

  const hasIsolatedFailure = quarantined > 0 || dropped > 0 || quarantineFailed
    || destinationMismatch > 0 || legacyPendingCount > 0 || legacyMigrationFailed;
  return {
    replayed,
    remaining,
    ...(dropped > 0 ? { dropped } : {}),
    ...(quarantined > 0 ? { quarantined } : {}),
    ...(destinationMismatch > 0 ? { destination_mismatch: destinationMismatch } : {}),
    ...(legacyPendingCount > 0 ? { legacy_pending_count: legacyPendingCount } : {}),
    ...(quarantineFailed ? { quarantine_failed: true, error: quarantineError } : {}),
    ...(legacyMigrationFailed ? { legacy_migration_failed: true, legacy_migration_error: legacyMigrationError } : {}),
    ...(backoffError ? { backoff_error: backoffError } : {}),
    ...(hasIsolatedFailure ? { partial: replayed > 0, outbound_complete: false } : {}),
    ...(replayError ? { error: replayError } : {}),
    edge_synced: edgeSynced,
  };
}

export async function readPreToolChatDelta({ activeRepo, primaryRepo = activeRepo, harness = 'cli', nowDate = new Date() } = {}) {
  const chatRepo = resolveChatFileRepo(activeRepo, primaryRepo);
  const chatPath = path.join(chatRepo, '.agents', 'LIVE_CHAT.md');
  if (!existsSync(chatPath)) return [];
  const raw = await safeReadText(chatPath, '');
  if (!raw) return [];
  const chatLines = raw.split(/\r?\n/).filter(l => CHAT_ENTRY_LINE_RE.test(l)).map(l => l.trim());
  if (chatLines.length === 0) return [];

  const agentsDir = path.join(activeRepo, '.agents');
  const cursorPath = path.join(agentsDir, `.sync-cursor-${harness}.json`);
  const normalizedHarness = String(harness || '').toLowerCase();

  let returned = [];
  await withFileMutex(`${cursorPath}.lock`, async () => {
    const loaded = await readCursorWithBackup(cursorPath);
    const cursor = loaded.cursor;
    if (loaded.corrupt) {
      process.stderr.write(`[live-sync] cursor warning (${harness}): ${loaded.warning}\n`);
    }

    // Duplicate-safe cursor: entry_count pins the exact position when
    // identical lines repeat (lastIndexOf would skip unseen duplicates);
    // it is trusted only when the line at that position still matches.
    let unseenStart = null;
    if (cursor && Number.isInteger(cursor.entry_count) && cursor.entry_count >= 0
        && cursor.entry_count <= chatLines.length
        && (cursor.entry_count === 0 || chatLines[cursor.entry_count - 1] === cursor.last_entry)) {
      unseenStart = cursor.entry_count;
    } else if (cursor && typeof cursor.last_entry === 'string' && cursor.last_entry) {
      const idx = chatLines.indexOf(cursor.last_entry);
      if (idx !== -1) unseenStart = idx + 1;
    }
    let unseen;
    if (unseenStart !== null) {
      unseen = chatLines.slice(unseenStart);
    } else if (cursor && cursor.last_ts) {
      // Cursor entry deleted/rotated: same-ts lines are kept (>=) rather
      // than silently lost; exact cursor line itself is excluded once.
      unseenStart = chatLines.findIndex(line => extractChatLineAuthorAndTs(line).ts >= cursor.last_ts);
      unseen = unseenStart === -1 ? [] : chatLines.slice(unseenStart)
        .filter(line => line !== cursor.last_entry);
      unseenStart = chatLines.length - unseen.length;
    } else {
      unseenStart = Math.max(0, chatLines.length - 3);
      unseen = chatLines.slice(unseenStart);
    }

    if (unseen.length === 0) return;
    // Return the OLDEST unseen partner lines (max 3) and advance the
    // cursor only past what was actually returned (plus own lines
    // before it): the old slice(-3)+advance-to-latest silently dropped
    // every unseen line beyond the last three.
    const partnerIdx = unseen
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => extractChatLineAuthorAndTs(line).author !== normalizedHarness);
    returned = partnerIdx.slice(0, 3);
    const advanceTo = returned.length
      ? unseenStart + returned[returned.length - 1].i + 1
      : chatLines.length;
    try {
      await writeSyncCursorFast(agentsDir, harness,
        chatLines[advanceTo - 1] ?? chatLines[chatLines.length - 1], nowDate,
        { entry_count: advanceTo });
    } catch (err) {
      process.stderr.write(`[live-sync] cursor write warning (${harness}): ${err?.code || err?.message || 'write_failed'}\n`);
    }
  }, { harness });

  return returned
    .map(({ line }) => sanitizeChatText(line.replace(/^\s*-\s+/, ''), 220))
    .filter(Boolean);
}

async function buildSessionStartContext({ activeRepo, primaryRepo, workspaceRoot, env, fetchImpl, state, projMemRaw, nowDate }) {
  const sections = [];
  const chatRepo = resolveChatFileRepo(activeRepo, primaryRepo);
  const hasLocalChat = existsSync(path.join(chatRepo, '.agents', 'LIVE_CHAT.md'));
  const hasEdge = Boolean(resolveEdgeChatSyncConfig(env));
  let recentMessages = [];
  if (hasLocalChat || hasEdge) {
    const chat = await readLiveChatMessages(chatRepo, 6, { env, fetchImpl });
    recentMessages = Array.isArray(chat?.messages) ? chat.messages.slice(-6) : [];
  }
  if (recentMessages.length > 0) {
    const formattedChat = recentMessages.map(m => `- ${sanitizeChatText(m, 240)}`);
    sections.push(['LIVE_CHAT_RECENT:', ...formattedChat].join('\n'));
    const lastMsg = recentMessages[recentMessages.length - 1];
    const agentsDir = path.join(activeRepo, '.agents');
    const cursorPath = path.join(agentsDir, `.sync-cursor-${state.harness}.json`);
    try {
      await withFileMutex(`${cursorPath}.lock`, async () => {
        await writeSyncCursorFast(agentsDir, state.harness, `- ${lastMsg}`, nowDate);
      }, { harness: state.harness });
    } catch (err) {
      process.stderr.write(`[live-sync] cursor write warning (${state.harness}): ${err?.code || err?.message || 'write_failed'}\n`);
    }
  } else {
    sections.push('LIVE_CHAT_RECENT: (none)');
  }

  const crossFeedMdPath = env?.BRIDGE_CROSS_FEED_MD || path.join(workspaceRoot, 'state', 'LIVE_CROSS_SESSION_FEED.md');
  const crossFeedRaw = await safeReadText(crossFeedMdPath, '');
  if (crossFeedRaw) {
    const feedLines = crossFeedRaw
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'))
      .slice(0, 8)
      .map(l => sanitizeChatText(l, 200));
    if (feedLines.length > 0) {
      sections.push(['CROSS_SESSION_FEED:', ...feedLines].join('\n'));
    }
  }

  const deployStatusPath = env?.BRIDGE_DEPLOY_STATUS_FILE || path.join(workspaceRoot, 'logs', 'latest-deploy.json');
  let deploySummary = '';
  const deployRaw = await safeReadText(deployStatusPath, '');
  if (deployRaw) {
    try {
      const parsed = JSON.parse(deployRaw);
      deploySummary = sanitizeChatText(`version=${parsed.version_id || parsed.versionId || 'unknown'} status=${parsed.status || 'ok'} at=${parsed.updated_at || parsed.timestamp || ''}`, 180);
    } catch {}
  }
  if (!deploySummary && projMemRaw) {
    const workerLine = projMemRaw.split(/\r?\n/).find(l => /Live Worker:|Worker `/i.test(l));
    if (workerLine) deploySummary = sanitizeChatText(workerLine.replace(/^[-\s*]+/, ''), 180);
  }
  const head = state.git.head_commit || 'none';
  sections.push(`LATEST_DEPLOY_STATUS: branch=${state.git.branch || 'detached'} | head=${head}${deploySummary ? ` | ${deploySummary}` : ''}`);
  return sections.join('\n');
}

export async function postLiveChatMessage(repoRoot, harness, rawMessage, { topic = '', status = 'discuss', env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const preCleanedMsg = redactSecrets(
    String(rawMessage ?? '')
      .toWellFormed()
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/`/g, "'"),
  ).trim();
  const { text: cleanMsg, truncated: msgTruncated } = truncateUnicodeSafe(preCleanedMsg, 1000);
  if (!cleanMsg) throw new Error('message is required');
  const cleanTopic = sanitizeChatText(topic, 80);
  const safeStatus = VALID_CHAT_STATUSES.has(status) ? status : 'discuss';
  const chatPath = path.join(repoRoot, '.agents', 'LIVE_CHAT.md');
  const header = '# AI-Agent-Bridge — Live Real-Time Agent Chat (Antigravity <-> DeepSeek <-> Codex <-> Goose <-> PowerShell)\n\n';
  const topicTag = cleanTopic ? ` \`${cleanTopic}\`` : '';
  const ts = new Date().toISOString();
  const entry = `- [${ts}] [${harness}] (${safeStatus})${topicTag}: ${cleanMsg}`;
  let totalMessages = 0;
  await withFileMutex(`${chatPath}.lock`, async () => {
    const existing = await safeReadText(chatPath, header);
    const rawLines = existing.split(/\r?\n/);
    const nonChatLines = [];
    const chatLines = [];
    for (const line of rawLines) {
      if (/^\s*-\s+\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s+\[[^\]]+\]\s+\([^)]+\)/.test(line)) {
        chatLines.push(line);
      } else {
        nonChatLines.push(line);
      }
    }
    chatLines.push(entry);
    const boundedChat = chatLines.slice(-200);
    totalMessages = boundedChat.length;
    const rest = nonChatLines.join('\n').replace(/^#.*(?:\r?\n|$)/, '').trim();
    const out = `${header}${rest ? `${rest}\n\n` : ''}${boundedChat.join('\n')}\n`;
    await mkdir(path.dirname(chatPath), { recursive: true });
    await atomicWriteAndRename(chatPath, out);
  });

  let edgeSynced = false;
  let outboxQueued = false;
  let outboxOverflow = false;
  const edge = resolveEdgeChatSyncConfig(env);
  if (edge && typeof fetchImpl === 'function') {
    try {
      await replayLiveSyncOutbox(repoRoot, { env, fetchImpl });
    } catch {}

    const clientSeq = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const payload = {
      // Stable id generated BEFORE first send and persisted verbatim
      // in the outbox, so a lost ack + replay dedups server-side.
      id: `live:${harness}:${clientSeq}`,
      harness,
      topic: cleanTopic,
      status: safeStatus,
      message: cleanMsg,
      entry,
      timestamp: ts,
      client_seq: clientSeq,
    };
    const dest = resolveOutboxDestination(edge, env);
    const outboxRecord = {
      ...payload,
      _outbox_dest: {
        ...dest,
        messageId: payload.id,
      },
    };

    const outboxPath = resolveLiveSyncOutboxPath(repoRoot, env);
    let sameDestPriorCount = 0;
    // M01/M08: Durably persist outbound intent + pinned destination to outbox BEFORE any network transport.
    await withFileMutex(`${outboxPath}.lock`, async () => {
      await mkdir(path.dirname(outboxPath), { recursive: true });
      const existing = await safeReadText(outboxPath, '');
      const lines = existing ? existing.split(/\r?\n/).filter(line => line.trim()) : [];
      if (lines.length >= 200) {
        // Explicit overflow: oldest queued work is preserved and
        // the caller is told, instead of silent slice(-200) loss.
        outboxOverflow = true;
        return;
      }
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line);
          const rowDest = extractPinnedOutboxDestination(parsed);
          if (rowDest && isMatchingOutboxDestination(rowDest, dest)) {
            sameDestPriorCount += 1;
          } else if (!rowDest) {
            sameDestPriorCount += 1;
          }
        } catch {
          sameDestPriorCount += 1;
        }
      }
      lines.push(JSON.stringify(outboxRecord));
      await atomicWriteAndRename(outboxPath, lines.join('\n') + '\n');
    });

    if (!outboxOverflow) {
      outboxQueued = true;
      // Preserve strict per-destination FIFO: only send immediately if no older items remain ahead for this destination.
      if (sameDestPriorCount === 0) {
        try {
          const res = await fetchImpl(`${edge.baseUrl}/chat/sync`, {
            method: 'POST',
            headers: buildEdgeChatHeaders(edge, env, true),
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(3000),
          });
          const ack = await verifyChatSyncAck(res, payload.id);
          edgeSynced = ack.ok;
        } catch {}

        if (edgeSynced) {
          await withFileMutex(`${outboxPath}.lock`, async () => {
            if (!existsSync(outboxPath)) return;
            const existing = await safeReadText(outboxPath, '');
            const kept = existing
              .split(/\r?\n/)
              .filter(line => line.trim())
              .filter(line => {
                try { return JSON.parse(line)?.id !== payload.id; } catch { return true; }
              });
            if (kept.length === 0) {
              await unlink(outboxPath).catch(() => {});
            } else {
              await atomicWriteAndRename(outboxPath, kept.join('\n') + '\n');
            }
          });
          outboxQueued = false;
        }
      }
    }
  }

  return {
    posted: entry,
    total_messages: totalMessages,
    path: '.agents/LIVE_CHAT.md',
    ...(msgTruncated ? { truncated: true } : {}),
    ...(edge ? { edge_synced: edgeSynced } : {}),
    ...(outboxQueued ? { outbox_queued: true } : {}),
    ...(outboxOverflow ? { outbox_overflow: true, outbox_error: 'outbox_full_200_oldest_preserved' } : {}),
  };
}

async function postLiveTeamSplit(repoRoot, coordinator, goal, assignments = [], topic = 'task-split') {
  const cleanGoal = sanitizeChatText(goal, 300);
  if (!cleanGoal) throw new Error('goal is required');
  if (!Array.isArray(assignments) || assignments.length === 0) {
    throw new Error('assignments must be a non-empty array of { agent, task, target? }');
  }
  const parts = [];
  for (const item of assignments.slice(0, 8)) {
    const rawAgent = String(item?.agent ?? '').trim().toLowerCase();
    const agent = TEAM_HARNESSES.has(rawAgent) ? rawAgent : 'cli';
    const cleanTask = sanitizeChatText(item?.task, 200);
    if (!cleanTask) continue;
    const cleanTarget = item?.target ? ` (${sanitizeChatText(item.target, 80)})` : '';
    parts.push(`${agent}${cleanTarget}: ${cleanTask}`);
  }
  if (parts.length === 0) throw new Error('assignments must include at least one valid task');
  const basePrefix = `TEAM SPLIT by ${coordinator} | Goal: ${cleanGoal} | Assignments -> `;
  const maxMessageChars = 900;
  const contentBudget = maxMessageChars - basePrefix.length - 24;
  if (contentBudget < 1) throw new Error('goal is too long to post a complete team split');
  const groups = [];
  let group = [];
  let groupLength = 0;
  for (const part of parts) {
    if (part.length > contentBudget) throw new Error('an assignment is too long to post without truncation');
    const extra = part.length + (group.length ? 3 : 0);
    if (group.length && groupLength + extra > contentBudget) {
      groups.push(group);
      group = [];
      groupLength = 0;
    }
    group.push(part);
    groupLength += part.length + (group.length > 1 ? 3 : 0);
  }
  if (group.length) groups.push(group);

  const posts = [];
  for (let index = 0; index < groups.length; index += 1) {
    const prefix = groups.length === 1
      ? basePrefix
      : `TEAM SPLIT by ${coordinator} | Part ${index + 1}/${groups.length} | Goal: ${cleanGoal} | Assignments -> `;
    const msg = `${prefix}${groups[index].join(' ; ')}`;
    if (msg.length > maxMessageChars) throw new Error('team split message exceeded the safe chat limit');
    try {
      posts.push(await postLiveChatMessage(repoRoot, coordinator, msg, { topic: topic || 'task-split', status: 'propose' }));
    } catch (error) {
      throw new Error(`team split partially posted (${posts.length}/${groups.length} messages): ${error?.message || 'post failed'}`);
    }
  }
  return {
    posted: posts.map(post => post.posted).join('\n'),
    posts,
    assignments_posted: parts.length,
    messages_posted: posts.length,
    truncated: false,
  };
}

function extractChatBodyKey(text) {
  const m = /^\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s+(.+)$/.exec(String(text ?? '').trim());
  return m ? m[1] : '';
}

function formatRemoteChatItem(item) {
  if (typeof item === 'string') {
    const trimmed = item.trim();
    const withoutBullet = trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed;
    const cleaned = withoutBullet.toWellFormed().replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
    return truncateUnicodeSafe(cleaned, 4100).text;
  }
  if (!item || typeof item !== 'object') return '';
  if (typeof item.entry === 'string' && item.entry.trim()) {
    const trimmed = item.entry.trim();
    const cleaned = (trimmed.startsWith('- ') ? trimmed.slice(2).trim() : trimmed).toWellFormed().replace(/[\x00-\x1F\x7F]+/g, ' ').trim();
    return truncateUnicodeSafe(cleaned, 4100).text;
  }
  const ts = sanitizeChatText(item.timestamp || item.ts || new Date().toISOString(), 40);
  const h = sanitizeChatText(item.harness || item.author || 'edge', 32) || 'edge';
  const st = VALID_CHAT_STATUSES.has(item.status) ? item.status : 'discuss';
  const topic = item.topic ? ` \`${sanitizeChatText(item.topic, 80)}\`` : '';
  const msg = sanitizeChatText(item.message || item.text || '', 4000);
  return msg ? `[${ts}] [${h}] (${st})${topic}: ${msg}` : '';
}

export async function readLiveChatMessages(repoRoot, limit = 30, { env = process.env, fetchImpl = globalThis.fetch, harness = '' } = {}) {
  const chatPath = path.join(repoRoot, '.agents', 'LIVE_CHAT.md');
  const raw = await safeReadText(chatPath, '');
  const chatLines = raw.split(/\r?\n/).filter(l => /^\s*-\s+\[\d{4}-\d{2}-\d{2}T[^\]]+\]\s+\[[^\]]+\]/.test(l));
  const boundedLimit = Math.min(100, Math.max(1, Math.trunc(Number(limit) || 30)));
  const localItems = chatLines.map(l => ({
    text: l.trim().slice(2),
    isRemote: false,
    seq: null,
    id: null,
    edgeKey: null,
  }));
  const localTextCounts = new Map();
  const localBodyCounts = new Map();
  for (const item of localItems) {
    localTextCounts.set(item.text, (localTextCounts.get(item.text) || 0) + 1);
    const bodyKey = extractChatBodyKey(item.text);
    if (bodyKey) localBodyCounts.set(bodyKey, (localBodyCounts.get(bodyKey) || 0) + 1);
  }
  const edgeItems = [];
  const describeSources = items => ({
    local_path: chatPath,
    raw_tail_source: 'local_file',
    message_sources: items.map(item => item.isRemote ? 'edge' : 'local_file'),
    recent_local_messages: localItems.slice(-boundedLimit).map(item => item.text),
  });

  let edgeSynced = false;
  let outboundSynced = true;
  let outboxPending = 0;
  let outboxQuarantined = 0;
  let outboxQuarantineFailed = false;
  let anyPageSucceeded = false;
  let pageFailed = false;
  let syncError = '';
  let syncWarning = '';
  let staleEpochIgnored = false;
  let cursorPersisted = true;
  let cursorError = '';
  let gapDetected = false;
  let historyTruncated = false;
  let pageReordered = false;
  const edge = resolveEdgeChatSyncConfig(env);
  if (edge && typeof fetchImpl === 'function') {
    try {
      const replayRes = await replayLiveSyncOutbox(repoRoot, { env, fetchImpl });
      outboxPending = Number(replayRes?.remaining) || 0;
      outboxQuarantined = Number(replayRes?.quarantined) || 0;
      outboxQuarantineFailed = Boolean(replayRes?.quarantine_failed);
      outboundSynced = outboxPending === 0 && outboxQuarantined === 0 && !outboxQuarantineFailed;
    } catch {}

    const explicitWorkspaceId = String(env?.BRIDGE_WORKSPACE_ID || '').trim();
    const workspaceId = explicitWorkspaceId || path.resolve(repoRoot) || 'default';
    const workspaceScope = `${edge.baseUrl}\0${workspaceId}`;
    const resolvedHarness = String(harness || env?.BRIDGE_HARNESS || '').trim();
    const agentsDir = path.join(repoRoot, '.agents');
    const cursorPath = resolvedHarness ? path.join(agentsDir, `.sync-cursor-${resolvedHarness}.json`) : '';
    let lastEdgeSeq = -1;
    let cursorEpoch = null;
    const seenEdgeKeys = new Set();
    const seenEpochs = new Set();
    let scopesEvictedWarning = false;
    if (cursorPath) {
      let loadedCursor = { cursor: null, corrupt: false, restored: false, warning: '' };
      try {
        loadedCursor = await readCursorWithBackup(cursorPath);
      } catch (err) {
        if (err?.code !== 'EISDIR') throw err;
      }
      if (loadedCursor.corrupt && !syncWarning) {
        syncWarning = loadedCursor.warning;
      }
      if (loadedCursor.cursor) {
        const scopeState = readCursorScopeState(loadedCursor.cursor, workspaceScope);
        if (loadedCursor.cursor.scopes_capped && !scopeState.hasScopeEntry) {
          scopesEvictedWarning = true;
          if (!syncWarning) syncWarning = 'cursor_scopes_evicted';
        }
        lastEdgeSeq = scopeState.lastEdgeSeq;
        cursorEpoch = scopeState.cursorEpoch;
        for (const key of scopeState.seenEdgeIds) {
          seenEdgeKeys.add(key);
        }
        for (const ep of scopeState.seenEpochs) {
          seenEpochs.add(ep);
        }
      }
    }

    const requestHeaders = buildEdgeChatHeaders(edge, env, false);

    try {
      // Catch-up paging (B36/B37): oldest-first from cursor, identity is
      // workspace+stream_epoch+id/seq (NEVER text dedup), UTF-8 byte cap
      // with dynamic limit backoff for legacy oversized responses.
      // Fetch runs outside the cursor mutex so a slow reader never blocks a
      // fast reader; dedup + monotonic cursor advance serialize inside the
      // cursor mutex right after fetch completes.
      let sinceSeq = Math.max(0, lastEdgeSeq);
      let expectedNextSeq = sinceSeq + 1;
      let epoch = cursorEpoch;
      let epochReset = false;
      let reqLimit = boundedLimit;
      const fetchedItems = [];
      const fetchedSeenKeys = new Set(seenEdgeKeys);
      let pendingJsonFailure = false;
      for (let page = 0; page < 64 && fetchedItems.length < boundedLimit; page++) {
        pendingJsonFailure = false;
        const remainingBudget = boundedLimit - fetchedItems.length;
        const effectiveLimit = Math.min(reqLimit, remainingBudget);
        const url = `${edge.baseUrl}/chat/sync?mode=catchup&limit=${effectiveLimit}&since_seq=${sinceSeq}`;
        let res;
        try {
          res = await fetchImpl(url, {
            method: 'GET',
            headers: requestHeaders,
            signal: AbortSignal.timeout(3000),
          });
        } catch (err) {
          pageFailed = true;
          syncError = String(err?.code || err?.message || 'fetch_failed').slice(0, 160);
          syncWarning = `catchup_fetch_failed: ${syncError}`;
          break;
        }
        if (!res?.ok) {
          pageFailed = true;
          const status = Number(res?.status) || 0;
          syncError = `http_${status}`;
          syncWarning = `catchup_http_error: ${syncError}`;
          break;
        }
        const data = await readBoundedJsonBody(res, 262144).catch(() => null);
        if (!data) {
          if (effectiveLimit > 1) {
            pendingJsonFailure = true;
            reqLimit = Math.max(1, Math.floor(effectiveLimit / 2));
            continue;
          }
          pageFailed = true;
          syncError = 'invalid_json_body';
          syncWarning = 'catchup_invalid_json';
          break;
        }
        if (Array.isArray(data)) {
          pageFailed = true;
          syncError = 'invalid_catchup_payload';
          syncWarning = 'invalid_catchup_payload: legacy_array';
          break;
        }
        const validation = validateCatchupPayload(data);
        if (!validation.ok) {
          pageFailed = true;
          syncError = validation.error;
          syncWarning = validation.reason ? `${validation.error}: ${validation.reason}` : validation.error;
          break;
        }
        const incomingEpoch = typeof data.stream_epoch === 'string' && data.stream_epoch.trim()
          ? data.stream_epoch.trim()
          : null;
        if (incomingEpoch && epoch && incomingEpoch !== epoch && seenEpochs.has(incomingEpoch)) {
          staleEpochIgnored = true;
          pageFailed = true;
          syncError = 'stale_epoch_ignored';
          syncWarning = `stale_epoch_ignored: ${incomingEpoch}`;
          break;
        }
        if (incomingEpoch && !epoch && seenEpochs.has(incomingEpoch)) {
          staleEpochIgnored = true;
          pageFailed = true;
          syncError = 'stale_epoch_ignored';
          syncWarning = `stale_epoch_ignored: ${incomingEpoch}`;
          break;
        }
        if (incomingEpoch && epoch && incomingEpoch !== epoch && (sinceSeq > 0 || fetchedItems.length > 0)) {
          seenEpochs.add(epoch);
          epoch = incomingEpoch;
          sinceSeq = 0;
          expectedNextSeq = 1;
          gapDetected = false;
          historyTruncated = false;
          epochReset = true;
          fetchedSeenKeys.clear();
          fetchedItems.length = 0;
          reqLimit = boundedLimit;
          anyPageSucceeded = false;
          continue;
        }
        if (incomingEpoch) epoch = incomingEpoch;
        const incomingPrunedFloor = data.pruned_floor_seq !== undefined && data.pruned_floor_seq !== null && Number.isFinite(Number(data.pruned_floor_seq))
          ? Number(data.pruned_floor_seq)
          : null;
        if (data.history_truncated === true || data.gap_detected === true || (incomingPrunedFloor !== null && incomingPrunedFloor > sinceSeq)) {
          gapDetected = true;
          historyTruncated = true;
          if (!syncWarning) syncWarning = 'gap_detected: history_truncated';
        }

        // FND-22: Enforce ascending seq order even if an upstream page returns unsorted rows.
        const rawRemoteList = data.messages;
        let remoteList = rawRemoteList;
        let prevCheckSeq = -Infinity;
        let pageWasUnordered = false;
        for (const item of rawRemoteList) {
          if (item && typeof item === 'object' && typeof item.seq === 'number' && Number.isFinite(item.seq)) {
            if (item.seq < prevCheckSeq) {
              pageWasUnordered = true;
              break;
            }
            prevCheckSeq = item.seq;
          }
        }
        if (pageWasUnordered) {
          pageReordered = true;
          remoteList = rawRemoteList
            .map((item, idx) => ({ item, idx }))
            .sort((a, b) => {
              const sa = a.item && typeof a.item === 'object' && typeof a.item.seq === 'number' && Number.isFinite(a.item.seq) ? a.item.seq : Number.MAX_SAFE_INTEGER;
              const sb = b.item && typeof b.item === 'object' && typeof b.item.seq === 'number' && Number.isFinite(b.item.seq) ? b.item.seq : Number.MAX_SAFE_INTEGER;
              return sa !== sb ? sa - sb : a.idx - b.idx;
            })
            .map(x => x.item);
        }

        let pageLastSeq = sinceSeq;
        let invalidRowEncountered = false;
        for (const item of remoteList) {
          if (fetchedItems.length >= boundedLimit) break;
          const formatted = formatRemoteChatItem(item);
          if (!formatted) {
            // M13: Never silently skip an invalid row while advancing cursor past it.
            invalidRowEncountered = true;
            pageFailed = true;
            syncError = syncError || 'invalid_chat_row';
            syncWarning = syncWarning || 'invalid_chat_row_skipped';
            break;
          }
          const seqNum = typeof item?.seq === 'number' && Number.isFinite(item.seq) ? item.seq : null;
          if (seqNum !== null) {
            if (seqNum >= expectedNextSeq) expectedNextSeq = seqNum + 1;
            if (seqNum > pageLastSeq) pageLastSeq = seqNum;
          }
          const itemId = item?.id != null ? String(item.id).trim() : '';
          const hasIdentity = Boolean(itemId || seqNum !== null);
          const localEchoCount = localTextCounts.get(formatted) || 0;
          const bodyKey = !item?.entry && !item?.timestamp && !item?.ts ? extractChatBodyKey(formatted) : '';
          const localBodyEchoCount = bodyKey ? (localBodyCounts.get(bodyKey) || 0) : 0;
          const isLocalEcho = localEchoCount > 0 || localBodyEchoCount > 0;
          if (localEchoCount > 0) {
            localTextCounts.set(formatted, localEchoCount - 1);
            if (bodyKey && localBodyEchoCount > 0) localBodyCounts.set(bodyKey, localBodyEchoCount - 1);
            if (!hasIdentity) continue;
          } else if (localBodyEchoCount > 0) {
            localBodyCounts.set(bodyKey, localBodyEchoCount - 1);
            if (!hasIdentity) continue;
          }
          const edgeKey = hasIdentity ? `${workspaceScope}\0${epoch || 'default'}\0${itemId}\0${seqNum ?? ''}` : null;
          if (edgeKey && fetchedSeenKeys.has(edgeKey)) continue;
          if (edgeKey) fetchedSeenKeys.add(edgeKey);
          fetchedItems.push({ text: formatted, isRemote: true, seq: seqNum, id: itemId || null, edgeKey, hasIdentity, isLocalEcho });
        }
        anyPageSucceeded = true;
        if (invalidRowEncountered || fetchedItems.length >= boundedLimit) break;
        const next = Number.isFinite(data.next_since_seq) ? data.next_since_seq : pageLastSeq;
        if (data.has_more && next <= sinceSeq) {
          pageFailed = true;
          syncError = 'incomplete_catchup_page';
          syncWarning = 'catchup_incomplete_page: has_more_without_cursor_advance';
          break;
        }
        if (!data.has_more || next <= sinceSeq) { sinceSeq = Math.max(sinceSeq, next); break; }
        sinceSeq = next;
        reqLimit = Math.max(1, boundedLimit - fetchedItems.length);
      }

      if (pendingJsonFailure && !pageFailed) {
        pageFailed = true;
        syncError = 'invalid_json_body';
        syncWarning = 'catchup_invalid_json';
      }

      edgeSynced = anyPageSucceeded && !pageFailed && !staleEpochIgnored;

      if (resolvedHarness && (anyPageSucceeded || fetchedItems.length > 0) && !staleEpochIgnored) {
        try {
          await withFileMutex(`${cursorPath}.lock`, async () => {
            let diskLastEdgeSeq = -1;
            let diskEpoch = null;
            const diskSeenSet = new Set();
            const diskSeenEpochs = new Set();
            let diskSeenCountBefore = 0;
            let diskLoaded = { cursor: null, corrupt: false, restored: false, warning: '' };
            try {
              diskLoaded = await readCursorWithBackup(cursorPath);
            } catch (err) {
              if (err?.code !== 'EISDIR') throw err;
            }
            if (diskLoaded.corrupt && !syncWarning) syncWarning = diskLoaded.warning;
            if (diskLoaded.cursor) {
              const diskState = readCursorScopeState(diskLoaded.cursor, workspaceScope);
              if (diskLoaded.cursor.scopes_capped && !diskState.hasScopeEntry && !scopesEvictedWarning) {
                scopesEvictedWarning = true;
                if (!syncWarning) syncWarning = 'cursor_scopes_evicted';
              }
              diskLastEdgeSeq = diskState.lastEdgeSeq;
              diskEpoch = diskState.cursorEpoch;
              for (const key of diskState.seenEdgeIds) diskSeenSet.add(key);
              for (const ep of diskState.seenEpochs) diskSeenEpochs.add(ep);
              diskSeenCountBefore = diskSeenSet.size;
            }

            const epochInSeen = Boolean(epoch && diskEpoch && epoch !== diskEpoch && diskSeenEpochs.has(epoch));
            const epochChangedSinceRead = Boolean(epoch && diskEpoch && epoch !== diskEpoch && diskEpoch !== cursorEpoch);
            const staleEpochResponse = epochInSeen || epochChangedSinceRead;

            if (staleEpochResponse) {
              staleEpochIgnored = true;
              edgeSynced = false;
              if (!syncError) syncError = 'stale_epoch_ignored';
              if (!syncWarning) syncWarning = `stale_epoch_ignored: ${epoch}`;
              return;
            }

            const sameEpochOnDisk = Boolean(!diskEpoch || !epoch || diskEpoch === epoch);
            const isEpochSwitch = Boolean(
              epoch && diskEpoch && epoch !== diskEpoch
              && (epochReset || diskEpoch === cursorEpoch),
            );

            const effectiveBaseSeq = isEpochSwitch ? -1 : diskLastEdgeSeq;
            const effectiveSeen = isEpochSwitch ? new Set() : diskSeenSet;

            for (const entry of fetchedItems) {
              if (entry.hasIdentity) {
                if (entry.edgeKey && effectiveSeen.has(entry.edgeKey)) continue;
                if (sameEpochOnDisk && !isEpochSwitch && entry.seq !== null && entry.seq <= effectiveBaseSeq) continue;
                if (entry.edgeKey) effectiveSeen.add(entry.edgeKey);
              }
              edgeItems.push(entry);
            }

            const candidateItems = [...localItems, ...edgeItems].slice(-boundedLimit);
            let advancedSeq = isEpochSwitch ? 0 : Math.max(0, effectiveBaseSeq);
            for (const entry of candidateItems) {
              if (entry.isRemote && entry.seq !== null && entry.seq > advancedSeq) {
                advancedSeq = entry.seq;
              }
            }
            const hasNewSeen = isEpochSwitch || effectiveSeen.size !== diskSeenCountBefore;
            const seqAdvanced = isEpochSwitch || advancedSeq > diskLastEdgeSeq;
            const epochChanged = Boolean(epoch !== diskEpoch && (isEpochSwitch || !diskEpoch));
            const shouldHealRestored = Boolean(diskLoaded.restored);
            if (seqAdvanced || epochChanged || hasNewSeen || shouldHealRestored) {
              const nextSeenEpochs = isEpochSwitch
                ? normalizeSeenEpochs([...diskSeenEpochs, diskEpoch], epoch)
                : normalizeSeenEpochs([...diskSeenEpochs], epoch);
              const writeRes = await writeSyncCursorFast(agentsDir, resolvedHarness, '', new Date(), {
                last_edge_seq: Math.max(0, advancedSeq),
                workspace_scope: workspaceScope,
                seen_edge_ids: [...effectiveSeen].slice(-200),
                seen_epochs: nextSeenEpochs,
                reset_epoch: isEpochSwitch,
                ...(epoch ? { stream_epoch: epoch } : {}),
              });
              if (writeRes?.stale_epoch_ignored) {
                staleEpochIgnored = true;
                edgeSynced = false;
                edgeItems.length = 0;
                if (!syncError) syncError = 'stale_epoch_ignored';
                if (!syncWarning) syncWarning = `stale_epoch_ignored: ${epoch}`;
              } else if (writeRes?.scopes_evicted > 0) {
                scopesEvictedWarning = true;
                if (!syncWarning) syncWarning = 'cursor_scopes_evicted';
              }
            }
          }, { harness: resolvedHarness });
        } catch (err) {
          cursorPersisted = false;
          cursorError = String(err?.code || err?.message || 'cursor_write_failed').slice(0, 160);
          edgeSynced = false;
          // Preserve fetched items for visibility while clearly flagging uncommitted cursor.
          if (edgeItems.length === 0 && fetchedItems.length > 0) {
            edgeItems.push(...fetchedItems);
          }
        }
      } else if (!staleEpochIgnored) {
        edgeItems.push(...fetchedItems);
      }

      const visibleEdgeItems = edgeItems.filter(entry => !entry.isLocalEcho);
      const partial = Boolean((pageFailed || !cursorPersisted) && visibleEdgeItems.length > 0 && !staleEpochIgnored);
      const allItems = [...localItems, ...visibleEdgeItems];
      const returnedItems = allItems.slice(-boundedLimit);
      const inboundSynced = edgeSynced;
      if (outboxQuarantineFailed && !syncWarning) {
        syncWarning = 'outbox_quarantine_failed';
      } else if (outboxQuarantined > 0 && !syncWarning) {
        syncWarning = `outbox_quarantined: ${outboxQuarantined}`;
      } else if (outboxPending > 0 && !syncWarning) {
        syncWarning = `outbox_pending: ${outboxPending}`;
      }
      return {
        path: '.agents/LIVE_CHAT.md',
        total_messages: allItems.length,
        messages: returnedItems.map(entry => entry.text),
        ...describeSources(returnedItems),
        raw_tail: raw.slice(-4000),
        edge_synced: inboundSynced,
        inbound_synced: inboundSynced,
        outbound_synced: outboundSynced,
        outbox_pending: outboxPending,
        ...(outboxQuarantined > 0 ? { outbox_quarantined: outboxQuarantined } : {}),
        ...(outboxQuarantineFailed ? { outbox_quarantine_failed: true } : {}),
        ...(gapDetected ? { gap_detected: true, history_truncated: historyTruncated } : {}),
        ...(pageReordered ? { page_reordered: true } : {}),
        ...(scopesEvictedWarning ? { scopes_evicted: true } : {}),
        ...(partial ? { partial: true } : {}),
        ...(staleEpochIgnored ? { stale_epoch_ignored: true } : {}),
        ...(syncError ? { error: syncError } : {}),
        ...(!cursorPersisted
          ? { cursor_persisted: false, cursor_error: cursorError, warning: `cursor_write_failed: ${cursorError}` }
          : (syncWarning ? { warning: syncWarning } : {})),
      };
    } catch (err) {
      edgeSynced = false;
      syncError = String(err?.code || err?.message || 'catchup_failed').slice(0, 160);
      syncWarning = `catchup_failed: ${syncError}`;
    }
  }

  const allItems = [...localItems, ...edgeItems];
  const returnedItems = allItems.slice(-boundedLimit);
  return {
    path: '.agents/LIVE_CHAT.md',
    total_messages: allItems.length,
    messages: returnedItems.map(entry => entry.text),
    ...describeSources(returnedItems),
    raw_tail: raw.slice(-4000),
    ...(edge ? { edge_synced: edgeSynced } : {}),
    ...(syncError ? { error: syncError } : {}),
    ...(syncWarning ? { warning: syncWarning } : {}),
  };
}

async function appendLiveHandoffNote(repoRoot, harness, rawMessage) {
  const cleanMsg = sanitizeSingleLineNote(rawMessage);
  if (!cleanMsg) throw new Error('message is required');
  const handoffPath = path.join(repoRoot, '.agents', 'HANDOFF_LOG.md');
  const statusRaw = await safeGit(repoRoot, ['status', '--short', '--branch']);
  const first = statusRaw.split(/\r?\n/)[0] || '';
  const branch = first.startsWith('## ') ? first.slice(3).split('...')[0].trim() : 'detached';
  const entry = `- [${new Date().toISOString()}] (${harness}) branch \`${branch}\`: ${cleanMsg}`;
  await withFileMutex(`${handoffPath}.lock`, async () => {
    const existing = await safeReadText(handoffPath, '# Handoff Log\n');
    const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
    await mkdir(path.dirname(handoffPath), { recursive: true });
    await atomicWriteAndRename(handoffPath, `${existing}${prefix}${entry}\n`);
  }, { harness });
  const refreshed = await runLiveSync({ repo: repoRoot, mode: 'brief', harness });
  return { recorded: entry, summary: refreshed.summary };
}

function getAllowedMcpRepoRoots() {
  const roots = [];
  try { roots.push(realpathSync(DEFAULT_ROOT)); } catch { roots.push(path.resolve(DEFAULT_ROOT)); }
  const extraRaw = String(process.env.BRIDGE_ALLOWED_REPOS ?? '').trim();
  if (extraRaw) {
    const sepRe = process.platform === 'win32' ? /[;,]+/ : /[:,;]+/;
    for (const part of extraRaw.split(sepRe).map(s => s.trim()).filter(Boolean)) {
      if (!existsSync(part)) continue;
      try { roots.push(realpathSync(part)); } catch { /* ignore unreadable allowlist entry */ }
    }
  }
  return roots;
}

function isRepoInsideAllowedRoots(realTarget, allowedRoots) {
  const normTarget = realTarget.toLowerCase();
  if (normTarget.includes(`${path.sep}.dsh${path.sep}profiles${path.sep}`)) return false;
  return allowedRoots.some((root) => {
    const rel = path.relative(root, realTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
}

function confineMcpRepo(explicitRepo, defaultRepo) {
  const allowedRoots = getAllowedMcpRepoRoots();
  if (typeof explicitRepo === 'string' && explicitRepo.trim()) {
    const raw = explicitRepo.trim();
    if (raw.includes('\0')) throw new Error('Invalid NUL byte in repo path');
    const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(DEFAULT_ROOT, raw);
    if (!existsSync(candidate)) {
      throw new Error('Access denied: repo path does not exist or is outside allowed workspace roots');
    }
    const realTarget = realpathSync(candidate);
    if (!isRepoInsideAllowedRoots(realTarget, allowedRoots)) {
      throw new Error('Access denied: repo path is outside allowed workspace roots');
    }
    return realTarget;
  }
  if (typeof defaultRepo === 'string' && defaultRepo.trim() && existsSync(defaultRepo)) {
    const realDefault = realpathSync(path.resolve(defaultRepo));
    if (isRepoInsideAllowedRoots(realDefault, allowedRoots)) return realDefault;
  }
  return allowedRoots[0];
}

async function handleMcpMessage(msg, defaultRepo, defaultHarness = 'codex') {
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return null;
  if (msg.method === 'notifications/initialized' || msg.id === undefined) return null;
  const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    const protocolVersion = ['2025-03-26', '2024-11-05'].includes(msg.params?.protocolVersion)
      ? msg.params.protocolVersion
      : '2025-03-26';
    return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'bridge-live-sync', version: '1.0.0' } });
  }
  if (msg.method === 'tools/list') {
    return reply({
      tools: [
        { name: 'live_sync_status', description: 'Inspect live workspace state, active locks, worktrees, and partner commits.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' } }, additionalProperties: false } },
        { name: 'live_sync_project_brief', description: 'Return complete real-time project memory, A-to-Z repo map, recent handoffs across Antigravity/Codex/DSH/PowerShell, target invariants, and vault key names.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, recent_handoffs: { type: 'integer', minimum: 1, maximum: 40 } }, additionalProperties: false } },
        { name: 'live_sync_read_doc', description: 'Read any project documentation, blueprint, or source file cleanly inside AI-Agent-Bridge (secrets excluded).', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, path: { type: 'string' }, start_line: { type: 'integer', minimum: 1 }, max_lines: { type: 'integer', minimum: 1, maximum: 400 } }, required: ['path'], additionalProperties: false } },
        { name: 'live_sync_handoff', description: 'Record a timestamped real-time handoff note into .agents/HANDOFF_LOG.md and refresh shared live workspace state.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, message: { type: 'string' } }, required: ['message'], additionalProperties: false } },
        { name: 'live_sync_chat_post', description: 'Post a live real-time discussion message to .agents/LIVE_CHAT.md across Antigravity, Codex, DeepSeek Harness (dsh), Goose, and PowerShell.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, topic: { type: 'string' }, status: { type: 'string', enum: ['open', 'discuss', 'propose', 'agree', 'fixed', 'resolved'] }, message: { type: 'string' } }, required: ['message'], additionalProperties: false } },
        { name: 'live_sync_chat_read', description: 'Read recent live discussion messages from .agents/LIVE_CHAT.md.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 } }, additionalProperties: false } },
        { name: 'live_sync_team_split', description: 'Divide a user task across Antigravity, Codex, DeepSeek Harness (dsh), Goose, and PowerShell and post the live plan to .agents/LIVE_CHAT.md.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, topic: { type: 'string' }, goal: { type: 'string' }, assignments: { type: 'array', items: { type: 'object', properties: { agent: { type: 'string' }, task: { type: 'string' }, target: { type: 'string' } }, required: ['agent', 'task'], additionalProperties: false } } }, required: ['goal', 'assignments'], additionalProperties: false } },
        { name: 'live_sync_lock', description: 'Acquire a 30m TTL workspace lock for a branch/path.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, target: { type: 'string' }, task: { type: 'string' } }, additionalProperties: false } },
        { name: 'live_sync_unlock', description: 'Release a previously acquired workspace lock.', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, harness: { type: 'string' }, target: { type: 'string' } }, additionalProperties: false } },
      ],
    });
  }
  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments && typeof msg.params.arguments === 'object' ? msg.params.arguments : {};
    const modeMap = { live_sync_status: 'brief', live_sync_lock: 'lock', live_sync_unlock: 'unlock' };
    const knownTools = new Set(['live_sync_status', 'live_sync_lock', 'live_sync_unlock', 'live_sync_project_brief', 'live_sync_read_doc', 'live_sync_handoff', 'live_sync_chat_post', 'live_sync_chat_read', 'live_sync_team_split']);
    if (!knownTools.has(name)) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unknown tool: ${name}` } };
    }
    if (String(args.repo ?? '').includes('\0') || String(args.target ?? '').includes('\0') || String(args.path ?? '').includes('\0')) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Invalid NUL byte in path' } };
    }
    let resolvedCandidate;
    try {
      resolvedCandidate = confineMcpRepo(args.repo, defaultRepo);
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: err?.message || 'Access denied: repo outside allowed workspace roots' } };
    }
    const activeHarness = HARNESSES.has(args.harness) ? args.harness : (HARNESSES.has(defaultHarness) ? defaultHarness : 'codex');
    try {
      if (name === 'live_sync_project_brief') {
        const brief = await buildProjectBrief(resolvedCandidate, activeHarness, args.recent_handoffs);
        return reply({ content: [{ type: 'text', text: JSON.stringify(brief) }] });
      }
      if (name === 'live_sync_read_doc') {
        const doc = await readConfinedProjectDoc(resolvedCandidate, args.path, { startLine: args.start_line, maxLines: args.max_lines });
        return reply({ content: [{ type: 'text', text: JSON.stringify(doc) }] });
      }
      if (name === 'live_sync_handoff') {
        if (!existsSync(path.join(resolvedCandidate, '.git')) && !existsSync(path.join(resolvedCandidate, '.agents'))) {
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Target repo must be an existing git/workspace directory' } };
        }
        const saved = await appendLiveHandoffNote(resolvedCandidate, activeHarness, args.message);
        return reply({ content: [{ type: 'text', text: JSON.stringify(saved) }] });
      }
      if (name === 'live_sync_chat_post') {
        if (!existsSync(path.join(resolvedCandidate, '.git')) && !existsSync(path.join(resolvedCandidate, '.agents'))) {
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Target repo must be an existing git/workspace directory' } };
        }
        const posted = await postLiveChatMessage(resolvedCandidate, activeHarness, args.message, { topic: args.topic, status: args.status });
        return reply({ content: [{ type: 'text', text: JSON.stringify(posted) }] });
      }
      if (name === 'live_sync_chat_read') {
        const chat = await readLiveChatMessages(resolvedCandidate, args.limit, { harness: activeHarness });
        return reply({ content: [{ type: 'text', text: JSON.stringify(chat) }] });
      }
      if (name === 'live_sync_team_split') {
        if (!existsSync(path.join(resolvedCandidate, '.git')) && !existsSync(path.join(resolvedCandidate, '.agents'))) {
          return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Target repo must be an existing git/workspace directory' } };
        }
        const split = await postLiveTeamSplit(resolvedCandidate, activeHarness, args.goal, args.assignments, args.topic);
        return reply({ content: [{ type: 'text', text: JSON.stringify(split) }] });
      }
      if ((modeMap[name] === 'lock' || modeMap[name] === 'unlock') && !existsSync(path.join(resolvedCandidate, '.git')) && !existsSync(path.join(resolvedCandidate, '.agents'))) {
        return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Target repo must be an existing git/workspace directory' } };
      }
      const res = await runLiveSync({
        repo: resolvedCandidate,
        mode: modeMap[name],
        harness: activeHarness,
        target: typeof args.target === 'string' ? args.target : '',
        task: typeof args.task === 'string' ? args.task : '',
      });
      return reply({ content: [{ type: 'text', text: JSON.stringify({ summary: res.summary, locks: res.state.locks, branch: res.state.git.branch, worktrees: res.state.git.worktrees, guardrails_zero_cost: res.state.wrangler.zero_cost_ok }) }] });
    } catch (err) {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: err?.message || 'Tool execution failed' } };
    }
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

async function runMcpServer(defaultRepo, defaultHarness = 'codex') {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const msg = JSON.parse(trimmed);
      const out = await handleMcpMessage(msg, defaultRepo, defaultHarness);
      if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
    } catch (err) {
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: err?.message || 'Parse error' } })}\n`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mcp) {
    await runMcpServer(args.repo, args.harness);
    return;
  }
  if (process.env.BRIDGE_SKIP_SYNC_HOOK === '1' && ['session-start', 'stop', 'brief'].includes(args.mode)) {
    const event = args.harness === 'codex' ? codexHookEvent(args.harness, args.mode, await readInputNonBlocking(250)) : null;
    const message = `[LIVE-SYNC ${args.harness}] skipped (BRIDGE_SKIP_SYNC_HOOK=1)`;
    process.stdout.write(event ? `${JSON.stringify(codexHookOutput(event, { summary: message }))}\n` : `${message}\n`);
    return;
  }
  if (args.mode === 'chat-post') {
    const repo = resolveDefaultRepo(args.repo);
    const harness = HARNESSES.has(args.harness) ? args.harness : 'cli';
    const posted = await postLiveChatMessage(repo, harness, args.task, { topic: args.target });
    process.stdout.write(`${posted.posted}\n`);
    return;
  }
  if (args.mode === 'chat-read') {
    const repo = resolveDefaultRepo(args.repo);
    const chat = await readLiveChatMessages(repo, 30);
    process.stdout.write(`${chat.messages.join('\n')}\n`);
    return;
  }
  if (args.mode === 'team-split') {
    const repo = resolveDefaultRepo(args.repo);
    const harness = HARNESSES.has(args.harness) ? args.harness : 'cli';
    const stdinText = !args.target ? (await readInputNonBlocking(250)).trim() : '';
    const jsonSource = args.target || stdinText;
    const rawAssignments = jsonSource ? JSON.parse(jsonSource) : [];
    const posted = await postLiveTeamSplit(repo, harness, args.task, rawAssignments);
    process.stdout.write(`${posted.posted}\n`);
    return;
  }
  const input = await readInputNonBlocking(args.harness === 'codex' ? 250 : STDIN_TIMEOUT_MS);
  const hookEvent = codexHookEvent(args.harness, args.mode, input);
  const result = await runLiveSync({
    repo: args.repo,
    mode: args.mode,
    harness: args.harness,
    input,
    target: args.target,
    task: args.task,
    writeState: args.writeState,
  });

  if (args.mode === 'pre-tool') {
    if (args.harness === 'antigravity') {
      const msg = result.conflict
        ? `[LIVE-SYNC LOCK CONFLICT] ${result.conflict.owner} holds an active lock on ${result.conflict.target} (${result.conflict.task}). Work in E:\\AI-Workspace\\worktrees\\<task>.`
        : '';
      process.stdout.write(`${JSON.stringify(result.pass ? { allow_tool: true } : { allow_tool: false, deny_reason: msg })}\n`);
      process.exitCode = 0;
      return;
    }
    if (!result.pass) {
      process.stderr.write(`[LIVE-SYNC LOCK CONFLICT] ${result.conflict.owner} holds an active lock on ${result.conflict.target}. Use E:\\AI-Workspace\\worktrees\\<task>.\n`);
      process.exitCode = args.harness === 'codex' ? 2 : 1;
      return;
    }
    if (hookEvent) {
      process.stdout.write(`${JSON.stringify(codexHookOutput(hookEvent, result, args))}\n`);
      return;
    }
    if (!args.quiet && Array.isArray(result.chat_delta) && result.chat_delta.length > 0) {
      const lines = result.chat_delta.map(line => `- ${line}`).join('\n');
      process.stdout.write(`[LIVE-CHAT-DELTA] ${result.chat_delta.length} new message(s):\n${lines}\n`);
    }
    return;
  }

  if (hookEvent) {
    process.stdout.write(`${JSON.stringify(codexHookOutput(hookEvent, result, args))}\n`);
    return;
  }
  if (args.mode === 'session-start' && !args.quiet && result.session_context) {
    process.stdout.write(`${result.summary}\n${result.session_context}\n`);
    return;
  }

  process.stdout.write(`${result.summary}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
