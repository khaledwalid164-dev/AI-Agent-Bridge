<#
.SYNOPSIS
Safely poll classic Outlook MAPI COM Inbox for unread [AI-BRIDGE] / Instinct messages
and forward them through scripts/outlook-instinct-forwarder.mjs with HMAC-SHA256 signing.
Exits 0 cleanly if Outlook desktop profile is closed or unconfigured.
#>
[CmdletBinding()]
param(
  [string]$BridgeRepo,
  [ValidateRange(1, 50)][int]$MaxItems = 15,
  [switch]$DryRun,
  [switch]$SelfCheckOnly
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$forwarderScript = Join-Path $repoRoot 'scripts\outlook-instinct-forwarder.mjs'
$wsRoot = if ($env:AI_BRIDGE_WORKSPACE) { $env:AI_BRIDGE_WORKSPACE } elseif (Test-Path -LiteralPath 'E:\AI-Workspace') { 'E:\AI-Workspace' } else { Join-Path ($env:LOCALAPPDATA) 'AI-Bridge-Workspace' }
$vaultPath = Join-Path $wsRoot 'secrets\master-keys.dpapi'

if (-not (Test-Path -LiteralPath $forwarderScript)) {
  throw "Forwarder script not found at $forwarderScript"
}

if ($SelfCheckOnly) {
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $null = & node $forwarderScript --self-check 2>&1 | Out-String
    $forwarderOk = ($LASTEXITCODE -eq 0)
  } finally {
    $ErrorActionPreference = $prevEap
  }
  $comOk = $false
  $app = $null
  try {
    $app = New-Object -ComObject Outlook.Application
    if ($null -ne $app) { $comOk = $true }
  } catch {
    $comOk = $false
  } finally {
    if ($null -ne $app) {
      try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($app) } catch {}
    }
  }
  Write-Output ("OUTLOOK_INSTINCT_POLL_SELFCHECK ok=" + $forwarderOk.ToString().ToLowerInvariant() + " forwarderOk=" + $forwarderOk.ToString().ToLowerInvariant() + " outlookComAvailable=" + $comOk.ToString().ToLowerInvariant())
  if (-not $forwarderOk) { exit 1 }
  exit 0
}

$outlook = $null
$ns = $null
$inbox = $null
$unreadItems = $null
try {
  $outlook = New-Object -ComObject Outlook.Application
  $ns = $outlook.GetNamespace('MAPI')
  $inbox = $ns.GetDefaultFolder(6)
} catch {
  Write-Output ("OUTLOOK_INSTINCT_POLL skipped=true reason=outlook_com_unavailable detail=" + ($_.Exception.Message -replace '[\r\n]+', ' '))
  exit 0
}

if ($null -eq $inbox) {
  if ($null -ne $ns) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ns) } catch {} }
  if ($null -ne $outlook) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($outlook) } catch {} }
  Write-Output 'OUTLOOK_INSTINCT_POLL skipped=true reason=inbox_unavailable'
  exit 0
}

