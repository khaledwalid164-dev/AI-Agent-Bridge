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
  [string]$Model,
  [ValidateSet('auto', 'strongest', 'unlimited')][string]$TaskTier = 'auto',
  [string]$Mode = 'ask'
)

$ErrorActionPreference = 'Stop'
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$dshHome = 'E:\AI-Workspace\dsh\.dsh'
$dshEntry = 'E:\AI-Workspace\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
$repoRoot = 'C:\Users\khale\AI-Agent-Bridge'
$pushedRepo = $false
if ((Get-Location).Path -notlike "$repoRoot*" -and (Test-Path -LiteralPath $repoRoot)) {
  Push-Location -LiteralPath $repoRoot
  $pushedRepo = $true
}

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
$env:FASTMCP_CHECK_FOR_UPDATES = 'off'
$env:PYTHONUNBUFFERED = '1'

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$bridgeModule = Join-Path $PSScriptRoot '..\local\providers\dsh-bridge.mjs'
if (-not (Test-Path -LiteralPath $bridgeModule)) {
  $bridgeModule = Join-Path $repoRoot 'local\providers\dsh-bridge.mjs'
}
$bridgeUrl = ([System.Uri]::new((Resolve-Path -LiteralPath $bridgeModule).Path)).AbsoluteUri
if (Test-Path -LiteralPath $syncScript) {
  & node $syncScript --harness=dsh --mode=session-start --repo $repoRoot *> $null
}

$attempts = @()
if ($Provider -or $Model) {
  $attempts += [pscustomobject]@{ provider = $Provider; model = $Model }
} else {
  $env:_DSH_TASK = [string]$Prompt
  $env:_DSH_MODE = [string]$Mode
  $env:_DSH_TIER = [string]$TaskTier
  try {
    $planJson = node -e "import('$bridgeUrl').then(m => console.log(JSON.stringify(m.buildDshFailoverSequence({ task: process.env._DSH_TASK || '', mode: process.env._DSH_MODE || 'ask', env: process.env, strength: process.env._DSH_TIER || 'auto' }))))"
    $parsedPlan = $planJson | ConvertFrom-Json
    if ($parsedPlan) { $attempts = @($parsedPlan) }
  } finally {
    Remove-Item Env:_DSH_TASK, Env:_DSH_MODE, Env:_DSH_TIER -ErrorAction SilentlyContinue
  }
}
if ($attempts.Count -eq 0) { $attempts = @([pscustomobject]@{ provider = ''; model = '' }) }

$argsList = @($dshEntry, '--profile', 'headless', '--permission-mode', $PermissionMode, '--approval-policy', $ApprovalPolicy, '-')
$code = 1
try {
  for ($i = 0; $i -lt $attempts.Count; $i += 1) {
    $cand = $attempts[$i]
    if ($cand.provider) { $env:DSH_DEFAULT_PROVIDER = [string]$cand.provider } else { Remove-Item Env:DSH_DEFAULT_PROVIDER -ErrorAction SilentlyContinue }
    if ($cand.model) { $env:DSH_DEFAULT_MODEL = [string]$cand.model } else { Remove-Item Env:DSH_DEFAULT_MODEL -ErrorAction SilentlyContinue }
    $prevErrAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      if ($Prompt) {
        $runOut = ($Prompt | & node @argsList 2>&1 | ForEach-Object { "$_" } | Out-String)
      } else {
        & node @argsList
        $runOut = ''
      }
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevErrAction
    }
    if ($code -eq 0) {
      if ($runOut) { [Console]::Out.Write($runOut) }
      break
    }
    $retryable = ($i + 1 -lt $attempts.Count) -and ($runOut -match 'RATE_LIMIT|QUOTA|\b429\b|\b503\b|\b502\b|\b500\b|\b404\b|model not found|resource has been exhausted|timeout|timed out|overloaded|unavailable')
    if (-not $retryable) {
      if ($runOut) { [Console]::Out.Write($runOut) }
      break
    }
  }
} finally {
  if ($pushedRepo) { Pop-Location }
  if (Test-Path -LiteralPath $syncScript) {
    & node $syncScript --harness=dsh --mode=stop --repo $repoRoot *> $null
  }
}
exit $code
