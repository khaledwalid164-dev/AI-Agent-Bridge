[CmdletBinding()]
param(
  [string]$RepoRoot = (Split-Path -Parent $PSScriptRoot),
  [string]$CodexHome = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { 'E:\AI-Workspace\codex-home' })
)

$ErrorActionPreference = 'Stop'
if (-not $CodexHome.StartsWith('E:\AI-Workspace\', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'CODEX_HOME must reside under E:\AI-Workspace.'
}
New-Item -ItemType Directory -Path $CodexHome -Force | Out-Null
$hooksPath = Join-Path $CodexHome 'hooks.json'

function ConvertTo-PlainObject($obj) {
  if ($null -eq $obj) { return $null }
  if ($obj -is [System.Collections.IDictionary]) {
    $ht = [ordered]@{}
    foreach ($k in $obj.Keys) { $ht[$k] = ConvertTo-PlainObject $obj[$k] }
    return $ht
  }
  if ($obj -is [System.Collections.IEnumerable] -and -not ($obj -is [string])) {
    $arr = @()
    foreach ($item in $obj) { $arr += , (ConvertTo-PlainObject $item) }
    return $arr
  }
  if ($obj -is [psobject] -and $obj.PSObject.Properties.Count -gt 0 -and -not ($obj -is [string])) {
    $ht = [ordered]@{}
    foreach ($p in $obj.PSObject.Properties) { $ht[$p.Name] = ConvertTo-PlainObject $p.Value }
    return $ht
  }
  return $obj
}

if (Test-Path -LiteralPath $hooksPath) {
  $parsed = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $hooksDoc = ConvertTo-PlainObject $parsed
} else {
  $hooksDoc = [ordered]@{ hooks = [ordered]@{} }
}
if (-not $hooksDoc.Contains('hooks')) { $hooksDoc.hooks = [ordered]@{} }

$liveSync = Join-Path $RepoRoot 'scripts\agent-live-sync.mjs'
$guardian = Join-Path $RepoRoot 'scripts\drift-guardian.mjs'
$quotedLiveSync = '"' + $liveSync + '"'
$quotedGuardian = '"' + $guardian + '"'
$specs = @(
  @{ Event = 'SessionStart'; Matcher = 'startup|resume|clear|compact|fork'; Mode = 'session-start'; Timeout = 20 },
  @{ Event = 'PreToolUse'; Matcher = '^Bash$|^exec_command$'; Mode = 'pre-tool'; Timeout = 20 },
  @{ Event = 'Stop'; Matcher = ''; Mode = 'stop'; Timeout = 60 }
)
foreach ($spec in $specs) {
  $syncHook = [ordered]@{
    type = 'command'
    command = "node $quotedLiveSync --harness=codex --mode=$($spec.Mode)"
    timeout = 15
  }
  $guardianHook = [ordered]@{
    type = 'command'
    command = "node $quotedGuardian --harness=codex --mode=$($spec.Mode)"
    timeout = $spec.Timeout
  }
  $entry = [ordered]@{ hooks = @($syncHook, $guardianHook) }
  if ($spec.Matcher) { $entry.matcher = $spec.Matcher }
  $existing = @()
  if ($hooksDoc.hooks.Contains($spec.Event) -and $hooksDoc.hooks[$spec.Event]) {
    $existing = @($hooksDoc.hooks[$spec.Event])
  }
  $preserved = @($existing | Where-Object {
    $cmdBlob = ($_.hooks | ConvertTo-Json -Compress -Depth 10)
    ($cmdBlob -notmatch 'drift-guardian\.mjs.*--harness=codex') -and ($cmdBlob -notmatch 'agent-live-sync\.mjs.*--harness=codex')
  })
  $hooksDoc.hooks[$spec.Event] = @($preserved) + @($entry)
}

$json = $hooksDoc | ConvertTo-Json -Depth 30
$utf8 = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($hooksPath, $json, $utf8)
Write-Output "Installed Live Sync + Drift Guardian hooks at $hooksPath. Restart Codex and run /hooks once to review and trust the new hook hash."
