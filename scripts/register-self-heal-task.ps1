[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'Medium')]
param(
  [ValidateRange(5, 1440)]
  [int]$IntervalMinutes = 15,
  [string]$TaskName = 'AI-Agent-Bridge-SelfHeal',
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [switch]$AllowWorktree,
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'

if ($Remove) {
  $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  if ($null -eq $task) {
    Write-Output "Self-heal task '$TaskName' is not registered."
    exit 0
  }
  if ($PSCmdlet.ShouldProcess($TaskName, 'Unregister scheduled self-heal task')) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed scheduled self-heal task '$TaskName'."
  }
  exit 0
}

if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows Task Scheduler.' }
$repoPath = (Resolve-Path -LiteralPath $RepoRoot).Path
$gitMarker = Join-Path $repoPath '.git'
$isWorktree = ($repoPath -match '[\\/]worktrees[\\/]') -or (Test-Path -LiteralPath $gitMarker -PathType Leaf)
if ($isWorktree -and -not $AllowWorktree) {
  throw 'Refusing to register scheduled self-heal task against an isolated worktree; pass the main checkout path or -AllowWorktree explicitly.'
}
$entry = Join-Path $repoPath 'scripts\self-heal.mjs'
if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'scripts/self-heal.mjs was not found under RepoRoot.' }
if (-not (Test-Path -LiteralPath 'E:\AI-Workspace' -PathType Container)) { throw 'E:\AI-Workspace must exist before installing the scheduled task.' }
$node = (Get-Command node.exe -ErrorAction Stop).Source
$user = "$env:USERDOMAIN\$env:USERNAME"
$entryResolved = (Resolve-Path -LiteralPath $entry).Path
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$entryResolved`" --mode=repair" -WorkingDirectory $repoPath
$logon = New-ScheduledTaskTrigger -AtLogOn -User $user
$repeating = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

if ($PSCmdlet.ShouldProcess($TaskName, "Register bounded self-heal check every $IntervalMinutes minutes at interactive logon")) {
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($logon, $repeating) -Principal $principal -Settings $settings -Description 'Runs bounded AI-Agent-Bridge health checks and allowlisted local repairs; source changes and deployment are never automatic.' -Force | Out-Null
  Start-ScheduledTask -TaskName $TaskName
  Start-Sleep -Milliseconds 500
  $state = (Get-ScheduledTask -TaskName $TaskName).State
  Write-Output "Self-heal task '$TaskName' registered; state=$state; interval=${IntervalMinutes}m; report=E:\AI-Workspace\logs\self-heal\latest.json"
}
