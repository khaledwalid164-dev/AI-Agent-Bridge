import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSanitizedChildEnv, runProvider } from '../../scripts/bridge-router-core.mjs';
import { readVaultSecrets } from '../../scripts/lib/vault-secret.mjs';
import {
  buildDiagnosticErrorDetails,
  createCmdSpawnWrapper,
  formatCmdExeCommandLine,
  isHelperFailureOutput,
  notifyLiveSyncAsync,
  resolveWindowsCmdInvocation,
  sanitizeProviderError,
} from '../lib/resilience.mjs';

export const DSH_BYOK_KEYS = Object.freeze([
  'NVIDIA_NIM_API_KEY',
  'ZAI_API_KEY',
  'GEMINI_API_KEY',
  'OPENROUTER_API_KEY',
  'COHERE_API_KEY',
  'CLOUDFLARE_AI_API_TOKEN',
  'CLOUDFLARE_ACCOUNT_ID',
  'FREELLMAPI_UNIFIED_KEY',
  'OPENAI_API_KEY',
  'SAMBANOVA_API_KEY',
  'GROQ_API_KEY',
]);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LIVE_SYNC_SCRIPT = path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs');

function syncDshWorkspace(mode, repo = REPO_ROOT, env = process.env) {
  return notifyLiveSyncAsync(LIVE_SYNC_SCRIPT, 'dsh', mode, repo, env);
}

const DEFAULT_DSH_HOME = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\.dsh'
  : path.join(process.env.HOME || '/tmp', '.dsh');

const DEFAULT_DSH_CMD = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\node_modules\\.bin\\dsh.cmd'
  : 'dsh';

const DEFAULT_DSH_DIRECT_ENTRY = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
  : 'dsh';

const READ_ONLY_MODES = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research']);
const STRONGEST_MODES = new Set(['council', 'review', 'plan', 'builder-reviewer']);
const STRONGEST_TASK_RE = /\b(?:architect|architecture|audit|security|root\s*cause|complex|hardest|prove|theorem|deep(?:ly)?|refactor|analyze)\b|(?:بشكل\s+عميق|تحليل\s+عميق|افحص.{0,24}عميق|تحقيق\s+جذري|سبب\s+جذري|إثبات|مبرهنة|أعد\s+هيكلة)/i;
const NVIDIA_NIM_FREE_OPT_IN = 'DSH_NVIDIA_NIM_FREE_ENDPOINT';
const NVIDIA_NIM_FREE_FALLBACK = 'DSH_NVIDIA_NIM_FREE_FALLBACK';
const NVIDIA_NIM_PRIMARY_MODEL = 'nvidia/nemotron-3-ultra-550b-a55b';
const NVIDIA_NIM_FALLBACK_MODEL = 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function hasNvidiaNimFreeOptIn(env) {
  const apiKey = env.NVIDIA_NIM_API_KEY;
  return env[NVIDIA_NIM_FREE_OPT_IN] === '1' && typeof apiKey === 'string' && apiKey.trim().length > 0;
}

function isNvidiaNimQuotaOrAccountLimit(message) {
  return /\b(?:402|403|429)\b|RATE.?LIMIT|QUOTA|CREDIT.{0,24}(?:EXHAUST|EXPIRED|LIMIT)|PAYMENT REQUIRED|BILLING/i.test(String(message || ''));
}

