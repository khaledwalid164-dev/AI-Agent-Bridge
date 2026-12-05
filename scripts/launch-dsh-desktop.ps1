<#
.SYNOPSIS
Launch DeepSeek Harness Desktop UI with Windows DPAPI BYOK LLM keys loaded in memory only,
full AI-Agent-Bridge workspace sync, and zero plaintext secrets written to disk.
#>
[CmdletBinding()]
param(
  [switch]$UseEWorkspaceHome
)

$ErrorActionPreference = 'Stop'
$exe = Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'
if (-not (Test-Path -LiteralPath $exe)) {
  throw "DeepSeek Harness.exe not found at $exe"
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

$repoRoot = 'C:\Users\khale\AI-Agent-Bridge'
$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
if (Test-Path -LiteralPath $syncScript) {
  & node $syncScript --harness=dsh --mode=session-start --repo $repoRoot *> $null
}

Start-Process -FilePath $exe -WorkingDirectory $repoRoot | Out-Null
Write-Output ("Launched DeepSeek Harness Desktop (DSH_HOME=" + $env:DSH_HOME + ", cwd=" + $repoRoot + ")")
