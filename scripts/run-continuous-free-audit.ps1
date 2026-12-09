<#
.SYNOPSIS
Run a continuous $0 read-only multi-agent audit cycle across FreeLLMAPI, Claude Code, and DSH,
archiving findings strictly on E:\AI-Workspace\logs\continuous-audit and posting a 1-line summary
to .agents\LIVE_CHAT.md without consuming Antigravity credits.
#>
[CmdletBinding()]
param(
  [switch]$SelfCheckOnly,
  [switch]$IncludeMuse,
  [switch]$Broadcast,
  [string]$BridgeRepo,
  [ValidateSet('auto', 'security', 'resilience', 'integrations', 'docs')][string]$Slice = 'auto'
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$logDir = 'E:\AI-Workspace\logs\continuous-audit'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$selfHealRaw = & node (Join-Path $repoRoot 'scripts\self-heal.mjs') --mode=check 2>&1 | Out-String
$selfHealOk = ($LASTEXITCODE -eq 0)
$driftRaw = & node (Join-Path $repoRoot 'scripts\drift-guardian.mjs') --mode=brief --harness=cli 2>&1 | Out-String
$driftOk = ($LASTEXITCODE -eq 0)

if ($SelfCheckOnly) {
  Write-Output ("CONTINUOUS_AUDIT_SELFCHECK selfHeal=" + $selfHealOk + " drift=" + $driftOk + " logDir=" + $logDir)
  if (-not ($selfHealOk -and $driftOk)) { exit 1 }
  exit 0
}

$freeLauncher = Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1'
if (Test-Path -LiteralPath $freeLauncher) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $freeLauncher -Detached *> $null
}

$sliceMap = @{
  security     = 'src/ingress.mjs, src/oauth-mcp.mjs, src/mcp.mjs, and src/security.mjs'
  resilience   = 'local/daemon.mjs, local/bridge-router.mjs, scripts/bridge-router.mjs, and scripts/self-heal.mjs'
  integrations = 'src/cloud-executor.mjs, src/llm-mesh.mjs, plugins/chemeng-core-mcp/server.py, and scripts/mcp-dynamic-gateway.mjs'
  docs         = 'docs/CLAIMS.md, .agents/PROJECT_MEMORY.md, .agents/target-invariants.json, and .github/workflows/'
}
$orderedSlices = @('security', 'resilience', 'integrations', 'docs')
$effectiveSlice = if ($Slice -eq 'auto') { $orderedSlices[((Get-Date).ToUniversalTime().Hour % $orderedSlices.Count)] } else { $Slice }
$targetScope = $sliceMap[$effectiveSlice]
$claudePrompt = "Read-only continuous `$0 audit ($effectiveSlice): check $targetScope for verified bugs, security issues, or stale models. Reply with <=5 terse bullet findings citing file:line."
$dshPrompt = "Read-only continuous `$0 audit ($effectiveSlice): cross-check $targetScope and tests for edge-case gaps or regressions. Reply with <=5 terse bullet findings citing file:line."

$claudeScript = Join-Path $repoRoot 'scripts\run-claude-dpapi.ps1'
$dshScript = Join-Path $repoRoot 'scripts\run-dsh-dpapi.ps1'

$claudeJob = Start-Job -ScriptBlock {
  param($s, $p, $r)
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Prompt $p -PermissionMode read-only -Model claude-haiku-4-5 -BridgeRepo $r 2>&1 | Out-String
} -ArgumentList $claudeScript, $claudePrompt, $repoRoot

$dshJob = Start-Job -ScriptBlock {
  param($s, $p, $r)
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Prompt $p -PermissionMode read-only -Provider freellmapi -Model auto -BridgeRepo $r 2>&1 | Out-String
} -ArgumentList $dshScript, $dshPrompt, $repoRoot

$null = Wait-Job -Job @($claudeJob, $dshJob) -Timeout 180
$claudeOut = (Receive-Job -Job $claudeJob -ErrorAction SilentlyContinue | Out-String).Trim()
$dshOut = (Receive-Job -Job $dshJob -ErrorAction SilentlyContinue | Out-String).Trim()
Remove-Job -Job @($claudeJob, $dshJob) -Force -ErrorAction SilentlyContinue

