<#
.SYNOPSIS
Launch Claude Code cleanly from E:\AI-Workspace\claude-home routed through the $0 FreeLLMAPI loopback
gateway (127.0.0.1:3131) with credentials loaded strictly in-memory from Windows DPAPI.
#>
[CmdletBinding()]
param(
  [string]$Prompt,
  [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
  [ValidateSet('auto', 'claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-5', 'fusion')][string]$Model = 'claude-haiku-4-5',
  [string]$BridgeRepo
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$claudeHome = 'E:\AI-Workspace\claude-home'
$claudeExe = 'E:\AI-Workspace\npm-global\node_modules\@anthropic-ai\claude-code\bin\claude.exe'
$freeLlmLauncher = Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1'
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo

if (-not (Test-Path -LiteralPath $claudeExe)) {
  throw "Claude Code executable not found at $claudeExe"
}
if (-not (Test-Path -LiteralPath $vaultPath)) {
  throw "DPAPI vault not found at $vaultPath"
}

& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $freeLlmLauncher -Detached | Out-Null

Add-Type -AssemblyName System.Security
$protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $protectedBytes,
  $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
try {
  $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
  $unifiedKey = [string]$parsed.PSObject.Properties['FREELLMAPI_UNIFIED_KEY'].Value
  if ([string]::IsNullOrWhiteSpace($unifiedKey)) {
    throw 'FREELLMAPI_UNIFIED_KEY is missing from DPAPI vault'
  }
  $env:ANTHROPIC_AUTH_TOKEN = $unifiedKey
  $env:ANTHROPIC_API_KEY = $unifiedKey
} finally {
  [Array]::Clear($plainBytes, 0, $plainBytes.Length)
}

$env:CLAUDE_CONFIG_DIR = $claudeHome
$env:ANTHROPIC_BASE_URL = 'http://127.0.0.1:3131'
$env:CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
$env:DISABLE_TELEMETRY = '1'
$env:DISABLE_ERROR_REPORTING = '1'

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$syncRunner = {
  param($scriptPath, $mode, $repoPath)
  & node $scriptPath --harness=claude-code "--mode=$mode" --repo $repoPath *> $null
  [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
$syncStart = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'session-start' -Repo $repoRoot -Runner $syncRunner
if ($syncStart.Succeeded) { Write-Output $syncStart.Message } else { Write-Warning $syncStart.Message }

$interactiveLaunch = (-not $Prompt) -and (-not [Console]::IsInputRedirected)
$selectedModel = if ($Model -eq 'auto') { $(if ($PermissionMode -eq 'read-only') { 'claude-haiku-4-5' } else { 'claude-sonnet-4-5' }) } else { $Model }
$permFlag = if ($PermissionMode -eq 'read-only') { 'plan' } else { 'acceptEdits' }
$cliArgs = if ($interactiveLaunch) {
  @('--permission-mode', $permFlag, '--model', $selectedModel)
} else {
  @('-p', '--output-format', 'text', '--permission-mode', $permFlag, '--model', $selectedModel)
}
if ($PermissionMode -eq 'read-only') {
  $cliArgs += @('--disallowedTools', 'Edit,Write,NotebookEdit,Bash')
}
$mcpPath = Join-Path $claudeHome 'mcp.json'
if (Test-Path -LiteralPath $mcpPath) {
  $cliArgs += @('--mcp-config', $mcpPath)
}

Push-Location -LiteralPath $repoRoot
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$code = 1
try {
  if ($interactiveLaunch) {
    & $claudeExe @cliArgs
    $code = if ($null -eq $LASTEXITCODE) { 1 } else { [int]$LASTEXITCODE }
  } else {
    $taskText = Get-DshTaskInput -Prompt $Prompt -ReadInput { [Console]::In.ReadToEnd() }
    $out = ($taskText | & $claudeExe @cliArgs 2>&1 | ForEach-Object { "$_" } | Out-String)
    $code = if ($null -eq $LASTEXITCODE) { 1 } else { [int]$LASTEXITCODE }
    if ($out) { [Console]::Out.Write($out) }
  }
} finally {
  $ErrorActionPreference = $prevEap
  Remove-Item Env:ANTHROPIC_AUTH_TOKEN, Env:ANTHROPIC_API_KEY -ErrorAction SilentlyContinue
  $syncStop = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  if ($syncStop.Succeeded) { Write-Output $syncStop.Message } else { Write-Warning $syncStop.Message }
  Pop-Location
}
exit $code
