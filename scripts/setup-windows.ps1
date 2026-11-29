$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $repoRoot

Write-Host '=== 1. Verify Goose ===' -ForegroundColor Cyan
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
  "GOOSE_MODE: smart_approve`n" | Out-File -Encoding utf8 -LiteralPath $gooseConfig
} elseif (-not (Select-String -LiteralPath $gooseConfig -Pattern '^GOOSE_MODE:' -Quiet)) {
  Add-Content -LiteralPath $gooseConfig -Value "`nGOOSE_MODE: smart_approve"
}

Write-Host '=== 2. Sync recipes and cc-connect template ===' -ForegroundColor Cyan
Copy-Item -Force -Path (Join-Path $repoRoot 'local\goose\recipes\*.yaml') -Destination $recipeDir
$ccDir = Join-Path $env:USERPROFILE '.config\cc-connect'
New-Item -ItemType Directory -Force -Path $ccDir | Out-Null
$ccConfig = Join-Path $ccDir 'config.toml'
if (-not (Test-Path -LiteralPath $ccConfig)) {
  Copy-Item -LiteralPath (Join-Path $repoRoot 'local\cc-connect\config.example.toml') -Destination $ccConfig
}

Write-Host '=== 3. Verify tests and Cloudflare dry run ===' -ForegroundColor Cyan
npm test
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
npx wrangler deploy --dry-run
if ($LASTEXITCODE -ne 0) { throw 'Wrangler dry-run failed' }

Write-Host '=== DONE ===' -ForegroundColor Green