/** Pick ordered $0 DSH candidates: strongest free model for hard tasks vs unlimited efficient flash otherwise. */
export function buildDshFailoverSequence({ task = '', mode = 'ask', env = process.env, strength = 'auto' } = {}) {
  const normalizedStrength = String(strength || 'auto').toLowerCase();
  const useStrongest = normalizedStrength === 'strongest'
    || (normalizedStrength !== 'unlimited' && (STRONGEST_MODES.has(String(mode || '').toLowerCase()) || STRONGEST_TASK_RE.test(String(task || ''))));
  const nvidiaNimEnabled = hasNvidiaNimFreeOptIn(env);
  const nvidiaNimPool = [
    { provider: 'nvidia-nim', model: NVIDIA_NIM_PRIMARY_MODEL, envKey: 'NVIDIA_NIM_API_KEY', tier: 'strongest' },
    { provider: 'nvidia-nim', model: NVIDIA_NIM_FALLBACK_MODEL, envKey: 'NVIDIA_NIM_API_KEY', tier: 'strongest' },
  ];
  const optInGoogleFallback = nvidiaNimEnabled
    && env[NVIDIA_NIM_FREE_FALLBACK] === 'google'
    && typeof env.GEMINI_API_KEY === 'string'
    && env.GEMINI_API_KEY.trim().length > 0;
  const estTurn1Tokens = 4800 + Math.ceil(String(task || '').length / 3.5);
  const groqFitsBudget = estTurn1Tokens < 32_000;
  const pool = useStrongest && nvidiaNimEnabled
    ? [
        ...nvidiaNimPool,
        ...(optInGoogleFallback ? [{ provider: 'google', model: 'gemini-3-flash-preview', envKey: 'GEMINI_API_KEY', tier: 'strongest' }] : []),
      ]
    : useStrongest
    ? [
        { provider: 'google', model: 'gemini-3.6-flash', envKey: 'GEMINI_API_KEY', tier: 'strongest' },
        { provider: 'google', model: 'gemini-3-flash-preview', envKey: 'GEMINI_API_KEY', tier: 'strongest' },
        { provider: 'openrouter', model: 'nvidia/nemotron-3-ultra-550b-a55b:free', envKey: 'OPENROUTER_API_KEY', tier: 'strongest' },
        { provider: 'cohere', model: 'command-a-plus-05-2026', envKey: 'COHERE_API_KEY', tier: 'strongest' },
        { provider: 'zai', model: 'glm-4.7-flash', envKey: 'ZAI_API_KEY', tier: 'unlimited' },
        { provider: 'freellmapi', model: 'auto', envKey: 'FREELLMAPI_UNIFIED_KEY', tier: 'strongest' },
        { provider: 'cloudflare-ai', model: '@cf/openai/gpt-oss-120b', envKey: 'CLOUDFLARE_AI_API_TOKEN', tier: 'strongest' },
        { provider: 'openrouter', model: 'nvidia/nemotron-3.5-super-vl:free', envKey: 'OPENROUTER_API_KEY', tier: 'strongest' },
        { provider: 'cohere', model: 'command-a-reasoning-08-2025', envKey: 'COHERE_API_KEY', tier: 'strongest' },
        { provider: 'google', model: 'gemini-3.5-flash', envKey: 'GEMINI_API_KEY', tier: 'strongest' },
        { provider: 'zai', model: 'glm-4.5-flash', envKey: 'ZAI_API_KEY', tier: 'unlimited' },
        { provider: 'cloudflare-ai', model: '@cf/qwen/qwen2.5-coder-32b-instruct', envKey: 'CLOUDFLARE_AI_API_TOKEN', tier: 'unlimited' },
        { provider: 'google', model: 'gemma-4-31b-it', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        { provider: 'cohere', model: 'command-a-03-2025', envKey: 'COHERE_API_KEY', tier: 'strongest' },
        { provider: 'google', model: 'gemma-4-26b-a4b-it', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        { provider: 'google', model: 'gemini-3.1-flash-lite', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        ...(groqFitsBudget ? [{ provider: 'groq', model: 'openai/gpt-oss-120b', envKey: 'GROQ_API_KEY', tier: 'strongest' }] : []),
      ]
    : [
        { provider: 'zai', model: 'glm-4.7-flash', envKey: 'ZAI_API_KEY', tier: 'unlimited' },
        { provider: 'zai', model: 'glm-4.5-flash', envKey: 'ZAI_API_KEY', tier: 'unlimited' },
        { provider: 'freellmapi', model: 'claude-haiku-4-5', envKey: 'FREELLMAPI_UNIFIED_KEY', tier: 'unlimited' },
        { provider: 'cloudflare-ai', model: '@cf/qwen/qwen2.5-coder-32b-instruct', envKey: 'CLOUDFLARE_AI_API_TOKEN', tier: 'unlimited' },
        { provider: 'google', model: 'gemma-4-31b-it', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        { provider: 'google', model: 'gemini-3.1-flash-lite', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        { provider: 'openrouter', model: 'openrouter/free', envKey: 'OPENROUTER_API_KEY', tier: 'unlimited' },
        { provider: 'google', model: 'gemma-4-26b-a4b-it', envKey: 'GEMINI_API_KEY', tier: 'unlimited' },
        { provider: 'cohere', model: 'command-a-03-2025', envKey: 'COHERE_API_KEY', tier: 'unlimited' },
        ...(groqFitsBudget ? [{ provider: 'groq', model: 'openai/gpt-oss-120b', envKey: 'GROQ_API_KEY', tier: 'unlimited' }] : []),
      ];
  return pool
    .filter(item => typeof env[item.envKey] === 'string' && env[item.envKey].trim().length > 0)
    .map(({ provider, model, tier }) => ({ provider, model, tier }));
}

export function selectDshFreeModel(opts = {}) {
  return buildDshFailoverSequence(opts)[0] || null;
}

export function resolveDshInvocation(env = process.env, exists = existsSync, platform = process.platform) {
  const configured = env.DSH_BIN;
  if (configured && /\.(?:js|mjs|cjs)$/i.test(configured) && exists(configured)) {
    return { command: process.execPath, prefixArgs: [configured], isCmdWrapper: false };
  }
  if (platform === 'win32' && exists(DEFAULT_DSH_DIRECT_ENTRY)) {
    return { command: process.execPath, prefixArgs: [DEFAULT_DSH_DIRECT_ENTRY], isCmdWrapper: false };
  }
  if (configured && exists(configured)) {
    return resolveWindowsCmdInvocation(configured, { env, platform, exists });
  }
  if (platform === 'win32' && exists(DEFAULT_DSH_CMD)) {
    return resolveWindowsCmdInvocation(DEFAULT_DSH_CMD, { env, platform, exists });
  }
  return { command: 'dsh', prefixArgs: [], isCmdWrapper: false };
}

export function buildDshArgs({ readOnly = true } = {}) {
  const args = ['--profile', 'headless'];
  if (readOnly) {
    args.push('--permission-mode', 'read-only', '--approval-policy', 'ask');
  } else {
    args.push('--permission-mode', 'workspace-write', '--approval-policy', 'ask');
  }
  args.push('-');
  return args;
}

export function buildDshChildEnv({ baseEnv = process.env, extraEnv = {}, readOnly = true, dshHome = baseEnv.DSH_HOME || DEFAULT_DSH_HOME, task = '', mode = 'ask', strength = 'auto' } = {}) {
  const sanitized = buildSanitizedChildEnv('dsh', extraEnv, readOnly);
  delete sanitized.SAMBANOVA_API_KEY;
  const mergedProviderEnv = { ...baseEnv, ...extraEnv, ...sanitized };
  const nvidiaNimEnabled = hasNvidiaNimFreeOptIn(mergedProviderEnv);
  if (nvidiaNimEnabled) {
    sanitized[NVIDIA_NIM_FREE_OPT_IN] = '1';
    if (typeof mergedProviderEnv[NVIDIA_NIM_FREE_FALLBACK] === 'string') {
      sanitized[NVIDIA_NIM_FREE_FALLBACK] = mergedProviderEnv[NVIDIA_NIM_FREE_FALLBACK];
    }
  } else {
    delete sanitized.NVIDIA_NIM_API_KEY;
    delete sanitized[NVIDIA_NIM_FREE_OPT_IN];
    delete sanitized[NVIDIA_NIM_FREE_FALLBACK];
  }
  const explicitProvider = extraEnv.DSH_DEFAULT_PROVIDER || baseEnv.DSH_DEFAULT_PROVIDER;
  const explicitModel = extraEnv.DSH_DEFAULT_MODEL || baseEnv.DSH_DEFAULT_MODEL;
  if (explicitProvider === 'sambanova') {
    throw new Error('SambaNova is excluded under the $0 no-card rule');
  }
  if (explicitProvider === 'nvidia-nim' && !nvidiaNimEnabled) {
    throw new Error(`${NVIDIA_NIM_FREE_OPT_IN}=1 and NVIDIA_NIM_API_KEY are required to use NVIDIA's free NIM endpoint`);
  }
  if (explicitProvider === 'nvidia-nim' && explicitModel
    && ![NVIDIA_NIM_PRIMARY_MODEL, NVIDIA_NIM_FALLBACK_MODEL].includes(explicitModel)) {
    throw new Error(`NVIDIA NIM model is not in the verified free-endpoint allowlist: ${explicitModel}`);
  }
  // Ensure DSH stays cleanly isolated on E:\AI-Workspace\dsh\.dsh and telemetry is disabled.
  sanitized.DSH_HOME = dshHome;
  sanitized.DSH_PERMISSION_MODE = readOnly ? 'read-only' : 'workspace-write';
  sanitized.DSH_TELEMETRY_MODE = baseEnv.DSH_TELEMETRY_MODE || 'DISABLED';
  sanitized.FASTMCP_CHECK_FOR_UPDATES = 'off';
  sanitized.PYTHONUNBUFFERED = '1';
  sanitized.BRIDGE_SKIP_SYNC_HOOK = mergedProviderEnv.BRIDGE_SKIP_SYNC_HOOK || '1';
  // Forward only configured BYOK LLM provider keys (never bridge master, HMAC, SambaNova, or external connector tokens).
  for (const key of DSH_BYOK_KEYS) {
    if (key === 'SAMBANOVA_API_KEY') continue;
    if (key === 'NVIDIA_NIM_API_KEY' && !nvidiaNimEnabled) continue;
    if (typeof extraEnv[key] === 'string' && extraEnv[key]) {
      sanitized[key] = extraEnv[key];
    } else if (typeof baseEnv[key] === 'string' && baseEnv[key]) {
      sanitized[key] = baseEnv[key];
    }
  }
  const explicitFallbackModels = {
    openrouter: 'openrouter/free',
    cohere: 'command-a-plus-05-2026',
    zai: 'glm-4.7-flash',
    google: 'gemini-3.1-flash-lite',
    groq: 'openai/gpt-oss-120b',
    freellmapi: 'auto',
    'cloudflare-ai': '@cf/openai/gpt-oss-120b',
    'nvidia-nim': NVIDIA_NIM_PRIMARY_MODEL,
  };
  const sequence = buildDshFailoverSequence({ task, mode, env: sanitized, strength });
  const matchedExplicit = explicitProvider ? sequence.find(item => item.provider === explicitProvider) : null;
  const chosen = explicitProvider
    ? (matchedExplicit || (explicitFallbackModels[explicitProvider] ? { provider: explicitProvider, model: explicitFallbackModels[explicitProvider] } : selectDshFreeModel({ task, mode, env: sanitized, strength })))
    : selectDshFreeModel({ task, mode, env: sanitized, strength });
  if (explicitProvider) {
    sanitized.DSH_DEFAULT_PROVIDER = explicitProvider;
  } else if (chosen) {
    sanitized.DSH_DEFAULT_PROVIDER = chosen.provider;
  }
  if (explicitModel) {
    sanitized.DSH_DEFAULT_MODEL = explicitModel;
  } else if (chosen && (!explicitProvider || chosen.provider === explicitProvider)) {
    sanitized.DSH_DEFAULT_MODEL = chosen.model;
  }
  return sanitized;
}

export async function runDshHarness(task, {
  mode = 'ask',
  cwd,
  runner = runProvider,
  baseEnv = process.env,
  env: extraEnv = {},
  timeoutMs = 90_000,
  totalBudgetMs = 240_000,
  now = Date.now,
  signal,
  platform = process.platform,
  exists = existsSync,
  spawn,
  useVault = platform === 'win32' && !spawn && runner === runProvider,
  syncLive = !spawn && runner === runProvider,
} = {}) {
  if (typeof task !== 'string' || !task.trim()) {
    throw new Error('task is required');
  }
  const normalizedMode = String(mode ?? '').trim().toLowerCase();
  const allowWriteFlag = extraEnv?.BRIDGE_ALLOW_WRITE ?? baseEnv?.BRIDGE_ALLOW_WRITE;
  const readOnly = READ_ONLY_MODES.has(normalizedMode) || allowWriteFlag !== '1';
  const invocation = resolveDshInvocation(baseEnv, exists, platform);
  const vaultKeys = useVault ? readVaultSecrets(DSH_BYOK_KEYS, { env: { ...baseEnv, ...extraEnv }, platform }) : {};
  const mergedExtraEnv = { ...vaultKeys, ...extraEnv };
  const strength = mergedExtraEnv.DSH_TASK_TIER || baseEnv.DSH_TASK_TIER || 'auto';
  const childEnv = buildDshChildEnv({ baseEnv, extraEnv: mergedExtraEnv, readOnly, task, mode, strength });
  const dshArgs = buildDshArgs({ readOnly });
  const providerSpec = {
    name: 'dsh',
    command: invocation.command,
    args: () => (invocation.isCmdWrapper
      ? [...invocation.prefixArgs, formatCmdExeCommandLine(invocation.cmdTarget, dshArgs)]
      : [...invocation.prefixArgs, ...dshArgs]),
    stdinMode: 'pipe',
  };
  const effectiveSpawn = invocation.isCmdWrapper
    ? createCmdSpawnWrapper(spawn ?? nodeSpawn, invocation.command)
    : spawn;
  const syncRepo = cwd && existsSync(path.join(cwd, '.git')) ? cwd : REPO_ROOT;

  const DSH_PROVIDER_ENV_KEYS = {
    'nvidia-nim': 'NVIDIA_NIM_API_KEY',
    google: 'GEMINI_API_KEY',
    zai: 'ZAI_API_KEY',
    groq: 'GROQ_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    cohere: 'COHERE_API_KEY',
    'cloudflare-ai': 'CLOUDFLARE_AI_API_TOKEN',
    freellmapi: 'FREELLMAPI_UNIFIED_KEY',
    openai: 'OPENAI_API_KEY',
  };
  const explicitProvider = mergedExtraEnv.DSH_DEFAULT_PROVIDER || baseEnv.DSH_DEFAULT_PROVIDER || '';
  const explicitModel = mergedExtraEnv.DSH_DEFAULT_MODEL || baseEnv.DSH_DEFAULT_MODEL || '';
  const explicitOverride = Boolean(explicitProvider || explicitModel);
  const sequence = buildDshFailoverSequence({ task, mode, env: childEnv, strength });
  let candidates;
  if (explicitOverride) {
    const targetProvider = explicitProvider || childEnv.DSH_DEFAULT_PROVIDER || '';
    const targetModel = explicitModel || childEnv.DSH_DEFAULT_MODEL || '';
    const reqKey = DSH_PROVIDER_ENV_KEYS[targetProvider];
    const hasKey = Boolean(reqKey && typeof childEnv[reqKey] === 'string' && childEnv[reqKey].trim().length > 0);
    candidates = hasKey && targetProvider && targetModel
      ? [{ provider: targetProvider, model: targetModel, tier: 'explicit' }]
      : [];
  } else {
    candidates = sequence;
  }
  if (!candidates.length) {
    const error = 'No BYOK provider configured; refusing the DSH default credential path';
    return {
      status: 'failed',
      provider: 'dsh',
      error,
      error_details: buildDiagnosticErrorDetails({ provider: 'dsh', stage: 'provider-selection', mode, rootCause: error }),
    };
  }
  if (syncLive) syncDshWorkspace('session-start', syncRepo, { ...baseEnv, ...mergedExtraEnv });
  const attempts = candidates;
  const perAttemptMs = Math.max(1000, Number(timeoutMs) || 90_000);
  const overallBudgetMs = Math.max(perAttemptMs, Number(totalBudgetMs) || 240_000);
  const startedAt = now();

  try {
    let lastError = null;
    for (let i = 0; i < attempts.length; i += 1) {
      const elapsedMs = Math.max(0, now() - startedAt);
      const remainingMs = overallBudgetMs - elapsedMs;
      if (remainingMs < 500) {
        if (!lastError) lastError = new Error(`DSH failover budget exhausted after ${overallBudgetMs}ms`);
        break;
      }
      const attemptTimeoutMs = Math.max(1000, Math.min(perAttemptMs, remainingMs));
      const attemptEnv = attempts[i].provider
        ? { ...childEnv, DSH_DEFAULT_PROVIDER: attempts[i].provider, DSH_DEFAULT_MODEL: attempts[i].model }
        : childEnv;
      try {
        const output = await runner(providerSpec, task, {
          cwd,
          mode,
          readOnly,
          timeoutMs: attemptTimeoutMs,
          ...(signal ? { signal } : {}),
          platform,
          env: attemptEnv,
          ...(exists ? { exists } : {}),
          ...(effectiveSpawn ? { spawn: effectiveSpawn } : {}),
        });
        if (isHelperFailureOutput(output)) {
          throw new Error(String(output ?? '').trim() || 'dsh returned empty or helper-failure output');
        }
        return { status: 'succeeded', provider: 'dsh', output: String(output) };
      } catch (err) {
        lastError = err;
        const msg = `${err?.message || ''}\n${err?.stderr || ''}\n${err?.stdout || ''}`;
        if (attempts[i].provider === 'nvidia-nim' && isNvidiaNimQuotaOrAccountLimit(msg)) {
          // NVIDIA hosted trial limits can mean quota exhaustion or shared-endpoint throttling.
          // Stop here unless the user explicitly opted into the verified free Gemini tier.
          const approvedFallback = readOnly && childEnv.DSH_NVIDIA_NIM_FREE_FALLBACK === 'google'
            ? attempts.findIndex((candidate, index) => index > i && candidate.provider === 'google' && candidate.model === 'gemini-3-flash-preview')
            : -1;
          if (approvedFallback < 0) break;
          i = approvedFallback - 1;
          continue;
        }
        const retryable = /RATE_LIMIT|QUOTA|RESOURCE_EXHAUSTED|CONTEXT_WINDOW_EXCEEDED|rate_limit_exceeded|tokens per minute|\bTPM\b|\bSERVER\b|\bEMPTY_RESPONSE\b|\bMALFORMED_RESPONSE\b|\bSTREAM_CLOSED\b|\bTRANSPORT\b|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|empty or helper-failure output|\b401\b|\b403\b|\b413\b|\b429\b|\b503\b|\b502\b|\b500\b|\b404\b|model not found|resource has been exhausted|timeout|timed out|overloaded|unavailable/i.test(msg);
        const hasToolSideEffects = /^\s*dsh:\s*tool\s*:/im.test(msg) || /\b(?:tool_call|tool_use|function_call)\b/i.test(msg);
        const preTurnTransientOrRate = /(?:QUOTA|RATE_LIMIT|RESOURCE_EXHAUSTED|CONTEXT_WINDOW_EXCEEDED|rate_limit_exceeded|tokens per minute|\bTPM\b|\bSERVER\b|\bEMPTY_RESPONSE\b|\bMALFORMED_RESPONSE\b|\bSTREAM_CLOSED\b|\bTRANSPORT\b|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|empty or helper-failure output|\b401\b|\b403\b|\b404\b|\b413\b|\b429\b|\b500\b|\b502\b|\b503\b|"code"\s*:\s*"1305"|model not found|resource has been exhausted|overloaded|unavailable)/i.test(msg)
          && !/timeout|timed out/i.test(msg)
          && !hasToolSideEffects;
        // A timeout or post-tool error in workspace-write mode may hide an already-applied edit; never replay it.
        if ((!readOnly && !preTurnTransientOrRate) || !retryable || i + 1 >= attempts.length) break;
      }
    }
    throw lastError;
  } catch (error) {
    const secrets = [
      baseEnv.BRIDGE_SECRET,
      baseEnv.BRIDGE_MASTER_TOKEN,
      ...DSH_BYOK_KEYS.map(k => childEnv[k] || baseEnv[k]),
    ];
    const rawMsg = error?.message ?? error;
    return {
      status: 'failed',
      provider: 'dsh',
      error: sanitizeProviderError(rawMsg, secrets),
      error_details: buildDiagnosticErrorDetails({
        provider: 'dsh',
        stage: 'dsh-headless',
        mode,
        exitCode: error?.exitCode ?? null,
        rootCause: rawMsg,
        stderr: error?.stderr ?? '',
        stdout: error?.stdout ?? '',
        secrets,
      }),
    };
  } finally {
    if (syncLive) syncDshWorkspace('stop', syncRepo, { ...baseEnv, ...mergedExtraEnv });
  }
}
