// Per-job isolated sandbox for local-daemon execution.
// Every job runs inside <workspace-root>/jobs/<sanitized-job-id>/
// (never OS system directories or the repository root itself). Write access is
// granted only for explicit write modes; read-only modes keep read-only sandbox semantics.

import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOWS_JOBS_SANDBOX_ROOT = 'E:\\AI-Workspace\\jobs';
const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const MAX_SANDBOX_ARTIFACTS = 3;
export const MAX_SANDBOX_ARTIFACT_BYTES = 2 * 1024 * 1024; // 2 MiB

const WRITE_MODES = new Set(['code', 'build', 'file', 'ops', 'agent', 'builder-reviewer', 'video']);

const EXCLUDED_SECRET_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.(?:key|pem|dpapi|pfx|p12|crt|cer|der)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:secret|credential|token|password|vault)/i,
];

const IGNORED_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv']);

const EXT_MIME = Object.freeze({
  md: 'text/markdown',
  txt: 'text/plain',
  py: 'text/x-python',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  json: 'application/json',
  csv: 'text/csv',
  html: 'text/html',
  css: 'text/css',
  svg: 'image/svg+xml',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  sql: 'application/sql',
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
});

export function isWriteAllowedMode(mode) {
  return WRITE_MODES.has(String(mode ?? '').trim().toLowerCase());
}

