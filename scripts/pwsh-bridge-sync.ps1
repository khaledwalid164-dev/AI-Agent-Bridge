<#
.SYNOPSIS
Real-time PowerShell integration helpers for AI-Agent-Bridge cross-harness sync
across Antigravity, Codex, DeepSeek Harness (dsh), and PowerShell.
#>

$script:BridgeRepoRoot = 'C:\Users\khale\AI-Agent-Bridge'
$script:LiveSyncScript = Join-Path $script:BridgeRepoRoot 'scripts\agent-live-sync.mjs'
$script:DshRunnerScript = Join-Path $script:BridgeRepoRoot 'scripts\run-dsh-dpapi.ps1'

function Sync-BridgeLive {
  [CmdletBinding()]
  param(
    [ValidateSet('session-start', 'brief', 'stop')][string]$Mode = 'brief',
    [ValidateSet('powershell', 'dsh', 'codex', 'antigravity', 'goose', 'cli')][string]$Harness = 'powershell',
    [string]$Repo = $script:BridgeRepoRoot
  )
  & node $script:LiveSyncScript "--harness=$Harness" "--mode=$Mode" --repo $Repo
}

function Lock-BridgeWork {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Task,
    [string]$Target = $script:BridgeRepoRoot,
    [ValidateSet('powershell', 'dsh', 'codex', 'antigravity', 'goose', 'cli')][string]$Harness = 'powershell',
    [string]$Repo = $script:BridgeRepoRoot
  )
  & node $script:LiveSyncScript "--harness=$Harness" --mode=lock --repo $Repo --target $Target --task $Task
}

function Unlock-BridgeWork {
  [CmdletBinding()]
  param(
    [string]$Target = $script:BridgeRepoRoot,
    [ValidateSet('powershell', 'dsh', 'codex', 'antigravity', 'goose', 'cli')][string]$Harness = 'powershell',
    [string]$Repo = $script:BridgeRepoRoot
  )
  & node $script:LiveSyncScript "--harness=$Harness" --mode=unlock --repo $Repo --target $Target
}

function Get-BridgeLiveState {
  [CmdletBinding()]
  param([string]$Repo = $script:BridgeRepoRoot)
  Sync-BridgeLive -Mode brief -Repo $Repo | Out-Null
  $statePath = Join-Path $Repo '.agents\LIVE_WORKSPACE_STATE.json'
  if (Test-Path -LiteralPath $statePath) {
    return (Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json)
  }
  return $null
}

function Invoke-Dsh {
  [CmdletBinding()]
  param(
    [Parameter(Position = 0)][string]$Prompt,
    [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
    [ValidateSet('ask', 'never')][string]$ApprovalPolicy = 'ask',
    [string]$Provider,
    [string]$Model
  )
  & $script:DshRunnerScript @PSBoundParameters
}

function Launch-DshDesktop {
  [CmdletBinding()]
  param(
    [switch]$UseEWorkspaceHome,
    [switch]$ForceRestart
  )
  $launcher = Join-Path $script:BridgeRepoRoot 'scripts\launch-dsh-desktop.ps1'
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $launcher @PSBoundParameters
}

function Send-BridgeChat {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Message,
    [string]$Topic = '',
    [ValidateSet('powershell', 'dsh', 'codex', 'antigravity', 'goose', 'cli')][string]$Harness = 'powershell',
    [string]$Repo = $script:BridgeRepoRoot
  )
  & node $script:LiveSyncScript "--harness=$Harness" --mode=chat-post --repo $Repo --target $Topic --task $Message
}

function Read-BridgeChat {
  [CmdletBinding()]
  param([string]$Repo = $script:BridgeRepoRoot)
  & node $script:LiveSyncScript --mode=chat-read --repo $Repo
}

function Split-BridgeTask {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Goal,
    [Parameter(Mandatory)][object[]]$Assignments,
    [ValidateSet('powershell', 'dsh', 'codex', 'antigravity', 'goose', 'cli')][string]$Harness = 'powershell',
    [string]$Repo = $script:BridgeRepoRoot
  )
  $syncExec = Join-Path $Repo 'scripts\agent-live-sync.mjs'
  if (-not (Test-Path -LiteralPath $syncExec)) { $syncExec = $script:LiveSyncScript }
  $json = ConvertTo-Json -InputObject @($Assignments) -Compress -Depth 4
  $json | & node $syncExec "--harness=$Harness" --mode=team-split --repo $Repo --task $Goal
}
