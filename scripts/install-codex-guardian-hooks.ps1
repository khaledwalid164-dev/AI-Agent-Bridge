<#
.SYNOPSIS
Merge Drift-Guardian hooks (SessionStart, PreToolUse, Stop) into $env:CODEX_HOME\hooks.json
without modifying auth.json or printing any secret values.
#>
[CmdletBinding()]
param(
  [string]$CodexHome = $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { 'E:\AI-Workspace\home\.codex' })
)

$ErrorActionPreference = 'Stop'
if ($CodexHome -notlike 'E:\AI-Workspace*') {
  throw "Refusing CODEX_HOME outside E:\AI-Workspace: $CodexHome"
}

New-Item -ItemType Directory -Path $CodexHome -Force | Out-Null
$hooksPath = Join-Path $CodexHome 'hooks.json'

$existing = @{}
if (Test-Path -LiteralPath $hooksPath) {
  try {
    $raw = Get-Content -LiteralPath $hooksPath -Raw -Encoding UTF8
    if ($raw.Trim()) {
      $parsed = $raw | ConvertFrom-Json
      foreach ($prop in $parsed.PSObject.Properties) {
        $existing[$prop.Name] = $prop.Value
      }
    }
  } catch {
    throw "Failed to parse existing ${hooksPath}: $($_.Exception.Message)"
  }
}

function Merge-GuardianEvent {
  param(
    [hashtable]$Root,
    [string]$EventName,
    [string]$Matcher,
    [string]$Command
  )
  $entries = [System.Collections.Generic.List[object]]::new()
  if ($Root.ContainsKey($EventName) -and $Root[$EventName]) {
    foreach ($entry in @($Root[$EventName])) {
      $cmd = ''
      if ($entry.hooks -and $entry.hooks.Count -gt 0) {
        $cmd = [string]$entry.hooks[0].command
      }
      if ($cmd -notmatch 'drift-guardian\.mjs') {
        $entries.Add($entry)
      }
    }
  }
  $entries.Add([ordered]@{
    matcher = $Matcher
    hooks   = @(
      [ordered]@{
        type    = 'command'
        command = $Command
        timeout = 20
      }
    )
  })
  $Root[$EventName] = @($entries)
}

Merge-GuardianEvent -Root $existing -EventName 'SessionStart' -Matcher '*' -Command 'node scripts/drift-guardian.mjs --harness=codex --mode=session-start'
Merge-GuardianEvent -Root $existing -EventName 'PreToolUse'   -Matcher 'Bash|run_command|shell' -Command 'node scripts/drift-guardian.mjs --harness=codex --mode=pre-tool'
Merge-GuardianEvent -Root $existing -EventName 'Stop'         -Matcher '*' -Command 'node scripts/drift-guardian.mjs --harness=codex --mode=stop'

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($hooksPath, ($existing | ConvertTo-Json -Depth 10), $utf8NoBom)

Write-Output "Installed Codex Drift-Guardian hooks -> $hooksPath"
Write-Output 'REMINDER: Run /hooks inside Codex CLI once to trust the new hooks.json hash.'
