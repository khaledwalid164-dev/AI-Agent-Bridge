<#
.SYNOPSIS
Launch Muse local $0 task runner backed by FreeLLMAPI loopback and DPAPI credentials,
archiving outputs strictly under E:\AI-Workspace\logs\muse-tasks and posting to LIVE_CHAT.
#>
[CmdletBinding()]
param(
  [string]$Prompt,
  [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
  [string]$Slice = 'general',
  [string]$ApiBase,
  [switch]$SelfCheckOnly,
  [switch]$Broadcast,
  [string]$BridgeRepo
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$freeLlmLauncher = Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1'
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$logDir = 'E:\AI-Workspace\logs\muse-tasks'

if ($SelfCheckOnly) {
  $prevCheckEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $null = & node (Join-Path $repoRoot 'scripts\agent-live-sync.mjs') --harness=muse --mode=brief --repo $repoRoot 2>&1 | Out-String
    $syncOk = ($LASTEXITCODE -eq 0)
  } catch { $syncOk = $false } finally { $ErrorActionPreference = $prevCheckEap }
  try { $vaultExists = [bool](Test-Path -LiteralPath $vaultPath -ErrorAction Stop) } catch { $vaultExists = $false }
  New-Item -ItemType Directory -Force -Path $logDir | Out-Null
  $dirOk = (Test-Path -LiteralPath $logDir)
  $okAll = ($syncOk -and $vaultExists -and $dirOk)
  Write-Output ("MUSE_RUNNER_SELFCHECK ok=" + $okAll.ToString().ToLowerInvariant() + " syncOk=" + $syncOk.ToString().ToLowerInvariant() + " vaultExists=" + $vaultExists.ToString().ToLowerInvariant() + " dirOk=" + $dirOk.ToString().ToLowerInvariant())
  if (-not $okAll) { exit 1 }
  exit 0
}

$resolvedApiBase = if ($ApiBase) { $ApiBase.TrimEnd('/') } elseif ($env:MUSE_API_BASE) { $env:MUSE_API_BASE.TrimEnd('/') } else { 'http://127.0.0.1:3131' }
[System.Uri]$uri = $null
if (-not [System.Uri]::TryCreate($resolvedApiBase, [System.UriKind]::Absolute, [ref]$uri)) {
  throw 'Muse runner requires a valid absolute FreeLLMAPI URI'
}
if ($uri.Scheme -notin @('http', 'https') -or -not [string]::IsNullOrEmpty($uri.UserInfo) -or $uri.Host -notin @('127.0.0.1', 'localhost', '::1', '[::1]')) {
  throw "Muse runner requires loopback HTTP/HTTPS FreeLLMAPI URI without credentials; got $resolvedApiBase"
}

if ($resolvedApiBase -eq 'http://127.0.0.1:3131' -and (Test-Path -LiteralPath $freeLlmLauncher)) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $freeLlmLauncher -Detached *> $null
}

