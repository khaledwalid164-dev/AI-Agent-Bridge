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

export function assertSafeSandboxRoot(rootPath, platform = process.platform) {
  const paths = platform === 'win32' ? path.win32 : path;
  const resolved = paths.resolve(String(rootPath || (platform === 'win32' ? WINDOWS_JOBS_SANDBOX_ROOT : '/tmp/ai-workspace-jobs')));
  if (platform === 'win32') {
    const normalized = resolved.toLowerCase();
    if (normalized.startsWith('c:\\') || normalized.includes('ai-agent-bridge')) {
      throw new Error(`Unsafe sandbox root rejected: ${resolved}`);
    }
    const rel = paths.relative(WINDOWS_JOBS_SANDBOX_ROOT, resolved);
    if (rel !== '' && (rel.startsWith(`..${paths.sep}`) || rel === '..' || paths.isAbsolute(rel))) {
      throw new Error(`Sandbox root must live under ${WINDOWS_JOBS_SANDBOX_ROOT}`);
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

export async function collectSandboxArtifacts(jobDir, { beforeFiles = new Map(), maxFiles = MAX_SANDBOX_ARTIFACTS, maxBytes = MAX_SANDBOX_ARTIFACT_BYTES } = {}) {
  const current = await listFilesRecursive(jobDir);
  const candidates = [];
  for (const [relPath, mtimeMs] of current.entries()) {
    const prevMtime = beforeFiles.get(relPath);
    if (prevMtime !== undefined && mtimeMs <= prevMtime) continue;
    if (isExcludedSecretFile(relPath)) continue;
    const full = path.join(jobDir, relPath);
    try {
      const info = await stat(full);
      if (info.size > 0 && info.size <= maxBytes) {
        candidates.push({ relPath, full, size: info.size, mtimeMs });
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const artifacts = [];
  for (const item of candidates.slice(0, maxFiles)) {
    try {
      const buf = await readFile(item.full);
      if (buf.byteLength === 0 || buf.byteLength > maxBytes) continue;
      const filename = path.basename(item.relPath);
      const ext = filename.toLowerCase().split('.').pop() || '';
      const mimeType = EXT_MIME[ext] || 'application/octet-stream';
      artifacts.push({
        filename,
        mimeType,
        base64: buf.toString('base64'),
      });
    } catch {
      // Ignore read failure.
    }
  }
  return artifacts;
}
