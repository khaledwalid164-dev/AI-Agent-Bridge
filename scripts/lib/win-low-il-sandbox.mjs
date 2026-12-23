import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const PS_LAUNCHER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'win-low-il-launcher.ps1');

export const LOW_INTEGRITY_SID = 'S-1-16-4096';
export const DEFAULT_LOW_IL_SANDBOX_ROOT = 'E:\\AI-Workspace\\tmp';
const MAX_SANDBOX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const WIN_DEVICE_PATH_RE = /^[\\/]{2}[?.][\\/]/;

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

export function resolveSafeSandboxCwd(requestedCwd, sandboxDir) {
  if (!requestedCwd) return sandboxDir;
  const raw = String(requestedCwd).trim();
  if (WIN_DEVICE_PATH_RE.test(raw)) {
    throw new Error(`Unsafe cwd rejected (Windows device path): ${raw}`);
  }
  const resolved = path.win32.resolve(raw);
  if (WIN_DEVICE_PATH_RE.test(resolved)) {
    throw new Error(`Unsafe cwd rejected (Windows device path): ${resolved}`);
  }
  const lower = resolved.toLowerCase();
  if (!/^e:\\/i.test(resolved) || lower.startsWith('c:\\') || lower.includes('ai-agent-bridge')) {
    throw new Error(`Unsafe cwd rejected for Win32 Low-IL sandbox: ${resolved}`);
  }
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

export async function createLowIlSandboxDir(sandboxRoot = DEFAULT_LOW_IL_SANDBOX_ROOT) {
  const resolvedRoot = path.win32.resolve(String(sandboxRoot || DEFAULT_LOW_IL_SANDBOX_ROOT));
  if (!/^e:\\/i.test(resolvedRoot)) {
    throw new Error(`Low-IL sandbox root must reside on E: drive (got ${resolvedRoot})`);
  }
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

const PS_LAUNCHER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$payloadLine = [Console]::In.ReadLine()
if ([string]::IsNullOrWhiteSpace($payloadLine)) { throw 'Missing sandbox launch payload' }
$cfg = $payloadLine | ConvertFrom-Json

$csharp = @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

public static class WinLowIlLauncher {
    [StructLayout(LayoutKind.Sequential)]
    public struct SECURITY_ATTRIBUTES {
        public int nLength;
        public IntPtr lpSecurityDescriptor;
        public bool bInheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess, hThread;
        public int dwProcessId, dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SID_AND_ATTRIBUTES {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TOKEN_MANDATORY_LABEL {
        public SID_AND_ATTRIBUTES Label;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr GetCurrentProcess();

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CreateRestrictedToken(IntPtr ExistingTokenHandle, uint Flags, uint DisableSidCount, IntPtr SidsToDisable, uint DeletePrivilegeCount, IntPtr PrivilegesToDelete, uint RestrictedSidCount, IntPtr SidsToRestrict, out IntPtr NewTokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern int GetLengthSid(IntPtr pSid);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetTokenInformation(IntPtr TokenHandle, int TokenInformationClass, ref TOKEN_MANDATORY_LABEL TokenInformation, int TokenInformationLength);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION lpJobObjectInfo, int cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, uint nSize);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr LocalFree(IntPtr hMem);

    static readonly object WriteLock = new object();

    static void Emit(string json) {
        lock (WriteLock) {
            Console.Out.WriteLine(json);
            Console.Out.Flush();
        }
    }

    static Task PumpStream(IntPtr readHandle, string tag) {
        return Task.Run(() => {
            using (var fs = new FileStream(new SafeFileHandle(readHandle, true), FileAccess.Read)) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = fs.Read(buf, 0, buf.Length)) > 0) {
                    string b64 = Convert.ToBase64String(buf, 0, n);
                    Emit("{\"t\":\"" + tag + "\",\"d\":\"" + b64 + "\"}");
                }
            }
        });
    }

    public static void Launch(string exePath, string commandLine, string cwd, string[] envPairs, uint activeProcessLimit, uint timeoutMs, string inputBase64) {
        IntPtr hToken = IntPtr.Zero;
        IntPtr hRestricted = IntPtr.Zero;
        IntPtr hJob = IntPtr.Zero;
        IntPtr envPtr = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try {
            if (!OpenProcessToken(GetCurrentProcess(), 0x0002 | 0x0008 | 0x0001 | 0x0080 | 0x0100, out hToken))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken");

            // DISABLE_MAX_PRIVILEGE = 0x1
            if (!CreateRestrictedToken(hToken, 0x1, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRestricted))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateRestrictedToken");

            IntPtr pSid;
            if (!ConvertStringSidToSidW("S-1-16-4096", out pSid))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSidToSidW");
            try {
                var tml = new TOKEN_MANDATORY_LABEL {
                    Label = new SID_AND_ATTRIBUTES { Sid = pSid, Attributes = 0x00000020 }
                };
                int len = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL)) + GetLengthSid(pSid);
                if (!SetTokenInformation(hRestricted, 25, ref tml, len))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(TokenIntegrityLevel)");
            } finally {
                LocalFree(pSid);
            }

            hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW");
            var jeli = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) | JOB_OBJECT_LIMIT_ACTIVE_PROCESS (0x0008)
            jeli.BasicLimitInformation.LimitFlags = 0x2000 | 0x0008;
            jeli.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit > 0 ? activeProcessLimit : 16u;
            if (!SetInformationJobObject(hJob, 9, ref jeli, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject");

            var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
            IntPtr inRead, inWrite, outRead, outWrite, errRead, errWrite;
            if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stdin)");
            if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stdout)");
            if (!CreatePipe(out errRead, out errWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stderr)");
            SetHandleInformation(inWrite, 1, 0);
            SetHandleInformation(outRead, 1, 0);
            SetHandleInformation(errRead, 1, 0);

            var si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.dwFlags = 0x00000100 | 0x00000001;
            si.wShowWindow = 0;
            si.hStdInput = inRead;
            si.hStdOutput = outWrite;
            si.hStdError = errWrite;

            Array.Sort(envPairs, StringComparer.OrdinalIgnoreCase);
            string envBlock = string.Join("\0", envPairs) + "\0\0";
            byte[] envBytes = Encoding.Unicode.GetBytes(envBlock);
            envPtr = Marshal.AllocHGlobal(envBytes.Length);
            Marshal.Copy(envBytes, 0, envPtr, envBytes.Length);

            var sbCmd = new StringBuilder(commandLine);
            uint flags = 0x08000000 | 0x00000004 | 0x00000400; // CREATE_NO_WINDOW | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
            if (!CreateProcessAsUserW(hRestricted, exePath, sbCmd, IntPtr.Zero, IntPtr.Zero, true, flags, envPtr, cwd, ref si, out pi)) {
                int err = Marshal.GetLastWin32Error();
                CloseHandle(inRead);
                CloseHandle(inWrite);
                CloseHandle(outRead);
                CloseHandle(outWrite);
                CloseHandle(errRead);
                CloseHandle(errWrite);
                throw new Win32Exception(err, "CreateProcessAsUserW");
            }

            CloseHandle(inRead);
            CloseHandle(outWrite);
            CloseHandle(errWrite);

            if (!AssignProcessToJobObject(hJob, pi.hProcess)) {
                int err = Marshal.GetLastWin32Error();
                TerminateJobObject(hJob, 1);
                throw new Win32Exception(err, "AssignProcessToJobObject");
            }

            Emit("{\"t\":\"s\",\"pid\":" + pi.dwProcessId + "}");
            ResumeThread(pi.hThread);
            CloseHandle(pi.hThread);
            pi.hThread = IntPtr.Zero;

            using (var fsIn = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write)) {
                if (!string.IsNullOrEmpty(inputBase64)) {
                    byte[] inputBytes = Convert.FromBase64String(inputBase64);
                    fsIn.Write(inputBytes, 0, inputBytes.Length);
                    fsIn.Flush();
                }
            }

            var tOut = PumpStream(outRead, "o");
            var tErr = PumpStream(errRead, "e");

            uint waitResult = WaitForSingleObject(pi.hProcess, timeoutMs > 0 ? timeoutMs : 120000u);
            bool timedOut = waitResult == 0x00000102u;
            if (timedOut) {
                TerminateJobObject(hJob, 1);
                Emit("{\"t\":\"timeout\"}");
            }

            Task.WaitAll(new[] { tOut, tErr }, 5000);
            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);
            Emit("{\"t\":\"x\",\"code\":" + exitCode + "}");
        } finally {
            if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hJob != IntPtr.Zero) CloseHandle(hJob);
            if (hRestricted != IntPtr.Zero) CloseHandle(hRestricted);
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }
}
'@

