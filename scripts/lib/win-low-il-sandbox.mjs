import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';

const PS_LAUNCHER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'win-low-il-launcher.ps1');
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export const LOW_INTEGRITY_SID = 'S-1-16-4096';
const MAX_SANDBOX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 3_600_000;
const DEFAULT_JOB_MEMORY_LIMIT_MB = 1536;
const WIN_DEVICE_PATH_RE = /^[\\/]{2}[?.][\\/]/;

export function resolveDefaultLowIlSandboxRoot({ env = process.env, platform = process.platform, exists = existsSync } = {}) {
  const configured = String(env?.AI_BRIDGE_SANDBOX_ROOT ?? '').trim();
  if (configured) return path.win32.resolve(configured);
  const ws = String(env?.AI_BRIDGE_WORKSPACE ?? env?.BRIDGE_WORKSPACE_ROOT ?? '').trim();
  if (ws) return path.win32.join(path.win32.resolve(ws), 'tmp');
  if (platform === 'win32') {
    if (exists('E:\\AI-Workspace')) return 'E:\\AI-Workspace\\tmp';
    return path.win32.join(env?.LOCALAPPDATA || os.tmpdir(), 'AI-Bridge-Workspace', 'tmp');
  }
  return path.join(os.tmpdir(), 'ai-bridge-sandbox');
}

export const DEFAULT_LOW_IL_SANDBOX_ROOT = resolveDefaultLowIlSandboxRoot();

export function normalizeSandboxTimeoutMs(raw = DEFAULT_TIMEOUT_MS) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_TIMEOUT_MS;
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.floor(num)));
}

function isWithinWin32Dir(baseDir, candidateDir) {
  const rel = path.win32.relative(String(baseDir).toLowerCase(), String(candidateDir).toLowerCase());
  return rel === '' || (!rel.startsWith('..\\') && rel !== '..' && !path.win32.isAbsolute(rel));
}

function assertNotUnsafeWindowsDir(raw, resolved, label = 'sandbox path') {
  if (/[\0]/.test(raw) || WIN_DEVICE_PATH_RE.test(raw) || WIN_DEVICE_PATH_RE.test(resolved)) {
    throw new Error(`Unsafe ${label} rejected (Windows device path): ${raw || resolved}`);
  }
  if (/^[a-z]:\\$/i.test(resolved)) {
    throw new Error(`Unsafe ${label} rejected (drive root): ${resolved}`);
  }
  const sysDirs = [
    'C:\\Windows',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
    'C:\\ProgramData',
    process.env.SystemRoot,
    process.env.WINDIR,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ].filter(Boolean);
  for (const sysDir of sysDirs) {
    if (isWithinWin32Dir(path.win32.resolve(sysDir), resolved)) {
      throw new Error(`Unsafe ${label} rejected (system directory): ${resolved}`);
    }
  }
  const resolvedRepo = path.win32.resolve(REPO_ROOT);
  if (isWithinWin32Dir(resolvedRepo, resolved) || resolved.toLowerCase().includes('ai-agent-bridge')) {
    throw new Error(`Unsafe ${label} rejected: ${resolved}`);
  }
}

export function truncateUtf8Safe(input, maxBytes = MAX_SANDBOX_OUTPUT_BYTES) {
  const safe = String(input ?? '').toWellFormed();
  const limit = Math.max(0, Math.floor(Number(maxBytes) || 0));
  if (Buffer.byteLength(safe, 'utf8') <= limit) return safe;
  let bytes = 0;
  let out = '';
  for (const ch of safe) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > limit) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

function isWithinDirWith(p, baseDir, candidateDir, foldCase) {
  const a = foldCase ? String(baseDir).toLowerCase() : String(baseDir);
  const b = foldCase ? String(candidateDir).toLowerCase() : String(candidateDir);
  const rel = p.relative(a, b);
  return rel === '' || (!rel.startsWith(`..${p.sep}`) && rel !== '..' && !p.isAbsolute(rel));
}

function resolveRealpathPreservingTailWith(p, targetPath) {
  let cursor = p.resolve(targetPath);
  const tail = [];
  while (!existsSync(cursor)) {
    const parent = p.dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(p.basename(cursor));
    cursor = parent;
  }
  const baseReal = existsSync(cursor) ? realpathSync.native(cursor) : cursor;
  return tail.length > 0 ? p.join(baseReal, ...tail) : baseReal;
}

