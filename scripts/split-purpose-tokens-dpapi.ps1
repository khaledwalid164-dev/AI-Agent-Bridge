<#
.SYNOPSIS
Atomically provision distinct scoped purpose tokens (BRIDGE_DAEMON_TOKEN and
BRIDGE_JOB_CALLBACK_TOKEN) inside the Windows DPAPI vault at
E:\AI-Workspace\secrets\master-keys.dpapi.
Zero plaintext secret values are written to disk or printed to stdout/stderr.
#>
[CmdletBinding()]
param(
  [string]$VaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'

$resolvedVault = [System.IO.Path]::GetFullPath($VaultPath)
$allowedRoot = [System.IO.Path]::GetFullPath('E:\AI-Workspace').TrimEnd('\')
if ($resolvedVault -ine $allowedRoot -and -not $resolvedVault.StartsWith("$allowedRoot\", [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "DPAPI vault path must remain inside E:\AI-Workspace\ (got $resolvedVault)"
}

Add-Type -AssemblyName System.Security

function New-RandomHexToken {
  param([int]$NumBytes = 32)
  $bytes = New-Object byte[] $NumBytes
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
    return (-join ($bytes | ForEach-Object { '{0:x2}' -f $_ }))
  } finally {
    [Array]::Clear($bytes, 0, $bytes.Length)
    $rng.Dispose()
  }
}

$vaultDir = Split-Path -Parent $resolvedVault
if (-not (Test-Path -LiteralPath $vaultDir)) {
  New-Item -ItemType Directory -Path $vaultDir -Force | Out-Null
}

# DPAPI vault mutex (root0919 Track C): serialize whole-vault
# read-modify-write across add/split/freellmapi writers. Released
# before the final output; a throw abandons it and the next
# WaitOne recovers via AbandonedMutexException (handled below).
$vaultMutex = New-Object System.Threading.Mutex($false, 'Local\AI-Agent-Bridge-DpapiVault')
$vaultMutexAcquired = $false
try { $vaultMutexAcquired = $vaultMutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $vaultMutexAcquired = $true }
if (-not $vaultMutexAcquired) { throw 'Timed out waiting for DPAPI vault mutex' }

$vaultObj = [ordered]@{}
$existed = Test-Path -LiteralPath $resolvedVault
if ($existed) {
  $protectedIn = [System.IO.File]::ReadAllBytes($resolvedVault)
  $plainIn = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedIn,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  try {
    $parsed = ([System.Text.Encoding]::UTF8.GetString($plainIn) | ConvertFrom-Json)
    foreach ($prop in $parsed.PSObject.Properties) {
      $vaultObj[$prop.Name] = $prop.Value
    }
  } finally {
    [Array]::Clear($plainIn, 0, $plainIn.Length)
  }
}

$existingLegacy = if ($vaultObj.Contains('BRIDGE_DAEMON_SECRET')) { [string]$vaultObj['BRIDGE_DAEMON_SECRET'] } else { '' }
$existingMaster = if ($vaultObj.Contains('BRIDGE_MASTER_TOKEN')) { [string]$vaultObj['BRIDGE_MASTER_TOKEN'] } else { '' }

$updatedKeys = @()
if ($Force -or -not $vaultObj.Contains('BRIDGE_DAEMON_TOKEN') -or [string]::IsNullOrWhiteSpace([string]$vaultObj['BRIDGE_DAEMON_TOKEN'])) {
  do {
    $candidate = New-RandomHexToken -NumBytes 32
  } while ($candidate -eq $existingLegacy -or $candidate -eq $existingMaster)
  $vaultObj['BRIDGE_DAEMON_TOKEN'] = $candidate
  $updatedKeys += 'BRIDGE_DAEMON_TOKEN'
}

if ($Force -or -not $vaultObj.Contains('BRIDGE_JOB_CALLBACK_TOKEN') -or [string]::IsNullOrWhiteSpace([string]$vaultObj['BRIDGE_JOB_CALLBACK_TOKEN'])) {
  do {
    $candidate = New-RandomHexToken -NumBytes 32
  } while ($candidate -eq [string]$vaultObj['BRIDGE_DAEMON_TOKEN'] -or $candidate -eq $existingLegacy -or $candidate -eq $existingMaster)
  $vaultObj['BRIDGE_JOB_CALLBACK_TOKEN'] = $candidate
  $updatedKeys += 'BRIDGE_JOB_CALLBACK_TOKEN'
}

if ([string]$vaultObj['BRIDGE_DAEMON_TOKEN'] -eq [string]$vaultObj['BRIDGE_JOB_CALLBACK_TOKEN']) {
  throw 'purpose_token_not_distinct: BRIDGE_DAEMON_TOKEN and BRIDGE_JOB_CALLBACK_TOKEN must be distinct; re-run with -Force'
}

if ($updatedKeys.Count -gt 0 -or -not $existed) {
  $plainOut = [System.Text.Encoding]::UTF8.GetBytes(($vaultObj | ConvertTo-Json -Depth 5))
  $tmpPath = "$resolvedVault.$PID.$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    $protectedOut = [System.Security.Cryptography.ProtectedData]::Protect(
      $plainOut,
      $null,
      [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    )
    $fs = [System.IO.File]::Open($tmpPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try {
      $fs.Write($protectedOut, 0, $protectedOut.Length)
      $fs.Flush($true)
    } finally {
      $fs.Dispose()
    }
    if ($existed) {
      [System.IO.File]::Replace($tmpPath, $resolvedVault, $null, $true)
    } else {
      [System.IO.File]::Move($tmpPath, $resolvedVault)
    }
  } finally {
    [Array]::Clear($plainOut, 0, $plainOut.Length)
    if (Test-Path -LiteralPath $tmpPath) {
      Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
    }
  }
}

if ($vaultMutexAcquired) { $vaultMutex.ReleaseMutex(); $vaultMutexAcquired = $false }
$vaultMutex.Dispose()

Write-Output ([pscustomobject]@{
  ok           = $true
  vault_path   = $resolvedVault
  updated_keys = $updatedKeys
  distinct     = ([string]$vaultObj['BRIDGE_DAEMON_TOKEN'] -ne [string]$vaultObj['BRIDGE_JOB_CALLBACK_TOKEN'])
} | ConvertTo-Json -Compress)