$matchedItems = @()
$scanned = 0
try {
  $unreadItems = $inbox.Items.Restrict('[UnRead] = True')
  $unreadItems.Sort('[ReceivedTime]', $true)
  foreach ($item in $unreadItems) {
    if ($scanned -ge 100 -or $matchedItems.Count -ge $MaxItems) { break }
    $scanned += 1
    $subject = ''
    $body = ''
    $entryId = ''
    $sender = ''
    $authResults = ''
    try {
      $subject = [string]$item.Subject
      $body = [string]$item.Body
      $entryId = [string]$item.EntryID
      $sender = [string]$item.SenderEmailAddress
      # Topmost Authentication-Results from transport headers (PR_TRANSPORT_MESSAGE_HEADERS)
      # so the forwarder can verify SPF/DKIM; forged lower headers are ignored downstream.
      try {
        $transportHeaders = [string]$item.PropertyAccessor.GetProperty('http://schemas.microsoft.com/mapi/proptag/0x007D001F')
        $unfolded = $transportHeaders -replace "\r?\n[ \t]+", ' '
        $authMatch = [regex]::Match($unfolded, '(?im)^Authentication-Results:[^\r\n]*')
        if ($authMatch.Success) {
          $candidateAuth = $authMatch.Value -replace '^Authentication-Results:\s*', ''
          if ($candidateAuth -match '(?i)^(?:[a-z0-9-]+\.)*(?:protection\.outlook\.com|prod\.outlook\.com|outlook\.com)(?:\s+\d+)?\s*;') {
            $authResults = $candidateAuth
          }
        }
      } catch {}
    } catch {
      continue
    }
    $combined = "$subject`n$body"
    if ($combined -match '\[AI-BRIDGE\]|\binstinct\b') {
      $matchedItems += [pscustomobject]@{
        Item = $item
        Payload = @{
          message_id = $(if ($entryId) { "outlook-$entryId" } else { "outlook-$([guid]::NewGuid().ToString('N'))" })
          from = $sender
          authentication_results = $authResults
          subject = $subject
          body = $(if ($body.Length -gt 8000) { $body.Substring(0, 8000) } else { $body })
        }
      }
    }
  }
} catch {
  if ($null -ne $unreadItems) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($unreadItems) } catch {} }
  if ($null -ne $inbox) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($inbox) } catch {} }
  if ($null -ne $ns) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ns) } catch {} }
  if ($null -ne $outlook) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($outlook) } catch {} }
  Write-Output ("OUTLOOK_INSTINCT_POLL skipped=true reason=mapi_read_unavailable detail=" + ($_.Exception.Message -replace '[\r\n]+', ' '))
  exit 0
}

if ($matchedItems.Count -eq 0) {
  if ($null -ne $unreadItems) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($unreadItems) } catch {} }
  if ($null -ne $inbox) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($inbox) } catch {} }
  if ($null -ne $ns) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ns) } catch {} }
  if ($null -ne $outlook) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($outlook) } catch {} }
  Write-Output "OUTLOOK_INSTINCT_POLL ok=true scanned=$scanned matched=0 forwarded=0"
  exit 0
}

$injectedHmac = $false
if ([string]::IsNullOrWhiteSpace($env:CF_HMAC_SECRET)) {
  if (-not (Test-Path -LiteralPath $vaultPath)) {
    throw "DPAPI vault not found at $vaultPath"
  }
  Add-Type -AssemblyName System.Security
  $protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  try {
    $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
    $hmacSecret = [string]$parsed.PSObject.Properties['CF_HMAC_SECRET'].Value
    if ([string]::IsNullOrWhiteSpace($hmacSecret)) {
      throw 'CF_HMAC_SECRET is missing from DPAPI vault'
    }
    $env:CF_HMAC_SECRET = $hmacSecret
    $injectedHmac = $true
  } finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
}

$forwarded = 0
$failed = 0
try {
  foreach ($entry in $matchedItems) {
    $json = ($entry.Payload | ConvertTo-Json -Depth 4 -Compress)
    $fwdArgs = @($forwarderScript)
    if ($DryRun) { $fwdArgs += '--dry-run' }
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $fwdOut = ($json | & node @fwdArgs 2>&1 | Out-String).Trim()
      $fwdExit = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    if ($fwdExit -eq 0) {
      $forwarded += 1
      if (-not $DryRun) {
        try {
          $entry.Item.UnRead = $false
          $entry.Item.Save()
        } catch {}
      }
    } else {
      $failed += 1
      Write-Warning "Outlook item forward failed: $fwdOut"
    }
  }
} finally {
  if ($injectedHmac) {
    Remove-Item Env:CF_HMAC_SECRET -ErrorAction SilentlyContinue
  }
  foreach ($entry in $matchedItems) {
    if ($null -ne $entry.Item) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($entry.Item) } catch {} }
  }
  if ($null -ne $unreadItems) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($unreadItems) } catch {} }
  if ($null -ne $inbox) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($inbox) } catch {} }
  if ($null -ne $ns) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($ns) } catch {} }
  if ($null -ne $outlook) { try { [void][System.Runtime.InteropServices.Marshal]::ReleaseComObject($outlook) } catch {} }
}

Write-Output "OUTLOOK_INSTINCT_POLL ok=$($failed -eq 0) scanned=$scanned matched=$($matchedItems.Count) forwarded=$forwarded failed=$failed dryRun=$($DryRun.IsPresent)"
if ($failed -gt 0) { exit 1 }
exit 0
