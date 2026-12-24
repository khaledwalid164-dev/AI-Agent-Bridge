param(
  [Parameter(Mandatory=$true)][ValidateSet('create','predict','merge','cleanup')][string]$Action,
  [ValidatePattern('^[A-Za-z0-9._-]+$')][string]$Name = 'agent-task',
  [ValidatePattern('^[A-Za-z0-9._/-]+$')][string]$BaseBranch = 'main'
)
$ErrorActionPreference = 'Stop'
if ($Name -eq '.' -or $Name -eq '..' -or $Name.Contains('..') -or $Name.StartsWith('-')) {
  throw "Invalid worktree Name: $Name"
}
if ($BaseBranch.Contains('..') -or $BaseBranch.StartsWith('/') -or $BaseBranch.EndsWith('/') -or $BaseBranch.StartsWith('-')) {
  throw "Invalid BaseBranch: $BaseBranch"
}
$PrimaryRoot = (git worktree list --porcelain | Where-Object { $_ -like 'worktree *' } | Select-Object -First 1).Substring(9).Trim()
$WtBase = 'E:\AI-Workspace\worktrees'
New-Item -ItemType Directory -Path $WtBase -Force | Out-Null
$MutexName = 'Local\AI-Agent-Bridge-WorktreeMQ'
$Mutex = New-Object System.Threading.Mutex($false, $MutexName)
$Acquired = $false
try {
  try { $Acquired = $Mutex.WaitOne(60000) } catch [System.Threading.AbandonedMutexException] { $Acquired = $true }
  if (-not $Acquired) { throw "Timed out waiting for Win32 Mutex $MutexName" }

  $Branch = "agent/$Name"
  $ResolvedWtBase = [System.IO.Path]::GetFullPath($WtBase).TrimEnd('\')
  $WtPath = [System.IO.Path]::GetFullPath((Join-Path $ResolvedWtBase $Name))
  if (-not $WtPath.StartsWith("$ResolvedWtBase\", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing worktree path outside ${ResolvedWtBase}: $WtPath"
  }

  if ($Action -eq 'create') {
    git -C $PrimaryRoot worktree add -b $Branch $WtPath $BaseBranch
    Write-Output (@{ ok = $true; action = 'create'; worktree = $WtPath; branch = $Branch } | ConvertTo-Json -Compress)
  }
  elseif ($Action -eq 'predict') {
    $out = git -C $PrimaryRoot merge-tree --write-tree --name-only $BaseBranch $Branch 2>&1
    $rc = $LASTEXITCODE
    if ($rc -ne 0) {
      Write-Output (@{ ok = $false; conflict = $true; detail = ($out -join "`n") } | ConvertTo-Json -Compress)
      exit 2
    }
    $treeOid = ($out | Select-Object -First 1).Trim()
    $paths = git -C $PrimaryRoot ls-tree -r --name-only $treeOid
    $seen = @{}
    $caseCollisions = @()
    foreach ($p in $paths) {
      $low = $p.ToLowerInvariant()
      if ($seen.ContainsKey($low) -and $seen[$low] -ne $p) { $caseCollisions += "$($seen[$low]) vs $p" }
      $seen[$low] = $p
    }
    if ($caseCollisions.Count -gt 0) {
      Write-Output (@{ ok = $false; case_collision = $true; collisions = $caseCollisions } | ConvertTo-Json -Compress)
      exit 3
    }
    Write-Output (@{ ok = $true; action = 'predict'; tree = $treeOid; conflicts = @{} } | ConvertTo-Json -Compress)
  }
  elseif ($Action -eq 'merge') {
    $oldMain = (git -C $PrimaryRoot rev-parse "refs/heads/$BaseBranch").Trim()
    $treeOid = (git -C $PrimaryRoot merge-tree --write-tree $oldMain $Branch | Select-Object -First 1).Trim()
    if ($LASTEXITCODE -ne 0) { throw "Merge conflict on $Branch" }
    $seen = [System.Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($p in @(git -C $PrimaryRoot ls-tree -r --name-only $treeOid)) {
      if ($seen.ContainsKey($p) -and $seen[$p] -cne $p) { throw "NTFS case collision: $($seen[$p]) vs $p" }
      $seen[$p] = $p
    }
    if ($LASTEXITCODE -ne 0) { throw 'git ls-tree failed' }
    if (@(git -C $PrimaryRoot worktree list --porcelain) -contains "branch refs/heads/$BaseBranch") {
      throw "Base branch $BaseBranch is checked out; refusing to leave its worktree stale"
    }
    $newCommit = (git -C $PrimaryRoot commit-tree $treeOid -p $oldMain -p (git -C $PrimaryRoot rev-parse $Branch).Trim() -m "Merge $Branch via worktree-mq").Trim()
    git -C $PrimaryRoot update-ref "refs/heads/$BaseBranch" $newCommit $oldMain
    if ($LASTEXITCODE -ne 0) { throw "CAS update-ref failed on $BaseBranch" }
    Write-Output (@{ ok = $true; action = 'merge'; branch = $Branch; commit = $newCommit } | ConvertTo-Json -Compress)
  }
  elseif ($Action -eq 'cleanup') {
    if (Test-Path $WtPath) {
      $dirty = git -C $WtPath status --porcelain -uall
      if ($dirty) { throw "Refusing cleanup of dirty worktree $WtPath" }
      git -C $PrimaryRoot worktree remove $WtPath
    }
    git -C $PrimaryRoot worktree prune
    git -C $PrimaryRoot branch -D $Branch 2>&1 | Out-Null
    Write-Output (@{ ok = $true; action = 'cleanup'; worktree = $WtPath } | ConvertTo-Json -Compress)
  }
} finally {
  if ($Acquired) { $Mutex.ReleaseMutex() }
  $Mutex.Dispose()
}
