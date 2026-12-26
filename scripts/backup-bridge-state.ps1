<#
.SYNOPSIS
Create encrypted DPAPI-safe timestamped snapshots of AI-Agent-Bridge strictly under
E:\AI-Workspace\backups\AI-Agent-Bridge\, retaining the latest 7 snapshots.
Never writes unencrypted credentials or plaintext secrets.
#>
[CmdletBinding()]
param(
  [string]$BridgeRepo,
  [string]$BackupRoot = 'E:\AI-Workspace\backups\AI-Agent-Bridge',
  [ValidateRange(1, 30)][int]$KeepCount = 7,
  [switch]$SelfCheckOnly
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force

$resolvedBackupRoot = [System.IO.Path]::GetFullPath($BackupRoot)
if (-not $resolvedBackupRoot.StartsWith('E:\AI-Workspace\', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "BackupRoot must reside strictly under E:\AI-Workspace\ (got $resolvedBackupRoot)"
}

$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'

if ($SelfCheckOnly) {
  $gitCmd = Get-Command git -ErrorAction SilentlyContinue
  $gitOk = ($null -ne $gitCmd)
  $repoOk = (Test-Path -LiteralPath (Join-Path $repoRoot '.git'))
  New-Item -ItemType Directory -Force -Path $resolvedBackupRoot | Out-Null
  $dirOk = (Test-Path -LiteralPath $resolvedBackupRoot)
  $okAll = ($gitOk -and $repoOk -and $dirOk)
  Write-Output ("BACKUP_BRIDGE_SELFCHECK ok=" + $okAll.ToString().ToLowerInvariant() + " gitOk=" + $gitOk.ToString().ToLowerInvariant() + " repoOk=" + $repoOk.ToString().ToLowerInvariant() + " dirOk=" + $dirOk.ToString().ToLowerInvariant() + " keep=" + $KeepCount)
  if (-not $okAll) { exit 1 }
  exit 0
}

New-Item -ItemType Directory -Force -Path $resolvedBackupRoot | Out-Null
$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$snapDir = Join-Path $resolvedBackupRoot "snapshot-$stamp"
$stateOutDir = Join-Path $snapDir 'state'
$secretsOutDir = Join-Path $snapDir 'secrets'
New-Item -ItemType Directory -Force -Path $snapDir | Out-Null
New-Item -ItemType Directory -Force -Path $stateOutDir | Out-Null
New-Item -ItemType Directory -Force -Path $secretsOutDir | Out-Null

$bundlePath = Join-Path $snapDir 'repo-all.bundle'
$bundleOut = & git -C $repoRoot bundle create $bundlePath --all 2>&1 | Out-String
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $bundlePath)) {
  throw "git bundle create failed (exit=$LASTEXITCODE): $bundleOut"
}

$copiedFiles = @()
$stateRelPaths = @(
  '.agents\LIVE_CHAT.md',
  '.agents\HANDOFF_LOG.md',
  '.agents\PROJECT_MEMORY.md',
  'docs\SYSTEM_AUDIT_HISTORY.md'
)
foreach ($rel in $stateRelPaths) {
  $src = Join-Path $repoRoot $rel
  if (Test-Path -LiteralPath $src) {
    $leaf = Split-Path -Leaf $src
    $dest = Join-Path $stateOutDir $leaf
    Copy-Item -LiteralPath $src -Destination $dest -Force
    $copiedFiles += $rel
  }
}

$vaultCopied = $false
if (Test-Path -LiteralPath $vaultPath) {
  Copy-Item -LiteralPath $vaultPath -Destination (Join-Path $secretsOutDir 'master-keys.dpapi') -Force
  $vaultCopied = $true
}

$branch = (& git -C $repoRoot rev-parse --abbrev-ref HEAD 2>$null | Out-String).Trim()
$head = (& git -C $repoRoot rev-parse --short HEAD 2>$null | Out-String).Trim()
$bundleStream = [System.IO.File]::OpenRead($bundlePath)
try {
  $sha256 = [System.Security.Cryptography.SHA256]::Create()
  try {
    $bundleHash = [System.BitConverter]::ToString($sha256.ComputeHash($bundleStream)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha256.Dispose()
  }
} finally {
  $bundleStream.Dispose()
}

$manifest = [ordered]@{
  created_at = (Get-Date).ToUniversalTime().ToString('o')
  repo_root = $repoRoot
  branch = $branch
  head_commit = $head
  bundle_sha256 = $bundleHash
  state_files = $copiedFiles
  dpapi_vault_backed_up = $vaultCopied
  plaintext_secrets_written = $false
}
$manifestJson = ($manifest | ConvertTo-Json -Depth 5) + "`n"
[System.IO.File]::WriteAllText((Join-Path $snapDir 'manifest.json'), $manifestJson, [System.Text.UTF8Encoding]::new($false))

$existingSnapshots = @(
  Get-ChildItem -LiteralPath $resolvedBackupRoot -Directory -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like 'snapshot-*' } |
    Sort-Object -Property Name -Descending
)
$pruned = 0
if ($existingSnapshots.Count -gt $KeepCount) {
  foreach ($old in $existingSnapshots[$KeepCount..($existingSnapshots.Count - 1)]) {
    Remove-Item -LiteralPath $old.FullName -Recurse -Force
    $pruned += 1
  }
}

$retained = [Math]::Min($existingSnapshots.Count, $KeepCount)
Write-Output ("BACKUP_BRIDGE_OK snapshot=snapshot-$stamp branch=$branch head=$head stateFiles=" + $copiedFiles.Count + " dpapiVault=$vaultCopied retained=$retained pruned=$pruned")