function assertNoSymlinkEscapeBelowRootWith(p, rootPath, targetPath, foldCase) {
  const a = foldCase ? rootPath.toLowerCase() : rootPath;
  const b = foldCase ? targetPath.toLowerCase() : targetPath;
  const rel = p.relative(a, b);
  if (!rel || rel.startsWith(`..${p.sep}`) || rel === '..' || p.isAbsolute(rel)) return;
  let cursor = rootPath;
  for (const seg of rel.split(p.sep).filter(Boolean)) {
    cursor = p.join(cursor, seg);
    if (!existsSync(cursor)) break;
    if (lstatSync(cursor).isSymbolicLink()) {
      throw new Error(`Unsafe cwd rejected (symlink/junction escape): ${targetPath}`);
    }
  }
}

export function resolveSafeSandboxCwd(requestedCwd, sandboxDir, options = {}) {
  if (!requestedCwd) return sandboxDir;
  const raw = String(requestedCwd).trim();
  if (/[\0]/.test(raw) || WIN_DEVICE_PATH_RE.test(raw)) {
    throw new Error(`Unsafe cwd rejected (Windows device path): ${raw}`);
  }
  const hasWinDrive = /^[a-z]:[\\/]/i.test(raw)
    || /^[a-z]:[\\/]/i.test(String(sandboxDir || ''))
    || /^[a-z]:[\\/]/i.test(String(options.allowedRoot || options.sandboxRoot || ''));
  const usePosix = process.platform !== 'win32' && !hasWinDrive;
  const p = usePosix ? path.posix : path.win32;
  const foldCase = !usePosix;
  const resolved = p.resolve(raw);
  if (!usePosix) assertNotUnsafeWindowsDir(raw, resolved, 'cwd');

  const resolvedSandbox = sandboxDir ? p.resolve(String(sandboxDir)) : '';
  let allowedRoot = options.strictSandboxDir === true && resolvedSandbox
    ? resolvedSandbox
    : (options.allowedRoot || options.sandboxRoot || '');
  if (!allowedRoot && resolvedSandbox) {
    const parent = p.dirname(resolvedSandbox);
    allowedRoot = (usePosix ? parent === '/' : /^[a-z]:\\$/i.test(parent)) ? resolvedSandbox : parent;
  }
  if (!allowedRoot) {
    allowedRoot = resolveDefaultLowIlSandboxRoot();
  }
  const resolvedAllowed = p.resolve(String(allowedRoot));
  if (!usePosix) assertNotUnsafeWindowsDir(resolvedAllowed, resolvedAllowed, 'sandbox allowed root');

  const realAllowed = resolveRealpathPreservingTailWith(p, resolvedAllowed);
  if (!usePosix) assertNotUnsafeWindowsDir(raw, realAllowed, 'sandbox allowed root');
  const realCwd = resolveRealpathPreservingTailWith(p, resolved);
  if (!usePosix) assertNotUnsafeWindowsDir(raw, realCwd, 'cwd');

  if (!isWithinDirWith(p, resolvedAllowed, resolved, foldCase) || !isWithinDirWith(p, realAllowed, realCwd, foldCase)) {
    throw new Error(`Unsafe cwd rejected for Win32 Low-IL sandbox: ${resolved}`);
  }
  assertNoSymlinkEscapeBelowRootWith(p, resolvedAllowed, resolved, foldCase);
  return resolved;
}

