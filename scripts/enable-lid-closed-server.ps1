[CmdletBinding()]
param(
  [switch]$Revert
)

$ErrorActionPreference = 'Stop'
$workspaceRoot = if ($env:AI_BRIDGE_WORKSPACE) { $env:AI_BRIDGE_WORKSPACE } else { 'E:\AI-Workspace' }
$workspaceRoot = [IO.Path]::GetFullPath($workspaceRoot)
if ([IO.Path]::GetPathRoot($workspaceRoot) -ine 'E:\') {
  throw 'Lid-action recovery state must stay on E:\AI-Workspace; set AI_BRIDGE_WORKSPACE to an E: path.'
}
$stateDirectory = Join-Path $workspaceRoot 'state'
$statePath = Join-Path $stateDirectory 'lid-ac-action.json'

function Invoke-PowerCfg {
  param([Parameter(Mandatory)][string[]]$Arguments)
  $output = & powercfg @Arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw "powercfg failed with exit code $LASTEXITCODE" }
  return $output
}

if ($Revert) {
  if (-not (Test-Path -LiteralPath $statePath)) {
    Write-Output 'No saved AC lid action was found; no change made.'
    exit 0
  }
  $saved = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  if ($saved.action -notmatch '^0x[0-9a-fA-F]{8}$') { throw 'Saved AC lid action is invalid; refusing to change power settings.' }
  Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', $saved.action) | Out-Null
  Invoke-PowerCfg -Arguments @('/S', 'SCHEME_CURRENT') | Out-Null
  Remove-Item -LiteralPath $statePath -Force
  Write-Output 'Restored the saved AC lid-close action. DC/battery settings were not changed.'
  exit 0
}

if (-not (Test-Path -LiteralPath $workspaceRoot)) {
  throw "Workspace path does not exist: $workspaceRoot. Create the E: workspace first; this script will not write state elsewhere."
}

if (-not (Test-Path -LiteralPath $statePath)) {
  $current = (Invoke-PowerCfg -Arguments @('/getacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION') | Out-String)
  $match = [regex]::Match($current, '(?i)0x[0-9a-f]{8}')
  if (-not $match.Success) { throw 'Could not read the current AC lid-close action; no power setting was changed.' }
  New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
  [pscustomobject]@{ action = $match.Value; saved_at = [DateTimeOffset]::UtcNow.ToString('O') } |
    ConvertTo-Json -Compress | Set-Content -LiteralPath $statePath -Encoding utf8
}

Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', '0') | Out-Null
Invoke-PowerCfg -Arguments @('/S', 'SCHEME_CURRENT') | Out-Null
Write-Output "AC lid-close action set to Do Nothing. Battery/DC behavior is unchanged. Run '$PSCommandPath -Revert' to restore the saved AC action."
