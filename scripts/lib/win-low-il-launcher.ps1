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

    public static void Launch(string exePath, string commandLine, string cwd, string[] envPairs, uint activeProcessLimit, uint timeoutMs, string inputBase64, uint jobMemoryLimitMb) {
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
            // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) | JOB_OBJECT_LIMIT_ACTIVE_PROCESS (0x0008) | JOB_OBJECT_LIMIT_JOB_MEMORY (0x0200)
            jeli.BasicLimitInformation.LimitFlags = 0x2000 | 0x0008 | 0x0200;
            jeli.BasicLimitInformation.ActiveProcessLimit = activeProcessLimit > 0 ? activeProcessLimit : 16u;
            ulong memMb = jobMemoryLimitMb > 0 ? (ulong)jobMemoryLimitMb : 1536UL;
            jeli.JobMemoryLimit = new UIntPtr(memMb * 1024UL * 1024UL);
            if (!SetInformationJobObject(hJob, 9, ref jeli, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject");

            var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = true };
            IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero, errRead = IntPtr.Zero, errWrite = IntPtr.Zero;
            if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "CreatePipe(stdin)");
            if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) {
                int e = Marshal.GetLastWin32Error(); CloseHandle(inRead); CloseHandle(inWrite);
                throw new Win32Exception(e, "CreatePipe(stdout)");
            }
            if (!CreatePipe(out errRead, out errWrite, ref sa, 0)) {
                int e = Marshal.GetLastWin32Error(); CloseHandle(inRead); CloseHandle(inWrite); CloseHandle(outRead); CloseHandle(outWrite);
                throw new Win32Exception(e, "CreatePipe(stderr)");
            }
            if (!SetHandleInformation(inWrite, 1, 0) || !SetHandleInformation(outRead, 1, 0) || !SetHandleInformation(errRead, 1, 0)) {
                int e = Marshal.GetLastWin32Error();
                CloseHandle(inRead); CloseHandle(inWrite); CloseHandle(outRead); CloseHandle(outWrite); CloseHandle(errRead); CloseHandle(errWrite);
                throw new Win32Exception(e, "SetHandleInformation");
            }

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

            // Start stdout/stderr pumps BEFORE writing stdin to prevent bidirectional pipe deadlocks.
            var tOut = PumpStream(outRead, "o");
            var tErr = PumpStream(errRead, "e");
            var tIn = Task.Run(() => {
                try {
                    using (var fsIn = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write)) {
                        if (!string.IsNullOrEmpty(inputBase64)) {
                            byte[] inputBytes = Convert.FromBase64String(inputBase64);
                            fsIn.Write(inputBytes, 0, inputBytes.Length);
                            fsIn.Flush();
                        }
                    }
                } catch (IOException) {
                    // Child may exit before consuming all stdin.
                } catch (ObjectDisposedException) {
                }
            });

            uint waitResult = WaitForSingleObject(pi.hProcess, timeoutMs > 0 ? timeoutMs : 120000u);
            bool timedOut = waitResult == 0x00000102u;
            if (timedOut) {
                TerminateJobObject(hJob, 1);
                Emit("{\"t\":\"timeout\"}");
            }

            try { tIn.Wait(1000); } catch (AggregateException) { }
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
$jobMemLimitMb = if ($cfg.PSObject.Properties['jobMemoryLimitMb'] -and $cfg.jobMemoryLimitMb) { [uint32]$cfg.jobMemoryLimitMb } else { [uint32]1536 }
[WinLowIlLauncher]::Launch(
    [string]$cfg.exePath,
    [string]$cfg.commandLine,
    [string]$cfg.cwd,
    [string[]]$cfg.envPairs,
    [uint32]$cfg.activeProcessLimit,
    [uint32]$cfg.timeoutMs,
    [string]$cfg.inputBase64,
    $jobMemLimitMb
)
