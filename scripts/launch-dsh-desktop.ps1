<#
.SYNOPSIS
Launch DeepSeek Harness Desktop UI reliably with Windows DPAPI BYOK LLM keys loaded in memory only,
zombie/tray single-instance recovery, full AI-Agent-Bridge workspace sync, and zero plaintext secrets on disk.
#>
[CmdletBinding()]
param(
  [switch]$UseEWorkspaceHome,
  [switch]$ForceRestart,
  [string]$BridgeRepo
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$exe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  throw "DeepSeek Harness.exe not found at $exe"
}

$snapshot = @(Get-DshProcessSnapshot)
$uncertain = @(Get-DshUncertainAppProcess -Snapshot $snapshot -ExpectedExecutable $exe)
if ($uncertain.Count -gt 0) {
  $ids = @($uncertain | ForEach-Object { [string]$_.ProcessId }) -join ', '
  throw "A DeepSeek Harness process has an unverified executable path (PID $ids); leaving it untouched and refusing a second launch."
}
$owned = @(Get-DshOwnedProcessTree -Snapshot $snapshot -ExpectedExecutable $exe)
$ownScriptProcess = Get-DshCurrentProcessIdentity -ProcessId $PID
$ownedIds = @($owned | ForEach-Object { $_.Process.ProcessId })
if ($ownedIds -contains [int]$PID -or ($ownScriptProcess -and $ownedIds -contains [int]$ownScriptProcess.ParentProcessId)) {
  throw 'Refusing restart because this launcher is running inside the DeepSeek Harness process tree.'
}
$roots = @($owned | Where-Object { $_.Depth -eq 0 })
if ($roots.Count -gt 0) {
  $visible = @($roots | Where-Object { $_.Process.MainWindowHandle -ne [IntPtr]::Zero -and $_.Process.Responding })
  if (-not $ForceRestart -and $visible.Count -gt 0) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshWin32 {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@ -ErrorAction SilentlyContinue
    $windowHandle = $visible[0].Process.MainWindowHandle
    $null = [DshWin32]::ShowWindowAsync($windowHandle, 9)
    $activationRequested = [DshWin32]::SetForegroundWindow($windowHandle)
    $foregroundHandle = [DshWin32]::GetForegroundWindow()
    if (Test-DshFocusSucceeded -TargetHandle $windowHandle -ForegroundHandle $foregroundHandle) {
      Write-Output "Activated existing DeepSeek Harness Desktop window (PID=$($visible[0].Process.ProcessId)). Pass -ForceRestart to restart."
    } else {
      Write-Warning "Restored existing DeepSeek Harness Desktop window (PID=$($visible[0].Process.ProcessId)); Windows did not confirm focus (activation request accepted=$activationRequested). No second instance was started."
    }
    exit 0
  }

  $null = Confirm-DshRestartSequence -InitialSnapshot $snapshot -ExpectedExecutable $exe `
    -StopOwned {
      param($ownedTree)
      foreach ($entry in ($ownedTree | Sort-Object -Property @{ Expression = 'Depth'; Ascending = $true })) {
        $process = $entry.Process
        $fresh = Get-DshCurrentProcessIdentity -ProcessId $process.ProcessId
        if (-not $fresh) { continue }
        if (-not (Test-DshSameProcessIdentity -Expected $process -Actual $fresh)) {
          throw "Cannot confirm owned process identity for PID $($process.ProcessId); refusing to stop it."
        }
        if ($entry.Depth -eq 0 -and $process.MainWindowHandle -ne [IntPtr]::Zero) {
          try { $windowProcess = Get-Process -Id $process.ProcessId -ErrorAction Stop; $null = $windowProcess.CloseMainWindow() } catch {}
        }
      }
      $graceDeadline = [DateTime]::UtcNow.AddSeconds(3)
      while ([DateTime]::UtcNow -lt $graceDeadline) {
        $current = @(Get-DshProcessSnapshot)
        if (@(Get-DshOwnedProcessTree -Snapshot $current -ExpectedExecutable $exe).Count -eq 0) { return }
        Start-Sleep -Milliseconds 100
      }
      $remaining = @(Get-DshOwnedProcessTree -Snapshot (Get-DshProcessSnapshot) -ExpectedExecutable $exe)
      foreach ($entry in $remaining) {
        $process = $entry.Process
        $fresh = Get-DshCurrentProcessIdentity -ProcessId $process.ProcessId
        if (-not $fresh) { continue }
        if (-not (Test-DshSameProcessIdentity -Expected $process -Actual $fresh)) {
          throw "Cannot revalidate owned process PID $($process.ProcessId); refusing force-stop."
        }
        Stop-Process -Id $process.ProcessId -Force -ErrorAction Stop
      }
    } `
    -RefreshSnapshot { @(Get-DshProcessSnapshot) } `
    -OnReady { $script:DshRestartReady = $true }
}

$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
Add-Type -AssemblyName System.Security
if (Test-Path -LiteralPath $vaultPath) {
  $protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  try {
    $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
    $nimAllowed = ($env:DSH_NVIDIA_NIM_FREE_ENDPOINT -eq '1')
    $loadedKeys = @('ZAI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY')
    if ($nimAllowed) { $loadedKeys += 'NVIDIA_NIM_API_KEY' }
    foreach ($key in $loadedKeys) {
      $prop = $parsed.PSObject.Properties[$key]
      if ($prop -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) {
        [Environment]::SetEnvironmentVariable($key, [string]$prop.Value, 'Process')
      }
    }
  } finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
}

if ($UseEWorkspaceHome) {
  $env:DSH_HOME = 'E:\AI-Workspace\dsh\.dsh'
} else {
  $env:DSH_HOME = Join-Path $env:USERPROFILE '.dsh'
}
$env:DSH_TELEMETRY_MODE = 'DISABLED'
$env:FASTMCP_CHECK_FOR_UPDATES = 'off'
$env:PYTHONUNBUFFERED = '1'

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$syncResult = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'session-start' -Repo $repoRoot -Runner {
  param($scriptPath, $mode, $repoPath)
  & node $scriptPath --harness=dsh "--mode=$mode" --repo $repoPath *> $null
  [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
if ($syncResult.Succeeded) { Write-Output $syncResult.Message } else { Write-Warning $syncResult.Message }

Start-Process -FilePath $exe -WorkingDirectory $repoRoot | Out-Null
Write-Output ("Launched DeepSeek Harness Desktop cleanly (DSH_HOME=" + $env:DSH_HOME + ", cwd=" + $repoRoot + ")")