Add-Type -TypeDefinition $csharp
[WinLowIlLauncher]::Launch(
    [string]$cfg.exePath,
    [string]$cfg.commandLine,
    [string]$cfg.cwd,
    [string[]]$cfg.envPairs,
    [uint32]$cfg.activeProcessLimit,
    [uint32]$cfg.timeoutMs,
    [string]$cfg.inputBase64
)
`;

const PS_LAUNCHER_ENCODED = Buffer.from(PS_LAUNCHER_SCRIPT, 'utf16le').toString('base64');

function buildChildEnvPairs(sandboxDir, baseEnv = {}, options = {}) {
  const merged = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) {
    if (process.env[key]) merged[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined || value === null) continue;
    merged[key] = String(value);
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

  const sandboxDir = await createLowIlSandboxDir(options.sandboxRoot ?? DEFAULT_LOW_IL_SANDBOX_ROOT);
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const activeProcessLimit = Math.min(64, Math.max(1, Math.floor(Number(options.activeProcessLimit ?? 16))));
  const cwd = resolveSafeSandboxCwd(options.cwd, sandboxDir);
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

      const appendBounded = (cur, chunk) => {
        const next = cur + chunk;
        if (Buffer.byteLength(next, 'utf8') > MAX_SANDBOX_OUTPUT_BYTES && !outputOverflow) {
          outputOverflow = true;
          killLauncherTree();
        }
        return truncateUtf8Safe(next, MAX_SANDBOX_OUTPUT_BYTES);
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
          const text = Buffer.from(msg.d, 'base64').toString('utf8');
          stdout = appendBounded(stdout, text);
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
          const text = Buffer.from(msg.d, 'base64').toString('utf8');
          stderr = appendBounded(stderr, text);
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
