<#
.SYNOPSIS
Launch GitHub Copilot Desktop/CLI cleanly with BYOK FreeLLMAPI ($0 loopback 127.0.0.1:3131)
and credentials loaded strictly in-memory from Windows DPAPI. Zero plaintext secrets on disk.
#>
[CmdletBinding()]
param(
  [string]$Prompt,
  [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
  [string]$Model = 'glm-4.7-flash',
  [switch]$SelfCheckOnly,
  [string]$BridgeRepo
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$freeLlmLauncher = Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1'
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo

# Discover Copilot CLI under E:\AI-Workspace\, PATH, or user-local copilot-sdk
$workspaceRoot = if ($env:AI_BRIDGE_WORKSPACE) { $env:AI_BRIDGE_WORKSPACE } else { 'E:\AI-Workspace' }
$copilotCandidates = @(
  $env:COPILOT_BIN,
  (Join-Path $workspaceRoot 'bin\copilot.exe'),
  (Join-Path $workspaceRoot 'tools\copilot\copilot.exe'),
  (Join-Path $workspaceRoot 'npm-global\copilot.cmd')
)
$copilotFromPath = (Get-Command copilot -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if ($copilotFromPath) { $copilotCandidates += $copilotFromPath }
if ($env:LOCALAPPDATA) {
  $discovered = Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA 'copilot-sdk\cli') -Filter 'copilot.exe' -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($discovered) { $copilotCandidates += $discovered.FullName }
}
$copilotCandidates += 'E:\Programs\Git\GitHub Copilot\github.exe'
$copilotExe = ($copilotCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -First 1)
if (-not $copilotExe) { $copilotExe = (Join-Path $workspaceRoot 'bin\copilot.exe') }

if ($SelfCheckOnly) {
  $cliExists = Test-Path -LiteralPath $copilotExe
  $vaultExists = Test-Path -LiteralPath $vaultPath
  $copilotHomeCandidates = @(
    $env:COPILOT_HOME,
    (Join-Path $workspaceRoot 'copilot-home'),
    $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE '.copilot' } else { $null })
  ) | Where-Object { $_ }
  $copilotHome = ($copilotHomeCandidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1)
  if (-not $copilotHome) { $copilotHome = Join-Path $workspaceRoot 'copilot-home' }
  $mcpConfigPath = Join-Path $copilotHome 'mcp-config.json'
  $mcpExists = Test-Path -LiteralPath $mcpConfigPath
  $providersPath = Join-Path $copilotHome 'providers.json'
  $provExists = Test-Path -LiteralPath $providersPath
  $syncRes = & node (Join-Path $repoRoot 'scripts\agent-live-sync.mjs') --harness=copilot --mode=brief --repo $repoRoot 2>&1 | Out-String
  $syncOk = ($LASTEXITCODE -eq 0)
  $okAll = ($cliExists -and $vaultExists -and $mcpExists -and $syncOk)
  Write-Output ("COPILOT_RUNNER_SELFCHECK ok=" + $okAll.ToString().ToLowerInvariant() + " cli=" + $cliExists.ToString().ToLowerInvariant() + " vault=" + $vaultExists.ToString().ToLowerInvariant() + " mcp=" + $mcpExists.ToString().ToLowerInvariant() + " sync=" + $syncOk.ToString().ToLowerInvariant())
  if (-not $okAll) { exit 1 }
  exit 0
}

if (-not (Test-Path -LiteralPath $copilotExe)) {
  throw "Copilot executable not found at $copilotExe"
}
if (-not (Test-Path -LiteralPath $vaultPath)) {
  throw "DPAPI vault not found at $vaultPath"
}

# Ensure FreeLLMAPI loopback gateway is up
if (Test-Path -LiteralPath $freeLlmLauncher) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $freeLlmLauncher -Detached *> $null
}

# Unprotect master DPAPI keys strictly in-memory
Add-Type -AssemblyName System.Security
$protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $protectedBytes,
  $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
$unifiedKey = $null
try {
  $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
  $unifiedKey = [string]$parsed.PSObject.Properties['FREELLMAPI_UNIFIED_KEY'].Value
  if ([string]::IsNullOrWhiteSpace($unifiedKey)) {
    throw 'FREELLMAPI_UNIFIED_KEY is missing from DPAPI vault'
  }
} finally {
  [Array]::Clear($plainBytes, 0, $plainBytes.Length)
}

$env:COPILOT_PROVIDER_BASE_URL = 'http://127.0.0.1:3131/v1'
$env:COPILOT_PROVIDER_TYPE = 'openai'
$env:COPILOT_PROVIDER_API_KEY = $unifiedKey
$env:COPILOT_PROVIDER_WIRE_API = 'completions'
$env:COPILOT_MODEL = $Model

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$syncRunner = {
  param($scriptPath, $mode, $repoPath)
  & node $scriptPath --harness=copilot "--mode=$mode" --repo $repoPath *> $null
  [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
$syncStart = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'session-start' -Repo $repoRoot -Runner $syncRunner
if ($syncStart.Succeeded) { Write-Output $syncStart.Message } else { Write-Warning $syncStart.Message }

$interactiveLaunch = (-not $Prompt) -and (-not [Console]::IsInputRedirected)
$cliArgs = @('-C', $repoRoot)

if ($PermissionMode -eq 'workspace-write') {
  $cliArgs += @('--allow-all-tools')
} else {
  $cliArgs += @('--deny-tool=write', '--deny-tool=shell(git push*)')
}

if (-not $interactiveLaunch) {
  $cliArgs += @('--silent')
}

Push-Location -LiteralPath $repoRoot
$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$code = 1
try {
  if ($interactiveLaunch) {
    & $copilotExe @cliArgs
    $code = if ($null -eq $LASTEXITCODE) { 1 } else { [int]$LASTEXITCODE }
  } else {
    $taskText = Get-DshTaskInput -Prompt $Prompt -ReadInput { [Console]::In.ReadToEnd() }
    $out = ($taskText | & $copilotExe @cliArgs 2>&1 | ForEach-Object { "$_" } | Out-String)
    $code = if ($null -eq $LASTEXITCODE) { 1 } else { [int]$LASTEXITCODE }
    if ($out) { [Console]::Out.Write($out) }
  }
} finally {
  $ErrorActionPreference = $prevEap
  Remove-Item Env:COPILOT_PROVIDER_BASE_URL, Env:COPILOT_PROVIDER_TYPE, Env:COPILOT_PROVIDER_API_KEY, Env:COPILOT_PROVIDER_WIRE_API, Env:COPILOT_MODEL -ErrorAction SilentlyContinue
  $syncStop = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  if ($syncStop.Succeeded) { Write-Output $syncStop.Message } else { Write-Warning $syncStop.Message }
  Pop-Location
}
exit $code
