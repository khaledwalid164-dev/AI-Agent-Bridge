$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$modulePath = Join-Path $repoRoot 'scripts/lib/dsh-launcher.psm1'
Import-Module $modulePath -Force

function Assert-True([bool]$Condition, [string]$Message) {
  if (-not $Condition) { throw "Assertion failed: $Message" }
}

function Assert-Equal($Actual, $Expected, [string]$Message) {
  if ($Actual -cne $Expected) { throw "Assertion failed: $Message (actual='$Actual', expected='$Expected')" }
}

foreach ($file in @(
  (Join-Path $repoRoot 'scripts/launch-dsh-desktop.ps1'),
  (Join-Path $repoRoot 'scripts/run-dsh-dpapi.ps1'),
  $modulePath
)) {
  $tokens = $null
  $parseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$parseErrors) | Out-Null
  Assert-Equal $parseErrors.Count 0 "PowerShell parser accepts $file"
}

$fixture = Join-Path ([System.IO.Path]::GetTempPath()) ("dsh-launcher-fixture-" + [Guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path (Join-Path $fixture 'scripts') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $fixture '.git') -Force | Out-Null
  Set-Content -LiteralPath (Join-Path $fixture 'scripts/agent-live-sync.mjs') -Value '// isolated fixture' -NoNewline
  Assert-Equal (Resolve-DshBridgeRepoRoot -ScriptRoot (Join-Path $fixture 'scripts')) $fixture 'repo root is discovered from script location'

  $sync = Invoke-DshAgentSync -ScriptPath (Join-Path $fixture 'scripts/agent-live-sync.mjs') -Mode 'session-start' -Repo $fixture -Runner {
    param($scriptPath, $mode, $repoPath)
    [pscustomobject]@{ ExitCode = 7; Output = 'SENSITIVE_FIXTURE_TEXT' }
  }
  Assert-True (-not $sync.Succeeded) 'sync failure is exposed'
  Assert-True ($sync.Message -match 'exit code 7') 'sync failure includes exit code'
  Assert-True (-not ($sync | ConvertTo-Json -Compress).Contains('SENSITIVE_FIXTURE_TEXT')) 'sync output is not copied into status'

  $reads = [ref]0
  $arabicFixture = [regex]::Unescape('\u0627\u0641\u062d\u0635 \u0628\u0634\u0643\u0644 \u0639\u0645\u064a\u0642 fixture')
  $task = Get-DshTaskInput -ReadInput { $reads.Value += 1; $arabicFixture }
  Assert-Equal $reads.Value 1 'stdin is consumed once'
  Assert-Equal $task $arabicFixture 'stdin task text is preserved'
  Assert-Equal (Resolve-DshTaskTier -ExplicitTier 'auto' -WasExplicit $false -ProcessTier 'strongest') 'strongest' 'process tier applies when no CLI override was supplied'
  Assert-Equal (Resolve-DshTaskTier -ExplicitTier 'unlimited' -WasExplicit $true -ProcessTier 'strongest') 'unlimited' 'explicit CLI tier wins'
  Assert-Equal (Resolve-DshTaskTier -ExplicitTier 'invalid' -WasExplicit $true -ProcessTier 'strongest') 'invalid' 'tier resolver preserves explicit tier for downstream fallback'
  Assert-Equal (Get-DshTaskInput -Prompt '   ' -ReadInput { 'must not replace explicit whitespace' }) '   ' 'explicit whitespace prompt is preserved verbatim'
  Assert-Equal (Get-DshTaskInput -ReadInput { 'fallback prompt' }) 'fallback prompt' 'missing prompt is read from stdin'

  $planTask = [ref]$null
  $planTier = [ref]$null
  $attempts = @(Resolve-DshAttempts -Task $task -TaskTier 'strongest' -Provider '' -Model '' -PlanRunner {
    param($taskText, $tier)
    $planTask.Value = $taskText
    $planTier.Value = $tier
    '[{"provider":"google","model":"gemini-3-flash-preview"},{"provider":"groq","model":"openai/gpt-oss-120b"}]'
  })
  Assert-Equal $attempts.Count 2 'planner result has two separate candidates'
  Assert-Equal ([string]$attempts[0].provider) 'google' 'first planner candidate provider is scalar'
  Assert-Equal ([string]$attempts[1].provider) 'groq' 'second planner candidate provider is scalar'
  Assert-Equal $planTask.Value $task 'the same stdin text reaches task classification'
  Assert-Equal $planTier.Value 'strongest' 'selected tier reaches task classification'

  $expectedExe = 'C:\Programs\DeepSeek Harness\DeepSeek Harness.exe'
  $snapshot = @(
    [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; Name = 'DeepSeek Harness.exe'; ExecutablePath = $expectedExe; CreationDate = 'root-time'; MainWindowHandle = [IntPtr]::Zero; Responding = $false; CommandLine = '' },
    [pscustomobject]@{ ProcessId = 101; ParentProcessId = 100; Name = 'node.exe'; ExecutablePath = 'C:\Node\node.exe'; CreationDate = 'child-time'; MainWindowHandle = [IntPtr]::Zero; Responding = $false; CommandLine = 'node --harness dsh' },
    [pscustomobject]@{ ProcessId = 102; ParentProcessId = 99; Name = 'node.exe'; ExecutablePath = 'C:\Node\node.exe'; CreationDate = 'foreign-time'; MainWindowHandle = [IntPtr]::Zero; Responding = $false; CommandLine = 'node --harness dsh' },
    [pscustomobject]@{ ProcessId = 103; ParentProcessId = 99; Name = 'python.exe'; ExecutablePath = 'C:\Python\python.exe'; CreationDate = 'helper-time'; MainWindowHandle = [IntPtr]::Zero; Responding = $false; CommandLine = 'chemeng-core-mcp' },
    [pscustomobject]@{ ProcessId = 104; ParentProcessId = 1; Name = 'DeepSeek Harness.exe'; ExecutablePath = ''; CreationDate = 'unknown-time'; MainWindowHandle = [IntPtr]::Zero; Responding = $false; CommandLine = '' }
  )
  $owned = @(Get-DshOwnedProcessTree -Snapshot $snapshot -ExpectedExecutable $expectedExe)
  Assert-Equal (($owned | ForEach-Object { $_.Process.ProcessId }) -join ',') '101,100' 'only the exact app and its descendants are owned; hidden app included'
  Assert-Equal (@(Get-DshUncertainAppProcess -Snapshot $snapshot -ExpectedExecutable $expectedExe).Count) 1 'unknown executable identity blocks a second launch'
  $identity = [pscustomobject]@{ ProcessId = 100; CreationDate = 'root-time'; ExecutablePath = $expectedExe }
  Assert-True (Test-DshSameProcessIdentity -Expected $identity -Actual $identity) 'same PID, creation time, and image confirm identity'
  Assert-True (-not (Test-DshSameProcessIdentity -Expected $identity -Actual ([pscustomobject]@{ ProcessId = 100; CreationDate = 'reused-pid'; ExecutablePath = $expectedExe }))) 'reused PID is not treated as the same process'
  Assert-True (-not (Test-DshFocusSucceeded -TargetHandle ([IntPtr]123) -ForegroundHandle ([IntPtr]456))) 'refused focus is not reported as success'
  Assert-True (Test-DshFocusSucceeded -TargetHandle ([IntPtr]123) -ForegroundHandle ([IntPtr]123)) 'confirmed foreground handle reports success'

  $events = [System.Collections.Generic.List[string]]::new()
  $startCalls = [ref]0
  try {
    Confirm-DshRestartSequence -InitialSnapshot $snapshot -ExpectedExecutable $expectedExe -StopOwned { param($tree) $events.Add('stop') } `
      -RefreshSnapshot { $events.Add('refresh'); return $snapshot } -OnReady { $startCalls.Value += 1; $events.Add('start') } | Out-Null
    throw 'Expected a still-running owned process to block restart.'
  } catch {
    Assert-True ($_.Exception.Message -match 'no second launch was attempted') 'failed termination reports a clear restart block'
  }
  Assert-Equal $startCalls.Value 0 'failed termination never starts a second instance'

  $retryTasks = [System.Collections.Generic.List[string]]::new()
  $retryResult = Invoke-DshAttempts -Task $task -PermissionMode 'read-only' -Attempts @([pscustomobject]@{ provider = 'first' }, [pscustomobject]@{ provider = 'second' }) -Runner {
    param($promptText, $candidate, $index)
    $retryTasks.Add($promptText)
    if ($index -eq 0) { [pscustomobject]@{ ExitCode = 1; Output = 'HTTP 503 timeout' } }
    else { [pscustomobject]@{ ExitCode = 0; Output = 'mock success' } }
  }
  Assert-True $retryResult.Succeeded 'read-only transient failure retries to success'
  Assert-Equal $retryResult.Attempts 2 'retry count is recorded'
  Assert-Equal ($retryTasks -join '|') "$task|$task" 'one captured task string is reused across retry'

  $exit0Trap = Invoke-DshAttempts -Task $task -PermissionMode 'read-only' -Attempts @([pscustomobject]@{ provider = 'groq' }, [pscustomobject]@{ provider = 'zai' }) -Runner {
    param($promptText, $candidate, $index)
    if ($index -eq 0) { [pscustomobject]@{ ExitCode = 0; Output = "dsh: CONTEXT_WINDOW_EXCEEDED: 413: tokens per minute (TPM)" } }
    else { [pscustomobject]@{ ExitCode = 0; Output = 'recovered_after_exit0_trap' } }
  }
  Assert-True $exit0Trap.Succeeded 'exit-0 dsh error prefix triggers read-only failover to recovery'
  Assert-Equal $exit0Trap.Attempts 2 'exit-0 dsh error prefix records second attempt'
  Assert-Equal $exit0Trap.Output 'recovered_after_exit0_trap' 'exit-0 failover preserves recovered output'

  $writeCalls = [ref]0
  $writeResult = Invoke-DshAttempts -Task $task -PermissionMode 'workspace-write' -Attempts @([pscustomobject]@{ provider = 'first' }, [pscustomobject]@{ provider = 'second' }) -Runner {
    param($promptText, $candidate, $index)
    $writeCalls.Value += 1
    [pscustomobject]@{ ExitCode = 1; Output = 'request timed out after dispatch' }
  }
  Assert-Equal $writeCalls.Value 1 'unknown write outcome is never replayed'
  Assert-True (-not $writeResult.Succeeded) 'write timeout remains a failure'

  # Test provider environment scoping
  $testSecrets = @{ ZAI_API_KEY = 'test-zai-key'; GEMINI_API_KEY = 'test-gemini-key' }
  
  # (a) zai attempt sees ZAI_API_KEY and $null for others
  $env:ZAI_API_KEY = 'global-zai'
  $env:GEMINI_API_KEY = 'global-gemini'
  $env:OPENROUTER_API_KEY = 'global-openrouter'
  $env:OPENAI_API_KEY = 'global-openai'
  $env:CLOUDFLARE_AI_API_TOKEN = 'global-cloudflare'
  
  $zaiResult = Invoke-WithScopedProviderEnv -Provider 'zai' -VaultSecrets $testSecrets -ScriptBlock {
    param()
    [pscustomobject]@{
      ZAI_API_KEY = [Environment]::GetEnvironmentVariable('ZAI_API_KEY', 'Process')
      GEMINI_API_KEY = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')
      OPENROUTER_API_KEY = [Environment]::GetEnvironmentVariable('OPENROUTER_API_KEY', 'Process')
      OPENAI_API_KEY = [Environment]::GetEnvironmentVariable('OPENAI_API_KEY', 'Process')
      CLOUDFLARE_AI_API_TOKEN = [Environment]::GetEnvironmentVariable('CLOUDFLARE_AI_API_TOKEN', 'Process')
    }
  }
  Assert-Equal $zaiResult.ZAI_API_KEY 'test-zai-key' 'zai attempt sees ZAI_API_KEY from vault'
  Assert-Equal $zaiResult.GEMINI_API_KEY $null 'zai attempt sees $null for GEMINI_API_KEY'
  Assert-Equal $zaiResult.OPENROUTER_API_KEY $null 'zai attempt sees $null for OPENROUTER_API_KEY'
  Assert-Equal $zaiResult.OPENAI_API_KEY $null 'zai attempt sees $null for OPENAI_API_KEY'
  Assert-Equal $zaiResult.CLOUDFLARE_AI_API_TOKEN $null 'zai attempt sees $null for CLOUDFLARE_AI_API_TOKEN'
  
  # (b) cloudflare sees both CLOUDFLARE_AI_API_TOKEN and CLOUDFLARE_ACCOUNT_ID and $null for others
  $cloudflareSecrets = @{ CLOUDFLARE_AI_API_TOKEN = 'test-cloudflare-token'; CLOUDFLARE_ACCOUNT_ID = 'test-cloudflare-account' }
  $env:CLOUDFLARE_AI_API_TOKEN = 'global-cloudflare-token'
  $env:CLOUDFLARE_ACCOUNT_ID = 'global-cloudflare-account'
  
  $cloudflareResult = Invoke-WithScopedProviderEnv -Provider 'cloudflare' -VaultSecrets $cloudflareSecrets -ScriptBlock {
    param()
    [pscustomobject]@{
      CLOUDFLARE_AI_API_TOKEN = [Environment]::GetEnvironmentVariable('CLOUDFLARE_AI_API_TOKEN', 'Process')
      CLOUDFLARE_ACCOUNT_ID = [Environment]::GetEnvironmentVariable('CLOUDFLARE_ACCOUNT_ID', 'Process')
      ZAI_API_KEY = [Environment]::GetEnvironmentVariable('ZAI_API_KEY', 'Process')
      GEMINI_API_KEY = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')
    }
  }
  Assert-Equal $cloudflareResult.CLOUDFLARE_AI_API_TOKEN 'test-cloudflare-token' 'cloudflare sees CLOUDFLARE_AI_API_TOKEN from vault'
  Assert-Equal $cloudflareResult.CLOUDFLARE_ACCOUNT_ID 'test-cloudflare-account' 'cloudflare sees CLOUDFLARE_ACCOUNT_ID from vault'
  Assert-Equal $cloudflareResult.ZAI_API_KEY $null 'cloudflare sees $null for ZAI_API_KEY'
  Assert-Equal $cloudflareResult.GEMINI_API_KEY $null 'cloudflare sees $null for GEMINI_API_KEY'
  
  # (c) nvidia-nim is blocked unless DSH_NVIDIA_NIM_FREE_ENDPOINT=1
  $nvidiaSecrets = @{ NVIDIA_NIM_API_KEY = 'test-nvidia-key' }
  $env:DSH_NVIDIA_NIM_FREE_ENDPOINT = '0'
  $env:NVIDIA_NIM_API_KEY = 'global-nvidia-key'
  
  try {
    Invoke-WithScopedProviderEnv -Provider 'nvidia-nim' -VaultSecrets $nvidiaSecrets -ScriptBlock { param() $true }
    throw 'Expected nvidia-nim to be blocked when DSH_NVIDIA_NIM_FREE_ENDPOINT is not 1'
  } catch {
    Assert-True ($_.Exception.Message -match 'DSH_NVIDIA_NIM_FREE_ENDPOINT=1 is required') 'nvidia-nim is blocked when DSH_NVIDIA_NIM_FREE_ENDPOINT is not 1'
  }
  
  # (d) parent env vars are restored in finally even when Runner throws
  $env:ZAI_API_KEY = 'original-zai'
  $env:GEMINI_API_KEY = 'original-gemini'
  
  try {
    Invoke-WithScopedProviderEnv -Provider 'zai' -VaultSecrets $testSecrets -ScriptBlock {
      param() throw 'Script block throws'
    }
  } catch {
    Assert-Equal $_.Exception.Message 'Script block throws' 'Script block exception is preserved'
  }
  
  Assert-Equal ([Environment]::GetEnvironmentVariable('ZAI_API_KEY', 'Process')) 'original-zai' 'ZAI_API_KEY is restored after throw'
  Assert-Equal ([Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')) 'original-gemini' 'GEMINI_API_KEY is restored after throw'

  # (e) Invoke-DshAttempts isolates secrets per attempt and skips nvidia-nim when disabled
  $env:DSH_NVIDIA_NIM_FREE_ENDPOINT = '0'
  $seenProviders = [System.Collections.Generic.List[object]]::new()
  $multiResult = Invoke-DshAttempts -Task 'check scope' -PermissionMode 'read-only' -VaultSecrets @{
    ZAI_API_KEY = 'scoped-zai'
    CLOUDFLARE_AI_API_TOKEN = 'scoped-cf-tok'
    CLOUDFLARE_ACCOUNT_ID = 'scoped-cf-acct'
    NVIDIA_NIM_API_KEY = 'scoped-nim'
  } -Attempts @(
    [pscustomobject]@{ provider = 'nvidia-nim'; model = 'blocked-nim' },
    [pscustomobject]@{ provider = 'zai'; model = 'glm-4.5-flash' },
    [pscustomobject]@{ provider = 'cloudflare'; model = 'cf-model' }
  ) -Runner {
    param($task, $cand, $idx)
    $seenProviders.Add([pscustomobject]@{
      Provider = $cand.provider
      Zai = [Environment]::GetEnvironmentVariable('ZAI_API_KEY', 'Process')
      CfTok = [Environment]::GetEnvironmentVariable('CLOUDFLARE_AI_API_TOKEN', 'Process')
      CfAcct = [Environment]::GetEnvironmentVariable('CLOUDFLARE_ACCOUNT_ID', 'Process')
      Gemini = [Environment]::GetEnvironmentVariable('GEMINI_API_KEY', 'Process')
    }) | Out-Null
    if ($cand.provider -eq 'zai') { return [pscustomobject]@{ ExitCode = 1; Output = 'RATE_LIMIT: 429' } }
    return [pscustomobject]@{ ExitCode = 0; Output = 'CF_OK' }
  }
  Assert-True $multiResult.Succeeded 'cloudflare fallback succeeds after skipping nvidia-nim and retrying zai 429'
  Assert-Equal $seenProviders.Count 2 'nvidia-nim candidate was skipped before execution'
  Assert-Equal $seenProviders[0].Provider 'zai' 'first executed candidate is zai'
  Assert-Equal $seenProviders[0].Zai 'scoped-zai' 'zai candidate receives ZAI_API_KEY'
  Assert-Equal $seenProviders[0].CfTok $null 'zai candidate cannot see CLOUDFLARE_AI_API_TOKEN'
  Assert-Equal $seenProviders[1].Provider 'cloudflare' 'second executed candidate is cloudflare'
  Assert-Equal $seenProviders[1].CfTok 'scoped-cf-tok' 'cloudflare candidate receives CLOUDFLARE_AI_API_TOKEN'
  Assert-Equal $seenProviders[1].CfAcct 'scoped-cf-acct' 'cloudflare candidate receives CLOUDFLARE_ACCOUNT_ID'
  Assert-Equal $seenProviders[1].Zai $null 'cloudflare candidate cannot see ZAI_API_KEY'

  'PowerShell parser and isolated launcher mocks passed.'
} finally {
  Remove-Item -LiteralPath $fixture -Recurse -Force -ErrorAction SilentlyContinue
}
