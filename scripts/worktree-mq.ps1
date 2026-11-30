<#
.SYNOPSIS
  Multi-Agent Git Worktree Coordinator with atomic mkdir spin-lock and merge-tree conflict prediction.
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/worktree-mq.ps1 -Action create -Agent codex -Task task-123
  powershell -ExecutionPolicy Bypass -File scripts/worktree-mq.ps1 -Action merge -Agent codex -Task task-123
  powershell -ExecutionPolicy Bypass -File scripts/worktree-mq.ps1 -Action cleanup -Agent codex -Task task-123
#>
param(
  [Parameter(Mandatory = $true)][ValidateSet('create', 'predict', 'merge', 'cleanup')][string]$Action,
  [Parameter(Mandatory = $true)][string]$Agent,
  [Parameter(Mandatory = $true)][string]$Task,
  [string]$RepoRoot = '',
  [string]$WorktreeRoot = 'E:\AI-Workspace\worktrees',
  [string]$LockPath = 'E:\AI-Workspace\state\merge-queue.lock'
)

$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$safeAgent = ($Agent -replace '[^A-Za-z0-9_-]', '_')
$safeTask = ($Task -replace '[^A-Za-z0-9._-]', '_')
$branchName = "wt/$safeAgent/$safeTask"
$worktreePath = Join-Path $WorktreeRoot "$safeAgent-$safeTask"

function Acquire-SpinLock {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LockPath) | Out-Null
  for ($i = 0; $i -lt 120; $i++) {
    try {
      [System.IO.Directory]::CreateDirectory($LockPath) | Out-Null
      return
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  throw "Timed out waiting for merge-queue lock at $LockPath"
}

function Release-SpinLock {
  if (Test-Path -LiteralPath $LockPath) {
    Remove-Item -LiteralPath $LockPath -Force -ErrorAction SilentlyContinue
  }
}

function Get-MergeConflicts([string]$BaseRef, [string]$Branch) {
  $out = & git -C $RepoRoot merge-tree --write-tree --name-only $BaseRef $Branch 2>&1
  $code = $LASTEXITCODE
  if ($code -eq 0) { return @() }
  $conflicts = @()
  $lines = @($out)
  # git merge-tree --write-tree --name-only prints tree oid, then conflicting filenames up to the first blank line
  for ($i = 1; $i -lt $lines.Count; $i++) {
    $line = [string]$lines[$i]
    if ([string]::IsNullOrWhiteSpace($line)) { break }
    $conflicts += $line.Trim()
  }
  return $conflicts
}

if ($Action -eq 'create') {
  New-Item -ItemType Directory -Force -Path $WorktreeRoot | Out-Null
  if (Test-Path -LiteralPath $worktreePath) {
    throw "Worktree already exists at $worktreePath"
  }
  & git -C $RepoRoot worktree add -b $branchName $worktreePath HEAD
  if ($LASTEXITCODE -ne 0) { throw "git worktree add failed" }
  $hooksPath = (& git -C $RepoRoot config --get core.hooksPath 2>$null)
  if ($hooksPath) {
    & git -C $worktreePath config core.hooksPath $hooksPath
  }
  Write-Output (@{ ok = $true; action = 'create'; branch = $branchName; worktree = $worktreePath } | ConvertTo-Json -Compress)
  exit 0
}

if ($Action -eq 'predict') {
  $conflicts = Get-MergeConflicts 'HEAD' $branchName
  Write-Output (@{ ok = ($conflicts.Count -eq 0); branch = $branchName; conflicts = $conflicts } | ConvertTo-Json -Compress)
  if ($conflicts.Count -eq 0) { exit 0 } else { exit 1 }
}

if ($Action -eq 'merge') {
  Acquire-SpinLock
  try {
    $dirty = & git -C $worktreePath status --porcelain
    if ($dirty) { throw "Refusing to merge dirty worktree at $worktreePath; commit or stash changes first." }
    $conflicts = Get-MergeConflicts 'main' $branchName
    if ($conflicts.Count -gt 0) {
      throw "Predicted merge conflicts with main: $($conflicts -join ', ')"
    }
    Push-Location $worktreePath
    try {
      node --test
      if ($LASTEXITCODE -ne 0) { throw 'Worktree test gate failed before merge' }
    } finally {
      Pop-Location
    }
    & git -C $RepoRoot merge --no-ff $branchName -m "Merge $branchName via serialized worktree-mq"
    if ($LASTEXITCODE -ne 0) { throw 'git merge failed' }
    Write-Output (@{ ok = $true; action = 'merge'; branch = $branchName } | ConvertTo-Json -Compress)
  } finally {
    Release-SpinLock
  }
  exit 0
}

if ($Action -eq 'cleanup') {
  if (-not (Test-Path -LiteralPath $worktreePath)) {
    Write-Output (@{ ok = $true; action = 'cleanup'; skipped = 'missing' } | ConvertTo-Json -Compress)
    exit 0
  }
  $dirty = & git -C $worktreePath status --porcelain
  if ($dirty) {
    throw "Refusing to force-delete dirty worktree at $worktreePath"
  }
  & git -C $RepoRoot worktree remove $worktreePath
  if ($LASTEXITCODE -ne 0) { throw 'git worktree remove failed' }
  Write-Output (@{ ok = $true; action = 'cleanup'; worktree = $worktreePath } | ConvertTo-Json -Compress)
}