$museOut = ''
$museScript = Join-Path $repoRoot 'scripts\run-muse-dpapi.ps1'
if ($IncludeMuse -and (Test-Path -LiteralPath $museScript)) {
  Write-Output 'Triggering Muse synthesis pass...'
  $musePrompt = "Read-only continuous `$0 audit ($effectiveSlice): synthesize key gaps in $targetScope."
  $museJob = Start-Job -ScriptBlock {
    param($s, $p, $sl, $r)
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $s -Prompt $p -PermissionMode read-only -Slice $sl -BridgeRepo $r 2>&1 | Out-String
  } -ArgumentList $museScript, $musePrompt, $effectiveSlice, $repoRoot
  $null = Wait-Job -Job $museJob -Timeout 120
  $museOut = (Receive-Job -Job $museJob -ErrorAction SilentlyContinue | Out-String).Trim()
  Remove-Job -Job $museJob -Force -ErrorAction SilentlyContinue
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$reportPath = Join-Path $logDir "audit-$stamp-$effectiveSlice.md"
$latestPath = Join-Path $logDir 'latest.md'
$report = @"
# Continuous Zero-Cost ($0) Audit ($stamp | slice=$effectiveSlice)
- self-heal check pass: $selfHealOk
- drift-guardian brief pass: $driftOk

## Claude Code (FreeLLMAPI)
$claudeOut

## DSH (FreeLLMAPI auto)
$dshOut
"@
if ($museOut) {
  $report += "`n`n## Muse Synthesis (FreeLLMAPI)`n$museOut`n"
}
[System.IO.File]::WriteAllText($reportPath, $report, [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllText($latestPath, $report, [System.Text.UTF8Encoding]::new($false))

$summary = "Continuous `$0 audit [$effectiveSlice]: selfHeal=$selfHealOk drift=$driftOk; ClaudeCode=$(($claudeOut.Length))b DSH=$(($dshOut.Length))b -> archived on E:\AI-Workspace\logs\continuous-audit\latest.md"
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$bridgeToken = $env:BRIDGE_MASTER_TOKEN
if ([string]::IsNullOrWhiteSpace($bridgeToken) -and (Test-Path -LiteralPath $vaultPath)) {
  try {
    Add-Type -AssemblyName System.Security
    $protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
    $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
      $protectedBytes,
      $null,
      [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    try {
      $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
      $bridgeToken = [string]$parsed.PSObject.Properties['BRIDGE_MASTER_TOKEN'].Value
    } finally {
      [Array]::Clear($plainBytes, 0, $plainBytes.Length)
    }
  } catch {
    $bridgeToken = ''
  }
}

$prevBridgeUrl = $env:BRIDGE_URL
$prevBridgeToken = $env:BRIDGE_MASTER_TOKEN
$prevAutoDpapi = $env:BRIDGE_AUTO_DPAPI
try {
  if (-not [string]::IsNullOrWhiteSpace($bridgeToken)) {
    if ([string]::IsNullOrWhiteSpace($env:BRIDGE_URL)) {
      $env:BRIDGE_URL = 'https://ai-agent-bridge.khaledwalid164.workers.dev'
    }
    $env:BRIDGE_MASTER_TOKEN = $bridgeToken
    $env:BRIDGE_AUTO_DPAPI = '1'
  }
  & node (Join-Path $repoRoot 'scripts\agent-live-sync.mjs') --mode=chat-post --harness=claude-code --repo $repoRoot --target=continuous-audit --task="$summary"
  if ($Broadcast) {
    $broadcastScript = Join-Path $repoRoot 'scripts\broadcast-milestone.mjs'
    if (Test-Path -LiteralPath $broadcastScript) {
      & node $broadcastScript --harness=claude-code --repo $repoRoot --title="Continuous FreeAudit [$effectiveSlice]" --summary="$summary" --skip-local *> $null
    }
  }
} finally {
  if ($null -eq $prevBridgeUrl) { Remove-Item Env:BRIDGE_URL -ErrorAction SilentlyContinue } else { $env:BRIDGE_URL = $prevBridgeUrl }
  if ($null -eq $prevBridgeToken) { Remove-Item Env:BRIDGE_MASTER_TOKEN -ErrorAction SilentlyContinue } else { $env:BRIDGE_MASTER_TOKEN = $prevBridgeToken }
  if ($null -eq $prevAutoDpapi) { Remove-Item Env:BRIDGE_AUTO_DPAPI -ErrorAction SilentlyContinue } else { $env:BRIDGE_AUTO_DPAPI = $prevAutoDpapi }
}
Write-Output $summary