export function quoteWin32Arg(arg) {
  const s = String(arg ?? '');
  if (s.length > 0 && !/[\s"\\]/.test(s)) return s;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += '\\'.repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += '\\'.repeat(backslashes * 2);
  out += '"';
  return out;
}

export async function createLowIlSandboxDir(sandboxRoot = resolveDefaultLowIlSandboxRoot()) {
  const rawRoot = String(sandboxRoot || resolveDefaultLowIlSandboxRoot());
  const resolvedRoot = path.win32.resolve(rawRoot);
  assertNotUnsafeWindowsDir(rawRoot, resolvedRoot, 'sandbox root');
  await mkdir(resolvedRoot, { recursive: true });
  const sandboxDir = await mkdtemp(path.win32.join(resolvedRoot, 'low-il-sandbox-'));
  await mkdir(path.win32.join(sandboxDir, 'AppData', 'Roaming'), { recursive: true });
  await mkdir(path.win32.join(sandboxDir, 'AppData', 'Local'), { recursive: true });
  await mkdir(path.win32.join(sandboxDir, 'Temp'), { recursive: true });

  const label = spawnSync('icacls.exe', [sandboxDir, '/setintegritylevel', '(OI)(CI)L'], {
    shell: false,
    windowsHide: true,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (label.error || label.status !== 0) {
    await rm(sandboxDir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`Failed to label Low-IL sandbox directory: ${label.error?.message || label.stderr || `icacls exited ${label.status}`}`);
  }
  return sandboxDir;
}

function buildChildEnvPairs(sandboxDir, baseEnv = {}, options = {}) {
  const merged = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key]) merged[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || value === null) continue;
    if (/[\0=]/.test(key)) throw new Error(`Unsafe env key rejected: ${key}`);
    const strVal = String(value);
    if (strVal.includes('\0')) throw new Error(`Unsafe env value rejected for ${key}`);
    merged[key] = strVal;
  }
  if (!options.preserveUserProfile) {
    merged.USERPROFILE = sandboxDir;
  } else if (!merged.USERPROFILE && process.env.USERPROFILE) {
    merged.USERPROFILE = process.env.USERPROFILE;
  }
  merged.HOME = sandboxDir;
  merged.APPDATA = path.win32.join(sandboxDir, 'AppData', 'Roaming');
  merged.LOCALAPPDATA = path.win32.join(sandboxDir, 'AppData', 'Local');
  merged.TEMP = path.win32.join(sandboxDir, 'Temp');
  merged.TMP = path.win32.join(sandboxDir, 'Temp');
  merged.TMPDIR = path.win32.join(sandboxDir, 'Temp');
  // Deduplicate case-insensitive keys (e.g. PATH vs Path)
  const seen = new Map();
  for (const [key, value] of Object.entries(merged)) {
    seen.set(key.toUpperCase(), `${key}=${value}`);
  }
  return [...seen.values()];
}

export async function spawnInWinLowIlSandbox(exePath, args = [], options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    throw new Error('Win32 Low-IL sandbox is only supported on Windows');
  }
  if (typeof exePath !== 'string' || !exePath.trim() || !existsSync(exePath)) {
    throw new Error(`Executable not found for Win32 Low-IL sandbox: ${exePath}`);
  }

  const sandboxRoot = options.sandboxRoot ?? resolveDefaultLowIlSandboxRoot();
  const sandboxDir = await createLowIlSandboxDir(sandboxRoot);
  const timeoutMs = normalizeSandboxTimeoutMs(options.timeoutMs);
  const activeProcessLimit = Math.min(64, Math.max(1, Math.floor(Number(options.activeProcessLimit ?? 16))));
  const jobMemoryLimitMb = Number.isFinite(Number(options.jobMemoryLimitMb))
    ? Math.min(16_384, Math.max(128, Math.floor(Number(options.jobMemoryLimitMb))))
    : DEFAULT_JOB_MEMORY_LIMIT_MB;
  const cwd = resolveSafeSandboxCwd(options.cwd, sandboxDir, {
    sandboxRoot,
    allowedRoot: options.allowedRoot,
    strictSandboxDir: options.strictSandboxDir,
  });
  const envPairs = buildChildEnvPairs(sandboxDir, options.env, {
    preserveUserProfile: options.preserveUserProfile === true,
  });
  const commandLine = [quoteWin32Arg(exePath), ...(Array.isArray(args) ? args : []).map(quoteWin32Arg)].join(' ');
  const inputBase64 = options.input !== undefined && options.input !== null
    ? Buffer.from(String(options.input), 'utf8').toString('base64')
    : '';

  const payload = JSON.stringify({
    exePath,
    commandLine,
    cwd,
    envPairs,
    activeProcessLimit,
    timeoutMs,
    inputBase64,
    jobMemoryLimitMb,
  });

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS_LAUNCHER_PATH], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let settled = false;
      let stdout = '';
      let stderr = '';
      let psStderr = '';
      let exitCode = null;
      let childPid = null;
      let timedOut = false;
      let aborted = false;
      let abortReason = '';
      let outputOverflow = false;
      let stdoutLineRemainder = '';

      const killLauncherTree = () => {
        if (child.pid) {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).unref();
        }
      };

      const abortRun = (reason = 'Win32 Low-IL sandbox execution aborted') => {
        if (aborted) return;
        aborted = true;
        abortReason = reason;
        killLauncherTree();
      };

      const onSignalAbort = () => abortRun(options.signal?.reason ? String(options.signal.reason) : 'Aborted by signal');
      if (options.signal) {
        if (options.signal.aborted) onSignalAbort();
        else options.signal.addEventListener('abort', onSignalAbort, { once: true });
      }

      const outerTimer = setTimeout(() => {
        timedOut = true;
        killLauncherTree();
      }, timeoutMs + 5000);
      outerTimer.unref?.();

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdoutBytes = 0;
      let stderrBytes = 0;

      const appendBounded = (cur, chunk, isStdout) => {
        if (outputOverflow || !chunk) return cur;
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        const prevBytes = isStdout ? stdoutBytes : stderrBytes;
        if (prevBytes + chunkBytes > MAX_SANDBOX_OUTPUT_BYTES) {
          outputOverflow = true;
          killLauncherTree();
          const remaining = Math.max(0, MAX_SANDBOX_OUTPUT_BYTES - prevBytes);
          const partial = truncateUtf8Safe(chunk, remaining);
          if (isStdout) stdoutBytes += Buffer.byteLength(partial, 'utf8');
          else stderrBytes += Buffer.byteLength(partial, 'utf8');
          return cur + partial;
        }
        if (isStdout) stdoutBytes += chunkBytes;
        else stderrBytes += chunkBytes;
        return cur + chunk;
      };

      const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', line => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg;
        try { msg = JSON.parse(trimmed); } catch { return; }
        if (msg.t === 's') {
          childPid = msg.pid;
        } else if (msg.t === 'o' && typeof msg.d === 'string') {
          const text = stdoutDecoder.write(Buffer.from(msg.d, 'base64'));
          stdout = appendBounded(stdout, text, true);
          try {
            options.onStdoutChunk?.(text, abortRun);
            if (typeof options.onStdoutLine === 'function') {
              stdoutLineRemainder += text;
              const parts = stdoutLineRemainder.split(/\r?\n/);
              stdoutLineRemainder = parts.pop() ?? '';
              for (const part of parts) {
                options.onStdoutLine(part, abortRun);
              }
            }
          } catch (err) {
            abortRun(err?.message || 'onStdout handler aborted sandbox');
          }
        } else if (msg.t === 'e' && typeof msg.d === 'string') {
          const text = stderrDecoder.write(Buffer.from(msg.d, 'base64'));
          stderr = appendBounded(stderr, text, false);
          try {
            options.onStderrChunk?.(text, abortRun);
          } catch (err) {
            abortRun(err?.message || 'onStderr handler aborted sandbox');
          }
        } else if (msg.t === 'timeout') {
          timedOut = true;
        } else if (msg.t === 'x') {
          exitCode = Number(msg.code);
        }
      });

      child.stderr?.on('data', chunk => {
        psStderr = (psStderr + String(chunk)).slice(-16_384);
      });

      child.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(outerTimer);
        options.signal?.removeEventListener?.('abort', onSignalAbort);
        reject(err);
      });

      child.on('close', psCode => {
        if (settled) return;
        settled = true;
        clearTimeout(outerTimer);
        options.signal?.removeEventListener?.('abort', onSignalAbort);
        const tailOut = stdoutDecoder.end();
        const tailErr = stderrDecoder.end();
        if (tailOut) {
          stdout = appendBounded(stdout, tailOut, true);
          stdoutLineRemainder += tailOut;
        }
        if (tailErr) stderr = appendBounded(stderr, tailErr, false);
        if (stdoutLineRemainder && typeof options.onStdoutLine === 'function' && !aborted) {
          try { options.onStdoutLine(stdoutLineRemainder, abortRun); } catch (err) { abortRun(err?.message || 'onStdoutLine error'); }
        }
        if (outputOverflow) return reject(new Error('Win32 Low-IL sandbox child output exceeded 1MiB cap'));
        if (aborted) return reject(new Error(abortReason || 'Win32 Low-IL sandbox execution aborted'));
        if (timedOut) return reject(new Error(`Win32 Low-IL sandbox timed out after ${timeoutMs}ms`));
        if (psCode !== 0 && exitCode === null) {
          return reject(new Error(psStderr.trim() || `Win32 Low-IL sandbox launcher exited ${psCode}`));
        }
        resolve({
          exitCode: exitCode ?? psCode ?? 0,
          stdout,
          stderr,
          sandboxDir,
          pid: childPid,
          integrityLevel: LOW_INTEGRITY_SID,
        });
      });

      child.stdin?.on('error', () => {});
      child.stdin?.end(`${payload}\n`);
    });
  } finally {
    if (!options.keepSandboxDir) {
      await rm(sandboxDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  }
}
