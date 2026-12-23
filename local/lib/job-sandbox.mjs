// Per-job isolated sandbox for local-daemon execution.
// Every job runs inside E:\AI-Workspace\jobs\<sanitized-job-id>\ on Windows
// (never C:\ or C:\Users\khale\AI-Agent-Bridge). Write access is granted only
// for explicit write modes; read-only modes keep read-only sandbox semantics.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export const WINDOWS_JOBS_SANDBOX_ROOT = 'E:\\AI-Workspace\\jobs';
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

export function resolveWorkspaceRoot(configured, { platform = process.platform, env = process.env } = {}) {
  const paths = platform === 'win32' ? path.win32 : path;
  const fallback = platform === 'win32'
    ? 'E:\\AI-Workspace'
    : path.join(env?.HOME ?? '/tmp', 'ai-workspace');
  const raw = String(configured ?? env?.AI_BRIDGE_WORKSPACE ?? '').trim().normalize('NFC');
  if (!raw) return fallback;
  const resolved = paths.resolve(raw);
  if (platform === 'win32') {
    assertNotWindowsDevicePath(raw, resolved, 'workspace root');
    const lower = resolved.toLowerCase();
    if (lower.startsWith('c:\\') || lower.includes('ai-agent-bridge')) {
      throw new Error(`Unsafe workspace root rejected: ${resolved}`);
    }
  }
  return resolved;
}

export function assertSafeSandboxRoot(rootPath, platform = process.platform, opts = {}) {
  const paths = platform === 'win32' ? path.win32 : path;
  const env = opts?.env ?? process.env;
  const rawInput = String(rootPath ?? '').trim().normalize('NFC');
  const defaultJobsRoot = platform === 'win32' ? WINDOWS_JOBS_SANDBOX_ROOT : '/tmp/ai-workspace-jobs';
  const configuredWs = String(opts?.workspaceRoot ?? env?.AI_BRIDGE_WORKSPACE ?? '').trim().normalize('NFC');
  const resolved = paths.resolve(rawInput || (configuredWs ? paths.join(configuredWs, 'jobs') : defaultJobsRoot));
  if (platform === 'win32') {
    assertNotWindowsDevicePath(rawInput, resolved, 'sandbox root');
    const normalized = resolved.toLowerCase();
    if (normalized.startsWith('c:\\') || normalized.includes('ai-agent-bridge')) {
      throw new Error(`Unsafe sandbox root rejected: ${resolved}`);
    }
    const allowedRoots = [WINDOWS_JOBS_SANDBOX_ROOT];
    if (opts?.allowedRoot) allowedRoots.push(paths.resolve(String(opts.allowedRoot).normalize('NFC')));
    if (configuredWs) {
      const wsResolved = paths.resolve(configuredWs);
      const wsLower = wsResolved.toLowerCase();
      if (!wsLower.startsWith('c:\\') && !wsLower.includes('ai-agent-bridge')) {
        allowedRoots.push(wsResolved);
        allowedRoots.push(paths.join(wsResolved, 'jobs'));
      }
    }
    const permitted = allowedRoots.some(base => {
      const rel = paths.relative(base, resolved);
      return rel === '' || (!rel.startsWith(`..${paths.sep}`) && rel !== '..' && !paths.isAbsolute(rel));
    });
    if (!permitted) {
      throw new Error(`Sandbox root must live under ${WINDOWS_JOBS_SANDBOX_ROOT} or configured AI_BRIDGE_WORKSPACE`);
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
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await listFilesRecursive(full, baseDir, depth + 1, out);
    } else if (entry.isFile()) {
      try {
        const info = await stat(full);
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
      const info = await stat(full);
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
  for (const item of candidates.slice(0, maxFiles)) {
    try {
      const buf = await readFile(item.full);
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
