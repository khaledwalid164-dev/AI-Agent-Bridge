<#
.SYNOPSIS
Zero-cost continuous watcher keeping Antigravity (main + forked chats), Codex interactive sessions,
and sibling worktree file ownership synchronized in E:\AI-Workspace\state\LIVE_CROSS_SESSION_FEED.{json,md}
and .agents\LIVE_CHAT.md.
#>
[CmdletBinding()]
param(
  [int]$IntervalSeconds = 15,
  [int]$MirrorCooldownSeconds = 300,
  [int]$MaxIterations = 0,
  [switch]$Once,
  [switch]$SelfCheckOnly,
  [string]$BridgeRepo
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$syncScript = Join-Path $repoRoot 'scripts\cross-session-sync.mjs'

if ($SelfCheckOnly) {
  $raw = & node $syncScript --self-check 2>&1 | Out-String
  $ok = ($LASTEXITCODE -eq 0) -and ($raw -match '"ok":true')
  Write-Output ("CROSS_SYNC_WATCHER_SELFCHECK ok=" + $ok.ToString().ToLowerInvariant())
  if (-not $ok) { exit 1 }
  exit 0
}

$iter = 0
while ($true) {
  $iter += 1
  & node $syncScript --mirror-chat --mirror-cooldown $MirrorCooldownSeconds --repo $repoRoot *> $null
  if ($Once) { break }
  if ($MaxIterations -gt 0 -and $iter -ge $MaxIterations) { break }
  Start-Sleep -Seconds ([Math]::Max(5, $IntervalSeconds))
}
