[CmdletBinding()]
param(
  [string]$Name,
  [System.Security.SecureString]$AsSecureString,
  [switch]$FromClipboard,
  [switch]$ListKeys,
  [switch]$ReloadFreeLlmApi,
  [switch]$SelfCheckOnly
)

$ErrorActionPreference = 'Stop'
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'

if ($SelfCheckOnly) {
  if ($Name -and $Name -cnotmatch '^[A-Z0-9_]+$') { throw 'Self-check failed: invalid key-name validation.' }
  if ('SAFE_KEY_1' -cnotmatch '^[A-Z0-9_]+$' -or 'lowercase' -cmatch '^[A-Z0-9_]+$') { throw 'Self-check failed: key-name regex.' }
  if (-not $vaultPath.StartsWith('E:\AI-Workspace\', [System.StringComparison]::OrdinalIgnoreCase)) { throw 'Self-check failed: vault path is outside E: workspace.' }
  Write-Output 'Self-check passed.'
  exit 0
}

if ($ListKeys) {
  if (Test-Path -LiteralPath $vaultPath) {
    Add-Type -AssemblyName System.Security
    $cipher = [System.IO.File]::ReadAllBytes($vaultPath)
    $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    try {
      $vault = [System.Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
      $vault.PSObject.Properties.Name | Sort-Object | ForEach-Object { Write-Output $_ }
    } finally { [Array]::Clear($plain, 0, $plain.Length) }
  }
  exit 0
}

if ([string]::IsNullOrWhiteSpace($Name) -or $Name -cnotmatch '^[A-Z0-9_]+$') {
  throw 'Name is required and must match ^[A-Z0-9_]+$.'
}
if ($FromClipboard -and $PSBoundParameters.ContainsKey('AsSecureString')) { throw 'Choose either -AsSecureString or -FromClipboard.' }

$secretValue = $null
$secureValue = $null
$vaultMutex = $null
$vaultMutexAcquired = $false
$bstr = [IntPtr]::Zero
try {
  if ($FromClipboard) {
    $secretValue = [string](Get-Clipboard -Raw)
  } elseif ($PSBoundParameters.ContainsKey('AsSecureString')) {
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($AsSecureString)
    $secretValue = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } elseif ([Console]::IsInputRedirected) {
    $secretValue = ([Console]::In.ReadToEnd()).TrimEnd("`r", "`n")
  } else {
    $secureValue = Read-Host -Prompt "Enter value for $Name" -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureValue)
    $secretValue = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  }
  if ([string]::IsNullOrWhiteSpace($secretValue)) { throw 'Secret value cannot be empty.' }

  # DPAPI vault mutex (root0919 Track C): whole-vault read-modify-write
  # must serialize across add/split/freellmapi writers or concurrent
  # writers silently drop each other's keys (last Replace wins).
  $vaultMutex = New-Object System.Threading.Mutex($false, 'Local\AI-Agent-Bridge-DpapiVault')
  $vaultMutexAcquired = $false
  try { $vaultMutexAcquired = $vaultMutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $vaultMutexAcquired = $true }
  if (-not $vaultMutexAcquired) { throw 'Timed out waiting for DPAPI vault mutex' }
  Add-Type -AssemblyName System.Security
  $vault = @{}
  if (Test-Path -LiteralPath $vaultPath) {
    $oldCipher = [System.IO.File]::ReadAllBytes($vaultPath)
    $oldPlain = [System.Security.Cryptography.ProtectedData]::Unprotect($oldCipher, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    try { $existing = [System.Text.Encoding]::UTF8.GetString($oldPlain) | ConvertFrom-Json; foreach ($property in $existing.PSObject.Properties) { $vault[$property.Name] = [string]$property.Value } }
    finally { [Array]::Clear($oldPlain, 0, $oldPlain.Length) }
  }
  $vault[$Name] = $secretValue
  $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($vault | ConvertTo-Json -Depth 8))
  try {
    $protected = [System.Security.Cryptography.ProtectedData]::Protect($jsonBytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
    $directory = Split-Path -Parent $vaultPath
    New-Item -ItemType Directory -Force -Path $directory | Out-Null
    $tempPath = "$vaultPath.$([guid]::NewGuid().ToString('N')).tmp"
    try {
      [System.IO.File]::WriteAllBytes($tempPath, $protected)
      if (Test-Path -LiteralPath $vaultPath) { [System.IO.File]::Replace($tempPath, $vaultPath, $null) }
      else { [System.IO.File]::Move($tempPath, $vaultPath) }
    } finally { if (Test-Path -LiteralPath $tempPath) { Remove-Item -LiteralPath $tempPath -Force } }
  } finally { [Array]::Clear($jsonBytes, 0, $jsonBytes.Length) }
} catch {
  throw 'Vault operation failed. Secret contents were not displayed.'
} finally {
  if ($vaultMutexAcquired) { $vaultMutex.ReleaseMutex(); $vaultMutexAcquired = $false }
  if ($vaultMutex) { $vaultMutex.Dispose() }
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  if ($secureValue) { $secureValue.Dispose() }
  $secretValue = $null
}

if ($ReloadFreeLlmApi) {
  $entry = 'E:\AI-Workspace\tools\freellmapi\server\dist\index.js'
  $matches = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($entry) }
  foreach ($processInfo in $matches) {
    $process = Get-Process -Id $processInfo.ProcessId -ErrorAction SilentlyContinue
    if ($process -and -not $process.CloseMainWindow()) { Stop-Process -Id $process.Id -Force -ErrorAction Stop }
    if ($process) { $null = $process.WaitForExit(5000); if (-not $process.HasExited) { Stop-Process -Id $process.Id -Force -ErrorAction Stop } }
  }
  & (Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1') -Detached *> $null
  if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { throw 'FreeLLMAPI reload failed.' }
}

Write-Output "Stored encrypted vault key: $Name"
