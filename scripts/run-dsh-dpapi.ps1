<#
.SYNOPSIS
Launch @deepseek-ai/dsh cleanly from E:\AI-Workspace\dsh with BYOK $0 keys loaded in-memory from Windows DPAPI.
Zero plaintext secrets are stored in DSH config files or printed to stdout.
#>
[CmdletBinding()]
param(
  [string]$Prompt,
  [ValidateSet('read-only', 'workspace-write')][string]$PermissionMode = 'read-only',
  [ValidateSet('ask', 'never')][string]$ApprovalPolicy = 'ask',
  [string]$Provider,
  [string]$Model,
  [ValidateSet('auto', 'strongest', 'unlimited')][string]$TaskTier = 'auto',
  [string]$Mode = 'ask',
  [string]$BridgeRepo,
  [switch]$SelfCheckOnly
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'lib\dsh-launcher.psm1') -Force
$vaultPath = 'E:\AI-Workspace\secrets\master-keys.dpapi'
$dshHome = 'E:\AI-Workspace\dsh\.dsh'
$dshEntry = 'E:\AI-Workspace\dsh\node_modules\@deepseek-ai\dsh\lib\bin.js'
$repoRoot = Resolve-DshBridgeRepoRoot -ScriptRoot $PSScriptRoot -PreferredPath $BridgeRepo
$pushedRepo = $false
$resolvedLocation = [System.IO.Path]::GetFullPath((Get-Location).Path).TrimEnd('\')
$resolvedRepoRoot = [System.IO.Path]::GetFullPath($repoRoot).TrimEnd('\')
if (($resolvedLocation -ne $resolvedRepoRoot -and -not $resolvedLocation.StartsWith("$resolvedRepoRoot\", [System.StringComparison]::OrdinalIgnoreCase)) -and (Test-Path -LiteralPath $repoRoot)) {
  Push-Location -LiteralPath $repoRoot
  $pushedRepo = $true
}

if ($SelfCheckOnly) {
  $prevCheckEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $null = & node (Join-Path $repoRoot 'scripts\agent-live-sync.mjs') --harness=dsh --mode=brief --repo $repoRoot 2>&1 | Out-String
    $syncOk = ($LASTEXITCODE -eq 0)
  } catch { $syncOk = $false } finally { $ErrorActionPreference = $prevCheckEap }
  function Test-RunnerPath {
    param([string]$LiteralPath, [string]$PathType)
    try {
      if ($PathType) { return [bool](Test-Path -LiteralPath $LiteralPath -PathType $PathType -ErrorAction Stop) }
      return [bool](Test-Path -LiteralPath $LiteralPath -ErrorAction Stop)
    } catch { return $false }
  }
  $checks = [ordered]@{}
  $checks.dshEntry = Test-RunnerPath $dshEntry
  $checks.vaultPath = Test-RunnerPath $vaultPath
  $checks.dshHome = Test-RunnerPath $dshHome 'Container'
  $checks.sync = $syncOk
  $ok = -not ($checks.Values -contains $false)
  $details = ($checks.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value.ToString().ToLowerInvariant())" }) -join ' '
  Write-Output "DSH_RUNNER_SELFCHECK ok=$($ok.ToString().ToLowerInvariant()) $details"
  if ($pushedRepo) { Pop-Location }
  if (-not $ok) { exit 1 }
  exit 0
}

if (-not (Test-Path -LiteralPath $dshEntry)) {
  throw "DSH entry not found at $dshEntry"
}

Add-Type -AssemblyName System.Security
$vaultSecrets = @{}
if (Test-Path -LiteralPath $vaultPath) {
  $protectedBytes = [System.IO.File]::ReadAllBytes($vaultPath)
  $plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $protectedBytes,
    $null,
    [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  try {
    $parsed = ([System.Text.Encoding]::UTF8.GetString($plainBytes) | ConvertFrom-Json)
    $nimAllowed = ($env:DSH_NVIDIA_NIM_FREE_ENDPOINT -eq '1')
    $loadedKeys = @('ZAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'COHERE_API_KEY', 'CLOUDFLARE_AI_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'FREELLMAPI_UNIFIED_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'HF_TOKEN', 'OLLAMA_API_KEY', 'ROUTEWAY_API_KEY', 'BAZAARLINK_API_KEY', 'ORCAROUTER_API_KEY', 'UNOROUTER_API_KEY', 'AGNES_API_KEY', 'LONGCAT_API_KEY', 'CHEAPLLM_API_KEY', 'OVHCLOUD_API_KEY', 'LLM7_API_KEY')
    if ($nimAllowed) { $loadedKeys += 'NVIDIA_NIM_API_KEY' }
    foreach ($key in $loadedKeys) {
      $prop = $parsed.PSObject.Properties[$key]
      if ($prop -and -not [string]::IsNullOrWhiteSpace([string]$prop.Value)) {
        $vaultSecrets[$key] = [string]$prop.Value
      }
    }
  } finally {
    [Array]::Clear($plainBytes, 0, $plainBytes.Length)
  }
}

$env:DSH_HOME = $dshHome
$env:DSH_PERMISSION_MODE = $PermissionMode
$env:DSH_TELEMETRY_MODE = 'DISABLED'
$env:FASTMCP_CHECK_FOR_UPDATES = 'off'
$env:PYTHONUNBUFFERED = '1'

if ($Provider -eq 'freellmapi' -or $vaultSecrets.ContainsKey('FREELLMAPI_UNIFIED_KEY')) {
  $freeLlmLauncher = Join-Path $PSScriptRoot 'start-freellmapi-dpapi.ps1'
  if (Test-Path -LiteralPath $freeLlmLauncher) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $freeLlmLauncher -Detached *> $null
  }
}

$syncScript = Join-Path $repoRoot 'scripts\agent-live-sync.mjs'
$bridgeModule = Join-Path $repoRoot 'local\providers\dsh-bridge.mjs'
$bridgeUrl = ([System.Uri]::new((Resolve-Path -LiteralPath $bridgeModule).Path)).AbsoluteUri
$syncRunner = {
  param($scriptPath, $mode, $repoPath)
  & node $scriptPath --harness=dsh "--mode=$mode" --repo $repoPath *> $null
  [pscustomobject]@{ ExitCode = $LASTEXITCODE }
}
$syncResult = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'session-start' -Repo $repoRoot -Runner $syncRunner
if ($syncResult.Succeeded) { Write-Output $syncResult.Message } else { Write-Warning $syncResult.Message }

if ($Provider -eq 'sambanova') {
  throw 'SambaNova is excluded under the $0 no-card rule'
}
if ($Provider -eq 'nvidia-nim') {
  $hasNvidiaKey = (-not [string]::IsNullOrWhiteSpace($env:NVIDIA_NIM_API_KEY)) -or ($vaultSecrets.ContainsKey('NVIDIA_NIM_API_KEY') -and -not [string]::IsNullOrWhiteSpace([string]$vaultSecrets['NVIDIA_NIM_API_KEY']))
  if ($env:DSH_NVIDIA_NIM_FREE_ENDPOINT -ne '1' -or -not $hasNvidiaKey) {
    throw 'DSH_NVIDIA_NIM_FREE_ENDPOINT=1 and NVIDIA_NIM_API_KEY are required to use NVIDIA free NIM endpoint'
  }
  if ($Model -and $Model -notin @('nvidia/nemotron-3-ultra-550b-a55b', 'nvidia/nemotron-3.5-super-vl-120b-a12b')) {
    throw "NVIDIA NIM model is not in the verified free-endpoint allowlist: $Model"
  }
}

$interactiveLaunch = (-not $Prompt) -and (-not [Console]::IsInputRedirected)
$taskText = if ($interactiveLaunch) { '' } else { Get-DshTaskInput -Prompt $Prompt -ReadInput { [Console]::In.ReadToEnd() } }
$tierWasExplicit = $PSBoundParameters.ContainsKey('TaskTier')
$selectedTier = Resolve-DshTaskTier -ExplicitTier $TaskTier -WasExplicit $tierWasExplicit -ProcessTier $env:DSH_TASK_TIER

$attempts = @()
try {
  $attempts = @(Resolve-DshAttempts -Provider $Provider -Model $Model -Task $taskText -TaskTier $selectedTier -PlanRunner {
    param($taskForPlan, $tierForPlan)
    $env:_DSH_TASK = [string]$taskForPlan
    $env:_DSH_MODE = [string]$Mode
    $env:_DSH_TIER = [string]$tierForPlan
    $savedPlanEnv = @{}
    foreach ($vaultKey in $vaultSecrets.Keys) {
      $savedPlanEnv[$vaultKey] = [Environment]::GetEnvironmentVariable($vaultKey, 'Process')
      if ([string]::IsNullOrWhiteSpace($savedPlanEnv[$vaultKey])) {
        [Environment]::SetEnvironmentVariable($vaultKey, [string]$vaultSecrets[$vaultKey], 'Process')
      }
    }
    try {
      $planJson = node -e "import('$bridgeUrl').then(m => console.log(JSON.stringify(m.buildDshFailoverSequence({ task: process.env._DSH_TASK || '', mode: process.env._DSH_MODE || 'ask', env: process.env, strength: process.env._DSH_TIER || 'auto' }))))"
      if ($LASTEXITCODE -ne 0) { throw 'DSH task-tier planner failed.' }
      return [string]$planJson
    } finally {
      Remove-Item Env:_DSH_TASK, Env:_DSH_MODE, Env:_DSH_TIER -ErrorAction SilentlyContinue
      foreach ($vaultKey in $savedPlanEnv.Keys) {
        $prevVal = $savedPlanEnv[$vaultKey]
        if ([string]::IsNullOrWhiteSpace($prevVal)) {
          [Environment]::SetEnvironmentVariable($vaultKey, $null, 'Process')
        } else {
          [Environment]::SetEnvironmentVariable($vaultKey, $prevVal, 'Process')
        }
      }
    }
  })
} catch {
  $null = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  throw
}
if ($attempts.Count -eq 0) {
  $null = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  if ($pushedRepo) { Pop-Location }
  throw 'No BYOK provider configured; refusing the DSH default credential path'
}

if ($interactiveLaunch) {
  $cand = $attempts[0]
  if ($cand.provider) { $env:DSH_DEFAULT_PROVIDER = [string]$cand.provider } else { Remove-Item Env:DSH_DEFAULT_PROVIDER -ErrorAction SilentlyContinue }
  if ($cand.model) { $env:DSH_DEFAULT_MODEL = [string]$cand.model } else { Remove-Item Env:DSH_DEFAULT_MODEL -ErrorAction SilentlyContinue }
  try {
    if ($cand.provider) {
      Invoke-WithScopedProviderEnv -Provider ([string]$cand.provider) -VaultSecrets $vaultSecrets -ScriptBlock {
        & node $dshEntry --profile headless --permission-mode $PermissionMode --approval-policy $ApprovalPolicy
      }
    } else {
      & node $dshEntry --profile headless --permission-mode $PermissionMode --approval-policy $ApprovalPolicy
    }
    $code = $LASTEXITCODE
  } finally {
    Remove-Item Env:_DSH_TASK, Env:_DSH_MODE, Env:_DSH_TIER -ErrorAction SilentlyContinue
    $stopResult = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
    if ($stopResult.Succeeded) { Write-Output $stopResult.Message } else { Write-Warning $stopResult.Message }
    if ($pushedRepo) { Pop-Location }
  }
  exit $code
}

$argsList = @($dshEntry, '--profile', 'headless', '--permission-mode', $PermissionMode, '--approval-policy', $ApprovalPolicy, '-')
try {
  $runResult = Invoke-DshAttempts -Task $taskText -PermissionMode $PermissionMode -Attempts $attempts -VaultSecrets $vaultSecrets -Runner {
    param($promptText, $cand, $index)
    if ($cand.provider) { $env:DSH_DEFAULT_PROVIDER = [string]$cand.provider } else { Remove-Item Env:DSH_DEFAULT_PROVIDER -ErrorAction SilentlyContinue }
    if ($cand.model) { $env:DSH_DEFAULT_MODEL = [string]$cand.model } else { Remove-Item Env:DSH_DEFAULT_MODEL -ErrorAction SilentlyContinue }
    $prevErrAction = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      $runOut = ($promptText | & node @argsList 2>&1 | ForEach-Object { "$_" } | Out-String)
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevErrAction
    }
    return [pscustomobject]@{ ExitCode = $(if ($null -eq $code) { 1 } else { [int]$code }); Output = [string]$runOut }
  }
  if ($runResult.Output) { [Console]::Out.Write($runResult.Output) }
  $code = $runResult.ExitCode
} finally {
  Remove-Item Env:_DSH_TASK, Env:_DSH_MODE, Env:_DSH_TIER -ErrorAction SilentlyContinue
  $stopResult = Invoke-DshAgentSync -ScriptPath $syncScript -Mode 'stop' -Repo $repoRoot -Runner $syncRunner
  if ($stopResult.Succeeded) { Write-Output $stopResult.Message } else { Write-Warning $stopResult.Message }
  if ($pushedRepo) { Pop-Location }
}
exit $code
