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

function Read-AcPowerHex {
  param(
    [Parameter(Mandatory)][string]$Subgroup,
    [Parameter(Mandatory)][string]$Setting
  )
  $current = (Invoke-PowerCfg -Arguments @('/getacvalueindex', 'SCHEME_CURRENT', $Subgroup, $Setting) | Out-String)
  $match = [regex]::Match($current, '(?i)0x[0-9a-f]{8}')
  if (-not $match.Success) {
    throw "Could not read the current AC power setting ($Subgroup / $Setting); no power setting was changed."
  }
  return $match.Value
}

if ($Revert) {
  if (-not (Test-Path -LiteralPath $statePath)) {
    Write-Output 'No saved AC lid action was found; no change made.'
    exit 0
  }
  $saved = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
  if ($saved.action -notmatch '^0x[0-9a-fA-F]{8}$') { throw 'Saved AC lid action is invalid; refusing to change power settings.' }
  if ($saved.PSObject.Properties['standby_idle'] -and $saved.standby_idle -and ($saved.standby_idle -notmatch '^0x[0-9a-fA-F]{8}$')) {
    throw 'Saved AC STANDBYIDLE value is invalid; refusing to change power settings.'
  }
  if ($saved.PSObject.Properties['hibernate_idle'] -and $saved.hibernate_idle -and ($saved.hibernate_idle -notmatch '^0x[0-9a-fA-F]{8}$')) {
    throw 'Saved AC HIBERNATEIDLE value is invalid; refusing to change power settings.'
  }
  Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', $saved.action) | Out-Null
  if ($saved.PSObject.Properties['standby_idle'] -and $saved.standby_idle) {
    Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE', $saved.standby_idle) | Out-Null
  }
  if ($saved.PSObject.Properties['hibernate_idle'] -and $saved.hibernate_idle) {
    Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'HIBERNATEIDLE', $saved.hibernate_idle) | Out-Null
  }
  Invoke-PowerCfg -Arguments @('/S', 'SCHEME_CURRENT') | Out-Null
  Remove-Item -LiteralPath $statePath -Force
  Write-Output 'Restored the saved AC lid-close, STANDBYIDLE, and HIBERNATEIDLE settings. DC/battery settings were not changed.'
  exit 0
}

if (-not (Test-Path -LiteralPath $workspaceRoot)) {
  throw "Workspace path does not exist: $workspaceRoot. Create the E: workspace first; this script will not write state elsewhere."
}

if (-not (Test-Path -LiteralPath $statePath)) {
  $lidAction = Read-AcPowerHex -Subgroup 'SUB_BUTTONS' -Setting 'LIDACTION'
  $standbyIdle = Read-AcPowerHex -Subgroup 'SUB_SLEEP' -Setting 'STANDBYIDLE'
  $hibernateIdle = Read-AcPowerHex -Subgroup 'SUB_SLEEP' -Setting 'HIBERNATEIDLE'
  New-Item -ItemType Directory -Path $stateDirectory -Force | Out-Null
  [pscustomobject]@{
    action         = $lidAction
    standby_idle   = $standbyIdle
    hibernate_idle = $hibernateIdle
    saved_at       = [DateTimeOffset]::UtcNow.ToString('O')
  } | ConvertTo-Json -Compress | Set-Content -LiteralPath $statePath -Encoding utf8
}

Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_BUTTONS', 'LIDACTION', '0') | Out-Null
Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE', '0') | Out-Null
Invoke-PowerCfg -Arguments @('/setacvalueindex', 'SCHEME_CURRENT', 'SUB_SLEEP', 'HIBERNATEIDLE', '0') | Out-Null
Invoke-PowerCfg -Arguments @('/S', 'SCHEME_CURRENT') | Out-Null
Write-Output "AC lid-close action, STANDBYIDLE, and HIBERNATEIDLE set to disabled (0). Battery/DC behavior is unchanged. Run '$PSCommandPath -Revert' to restore the saved AC settings."
