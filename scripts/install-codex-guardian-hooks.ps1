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
if (Test-Path -LiteralPath $hooksPath) {
  $hooksDoc = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
} else {
  $hooksDoc = [ordered]@{ hooks = [ordered]@{} }
}
if (-not $hooksDoc.Contains('hooks')) { $hooksDoc.hooks = [ordered]@{} }

$guardian = Join-Path $RepoRoot 'scripts\drift-guardian.mjs'
$quotedGuardian = '"' + $guardian + '"'
$specs = @(
  @{ Event = 'SessionStart'; Matcher = 'startup|resume|clear|compact|fork'; Mode = 'session-start'; Timeout = 20 },
  @{ Event = 'PreToolUse'; Matcher = '^Bash$|^exec_command$'; Mode = 'pre-tool'; Timeout = 20 },
  @{ Event = 'Stop'; Matcher = ''; Mode = 'stop'; Timeout = 60 }
)
foreach ($spec in $specs) {
  $hook = [ordered]@{
    type = 'command'
    command = "node $quotedGuardian --harness=codex --mode=$($spec.Mode)"
    timeout = $spec.Timeout
  }
  $entry = [ordered]@{ hooks = @($hook) }
  if ($spec.Matcher) { $entry.matcher = $spec.Matcher }
  $preserved = @($hooksDoc.hooks[$spec.Event] | Where-Object {
    $commands = @($_.hooks | ForEach-Object { $_.command })
    -not ($commands -match 'drift-guardian\.mjs --harness=codex')
  })
  $hooksDoc.hooks[$spec.Event] = @($preserved) + @($entry)
}

$json = $hooksDoc | ConvertTo-Json -Depth 30
$utf8 = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($hooksPath, $json, $utf8)
Write-Output "Installed Drift Guardian hooks at $hooksPath. Restart Codex and run /hooks once to review and trust the new hook hash."