$apiKey = $env:FREELLMAPI_UNIFIED_KEY
$bridgeMasterToken = $env:BRIDGE_MASTER_TOKEN
if ([string]::IsNullOrWhiteSpace($apiKey) -or [string]::IsNullOrWhiteSpace($bridgeMasterToken)) {
  if (-not (Test-Path -LiteralPath $vaultPath)) {
    throw "DPAPI vault not found at $vaultPath"
  }
  Add-Type -AssemblyName System.Security
  $protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  try {
    $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
    if ([string]::IsNullOrWhiteSpace($apiKey)) {
      $apiKey = [string]$parsed.PSObject.Properties['FREELLMAPI_UNIFIED_KEY'].Value
    }
    if ([string]::IsNullOrWhiteSpace($bridgeMasterToken)) {
      $bridgeMasterToken = [string]$parsed.PSObject.Properties['BRIDGE_MASTER_TOKEN'].Value
    }
  } finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
}
if ([string]::IsNullOrWhiteSpace($apiKey)) {
  throw 'FREELLMAPI_UNIFIED_KEY is missing from DPAPI vault'
}

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$syncRunner = {
  param($scriptPath, $mode, $repoPath)
  & node $scriptPath --harness=muse "--mode=$mode" --repo $repoPath *> $null
  [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
$syncStart = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'session-start' -Repo $repoRoot -Runner $syncRunner
if ($syncStart.Succeeded) { Write-Output $syncStart.Message } else { Write-Warning $syncStart.Message }

$taskText = $Prompt
if ([string]::IsNullOrWhiteSpace($taskText) -and [Console]::IsInputRedirected) {
  $taskText = Get-DshTaskInput -Prompt $Prompt -ReadInput { [Console]::In.ReadToEnd() }
}
if ([string]::IsNullOrWhiteSpace($taskText)) {
  Write-Output 'Muse live-sync ready. Provide -Prompt "<task>" or pipe stdin to run a $0 Muse task.'
  $syncStop = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  if ($syncStop.Succeeded) { Write-Output $syncStop.Message }
  exit 0
}

New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$bodyObj = @{
  model = 'auto'
  temperature = 0.2
  max_tokens = 2048
  messages = @(
    @{
      role = 'system'
      content = "You are Muse, collaborative verifier and synthesizer in AI-Agent-Bridge ($PermissionMode mode, slice=$Slice). Keep outputs concise, factual, citing file:line where relevant."
    },
    @{
      role = 'user'
      content = $taskText
    }
  )
}
$bodyJson = ($bodyObj | ConvertTo-Json -Depth 6 -Compress)
$headers = @{
  Authorization  = "Bearer $apiKey"
  'Content-Type' = 'application/json'
}

$resp = Invoke-RestMethod -Method Post -Uri "$resolvedApiBase/v1/chat/completions" -Headers $headers -Body $bodyJson -MaximumRedirection 0 -TimeoutSec 120
$content = [string]$resp.choices[0].message.content
if ([string]::IsNullOrWhiteSpace($content)) {
  throw 'Muse received empty completion from FreeLLMAPI'
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$responsePath = Join-Path $logDir "muse-$stamp.md"
$latestPath = Join-Path $logDir 'latest.md'
$archiveText = @"
# Muse Task Archive ($stamp | slice=$Slice | mode=$PermissionMode)

## Prompt
$taskText

## Response
$content
"@
[System.IO.File]::WriteAllText($responsePath, $archiveText, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText($latestPath, $archiveText, [System.Text.UTF8Encoding]::new($false))

$summary = "Muse task completed [$Slice]: $(($content.Length))b archived at $responsePath"
$prevBridgeUrl = $env:BRIDGE_URL
$prevBridgeToken = $env:BRIDGE_MASTER_TOKEN
$prevAutoDpapi = $env:BRIDGE_AUTO_DPAPI
try {
  if (-not [string]::IsNullOrWhiteSpace($bridgeMasterToken)) {
    if ([string]::IsNullOrWhiteSpace($env:BRIDGE_URL) -and -not [string]::IsNullOrWhiteSpace($env:BRIDGE_WORKER_URL)) {
      $env:BRIDGE_URL = $env:BRIDGE_WORKER_URL
    }
    $env:BRIDGE_MASTER_TOKEN = $bridgeMasterToken
    $env:BRIDGE_AUTO_DPAPI = '1'
  }
  if ($env:MUSE_SKIP_CHAT_POST -ne '1') {
    & node $syncScript --mode=chat-post --harness=muse --repo $repoRoot --target=muse-task --task="$summary"
  }
  if ($Broadcast) {
    $broadcastScript = Join-Path $repoRoot 'scripts\broadcast-milestone.mjs'
    if (Test-Path -LiteralPath $broadcastScript) {
      & node $broadcastScript --harness=muse --repo $repoRoot --title="Muse [$Slice] Completed" --summary="$summary" --skip-local *> $null
    }
  }
} finally {
  if ($null -eq $prevBridgeUrl) { Remove-Item Env:BRIDGE_URL -ErrorAction SilentlyContinue } else { $env:BRIDGE_URL = $prevBridgeUrl }
  if ($null -eq $prevBridgeToken) { Remove-Item Env:BRIDGE_MASTER_TOKEN -ErrorAction SilentlyContinue } else { $env:BRIDGE_MASTER_TOKEN = $prevBridgeToken }
  if ($null -eq $prevAutoDpapi) { Remove-Item Env:BRIDGE_AUTO_DPAPI -ErrorAction SilentlyContinue } else { $env:BRIDGE_AUTO_DPAPI = $prevAutoDpapi }
}

$syncStop = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
if ($syncStop.Succeeded) { Write-Output $syncStop.Message } else { Write-Warning $syncStop.Message }
Write-Output $content
