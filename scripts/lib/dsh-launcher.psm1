Set-StrictMode -Version Latest

function Resolve-DshBridgeRepoRoot {
  [CmdletBinding()]
  param(
    [string]$ScriptRoot,
    [string]$PreferredPath = $env:AI_AGENT_BRIDGE_REPO,
    [string]$StartPath = (Get-Location).Path
  )
  $candidates = @()
  if ($PreferredPath) { $candidates += $PreferredPath }
  if ($ScriptRoot) { $candidates += (Split-Path -Parent $ScriptRoot) }
  $cursor = $StartPath
  while ($cursor) {
    $candidates += $cursor
    $parent = Split-Path -Parent $cursor
    if (-not $parent -or $parent -eq $cursor) { break }
    $cursor = $parent
  }
  foreach ($candidate in $candidates) {
    if (-not $candidate) { continue }
    try { $root = [System.IO.Path]::GetFullPath($candidate) } catch { continue }
    if ((Test-Path -LiteralPath (Join-Path $root 'scripts/agent-live-sync.mjs')) -and
        (Test-Path -LiteralPath (Join-Path $root '.git'))) {
      return $root
    }
  }
  throw 'AI-Agent-Bridge checkout could not be identified; set AI_AGENT_BRIDGE_REPO or launch from a checkout.'
}

function Get-DshCurrentProcessIdentity {
  [CmdletBinding()]
  param([Parameter(Mandatory)][int]$ProcessId)
  $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
  if (-not $process) { return $null }
  [pscustomobject]@{
    ProcessId = [int]$process.ProcessId
    ParentProcessId = [int]$process.ParentProcessId
    Name = [string]$process.Name
    ExecutablePath = [string]$process.ExecutablePath
    CreationDate = [string]$process.CreationDate
  }
}

