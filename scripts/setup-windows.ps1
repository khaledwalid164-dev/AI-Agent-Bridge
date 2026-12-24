param(
  [string]$WorkspaceRoot = $env:AI_BRIDGE_WORKSPACE,
  [switch]$Preview,
  [switch]$AllowProfileWrites,
  [switch]$SkipOptionalProfiles
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repoRoot

$stepResults = [ordered]@{}
function Set-StepStatus {
  param([string]$Step, [string]$Status, [string]$Detail = '')
  $script:stepResults[$Step] = [pscustomobject]@{ Step = $Step; Status = $Status; Detail = $Detail }
}

if ([string]::IsNullOrWhiteSpace($WorkspaceRoot)) {
  if (Test-Path -LiteralPath 'E:\') {
    $WorkspaceRoot = 'E:\AI-Workspace'
  } else {
    throw 'Choose a workspace folder first: .\scripts\setup-windows.ps1 -WorkspaceRoot "D:\AI-Workspace"'
  }
}
if (-not [System.IO.Path]::IsPathRooted($WorkspaceRoot)) {
  throw 'WorkspaceRoot must be an absolute path.'
}
$WorkspaceRoot = [System.IO.Path]::GetFullPath($WorkspaceRoot)
if ($WorkspaceRoot.Length -gt [System.IO.Path]::GetPathRoot($WorkspaceRoot).Length) {
  $WorkspaceRoot = $WorkspaceRoot.TrimEnd('\')
}
$env:AI_BRIDGE_WORKSPACE = $WorkspaceRoot

# Preflight (external review P0): list every write destination BEFORE
# mutating anything. Profile writes (Goose/cc-connect under
# USERPROFILE) break workspace isolation when USERPROFILE is on C:, so
# they either use workspace-local dirs or require -AllowProfileWrites.
$gooseDirPreview = Join-Path $env:USERPROFILE '.config\goose'
$ccDirPreview = Join-Path $env:USERPROFILE '.config\cc-connect'
$profileWrites = @($gooseDirPreview, $ccDirPreview) | Where-Object {
  -not $_.StartsWith($WorkspaceRoot, [System.StringComparison]::OrdinalIgnoreCase)
}
Write-Host '=== Preflight: write destinations ===' -ForegroundColor Cyan
Write-Host "Workspace target: $WorkspaceRoot"
Write-Host "User environment variables: AI_BRIDGE_WORKSPACE, CODEX_HOME, caches/state under workspace"
foreach ($path in $profileWrites) { Write-Host "PROFILE WRITE (outside workspace): $path" -ForegroundColor Yellow }
if ($Preview) {
  Write-Host 'Preview only: nothing was written, registered, or installed.'
  return
}
if ($profileWrites.Count -gt 0 -and -not $AllowProfileWrites -and -not $SkipOptionalProfiles) {
  throw 'Setup would write Goose/cc-connect config under USERPROFILE (outside the workspace, possibly C:). Re-run with -AllowProfileWrites to accept profile writes, -SkipOptionalProfiles for workspace-only setup, or -Preview to inspect. Nothing was written yet.'
}

Write-Host "=== 1. Provision workspace directories at $WorkspaceRoot ===" -ForegroundColor Cyan
$workspaceDirs = @(
  'logs', 'state', 'tmp', 'worktrees', 'backups', 'models',
  'chemeng-runs', 'outputs', 'secrets', 'npm-cache'
) | ForEach-Object { Join-Path $WorkspaceRoot $_ }
foreach ($dir in $workspaceDirs) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
$secretsDir = Join-Path $WorkspaceRoot 'secrets'
$currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($currentUserSid) {
  & icacls $secretsDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "*${currentUserSid}:(OI)(CI)F" 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to harden ACLs on secrets directory $secretsDir (exit code $LASTEXITCODE)" }
}

$workspaceEnvironment = @{
  AI_BRIDGE_WORKSPACE = $WorkspaceRoot
  CODEX_HOME = (Join-Path $WorkspaceRoot 'codex-home')
  RTK_DB_PATH = (Join-Path $WorkspaceRoot 'state\rtk.db')
  RTK_CONFIG_DIR = (Join-Path $WorkspaceRoot 'config\rtk')
  UV_TOOL_DIR = (Join-Path $WorkspaceRoot 'uv-tools')
  npm_config_prefix = (Join-Path $WorkspaceRoot 'npm-global')
  OLLAMA_MODELS = (Join-Path $WorkspaceRoot 'models')
  LLAMA_CACHE = (Join-Path $WorkspaceRoot 'models')
  HF_HOME = (Join-Path $WorkspaceRoot 'models')
  NPM_CONFIG_CACHE = (Join-Path $WorkspaceRoot 'npm-cache')
  BRIDGE_LOG_DIR = (Join-Path $WorkspaceRoot 'logs')
  BRIDGE_STATE_DIR = (Join-Path $WorkspaceRoot 'state')
  BRIDGE_TEMP_DIR = (Join-Path $WorkspaceRoot 'tmp')
  BRIDGE_WORKTREE_DIR = (Join-Path $WorkspaceRoot 'worktrees')
}
foreach ($entry in $workspaceEnvironment.GetEnumerator()) {
  [Environment]::SetEnvironmentVariable($entry.Key, $entry.Value, 'User')
  Set-Item -Path "Env:$($entry.Key)" -Value $entry.Value
}
Set-StepStatus '1.Workspace' 'PASS' $WorkspaceRoot

Write-Host '=== 2. Verify Goose & configure local recipes ===' -ForegroundColor Cyan
$gooseCandidates = @()
if ($env:GOOSE_BIN_DIR) { $gooseCandidates += (Join-Path $env:GOOSE_BIN_DIR 'goose.exe') }
$gooseFromPath = (Get-Command goose -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source)
if ($gooseFromPath) { $gooseCandidates += $gooseFromPath }
$gooseCandidates += 'E:\Downloads\Goose\resources\bin\goose.exe'
$gooseCli = $gooseCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1
if ($gooseCli) {
  & $gooseCli --version
} else {
  Write-Warning 'Goose CLI is not in PATH. Install a current release from https://github.com/block/goose/releases'
}

if ($SkipOptionalProfiles) {
  $gooseDir = Join-Path $WorkspaceRoot 'config\goose'
  $ccDir = Join-Path $WorkspaceRoot 'config\cc-connect'
  Set-StepStatus '2.OptionalProfiles' 'SKIP' 'Configured under workspace config dir (no USERPROFILE writes)'
} else {
  $gooseDir = Join-Path $env:USERPROFILE '.config\goose'
  $ccDir = Join-Path $env:USERPROFILE '.config\cc-connect'
}
$recipeDir = Join-Path $gooseDir 'recipes'
New-Item -ItemType Directory -Force -Path $recipeDir | Out-Null
$gooseConfig = Join-Path $gooseDir 'config.yaml'
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
if (-not (Test-Path -LiteralPath $gooseConfig)) {
  [System.IO.File]::WriteAllText($gooseConfig, "GOOSE_MODE: chat`nGOOSE_ENABLE_CODE_EXECUTION: false`n", $utf8NoBom)
} else {
  if (-not (Select-String -LiteralPath $gooseConfig -Pattern '^GOOSE_MODE:' -Quiet)) {
    [System.IO.File]::AppendAllText($gooseConfig, "`nGOOSE_MODE: chat", $utf8NoBom)
  }
  if (-not (Select-String -LiteralPath $gooseConfig -Pattern '^GOOSE_ENABLE_CODE_EXECUTION:' -Quiet)) {
    [System.IO.File]::AppendAllText($gooseConfig, "`nGOOSE_ENABLE_CODE_EXECUTION: false", $utf8NoBom)
  }
}

Copy-Item -Force -Path (Join-Path $repoRoot 'local\goose\recipes\*.yaml') -Destination $recipeDir
New-Item -ItemType Directory -Force -Path $ccDir | Out-Null
$ccConfig = Join-Path $ccDir 'config.toml'
if (-not (Test-Path -LiteralPath $ccConfig)) {
  Copy-Item -LiteralPath (Join-Path $repoRoot 'local\cc-connect\config.example.toml') -Destination $ccConfig
}
if (-not $SkipOptionalProfiles) {
  Set-StepStatus '2.OptionalProfiles' $(if ($gooseCli) { 'PASS' } else { 'WARN' }) $(if ($gooseCli) { "Goose=$gooseCli" } else { 'Goose binary not found' })
}

Write-Host '=== 3. Verify tests and Cloudflare dry run ===' -ForegroundColor Cyan
npm.cmd ci
if ($LASTEXITCODE -ne 0) { Set-StepStatus '3.Verify' 'FAIL' 'npm ci failed'; throw 'Dependency installation failed. Check Node.js/npm and the selected workspace cache path.' }
npm.cmd test
if ($LASTEXITCODE -ne 0) { Set-StepStatus '3.Verify' 'FAIL' 'npm test failed'; throw 'Tests failed' }
$env:WRANGLER_SEND_METRICS = 'false'
npx.cmd --no-install wrangler deploy --dry-run --outdir (Join-Path $WorkspaceRoot 'tmp\wrangler-dry-run')
if ($LASTEXITCODE -ne 0) { Set-StepStatus '3.Verify' 'FAIL' 'wrangler dry-run failed'; throw 'Wrangler dry-run failed' }
Set-StepStatus '3.Verify' 'PASS' 'npm ci, npm test, wrangler dry-run passed'

Write-Host '=== 4. Register (only after tests pass) crash-safe Windows Task Scheduler daemon ===' -ForegroundColor Cyan
$nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
$daemonScript = Join-Path $repoRoot 'local\daemon.mjs'
$dpapiVault = Join-Path $WorkspaceRoot 'secrets\master-keys.dpapi'
$dpapiLoader = Join-Path $WorkspaceRoot 'scripts\use-vault-secret.ps1'
if (-not (Test-Path -LiteralPath $dpapiLoader)) {
  $repoLoader = Join-Path $repoRoot 'scripts\use-vault-secret.ps1'
  if (Test-Path -LiteralPath $repoLoader) { $dpapiLoader = $repoLoader }
}
if (-not $nodeExe) {
  Write-Warning 'Node.js was not found; daemon task was not registered. Install Node.js 24+ and rerun setup.'
  Set-StepStatus '4.DaemonTask' 'WARN' 'Node.js missing; task not registered'
} elseif (-not ((Test-Path -LiteralPath $dpapiVault) -and (Test-Path -LiteralPath $dpapiLoader))) {
  Write-Warning "Daemon task was not registered because the DPAPI vault or loader is missing at $WorkspaceRoot. Configure the local vault first, then rerun setup."
  Set-StepStatus '4.DaemonTask' 'WARN' 'DPAPI vault or use-vault-secret.ps1 missing; task not registered'
} else {
  $pwshExe = (Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
  if (-not $pwshExe) { $pwshExe = (Get-Command powershell.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source) }
  if (-not $pwshExe) { $pwshExe = 'powershell.exe' }
  $quotedLoader = $dpapiLoader.Replace("'", "''")
  $quotedNode = $nodeExe.Replace("'", "''")
  $quotedDaemon = $daemonScript.Replace("'", "''")
  $quotedWorkspace = $WorkspaceRoot.Replace("'", "''")
  $cmd = "`$env:AI_BRIDGE_WORKSPACE = '$quotedWorkspace'; . '$quotedLoader' -Name 'BRIDGE_DAEMON_SECRET' -AsEnv; & '$quotedNode' '$quotedDaemon'"
  $encodedCmd = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($cmd))
  $action = New-ScheduledTaskAction -Execute $pwshExe -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $encodedCmd" -WorkingDirectory $repoRoot
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
  try {
    if (Get-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -ErrorAction SilentlyContinue) {
      Set-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -Action $action -Settings $settings -ErrorAction Stop | Out-Null
    } else {
      $trigger = New-ScheduledTaskTrigger -AtLogOn
      Register-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
    }
    Set-StepStatus '4.DaemonTask' 'PASS' 'Scheduled task registered'
  } catch {
    Write-Warning "Scheduled task registration requires elevated permissions or already exists: $($_.Exception.Message)"
    Set-StepStatus '4.DaemonTask' 'WARN' "Task registration skipped: $($_.Exception.Message)"
  }
}

Write-Host '=== Setup Status Summary ===' -ForegroundColor Cyan
$hasFail = $false
$hasWarn = $false
foreach ($item in $stepResults.Values) {
  $color = switch ($item.Status) { 'PASS' { 'Green' } 'SKIP' { 'Yellow' } 'WARN' { 'Yellow' } default { 'Red' } }
  if ($item.Status -eq 'FAIL') { $hasFail = $true }
  if ($item.Status -eq 'WARN') { $hasWarn = $true }
  Write-Host ("  [{0}] {1}: {2}" -f $item.Status, $item.Step, $item.Detail) -ForegroundColor $color
}
if ($hasFail) {
  Write-Host '=== FAILED ===' -ForegroundColor Red
  exit 1
} elseif ($hasWarn) {
  Write-Host '=== COMPLETED WITH WARNINGS ===' -ForegroundColor Yellow
} else {
  Write-Host '=== DONE ===' -ForegroundColor Green
}
