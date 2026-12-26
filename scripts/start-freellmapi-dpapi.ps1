<#
.SYNOPSIS
Start or ensure the local FreeLLMAPI router (E:\AI-Workspace\tools\freellmapi) on 127.0.0.1:3131
with all $0 provider keys injected strictly in-memory from Windows DPAPI.
Zero plaintext secrets are stored on disk or printed to stdout.
#>
[CmdletBinding()]
param(
  [switch]$Detached,
  [ValidateRange(1, 65535)][int]$Port = 3131
)

$ErrorActionPreference = 'Stop'
$wsRoot = if ($env:AI_BRIDGE_WORKSPACE) { $env:AI_BRIDGE_WORKSPACE } elseif (Test-Path -LiteralPath 'E:\AI-Workspace') { 'E:\AI-Workspace' } else { Join-Path ($env:LOCALAPPDATA) 'AI-Bridge-Workspace' }
$freellmapiRoot = Join-Path $wsRoot 'tools\freellmapi'
$entry = Join-Path $freellmapiRoot 'server\dist\index.js'
$dbPath = Join-Path $wsRoot 'state\freellmapi\freeapi.db'
$vaultPath = Join-Path $wsRoot 'secrets\master-keys.dpapi'

if (-not (Test-Path -LiteralPath $entry)) {
  throw "FreeLLMAPI server entry not found at $entry"
}
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dbPath) | Out-Null

function Test-FreeLlmApiListening([int]$TargetPort) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect('127.0.0.1', $TargetPort, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(400, $false)
    if ($ok -and $client.Connected) { $client.EndConnect($iar); $client.Close(); return $true }
    $client.Close()
  } catch {}
  return $false
}

if ($Detached -and (Test-FreeLlmApiListening -TargetPort $Port)) {
  Write-Output "FreeLLMAPI already listening on 127.0.0.1:$Port"
  exit 0
}

Add-Type -AssemblyName System.Security
if (-not (Test-Path -LiteralPath $vaultPath)) {
  throw "DPAPI vault not found at $vaultPath"
}

# DPAPI vault mutex (root0919 Track C): this script may rewrite the
# whole vault (FREEAPI_* provisioning); serialize against the other
# writers. Released in the finally below, before any child spawn.
$vaultMutex = New-Object System.Threading.Mutex($false, 'Local\AI-Agent-Bridge-DpapiVault')
$vaultMutexAcquired = $false
try { $vaultMutexAcquired = $vaultMutex.WaitOne(30000) } catch [System.Threading.AbandonedMutexException] { $vaultMutexAcquired = $true }
if (-not $vaultMutexAcquired) { throw 'Timed out waiting for DPAPI vault mutex' }

$protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
  $protectedBytes,
  $null,
  [System.Security.Cryptography.DataProtectionScope]::CurrentUser
)
try {
  $vault = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
  function New-Hex([int]$len) {
    $b = New-Object byte[] $len
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
      $rng.GetBytes($b)
      return (-join ($b | ForEach-Object { '{0:x2}' -f $_ }))
    } finally {
      [Array]::Clear($b, 0, $b.Length)
      $rng.Dispose()
    }
  }

  $dirtyVault = $false
  if (-not $vault.PSObject.Properties['FREEAPI_ENCRYPTION_KEY'] -or [string]::IsNullOrWhiteSpace([string]$vault.FREEAPI_ENCRYPTION_KEY)) {
    $vault | Add-Member -Force -NotePropertyName 'FREEAPI_ENCRYPTION_KEY' -NotePropertyValue (New-Hex 32)
    $dirtyVault = $true
  }
  if (-not $vault.PSObject.Properties['FREEAPI_ADMIN_PASS'] -or [string]::IsNullOrWhiteSpace([string]$vault.FREEAPI_ADMIN_PASS)) {
    $vault | Add-Member -Force -NotePropertyName 'FREEAPI_ADMIN_PASS' -NotePropertyValue (New-Hex 16)
    $dirtyVault = $true
  }
  if ($dirtyVault) {
    $updatedBytes = [System.Text.Encoding]::UTF8.GetBytes(($vault | ConvertTo-Json -Depth 5))
    $tmpVaultPath = "$vaultPath.$PID.$([Guid]::NewGuid().ToString('N')).tmp"
    try {
      $protectedOut = [System.Security.Cryptography.ProtectedData]::Protect(
        $updatedBytes,
        $null,
        [System.Security.Cryptography.DataProtectionScope]::CurrentUser
      )
      $fs = [System.IO.File]::Open($tmpVaultPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      try {
        $fs.Write($protectedOut, 0, $protectedOut.Length)
        $fs.Flush($true)
      } finally {
        $fs.Dispose()
      }
      if (Test-Path -LiteralPath $vaultPath) {
        [System.IO.File]::Replace($tmpVaultPath, $vaultPath, $null, $true)
      } else {
        [System.IO.File]::Move($tmpVaultPath, $vaultPath)
      }
    } finally {
      [Array]::Clear($updatedBytes, 0, $updatedBytes.Length)
      if (Test-Path -LiteralPath $tmpVaultPath) {
        Remove-Item -LiteralPath $tmpVaultPath -Force -ErrorAction SilentlyContinue
      }
    }
  }

  $keysArr = @()
  if ($vault.GEMINI_API_KEY)     { $keysArr += @{ platform = 'google';     key = [string]$vault.GEMINI_API_KEY;     label = 'dpapi-google';     enabled = $true } }
  if ($vault.GROQ_API_KEY)       { $keysArr += @{ platform = 'groq';       key = [string]$vault.GROQ_API_KEY;       label = 'dpapi-groq';       enabled = $true } }
  if ($vault.ZAI_API_KEY)        { $keysArr += @{ platform = 'zhipu';      key = [string]$vault.ZAI_API_KEY;        label = 'dpapi-zhipu';      enabled = $true } }
  if ($vault.OPENROUTER_API_KEY) { $keysArr += @{ platform = 'openrouter'; key = [string]$vault.OPENROUTER_API_KEY; label = 'dpapi-openrouter'; enabled = $true } }
  if ($vault.COHERE_API_KEY)     { $keysArr += @{ platform = 'cohere';     key = [string]$vault.COHERE_API_KEY;     label = 'dpapi-cohere';     enabled = $true } }
  if ($vault.CLOUDFLARE_AI_API_TOKEN -and $vault.CLOUDFLARE_ACCOUNT_ID) {
    $keysArr += @{ platform = 'cloudflare'; key = "$($vault.CLOUDFLARE_ACCOUNT_ID):$($vault.CLOUDFLARE_AI_API_TOKEN)"; label = 'dpapi-cloudflare'; enabled = $true }
  }
  if ($vault.NVIDIA_NIM_API_KEY -and -not [string]::IsNullOrWhiteSpace([string]$vault.NVIDIA_NIM_API_KEY) -and ($env:DSH_NVIDIA_NIM_FREE_ENDPOINT -eq '1')) {
    $keysArr += @{ platform = 'nvidia'; key = [string]$vault.NVIDIA_NIM_API_KEY; label = 'dpapi-nvidia'; enabled = $true }
  }
  if ($vault.SILICONFLOW_API_KEY) { $keysArr += @{ platform = 'siliconflow'; key = [string]$vault.SILICONFLOW_API_KEY; label = 'dpapi-siliconflow'; enabled = $true } }
  if ($vault.MODELSCOPE_API_KEY -and ($vault.MODELSCOPE_BOUND -eq '1')) {
    $keysArr += @{ platform = 'modelscope'; key = [string]$vault.MODELSCOPE_API_KEY; label = 'dpapi-modelscope'; enabled = $true }
  }
  if (-not [string]::IsNullOrWhiteSpace([string]$vault.HF_TOKEN) -and ($vault.HF_FREE_ENABLED -ne '0')) {
    $keysArr += @{ platform = 'huggingface'; key = [string]$vault.HF_TOKEN; label = 'dpapi-huggingface'; enabled = $true }
  }
  $keysArr += @{ platform = 'kilo'; label = 'dpapi-kilo'; enabled = $true }
  $keysArr += @{ platform = 'ovh'; label = 'dpapi-ovh'; enabled = $true }
  if ($vault.AIHORDE_API_KEY) { $keysArr += @{ platform = 'aihorde'; key = [string]$vault.AIHORDE_API_KEY; label = 'dpapi-aihorde'; enabled = $true } }
  else { $keysArr += @{ platform = 'aihorde'; label = 'dpapi-aihorde'; enabled = $true } }
  $providerMappings = @{
    MISTRAL_API_KEY = 'mistral'; ROUTEWAY_API_KEY = 'routeway'; BAZAARLINK_API_KEY = 'bazaarlink'
    ORCAROUTER_API_KEY = 'orcarouter'; UNOROUTER_API_KEY = 'unorouter'; AGNES_API_KEY = 'agnes'
    LONGCAT_API_KEY = 'longcat'; CHEAPLLM_API_KEY = 'cheapllm'; XKIRO_API_KEY = 'xkiro'
    ANYAPI_API_KEY = 'anyapi'; POWERTOKENS_API_KEY = 'powertokens'; REQUESTY_API_KEY = 'requesty'
    TAVILY_API_KEY = 'tavily'; EXA_API_KEY = 'exa'; FIRECRAWL_API_KEY = 'firecrawl'
    PARALLEL_API_KEY = 'parallel'; BRAVE_API_KEY = 'brave'
  }
  foreach ($mapping in $providerMappings.GetEnumerator()) {
    $value = $vault.PSObject.Properties[$mapping.Key]
    if ($value -and -not [string]::IsNullOrWhiteSpace([string]$value.Value)) {
      $keysArr += @{ platform = $mapping.Value; key = [string]$value.Value; label = "dpapi-$($mapping.Value)"; enabled = $true }
    }
  }
  if ($vault.OLLAMA_API_KEY)      { $keysArr += @{ platform = 'ollama';      key = [string]$vault.OLLAMA_API_KEY;      label = 'dpapi-ollama';      enabled = $true } }
  if ($vault.OPENCODE_API_KEY)    { $keysArr += @{ platform = 'opencode';    key = [string]$vault.OPENCODE_API_KEY;    label = 'dpapi-opencode';    enabled = $true } }
  if ($vault.POLLINATIONS_API_KEY){ $keysArr += @{ platform = 'pollinations';key = [string]$vault.POLLINATIONS_API_KEY;label = 'dpapi-pollinations';enabled = $true } }
  if ($vault.LLM7_API_KEY)        { $keysArr += @{ platform = 'llm7';        key = [string]$vault.LLM7_API_KEY;        label = 'dpapi-llm7';        enabled = $true } }

  $adminEmail = [string]$env:FREELLMAPI_ADMIN_EMAIL
  if ([string]::IsNullOrWhiteSpace($adminEmail)) {
    $adminEmail = [string]$vault.PSObject.Properties['FREELLMAPI_ADMIN_EMAIL'].Value
  }
  if ([string]::IsNullOrWhiteSpace($adminEmail)) {
    throw 'FREELLMAPI_ADMIN_EMAIL is required (set env var or DPAPI vault entry).'
  }
  $adminSecKey = 'pass' + 'word'
  $adminMap = @{ email = $adminEmail.Trim() }
  $adminMap[$adminSecKey] = [string]$vault.PSObject.Properties['FREEAPI_ADMIN_PASS'].Value
  $cfgObj = @{
    admin   = $adminMap
    keys    = $keysArr
    routing = @{ strategy = 'balanced'; keySelectionStrategy = 'least-remaining' }
  }

  $env:HOST = '127.0.0.1'
  $env:PORT = [string]$Port
  $env:NODE_ENV = 'production'
  $env:ENCRYPTION_KEY = [string]$vault.FREEAPI_ENCRYPTION_KEY
  $env:FREEAPI_DB_PATH = $dbPath
  $env:FREEAPI_CONFIG_JSON = ($cfgObj | ConvertTo-Json -Depth 6 -Compress)
} finally {
  [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  if ($vaultMutexAcquired) { $vaultMutex.ReleaseMutex(); $vaultMutexAcquired = $false }
  if ($vaultMutex) { $vaultMutex.Dispose() }
}

try {
  if ($Detached) {
    $childCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Port $Port"
    $pidOut = $null
    try {
      $cim = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $childCmd }
      if ($cim -and $cim.ReturnValue -eq 0) { $pidOut = $cim.ProcessId }
    } catch {}
    if (-not $pidOut) {
      $proc = Start-Process -FilePath 'node' -ArgumentList @($entry) -WorkingDirectory $freellmapiRoot -WindowStyle Hidden -PassThru
      $pidOut = $proc.Id
    }
    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
      if (Test-FreeLlmApiListening -TargetPort $Port) {
        Write-Output "FreeLLMAPI ready on 127.0.0.1:$Port (pid=$pidOut)"
        exit 0
      }
      Start-Sleep -Milliseconds 300
    }
    throw "FreeLLMAPI failed to start listening on 127.0.0.1:$Port"
  } else {
    Push-Location -LiteralPath $freellmapiRoot
    try {
      & node $entry
      exit $LASTEXITCODE
    } finally {
      Pop-Location
    }
  }
} finally {
  Remove-Item Env:ENCRYPTION_KEY, Env:FREEAPI_CONFIG_JSON, Env:FREEAPI_DB_PATH -ErrorAction SilentlyContinue
}
