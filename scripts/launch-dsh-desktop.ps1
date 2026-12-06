<#
.SYNOPSIS
Launch DeepSeek Harness Desktop UI reliably with Windows DPAPI BYOK LLM keys loaded in memory only,
zombie/tray single-instance recovery, full AI-Agent-Bridge workspace sync, and zero plaintext secrets on disk.
#>
[CmdletBinding()]
param(
  [switch]$UseEWorkspaceHome,
  [switch]$ForceRestart
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  throw "DeepSeek Harness.exe not found at $exe"
}

$existing = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($existing.Count -gt 0) {
  $visible = @($existing | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero -and $_.Responding })
  if (-not $ForceRestart -and $visible.Count -gt 0) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DshWin32 {
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
'@ -ErrorAction SilentlyContinue
    [DshWin32]::ShowWindowAsync($visible[0].MainWindowHandle, 9) | Out-Null
    [DshWin32]::SetForegroundWindow($visible[0].MainWindowHandle) | Out-Null
    Write-Output "Focused active DeepSeek Harness Desktop window (PID=$($visible[0].Id)). Pass -ForceRestart to reboot."
    exit 0
  }

  # Recover from Electron hidden-tray / killed-renderer lock states so reopening never stalls silently.
  $existing | Stop-Process -Force -ErrorAction SilentlyContinue
  $staleChildren = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.Name -eq 'node.exe' -or $_.Name -eq 'python.exe') -and
    ($_.CommandLine -like '*--harness dsh*' -or $_.CommandLine -like '*chemeng-core-mcp*')
  })
  foreach ($child in $staleChildren) {
    Stop-Process -Id $child.ProcessId -Force -ErrorAction SilentlyContinue
  }
  $deadline = [DateTime]::UtcNow.AddSeconds(5)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (-not (Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)) { break }
    Start-Sleep -Milliseconds 150
  }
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
    foreach ($key in @('ZAI_API_KEY', 'NVIDIA_NIM_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'SAMBANOVA_API_KEY', 'GROQ_API_KEY')) {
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

$repoRoot = 'C:\Users\khale\AI-Agent-Bridge'
$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
if (Test-Path -LiteralPath $syncScript) {
  & node $syncScript --harness=dsh --mode=session-start --repo $repoRoot *> $null
}

Start-Process -FilePath $exe -ArgumentList @('--disable-gpu-sandbox') -WorkingDirectory $repoRoot | Out-Null
Write-Output ("Launched DeepSeek Harness Desktop cleanly (DSH_HOME=" + $env:DSH_HOME + ", cwd=" + $repoRoot + ")")
