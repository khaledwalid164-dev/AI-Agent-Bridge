Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repoRoot

Write-Host '=== 1. Provision E:\AI-Workspace directories and User model/cache env vars ===' -ForegroundColor Cyan
$workspaceDirs = @(
  'E:\AI-Workspace\logs',
  'E:\AI-Workspace\state',
  'E:\AI-Workspace\tmp',
  'E:\AI-Workspace\worktrees',
  'E:\AI-Workspace\backups',
  'E:\AI-Workspace\models',
  'E:\AI-Workspace\chemeng-runs',
  'E:\AI-Workspace\outputs',
  'E:\AI-Workspace\secrets',
  'E:\AI-Workspace\npm-cache'
)
foreach ($dir in $workspaceDirs) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
}
$secretsDir = 'E:\AI-Workspace\secrets'
if ($env:USERNAME) {
  & icacls $secretsDir /inheritance:r /grant:r "SYSTEM:(OI)(CI)F" "$($env:USERNAME):(OI)(CI)F" 2>&1 | Out-Null
}

[Environment]::SetEnvironmentVariable('OLLAMA_MODELS', 'E:\AI-Workspace\models', 'User')
[Environment]::SetEnvironmentVariable('LLAMA_CACHE', 'E:\AI-Workspace\models', 'User')
[Environment]::SetEnvironmentVariable('HF_HOME', 'E:\AI-Workspace\models', 'User')
[Environment]::SetEnvironmentVariable('NPM_CONFIG_CACHE', 'E:\AI-Workspace\npm-cache', 'User')
[Environment]::SetEnvironmentVariable('BRIDGE_LOG_DIR', 'E:\AI-Workspace\logs', 'User')
[Environment]::SetEnvironmentVariable('BRIDGE_STATE_DIR', 'E:\AI-Workspace\state', 'User')
[Environment]::SetEnvironmentVariable('BRIDGE_TEMP_DIR', 'E:\AI-Workspace\tmp', 'User')
[Environment]::SetEnvironmentVariable('BRIDGE_WORKTREE_DIR', 'E:\AI-Workspace\worktrees', 'User')

Write-Host '=== 2. Verify Goose & configure local recipes ===' -ForegroundColor Cyan
if (Get-Command goose -ErrorAction SilentlyContinue) {
  goose --version
} else {
  Write-Warning 'Goose CLI is not in PATH. Install a current release from https://github.com/block/goose/releases'
}

$gooseDir = Join-Path $env:USERPROFILE '.config\goose'
$recipeDir = Join-Path $gooseDir 'recipes'
New-Item -ItemType Directory -Force -Path $recipeDir | Out-Null
$gooseConfig = Join-Path $gooseDir 'config.yaml'
if (-not (Test-Path -LiteralPath $gooseConfig)) {
  "GOOSE_MODE: smart_approve`nGOOSE_ENABLE_CODE_EXECUTION: true`n" | Out-File -Encoding utf8 -LiteralPath $gooseConfig
} else {
  if (-not (Select-String -LiteralPath $gooseConfig -Pattern '^GOOSE_MODE:' -Quiet)) {
    Add-Content -LiteralPath $gooseConfig -Value "`nGOOSE_MODE: smart_approve"
  }
  if (-not (Select-String -LiteralPath $gooseConfig -Pattern '^GOOSE_ENABLE_CODE_EXECUTION:' -Quiet)) {
    Add-Content -LiteralPath $gooseConfig -Value "`nGOOSE_ENABLE_CODE_EXECUTION: true"
  }
}

Copy-Item -Force -Path (Join-Path $repoRoot 'local\goose\recipes\*.yaml') -Destination $recipeDir
$ccDir = Join-Path $env:USERPROFILE '.config\cc-connect'
New-Item -ItemType Directory -Force -Path $ccDir | Out-Null
$ccConfig = Join-Path $ccDir 'config.toml'
if (-not (Test-Path -LiteralPath $ccConfig)) {
  Copy-Item -LiteralPath (Join-Path $repoRoot 'local\cc-connect\config.example.toml') -Destination $ccConfig
}

Write-Host '=== 3. Register crash-safe Windows Task Scheduler daemon ===' -ForegroundColor Cyan
$nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $nodeExe) { $nodeExe = 'E:\Programs\nodejs\node.exe' }
$daemonScript = Join-Path $repoRoot 'local\daemon.mjs'
$dpapiVault = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$dpapiLoader = 'E:\AI-Workspace\scripts\use-vault-secret.ps1'
if ((Test-Path -LiteralPath $dpapiVault) -and (Test-Path -LiteralPath $dpapiLoader)) {
  $pwshExe = (Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
  if (-not $pwshExe) { $pwshExe = 'pwsh.exe' }
  $cmd = ". '$dpapiLoader' -Name 'BRIDGE_MASTER_TOKEN' -AsEnv; `$env:BRIDGE_SECRET = `$env:BRIDGE_MASTER_TOKEN; & '$nodeExe' '$daemonScript'"
  $action = New-ScheduledTaskAction -Execute $pwshExe -Argument "-NoProfile -WindowStyle Hidden -Command `"$cmd`"" -WorkingDirectory $repoRoot
} else {
  $action = New-ScheduledTaskAction -Execute $nodeExe -Argument "`"$daemonScript`"" -WorkingDirectory $repoRoot
}
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
try {
  if (Get-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -ErrorAction SilentlyContinue) {
    Set-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -Action $action -Settings $settings -ErrorAction Stop | Out-Null
  } else {
    $trigger = New-ScheduledTaskTrigger -AtLogOn
    Register-ScheduledTask -TaskName 'AI-Agent-Bridge-Daemon' -TaskPath '\' -Action $action -Trigger $trigger -Settings $settings -Force -ErrorAction Stop | Out-Null
  }
} catch {
  Write-Warning "Scheduled task registration requires elevated permissions or already exists: $($_.Exception.Message)"
}

Write-Host '=== 4. Verify tests and Cloudflare dry run ===' -ForegroundColor Cyan
npm.cmd test
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
$env:WRANGLER_SEND_METRICS = 'false'
npx.cmd --no-install wrangler deploy --dry-run --outdir E:\AI-Workspace\tmp\wrangler-dry-run
if ($LASTEXITCODE -ne 0) { throw 'Wrangler dry-run failed' }

Write-Host '=== DONE ===' -ForegroundColor Green