function Test-DshSameProcessIdentity {
  [CmdletBinding()]
  param([Parameter(Mandatory)][object]$Expected, [AllowNull()][object]$Actual)
  if (-not $Actual -or -not $Expected.CreationDate -or -not $Actual.CreationDate) { return $false }
  [string]::Equals([string]$Expected.ProcessId, [string]$Actual.ProcessId, [StringComparison]::Ordinal) -and
    [string]::Equals([string]$Expected.CreationDate, [string]$Actual.CreationDate, [StringComparison]::Ordinal) -and
    [string]::Equals(([string]$Expected.ExecutablePath).Replace('/', '\').TrimEnd('\'), ([string]$Actual.ExecutablePath).Replace('/', '\').TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)
}

function Get-DshProcessSnapshot {
  [CmdletBinding()]
  param()
  $windows = @{}
  foreach ($process in @(Get-Process -ErrorAction SilentlyContinue)) {
    try { $windows[[int]$process.Id] = $process } catch {}
  }
  foreach ($process in @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
    $window = $windows[[int]$process.ProcessId]
    $handle = [IntPtr]::Zero
    $responding = $false
    if ($window) {
      try { $handle = $window.MainWindowHandle; $responding = [bool]$window.Responding } catch {}
    }
    [pscustomobject]@{
      ProcessId = [int]$process.ProcessId
      ParentProcessId = [int]$process.ParentProcessId
      Name = [string]$process.Name
      ExecutablePath = [string]$process.ExecutablePath
      CommandLine = [string]$process.CommandLine
      CreationDate = [string]$process.CreationDate
      MainWindowHandle = $handle
      Responding = $responding
    }
  }
}

function Get-DshOwnedProcessTree {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][object[]]$Snapshot,
    [Parameter(Mandatory)][string]$ExpectedExecutable
  )
  $expected = $ExpectedExecutable.Replace('/', '\').TrimEnd('\')
  $owned = @{}
  foreach ($process in $Snapshot) {
    $actual = [string]$process.ExecutablePath
    if ($actual -and [string]::Equals($actual.Replace('/', '\').TrimEnd('\'), $expected, [StringComparison]::OrdinalIgnoreCase)) {
      $owned[[int]$process.ProcessId] = [pscustomobject]@{ Process = $process; Depth = 0 }
    }
  }
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($process in $Snapshot) {
      $id = [int]$process.ProcessId
      $parentId = [int]$process.ParentProcessId
      if (-not $owned.ContainsKey($id) -and $owned.ContainsKey($parentId)) {
        $owned[$id] = [pscustomobject]@{ Process = $process; Depth = $owned[$parentId].Depth + 1 }
        $changed = $true
      }
    }
  }
  @($owned.Values | Sort-Object -Property @{ Expression = 'Depth'; Descending = $true }, @{ Expression = { $_.Process.ProcessId }; Descending = $true })
}

function Get-DshUncertainAppProcess {
  [CmdletBinding()]
  param([Parameter(Mandatory)][object[]]$Snapshot, [Parameter(Mandatory)][string]$ExpectedExecutable)
  $expectedName = [System.IO.Path]::GetFileNameWithoutExtension(($ExpectedExecutable -replace '\\', '/'))
  $expected = $ExpectedExecutable.Replace('/', '\').TrimEnd('\')
  @($Snapshot | Where-Object {
    ([string]::Equals([string]$_.Name, $expectedName, [StringComparison]::OrdinalIgnoreCase) -or
      [string]::Equals([string]$_.Name, "$expectedName.exe", [StringComparison]::OrdinalIgnoreCase)) -and
    (-not $_.ExecutablePath -or -not [string]::Equals(([string]$_.ExecutablePath).Replace('/', '\').TrimEnd('\'), $expected, [StringComparison]::OrdinalIgnoreCase))
  })
}

function Test-DshFocusSucceeded {
  [CmdletBinding()]
  param([Parameter(Mandatory)][IntPtr]$TargetHandle, [Parameter(Mandatory)][IntPtr]$ForegroundHandle)
  return $TargetHandle -ne [IntPtr]::Zero -and $ForegroundHandle -eq $TargetHandle
}

function Assert-DshRestartReady {
  [CmdletBinding()]
  param([Parameter(Mandatory)][object[]]$Snapshot, [Parameter(Mandatory)][string]$ExpectedExecutable)
  $remaining = @(Get-DshOwnedProcessTree -Snapshot $Snapshot -ExpectedExecutable $ExpectedExecutable)
  if ($remaining.Count -gt 0) {
    $ids = @($remaining | ForEach-Object { [string]$_.Process.ProcessId }) -join ', '
    throw "Cannot restart DeepSeek Harness: owned process tree is still running (PID $ids); no second launch was attempted."
  }
  return $true
}

function Confirm-DshRestartSequence {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][object[]]$InitialSnapshot,
    [Parameter(Mandatory)][string]$ExpectedExecutable,
    [Parameter(Mandatory)][scriptblock]$StopOwned,
    [Parameter(Mandatory)][scriptblock]$RefreshSnapshot,
    [Parameter(Mandatory)][scriptblock]$OnReady
  )
  $owned = @(Get-DshOwnedProcessTree -Snapshot $InitialSnapshot -ExpectedExecutable $ExpectedExecutable)
  if ($owned.Count -gt 0) { & $StopOwned $owned }
  $refreshed = @(& $RefreshSnapshot)
  Assert-DshRestartReady -Snapshot $refreshed -ExpectedExecutable $ExpectedExecutable | Out-Null
  & $OnReady
  return [pscustomobject]@{ ReadyForLaunch = $true; StoppedProcessCount = $owned.Count }
}

function Invoke-DshAgentSync {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$ScriptPath,
    [Parameter(Mandatory)][string]$Mode,
    [Parameter(Mandatory)][string]$Repo,
    [Parameter(Mandatory)][scriptblock]$Runner
  )
  if (-not (Test-Path -LiteralPath $ScriptPath)) {
    return [pscustomobject]@{ Succeeded = $false; ExitCode = $null; Message = 'agent-live-sync script is missing' }
  }
  try { $result = & $Runner $ScriptPath $Mode $Repo }
  catch { return [pscustomobject]@{ Succeeded = $false; ExitCode = $null; Message = 'agent-live-sync could not be started' } }
  $exitCode = if ($null -ne $result -and $null -ne $result.PSObject.Properties['ExitCode']) { [int]$result.ExitCode } else { 1 }
  if ($exitCode -eq 0) {
    return [pscustomobject]@{ Succeeded = $true; ExitCode = 0; Message = "agent-live-sync $Mode completed" }
  }
  return [pscustomobject]@{ Succeeded = $false; ExitCode = $exitCode; Message = "agent-live-sync $Mode failed (exit code $exitCode)" }
}

$script:DshProviderKeyMap = [ordered]@{
  'zai'           = @('ZAI_API_KEY')
  'google'        = @('GEMINI_API_KEY')
  'openrouter'    = @('OPENROUTER_API_KEY')
  'cohere'        = @('COHERE_API_KEY')
  'cloudflare'    = @('CLOUDFLARE_AI_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID')
  'cloudflare-ai' = @('CLOUDFLARE_AI_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID')
  'freellmapi'    = @('FREELLMAPI_UNIFIED_KEY')
  'groq'          = @('GROQ_API_KEY')
  'openai'        = @('OPENAI_API_KEY')
  'mistral'       = @('MISTRAL_API_KEY')
  'huggingface'   = @('HF_TOKEN')
  'hf'            = @('HF_TOKEN')
  'ollama'        = @('OLLAMA_API_KEY')
  'routeway'      = @('ROUTEWAY_API_KEY')
  'bazaarlink'    = @('BAZAARLINK_API_KEY')
  'orcarouter'    = @('ORCAROUTER_API_KEY')
  'unorouter'     = @('UNOROUTER_API_KEY')
  'agnes'         = @('AGNES_API_KEY')
  'longcat'       = @('LONGCAT_API_KEY')
  'cheapllm'      = @('CHEAPLLM_API_KEY')
  'ovhcloud'      = @('OVHCLOUD_API_KEY')
  'ovh'           = @('OVHCLOUD_API_KEY')
  'llm7'          = @('LLM7_API_KEY')
  'nvidia-nim'    = @('NVIDIA_NIM_API_KEY')
}

function Get-DshProviderEnvKeys {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string]$Provider)
  if ($Provider -eq 'nvidia-nim') {
    if ($env:DSH_NVIDIA_NIM_FREE_ENDPOINT -eq '1') { return @('NVIDIA_NIM_API_KEY') }
    return @()
  }
  if ($script:DshProviderKeyMap.Contains($Provider)) {
    return @($script:DshProviderKeyMap[$Provider])
  }
  return $null
}

function Get-DshCrossProviderSecrets {
  [CmdletBinding()]
  param()
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
  $keys = [System.Collections.Generic.List[string]]::new()
  foreach ($entry in $script:DshProviderKeyMap.Values) {
    foreach ($key in $entry) {
      if ($seen.Add($key)) { $keys.Add($key) }
    }
  }
  return @($keys)
}

function Invoke-WithScopedProviderEnv {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Provider,
    [Parameter()][hashtable]$VaultSecrets = @{},
    [Parameter(Mandatory)][scriptblock]$ScriptBlock
  )
  $crossProviderSecrets = Get-DshCrossProviderSecrets
  $providerKeys = Get-DshProviderEnvKeys -Provider $Provider
  $savedValues = @{}
  
  try {
    # Save current values of all cross-provider secrets
    foreach ($key in $crossProviderSecrets) {
      $savedValues[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
    }
    
    # Clear all cross-provider secrets from environment
    foreach ($key in $crossProviderSecrets) {
      [Environment]::SetEnvironmentVariable($key, $null, 'Process')
    }
    
    # Set only the active provider's allowlisted keys from VaultSecrets
    foreach ($key in $providerKeys) {
      if ($VaultSecrets.ContainsKey($key) -and -not [string]::IsNullOrWhiteSpace([string]$VaultSecrets[$key])) {
        [Environment]::SetEnvironmentVariable($key, [string]$VaultSecrets[$key], 'Process')
      }
      elseif ($savedValues.ContainsKey($key) -and -not [string]::IsNullOrWhiteSpace([string]$savedValues[$key])) {
        # Fallback to saved environment value if not in VaultSecrets
        [Environment]::SetEnvironmentVariable($key, [string]$savedValues[$key], 'Process')
      }
    }
    
    # Special handling for nvidia-nim - require DSH_NVIDIA_NIM_FREE_ENDPOINT=1
    if ($Provider -eq 'nvidia-nim' -and [Environment]::GetEnvironmentVariable('DSH_NVIDIA_NIM_FREE_ENDPOINT', 'Process') -ne '1') {
      throw 'DSH_NVIDIA_NIM_FREE_ENDPOINT=1 is required to use NVIDIA NIM provider'
    }
    
    # Execute the scriptblock
    return & $ScriptBlock
  }
  finally {
    # Restore all saved environment variables
    foreach ($key in $crossProviderSecrets) {
      if ($savedValues.ContainsKey($key) -and -not [string]::IsNullOrWhiteSpace([string]$savedValues[$key])) {
        [Environment]::SetEnvironmentVariable($key, [string]$savedValues[$key], 'Process')
      }
      else {
        [Environment]::SetEnvironmentVariable($key, $null, 'Process')
      }
    }
  }
}

function Get-DshTaskInput {
  [CmdletBinding()]
  param([AllowNull()][string]$Prompt, [Parameter(Mandatory)][scriptblock]$ReadInput)
  if ($PSBoundParameters.ContainsKey('Prompt') -and $null -ne $Prompt) { return $Prompt }
  $value = & $ReadInput
  return [string]$value
}

function Resolve-DshTaskTier {
  [CmdletBinding()]
  param([string]$ExplicitTier, [bool]$WasExplicit, [string]$ProcessTier)
  if ($WasExplicit -and $ExplicitTier) { return $ExplicitTier }
  if ($ProcessTier) { return $ProcessTier }
  return 'auto'
}

function Resolve-DshAttempts {
  [CmdletBinding()]
  param(
    [string]$Provider,
    [string]$Model,
    [Parameter(Mandatory)][string]$Task,
    [Parameter(Mandatory)][string]$TaskTier,
    [Parameter(Mandatory)][scriptblock]$PlanRunner
  )
  if ($Provider -or $Model) { return @([pscustomobject]@{ provider = $Provider; model = $Model }) }
  $raw = & $PlanRunner $Task $TaskTier
  if (-not $raw) { return @() }
  try {
    $parsed = ConvertFrom-Json -InputObject ([string]$raw) -ErrorAction Stop
    return @($parsed | ForEach-Object { $_ })
  }
  catch { throw 'DSH task plan was invalid JSON; refusing to guess a provider or model.' }
}

function Invoke-DshAttempts {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string]$Task,
    [Parameter(Mandatory)][ValidateSet('read-only', 'workspace-write')][string]$PermissionMode,
    [Parameter(Mandatory)][object[]]$Attempts,
    [Parameter(Mandatory)][scriptblock]$Runner,
    [Parameter()][hashtable]$VaultSecrets = @{}
  )
  $last = $null
  $executed = 0
  $blockedNim = $false
  for ($index = 0; $index -lt $Attempts.Count; $index += 1) {
    $attempt = $Attempts[$index]
    $attemptProvider = if ($attempt.PSObject.Properties['Provider']) { $attempt.Provider } else { $null }

    # Skip nvidia-nim candidate if DSH_NVIDIA_NIM_FREE_ENDPOINT is not 1
    if ($attemptProvider -eq 'nvidia-nim' -and [Environment]::GetEnvironmentVariable('DSH_NVIDIA_NIM_FREE_ENDPOINT', 'Process') -ne '1') {
      $blockedNim = $true
      continue
    }

    $executed += 1
    if ($attemptProvider -and $attemptProvider -ne '') {
      $last = Invoke-WithScopedProviderEnv -Provider $attemptProvider -VaultSecrets $VaultSecrets -ScriptBlock {
        & $Runner $Task $attempt $index
      }
    }
    else {
      $last = & $Runner $Task $attempt $index
    }
    $exitCode = if ($null -ne $last.PSObject.Properties['ExitCode']) { [int]$last.ExitCode } else { 1 }
    $outText = [string]$last.Output
    $dshErrorInOutput = $outText -match '(?im)(?:^|\r?\n)dsh:\s*(?:SERVER|QUOTA|RATE_LIMIT|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|TRANSPORT|EMPTY_RESPONSE|MALFORMED_RESPONSE|ERROR)\s*:'
    if ($exitCode -eq 0 -and -not $dshErrorInOutput) {
      return [pscustomobject]@{ Succeeded = $true; ExitCode = 0; Output = $outText; Attempts = $executed }
    }
    if ($exitCode -eq 0 -and $dshErrorInOutput) { $exitCode = 1 }
    $isTimeoutOrStream = $outText -match 'timeout|timed out|STREAM_CLOSED'
    $isPreExecutionRejection = ($outText -match 'RATE_LIMIT|QUOTA|RESOURCE_EXHAUSTED|CONTEXT_WINDOW_EXCEEDED|rate_limit_exceeded|tokens per minute|\bTPM\b|"code"\s*:\s*"1305"|overloaded|\b413\b|\b429\b|\b503\b') -and -not $isTimeoutOrStream -and ($outText -notmatch '(?im)^\s*dsh:\s*tool\s*:')
    $retryable = $index + 1 -lt $Attempts.Count -and (
      ($PermissionMode -eq 'read-only' -and ($outText -match 'RATE_LIMIT|QUOTA|CONTEXT_WINDOW_EXCEEDED|rate_limit_exceeded|tokens per minute|\bTPM\b|\bSERVER\b|\bEMPTY_RESPONSE\b|\bMALFORMED_RESPONSE\b|\bSTREAM_CLOSED\b|\bTRANSPORT\b|\b413\b|\b429\b|\b503\b|\b502\b|\b500\b|\b404\b|timeout|timed out|overloaded|unavailable')) -or
      $isPreExecutionRejection
    )
    if (-not $retryable) { break }
  }
  if ($exitCode -eq 0 -and $null -ne $last -and ([string]$last.Output -match '(?im)(?:^|\r?\n)dsh:\s*(?:SERVER|QUOTA|RATE_LIMIT|CONTEXT_WINDOW_EXCEEDED|TIMEOUT|TRANSPORT|EMPTY_RESPONSE|MALFORMED_RESPONSE|ERROR)\s*:')) {
    $exitCode = 1
  }
  if ($null -eq $last -or $null -eq $last.PSObject.Properties['ExitCode']) { $exitCode = 1 }
  $finalOutput = if ($null -ne $last) { [string]$last.Output } elseif ($blockedNim) { 'NVIDIA NIM free endpoint is disabled (set DSH_NVIDIA_NIM_FREE_ENDPOINT=1 to opt in).' } else { '' }
  return [pscustomobject]@{ Succeeded = $false; ExitCode = $exitCode; Output = $finalOutput; Attempts = $executed }
}

Export-ModuleMember -Function Resolve-DshBridgeRepoRoot, Get-DshCurrentProcessIdentity, Test-DshSameProcessIdentity, Get-DshProcessSnapshot, Get-DshOwnedProcessTree, Get-DshUncertainAppProcess, Test-DshFocusSucceeded, Assert-DshRestartReady, Confirm-DshRestartSequence, Invoke-DshAgentSync, Get-DshTaskInput, Resolve-DshTaskTier, Resolve-DshAttempts, Invoke-DshAttempts, Get-DshProviderEnvKeys, Get-DshCrossProviderSecrets, Invoke-WithScopedProviderEnv