export function sanitizeJobId(jobId) {
  const raw = String(jobId ?? 'job');
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^\.+/, '').slice(0, 64) || 'job';
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${clean}-${digest}`;
}

const WIN_DEVICE_PATH_RE = /^[\\/]{2}[?.][\\/]/;

function assertNotWindowsDevicePath(raw, resolved, label) {
  if (WIN_DEVICE_PATH_RE.test(raw) || WIN_DEVICE_PATH_RE.test(resolved)) {
    throw new Error(`Unsafe ${label} rejected (Windows device path): ${raw || resolved}`);
  }
}

function isSameOrSubpath(baseDir, candidate, paths, caseInsensitive = false) {
  const b = caseInsensitive ? baseDir.toLowerCase() : baseDir;
  const c = caseInsensitive ? candidate.toLowerCase() : candidate;
  const rel = paths.relative(b, c);
  return rel === '' || (!rel.startsWith(`..${paths.sep}`) && rel !== '..' && !paths.isAbsolute(rel));
}

function pickPaths(platform, sample = '') {
  if (platform === 'win32') return path.win32;
  if (String(sample).startsWith('/')) return path.posix;
  return path;
}

function assertNotSystemOrRepoPath(raw, resolved, { platform = process.platform, env = process.env, repoRoot = DEFAULT_REPO_ROOT, label = 'workspace root' } = {}) {
  const paths = pickPaths(platform, resolved);
  const caseInsensitive = platform === 'win32';
  const lower = resolved.toLowerCase();

  if (platform === 'win32') {
    assertNotWindowsDevicePath(raw, resolved, label);
    // Reject bare drive roots (e.g. C:\, D:\) while allowing user/dev directories on C:\.
    if (/^[a-z]:\\$/i.test(resolved)) {
      throw new Error(`Unsafe ${label} rejected (drive root): ${resolved}`);
    }
    const winSystemDirs = [
      'C:\\Windows',
      'C:\\Program Files',
      'C:\\Program Files (x86)',
      'C:\\ProgramData',
      env?.SystemRoot,
      env?.WINDIR,
      env?.ProgramFiles,
      env?.['ProgramFiles(x86)'],
      env?.ProgramData,
    ].filter(Boolean);
    for (const sysDir of winSystemDirs) {
      if (isSameOrSubpath(paths.resolve(sysDir), resolved, paths, true)) {
        throw new Error(`Unsafe ${label} rejected (system directory): ${resolved}`);
      }
    }
  } else {
    if (resolved === '/') {
      throw new Error(`Unsafe ${label} rejected (filesystem root): ${resolved}`);
    }
    for (const sysDir of ['/etc', '/usr', '/System']) {
      if (isSameOrSubpath(sysDir, resolved, paths, sysDir === '/System')) {
        throw new Error(`Unsafe ${label} rejected (system directory): ${resolved}`);
      }
    }
  }

  // Block the repository root itself (and any path inside it) as well as legacy repo folder names.
  if (repoRoot) {
    const resolvedRepo = paths.resolve(repoRoot);
    if (isSameOrSubpath(resolvedRepo, resolved, paths, caseInsensitive)) {
      throw new Error(`Unsafe ${label} rejected (repository root): ${resolved}`);
    }
  }
  if (lower.includes('ai-agent-bridge')) {
    throw new Error(`Unsafe ${label} rejected: ${resolved}`);
  }
}

export function resolveWorkspaceRoot(configured, { platform = process.platform, env = process.env, exists = existsSync, repoRoot = DEFAULT_REPO_ROOT } = {}) {
  let fallback;
  if (platform === 'win32') {
    fallback = exists('E:\\AI-Workspace')
      ? 'E:\\AI-Workspace'
      : path.win32.join(env?.LOCALAPPDATA || os.homedir() || os.tmpdir(), 'AI-Bridge-Workspace');
  } else {
    const home = env?.HOME || os.homedir() || os.tmpdir();
    fallback = pickPaths(platform, home).join(home, 'ai-workspace');
  }
  const raw = String(configured ?? env?.AI_BRIDGE_WORKSPACE ?? env?.BRIDGE_WORKSPACE_ROOT ?? '').trim().normalize('NFC');
  const candidate = raw || fallback;
  const paths = pickPaths(platform, candidate);
  const resolved = paths.resolve(candidate);
  assertNotSystemOrRepoPath(candidate, resolved, { platform, env, repoRoot, label: 'workspace root' });
  return resolved;
}

export function assertSafeSandboxRoot(rootPath, platform = process.platform, opts = {}) {
  const env = opts?.env ?? process.env;
  const repoRoot = opts?.repoRoot ?? DEFAULT_REPO_ROOT;
  const exists = opts?.exists ?? existsSync;
  const rawInput = String(rootPath ?? '').trim().normalize('NFC');
  const configuredWs = String(opts?.workspaceRoot ?? env?.AI_BRIDGE_WORKSPACE ?? env?.BRIDGE_WORKSPACE_ROOT ?? '').trim().normalize('NFC');
  const defaultWs = resolveWorkspaceRoot(configuredWs || undefined, { platform, env, exists, repoRoot });
  const defaultPaths = pickPaths(platform, defaultWs);
  const defaultJobsRoot = defaultPaths.join(defaultWs, 'jobs');
  const candidate = rawInput || defaultJobsRoot;
  const paths = pickPaths(platform, candidate);
  const resolved = paths.resolve(candidate);
  assertNotSystemOrRepoPath(candidate, resolved, { platform, env, repoRoot, label: 'sandbox root' });
  if (opts?.allowedRoot) {
    const allowed = paths.resolve(String(opts.allowedRoot).normalize('NFC'));
    if (!isSameOrSubpath(allowed, resolved, paths, platform === 'win32')) {
      throw new Error(`Sandbox root must live under ${allowed}`);
    }
  }
  return resolved;
}

export function isExcludedSecretFile(filename) {
  const base = path.basename(String(filename ?? ''));
  if (!base || base.startsWith('.')) {
    if (/^\.env/i.test(base)) return true;
  }
  return EXCLUDED_SECRET_PATTERNS.some(re => re.test(base));
}

async function listFilesRecursive(dir, baseDir = dir, depth = 0, out = new Map()) {
  if (depth > 3) return out;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listFilesRecursive(full, baseDir, depth + 1, out);
    } else if (entry.isFile()) {
      try {
        const info = await lstat(full);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        out.set(path.relative(baseDir, full), info.mtimeMs);
      } catch {
        // Ignore transient files.
      }
    }
  }
  return out;
}

export async function createJobSandbox(jobId, { sandboxRoot = null, platform = process.platform, mode = 'ask' } = {}) {
  const paths = platform === 'win32' ? path.win32 : path;
  const root = assertSafeSandboxRoot(sandboxRoot, platform);
  const safeId = sanitizeJobId(jobId);
  const jobDir = paths.join(root, safeId);
  const rel = paths.relative(root, jobDir);
  if (!rel || rel === '..' || rel.startsWith(`..${paths.sep}`) || paths.isAbsolute(rel)) {
    throw new Error('Job sandbox path escaped root');
  }
  await mkdir(jobDir, { recursive: true });
  const beforeFiles = await listFilesRecursive(jobDir);
  return {
    jobDir,
    safeId,
    isWriteMode: isWriteAllowedMode(mode),
    beforeFiles,
  };
}

export async function collectSandboxArtifactsDetailed(jobDir, { beforeFiles = new Map(), maxFiles = MAX_SANDBOX_ARTIFACTS, maxBytes = MAX_SANDBOX_ARTIFACT_BYTES } = {}) {
  const realJobDir = await realpath(jobDir).catch(() => path.resolve(jobDir));
  const current = await listFilesRecursive(jobDir);
  const candidates = [];
  const tooLargeFiles = [];
  const emptyFiles = [];
  for (const [relPath, mtimeMs] of current.entries()) {
    const prevMtime = beforeFiles.get(relPath);
    if (prevMtime !== undefined && mtimeMs <= prevMtime) continue;
    if (isExcludedSecretFile(relPath)) continue;
    const full = path.join(jobDir, relPath);
    try {
      const info = await lstat(full);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      const realFull = await realpath(full);
      if (!isSameOrSubpath(realJobDir, realFull, path, process.platform === 'win32')) continue;
      const filename = path.basename(relPath).normalize('NFC');
      if (info.size === 0) {
        emptyFiles.push({ filename, relPath, size: 0 });
      } else if (info.size > maxBytes) {
        tooLargeFiles.push({ filename, relPath, size: info.size, maxBytes });
      } else {
        candidates.push({ relPath, full, filename, size: info.size, mtimeMs });
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const extraFiles = Math.max(0, candidates.length - maxFiles);
  const artifacts = [];
  const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0);
  for (const item of candidates.slice(0, maxFiles)) {
    let handle = null;
    try {
      const linfo = await lstat(item.full);
      if (!linfo.isFile() || linfo.isSymbolicLink()) continue;
      const realFull = await realpath(item.full);
      if (!isSameOrSubpath(realJobDir, realFull, path, process.platform === 'win32')) continue;
      handle = await open(item.full, openFlags);
      const fdInfo = await handle.stat();
      if (!fdInfo.isFile()) continue;
      if (fdInfo.size === 0) {
        emptyFiles.push({ filename: item.filename, relPath: item.relPath, size: 0 });
        continue;
      }
      if (fdInfo.size > maxBytes) {
        tooLargeFiles.push({ filename: item.filename, relPath: item.relPath, size: fdInfo.size, maxBytes });
        continue;
      }
      const buf = await handle.readFile();
      if (buf.byteLength === 0) {
        emptyFiles.push({ filename: item.filename, relPath: item.relPath, size: 0 });
        continue;
      }
      if (buf.byteLength > maxBytes) {
        tooLargeFiles.push({ filename: item.filename, relPath: item.relPath, size: buf.byteLength, maxBytes });
        continue;
      }
      const ext = item.filename.toLowerCase().split('.').pop() || '';
      const mimeType = EXT_MIME[ext] || 'application/octet-stream';
      artifacts.push({
        filename: item.filename,
        mimeType,
        size: buf.byteLength,
        base64: buf.toString('base64'),
      });
    } catch {
      // Ignore read failure.
    } finally {
      await handle?.close().catch(() => {});
    }
  }
  return {
    artifacts,
    tooLargeFiles,
    emptyFiles,
    extraFiles,
    totalValidFiles: candidates.length,
  };
}

export async function collectSandboxArtifacts(jobDir, options = {}) {
  const detailed = await collectSandboxArtifactsDetailed(jobDir, options);
  return detailed.artifacts;
}
