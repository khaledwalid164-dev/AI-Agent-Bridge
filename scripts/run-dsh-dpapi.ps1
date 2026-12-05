<#
.SYNOPSIS
Launch @deepseek-ai/dsh cleanly from E:\AI-Workspace\dsh with BYOK $0 keys loaded in-memory from Windows DPAPI.
Zero plaintext secrets are stored in DSH config files or printed to stdout.
#>
[CmdletBinding()]
param(
  [string]$Prompt,
  [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
  [ValidateSet('ask', 'never')][string]$ApprovalPolicy = 'ask',
  [string]$Provider,
  [string]$Model
)

$ErrorActionPreference = 'Stop'
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$dshHome = 'E:\AI-Workspace\dsh\.dsh'
$dshEntry = 'E:\AI-Workspace\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'

if (-not (Test-Path -LiteralPath $dshEntry)) {
  throw "DSH entry not found at $dshEntry"
}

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

$env:DSH_HOME = $dshHome
$env:DSH_PERMISSION_MODE = $PermissionMode
$env:DSH_TELEMETRY_MODE = 'DISABLED'
if ($Provider) { $env:DSH_DEFAULT_PROVIDER = $Provider }
if ($Model) { $env:DSH_DEFAULT_MODEL = $Model }

$repoRoot = 'C:\Users\khale\AI-Agent-Bridge'
$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
if (Test-Path -LiteralPath $syncScript) {
  & node $syncScript --harness=dsh --mode=session-start --repo $repoRoot *> $null
}

$argsList = @($dshEntry, '--profile', 'headless', '--permission-mode', $PermissionMode, '--approval-policy', $ApprovalPolicy, '-')
try {
  if ($Prompt) {
    $Prompt | & node @argsList
  } else {
    & node @argsList
  }
  $code = $LASTEXITCODE
} finally {
  if (Test-Path -LiteralPath $syncScript) {
    & node $syncScript --harness=dsh --mode=stop --repo $repoRoot *> $null
  }
}
exit $code
