import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { runChatgptCodex } from './providers/chatgpt-codex-bridge.mjs';
import { runDshHarness } from './providers/dsh-bridge.mjs';
import { runClaudeCode } from './providers/claude-bridge.mjs';
import { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS } from './lib/resilience.mjs';
import { sanitizeProviderError } from './lib/resilience.mjs';
import { routeTask, runParallelResearch, runAutonomousPipeline } from '../scripts/bridge-router-core.mjs';
import { readVaultSecrets } from '../scripts/lib/vault-secret.mjs';
import { readBoundedJsonBody } from '../src/security.mjs'; // round14 capped provider body

export { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS };
export const semaphore = new ProviderSemaphore();
export const circuitBreaker = new ProviderCircuitBreaker();

const HTTP_FALLBACKS = Object.freeze({
  freellmapi: { baseUrl: 'http://127.0.0.1:3131/v1', envKey: 'FREELLMAPI_UNIFIED_KEY', model: 'auto' },
  gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', envKey: 'GEMINI_API_KEY', model: 'gemini-3.1-flash-lite-preview' },
  ovh: { baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', envKey: '', model: 'DeepSeek-V4.1-Flash-1017' },
  llm7: { baseUrl: 'https://api.llm7.io/v1', envKey: '', model: 'default' },
  zai: { baseUrl: 'https://api.z.ai/api/paas/v4', envKey: 'ZAI_API_KEY', model: 'glm-4.7-flash' },
  groq: { baseUrl: 'https://api.groq.com/openai/v1', envKey: 'GROQ_API_KEY', model: 'openai/gpt-oss-120b' },
});
const FALLBACK_OPT_INS = Object.freeze({ ovh: 'BRIDGE_ENABLE_OVH_FALLBACK', llm7: 'BRIDGE_ENABLE_LLM7_FALLBACK' });

export function getHttpFallbackProviders(env = process.env) {
  const providers = [];
  if (String(env.FREELLMAPI_UNIFIED_KEY ?? '').trim()) providers.push('freellmapi');
  if (String(env.GEMINI_API_KEY ?? '').trim()) providers.push('gemini');
  for (const name of ['ovh', 'llm7']) {
    if (env[FALLBACK_OPT_INS[name]] === '1') providers.push(name);
  }
  if (String(env.ZAI_API_KEY ?? '').trim()) providers.push('zai');
  if (String(env.GROQ_API_KEY ?? '').trim()) providers.push('groq');
  return providers;
}

export async function runHttpFallback(task, { provider, env = process.env, fetch: fetchImpl = fetch, signal, timeoutMs = 60_000, model, baseUrl } = {}) {
  const config = HTTP_FALLBACKS[provider];
  if (!config) throw new Error('Unsupported HTTP fallback provider');
  const apiKey = config.envKey ? String(env[config.envKey] ?? '').trim() : '';
  if (config.envKey && !apiKey) throw new Error(`${config.envKey} is not configured`);
  if (!config.envKey && env[FALLBACK_OPT_INS[provider]] !== '1') throw new Error(`${FALLBACK_OPT_INS[provider]}=1 is required`);
  const endpoint = `${String(baseUrl ?? config.baseUrl).replace(/\/+$/, '')}/chat/completions`;
  const response = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
    body: JSON.stringify({ model: model ?? config.model, messages: [{ role: 'user', content: task }], stream: false }),
    signal: signal ?? AbortSignal.timeout(timeoutMs),
    redirect: 'manual',
  });
  if (!response.ok) throw new Error(`${provider} HTTP ${response.status}`);
  const data = await readBoundedJsonBody(response, 1024 * 1024); // round14 was unbounded response.json()
  const output = data?.choices?.[0]?.message?.content;
  if (typeof output !== 'string' || !output.trim()) throw new Error(`${provider} returned no text`);
  return { status: 'succeeded', provider, output };
}

const ANTIGRAVITY_TEXT_ONLY_WORKSPACE = 'E:\\AI-Workspace\\tools\\idle-sync\\workspace\\antigravity-v2';
const ANTIGRAVITY_TEXT_ONLY_AGENT = 'bridge-idle-text-v2';
const ANTIGRAVITY_TEXT_ONLY_AGENT_SHA256 = '4BC5B3CD0CA42E8B94F04C0B54F079CCAFCC8CF43BAE702937D90C88A716D7E4';

function resolveVerifiedAntigravitySandbox(options = {}) {
  const baseEnv = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' && typeof options.spawnInLowIlSandbox !== 'function') {
    return { ok: false };
  }
  const localAppData = baseEnv.LOCALAPPDATA ?? process.env.LOCALAPPDATA ?? '';
  const agyExe = options.agyPath ?? (localAppData ? join(localAppData, 'agy', 'bin', 'agy.exe') : '');
  if (!agyExe || !existsSync(agyExe)) {
    return { ok: false };
  }
  const workspace = options.antigravityWorkspace ?? ANTIGRAVITY_TEXT_ONLY_WORKSPACE;
  const agentName = options.agent ?? ANTIGRAVITY_TEXT_ONLY_AGENT;
  const agentMdPath = join(workspace, '.agents', 'agents', agentName, 'agent.md');
  if (!existsSync(agentMdPath)) {
    return { ok: false };
  }
  try {
    const actualHash = createHash('sha256').update(readFileSync(agentMdPath)).digest('hex').toUpperCase();
    const expectedHash = String(options.expectedAgentHash ?? ANTIGRAVITY_TEXT_ONLY_AGENT_SHA256).toUpperCase();
    if (!expectedHash || actualHash !== expectedHash) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
  return { ok: true, agyExe, workspace, agentName };
}

export function isWatchHealthEvent(event) {
  const key = String(event?.idempotency_key ?? event?.prefix ?? event?.name ?? event?.type ?? '').trim().toLowerCase();
  return key.startsWith('watch');
}

export function classifyEventPriority(event) {
  if (isWatchHealthEvent(event)) return 'low';
  const source = String(event?.source ?? '').trim().toLowerCase();
  if (['telegram', 'slack', 'interactive', 'user', 'cli'].includes(source) || event?.user_initiated === true) {
    return 'high';
  }
  return 'normal';
}

export function formatProviderFailureCode(error) {
  const msg = String(error?.message ?? error ?? '').trim();
  const http = /\bHTTP\s+(\d{3})\b/i.exec(msg);
  if (http) return `HTTP_${http[1]}`;
  if (/timeout|timed out|abort/i.test(msg)) return 'TIMEOUT';
  if (/quota|insufficient[_ -]?quota/i.test(msg)) return 'QUOTA_EXCEEDED';
  if (/rate[_ ]?limit|\b429\b/i.test(msg)) return 'RATE_LIMIT';
  if (/enoent|spawn|unavailable|econnrefused/i.test(msg)) return 'LOCAL_UNAVAILABLE';
  if (/circuit open/i.test(msg)) return 'CIRCUIT_OPEN';
  return 'PROVIDER_ERROR';
}

export function createEventDeduplicator({ ttlMs = 300_000, maxEntries = 2000, now = Date.now } = {}) {
  const seen = new Map();
  const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

  const prune = (ts) => {
    for (const [k, exp] of seen.entries()) {
      if (exp <= ts) seen.delete(k);
    }
    while (seen.size > maxEntries) {
      const oldestKey = seen.keys().next().value;
      if (oldestKey === undefined) break;
      seen.delete(oldestKey);
    }
  };

  const eventKey = (event) => {
    const resource = String(event?.resource ?? event?.entity ?? '').trim();
    const revision = event?.revision ?? event?.version ?? event?.updated_at ?? null;
    if (resource && revision !== null && revision !== undefined && String(revision).trim() !== '') {
      return `rev:${resource}:${String(revision).trim()}`;
    }
    const idKey = String(event?.idempotency_key ?? event?.id ?? '').trim();
    return idKey ? `id:${idKey}` : '';
  };

  const evaluate = (event) => {
    if (!event || typeof event !== 'object') {
      return { accept: false, reason: 'invalid_event', priority: 'low', key: '' };
    }
    const ts = now();
    prune(ts);
    const key = eventKey(event);
    const priority = classifyEventPriority(event);
    if (!key) {
      return { accept: false, reason: 'invalid_event', priority, key: '' };
    }
    const isAgentLoop = String(event.origin ?? event.source ?? '').trim().toLowerCase() === 'agent-update'
      || event.self_generated === true;
    const prevExp = seen.get(key);
    if (prevExp && prevExp > ts) {
      return { accept: false, reason: isAgentLoop ? 'update_loop' : 'duplicate_revision', priority, key };
    }
    seen.set(key, ts + ttlMs);
    return { accept: true, reason: 'accepted', priority, key };
  };

  const batch = (events = []) => {
    const accepted = [];
    const dropped = [];
    for (const event of Array.isArray(events) ? events : []) {
      const decision = evaluate(event);
      if (decision.accept) accepted.push({ event, decision });
      else dropped.push({ event, decision });
    }
    accepted.sort((a, b) => PRIORITY_RANK[a.decision.priority] - PRIORITY_RANK[b.decision.priority]);
    return { accepted, dropped };
  };

  return { evaluate, batch, size: () => seen.size };
}

    const aliases = { agy: 'antigravity', chatgpt: 'codex', 'gemini-api': 'gemini', 'antigravity-cloud': 'antigravity', 'deepseek-harness': 'dsh', claude: 'claude-code' };
const READ_ONLY_MODES = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research', 'autonomous-pipeline']);
export async function routeLocalTask(task, { provider = 'auto', mode = 'ask', runner, executeProvider, overallTimeoutMs = 240_000, _deadlineAt, ...options } = {}) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task is required');
  if (task.length > 20_000) task = `${task.slice(0, 19_985)}\n[truncated]`;
  const deadlineAt = _deadlineAt ?? (Date.now() + Math.max(1, Number(overallTimeoutMs) || 240_000));
  // Latched when a budget timer fires: the timer and Date.now() are not
  // perfectly synchronised, so the timer can fire while the wall clock is
  // still a millisecond short of deadlineAt. Without the latch the caller
  // loop would invoke the next candidate with that sliver of remaining
  // time after an overall timeout (Instinct Node 22 repro: 4/30 runs,
  // timeouts.length 2 !== 1).
  let budgetExhausted = false;
  const remainingTimeoutMs = () => (budgetExhausted ? 0 : Math.max(0, deadlineAt - Date.now()));
  const runWithinBudget = async (operation, label) => {
    const remaining = remainingTimeoutMs();
    if (remaining <= 0) throw new Error(`Local routing overall timeout exceeded during ${label}`);
    let timer;
    try {
      return await Promise.race([
        // Pass the checked snapshot: recomputing remaining time when the
        // operation is invoked can yield 0 under load (deadline crossed
        // between the check and the microtask), handing the provider a
        // timeoutMs of 0 despite the budget check having passed.
        Promise.resolve().then(() => operation(remaining)),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            budgetExhausted = true;
            reject(new Error(`Local routing overall timeout exceeded during ${label}`));
          }, remaining);
        }),
      ]);
    } finally { clearTimeout(timer); }
  };
  const isReadOnly = READ_ONLY_MODES.has(String(mode ?? '').trim().toLowerCase());
  if (!provider || provider === 'auto' || provider === 'default') {
    const failures = [];
    const autoEnv = options.env ?? process.env;
    const VALID_AUTO_PROVIDERS = new Set([
      'chatgpt', 'codex', 'goose', 'dsh', 'deepseek-harness', 'claude-code', 'claude',
      'freellmapi', 'muse', 'gemini', 'gemini-api', 'agy', 'antigravity', 'antigravity-cloud',
      'local-llm', 'ollama', 'workers-ai',
    ]);
    const configuredAutoProviders = String(autoEnv.BRIDGE_AUTO_PROVIDERS ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(name => VALID_AUTO_PROVIDERS.has(name));
    const useTelegramCascade = mode !== 'builder-reviewer' && (options.source === 'telegram' || !isReadOnly);
    const disableCodex = autoEnv.BRIDGE_AUTO_DISABLE_CODEX === '1';
    const defaultAutoCandidates = useTelegramCascade
      ? ['claude-code', 'dsh', 'goose', 'freellmapi']
      : (disableCodex ? ['dsh', 'goose', 'freellmapi'] : ['chatgpt', 'goose', 'dsh']);
    const autoCandidates = (configuredAutoProviders.length > 0 ? configuredAutoProviders : defaultAutoCandidates)
      .filter(name => !(disableCodex && (name === 'chatgpt' || name === 'codex')));
    const fallbacks = mode !== 'builder-reviewer'
      ? getHttpFallbackProviders(options.env ?? process.env).filter(name => !autoCandidates.includes(name))
      : [];
    const totalAutoCandidates = autoCandidates.length + fallbacks.length;
    const rawPerCandidateMs = Number(options.perCandidateTimeoutMs);
    const hasExplicitPerCandidateCap = Number.isFinite(rawPerCandidateMs) && rawPerCandidateMs > 0;
    const numericOverallTimeoutMs = Math.max(1, Number(overallTimeoutMs) || 240_000);
    const enablePerCandidateCap = totalAutoCandidates > 1
      && (numericOverallTimeoutMs >= 90_000 || hasExplicitPerCandidateCap);
    const configuredPerCandidateCapMs = hasExplicitPerCandidateCap
      ? Math.max(50, rawPerCandidateMs)
      : 45_000;
    const runCandidateWithinCap = async (operation, label) => {
      if (!enablePerCandidateCap) {
        return runWithinBudget(operation, label);
      }
      return runWithinBudget(async (remainingMs) => {
        const perCandidateCapMs = Math.min(remainingMs, configuredPerCandidateCapMs);
        if (perCandidateCapMs >= remainingMs) {
          return operation(remainingMs);
        }
        let localTimer;
        try {
          return await Promise.race([
            Promise.resolve().then(() => operation(perCandidateCapMs)),
            new Promise((_, reject) => {
              localTimer = setTimeout(() => {
                reject(new Error(`Local routing per-candidate timeout exceeded (${perCandidateCapMs}ms) during ${label}`));
              }, perCandidateCapMs);
            }),
          ]);
        } finally {
          clearTimeout(localTimer);
        }
      }, label);
    };
    for (const candidate of autoCandidates) {
      try {
        const result = executeProvider
          ? await runCandidateWithinCap(capMs => executeProvider(candidate, task, { mode, ...options, timeoutMs: capMs }), candidate)
          : await runCandidateWithinCap(capMs => routeLocalTask(task, {
            provider: candidate,
            mode,
            runner,
            ...options,
            timeoutMs: capMs,
            overallTimeoutMs: capMs,
            _deadlineAt: Math.min(deadlineAt, Date.now() + capMs),
          }), candidate);
        if (result.status === 'succeeded') return result;
        if (result.status === 'blocked' && mode !== 'builder-reviewer') return result;
        if (result.status === 'blocked' && (candidate === 'chatgpt' || candidate === 'codex')) return result;
        failures.push(`${candidate}: ${String(result.error ?? result.reason ?? 'failed').slice(0, 300)}`);
      } catch (error) {
        failures.push(`${candidate}: ${String(error?.message ?? error ?? 'failed').slice(0, 300)}`);
      }
    }
    if (mode !== 'builder-reviewer') {
      for (const fallback of fallbacks) {
        try {
          const result = options.executeHttpFallback
            ? await runCandidateWithinCap(capMs => options.executeHttpFallback(fallback, task, { ...options, timeoutMs: capMs }), fallback)
            : await runCandidateWithinCap(capMs => runHttpFallback(task, { provider: fallback, env: options.env ?? process.env, fetch: options.fetch, signal: options.signal, timeoutMs: capMs }), fallback);
          if (result?.status === 'succeeded') return result;
          failures.push(`${fallback}: ${String(result?.error ?? result?.reason ?? 'failed').slice(0, 300)}`);
        } catch (error) {
          failures.push(`${fallback}: ${String(sanitizeProviderError(error?.message ?? error, [
            options.env?.BRIDGE_SECRET, options.env?.BRIDGE_MASTER_TOKEN, options.env?.FREELLMAPI_UNIFIED_KEY, options.env?.GEMINI_API_KEY, options.env?.ZAI_API_KEY, options.env?.GROQ_API_KEY,
            process.env.BRIDGE_SECRET, process.env.BRIDGE_MASTER_TOKEN, process.env.FREELLMAPI_UNIFIED_KEY, process.env.GEMINI_API_KEY, process.env.ZAI_API_KEY, process.env.GROQ_API_KEY,
          ])).slice(0, 300)}`);
        }
      }
    }
    const exhaustionErr = new Error(`No local or HTTP provider completed the task. ${failures.join(' | ')}`);
    exhaustionErr.cloudFailoverEligible = mode !== 'builder-reviewer' && failures.length > 0;
    exhaustionErr.localExhausted = true;
    exhaustionErr.quotaExhausted = failures.some(f => /quota|rate[_ ]?limit|429|resource[_ ]?exhausted|insufficient[_ -]?quota/i.test(f));
    exhaustionErr.failedProviders = failures.map(f => f.split(':')[0].trim());
    throw exhaustionErr;
  }
  const canonical = aliases[provider] ?? provider;
  if (mode === 'builder-reviewer' && canonical !== 'chatgpt' && canonical !== 'codex') {
    return { status: 'blocked', provider: canonical, reason: 'This provider has no isolated builder and reviewer execution contract' };
  }
  return semaphore.withPermit(canonical, () => circuitBreaker.run(canonical, async () => {
    if (canonical === 'muse') {
      if (typeof options.executeMuse === 'function') {
        const res = await runWithinBudget(remainingMs => options.executeMuse(task, { mode, readOnly: isReadOnly, ...options, timeoutMs: remainingMs }), 'muse');
        if (res?.status === 'succeeded') return { ...res, provider: res.provider ?? 'muse' };
        const err = new Error(res?.error ?? 'muse execution failed');
        err.cloudFailoverEligible = mode !== 'builder-reviewer';
        throw err;
      }
      if (runner || options.runProvider) {
        const { targetAgent: _ignoredTargetAgent, ...forwardOptions } = options;
        const res = await routeTask(task, {
          ...forwardOptions,
          targetAgent: 'muse',
          mode,
          readOnly: isReadOnly,
          ...(runner ? { runProvider: runner } : {}),
          env: { ...(options.env ?? {}) },
        });
        return { status: 'succeeded', provider: res.provider ?? 'muse', output: res.output };
      }
      const baseEnv = options.env ?? process.env;
      const platform = options.platform ?? process.platform;
      const useVault = options.useVault ?? (platform === 'win32');
      const vaultKeys = useVault && !String(baseEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim()
        ? readVaultSecrets(['FREELLMAPI_UNIFIED_KEY'], { env: baseEnv, platform })
        : {};
      const museEnv = { ...baseEnv, ...vaultKeys };
      const museFailures = [];
      if (String(museEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim()) {
        try {
          const res = options.executeHttpFallback
            ? await runWithinBudget(remainingMs => options.executeHttpFallback('freellmapi', task, { ...options, env: museEnv, timeoutMs: remainingMs }), 'freellmapi')
            : await runWithinBudget(remainingMs => runHttpFallback(task, { provider: 'freellmapi', env: museEnv, fetch: options.fetch, signal: options.signal, timeoutMs: remainingMs }), 'freellmapi');
          if (res?.status === 'succeeded') return { ...res, provider: 'muse' };
          museFailures.push(`freellmapi: ${res?.error ?? 'failed'}`);
        } catch (err) {
          museFailures.push(`freellmapi: ${err?.message ?? err}`);
        }
      }
      for (const localRunner of ['dsh', 'claude-code']) {
        try {
          const res = await runWithinBudget(remainingMs => localRunner === 'dsh'
            ? runDshHarness(task, { mode, ...options, timeoutMs: remainingMs, env: museEnv })
            : runClaudeCode(task, { mode, ...options, timeoutMs: remainingMs, env: museEnv }), localRunner);
          if (res?.status === 'succeeded') return { ...res, provider: 'muse' };
          museFailures.push(`${localRunner}: ${res?.error ?? 'failed'}`);
        } catch (err) {
          museFailures.push(`${localRunner}: ${err?.message ?? err}`);
        }
      }
      for (const fallback of getHttpFallbackProviders(museEnv).filter(name => name !== 'freellmapi')) {
        try {
          const res = options.executeHttpFallback
            ? await runWithinBudget(remainingMs => options.executeHttpFallback(fallback, task, { ...options, env: museEnv, timeoutMs: remainingMs }), fallback)
            : await runWithinBudget(remainingMs => runHttpFallback(task, { provider: fallback, env: museEnv, fetch: options.fetch, signal: options.signal, timeoutMs: remainingMs }), fallback);
          if (res?.status === 'succeeded') return { ...res, provider: 'muse' };
          museFailures.push(`${fallback}: ${res?.error ?? 'failed'}`);
        } catch (err) {
          museFailures.push(`${fallback}: ${err?.message ?? err}`);
        }
      }
      const museErr = new Error(`Muse local execution exhausted. ${museFailures.join(' | ') || 'No configured $0 Muse provider'}`);
      museErr.cloudFailoverEligible = mode !== 'builder-reviewer';
      museErr.localExhausted = true;
      museErr.failedProviders = ['muse'];
      throw museErr;
    }
    if (canonical === 'freellmapi') {
      const baseEnv = options.env ?? process.env;
      const platform = options.platform ?? process.platform;
      const useVault = options.useVault ?? (platform === 'win32');
      const vaultKeys = useVault && !String(baseEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim()
        ? readVaultSecrets(['FREELLMAPI_UNIFIED_KEY'], { env: baseEnv, platform })
        : {};
      const flEnv = { ...baseEnv, ...vaultKeys };
      const res = options.executeHttpFallback
        ? await runWithinBudget(remainingMs => options.executeHttpFallback('freellmapi', task, { ...options, env: flEnv, timeoutMs: remainingMs }), 'freellmapi')
        : await runWithinBudget(remainingMs => runHttpFallback(task, { provider: 'freellmapi', env: flEnv, fetch: options.fetch, signal: options.signal, timeoutMs: remainingMs }), 'freellmapi');
      if (res?.status === 'succeeded') return { ...res, provider: 'freellmapi' };
      const err = new Error(res?.error ?? 'freellmapi execution failed');
      err.cloudFailoverEligible = mode !== 'builder-reviewer';
      throw err;
    }
    if (canonical === 'chatgpt' || canonical === 'codex') {
      const result = await runChatgptCodex(task, { mode, runner, ...options });
      if (result.status === 'failed') {
        const error = new Error(result.error);
        error.exitCode = result.error_details?.exit_code;
        error.stderr = result.error_details?.stderr_tail ?? '';
        error.stdout = result.error_details?.stdout_tail ?? '';
        const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|CreateProcessWithLogonW|provisioning service|local execution helper/i.test(result.error || '');
        if (typeof error.exitCode === 'number' && error.exitCode !== 0 && !providerFault) {
          error.isTaskFailure = true;
        }
        error.cloudFailoverEligible = mode !== 'builder-reviewer' && !error.isTaskFailure;
        throw error;
      }
      return result;
    }
    if (canonical === 'dsh' || canonical === 'claude-code') {
      const result = canonical === 'claude-code'
        ? await runClaudeCode(task, { mode, runner, ...options })
        : await runDshHarness(task, { mode, runner, ...options });
      if (result.status === 'failed') {
        const error = new Error(result.error);
        error.exitCode = result.error_details?.exit_code;
        error.stderr = result.error_details?.stderr_tail ?? '';
        error.stdout = result.error_details?.stdout_tail ?? '';
        const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|MISSING_CREDENTIAL|local execution helper/i.test(result.error || '');
        if (typeof error.exitCode === 'number' && error.exitCode !== 0 && !providerFault) {
          error.isTaskFailure = true;
        }
        error.cloudFailoverEligible = mode !== 'builder-reviewer' && !error.isTaskFailure;
        throw error;
      }
      return result;
    }
    let antigravitySandbox = null;
    const allowWriteEnv = options.env?.BRIDGE_ALLOW_WRITE ?? process.env.BRIDGE_ALLOW_WRITE;
    if (isReadOnly && (canonical === 'antigravity' || canonical === 'agy') && allowWriteEnv !== '1') {
      antigravitySandbox = resolveVerifiedAntigravitySandbox(options);
      if (!antigravitySandbox.ok) {
        return { status: 'blocked', provider: canonical, reason: 'Antigravity CLI has no enforced read-only sandbox for read-only modes' };
      }
    }
    let extraProviderEnv = {};
    if (canonical === 'goose') {
      const baseEnv = options.env ?? process.env;
      const platform = options.platform ?? process.platform;
      const useVault = options.useVault ?? (platform === 'win32');
      const vaultKeys = useVault && !String(baseEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim()
        ? readVaultSecrets(['FREELLMAPI_UNIFIED_KEY'], { env: baseEnv, platform })
        : {};
      if (String(vaultKeys.FREELLMAPI_UNIFIED_KEY ?? '').trim()) {
        extraProviderEnv.FREELLMAPI_UNIFIED_KEY = String(vaultKeys.FREELLMAPI_UNIFIED_KEY).trim();
      }
      const freeLlmKey = String(baseEnv.FREELLMAPI_UNIFIED_KEY ?? extraProviderEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim();
      if (freeLlmKey && !String(baseEnv.GOOSE_MODEL ?? '').trim() && !String(extraProviderEnv.GOOSE_MODEL ?? '').trim()) {
        extraProviderEnv.GOOSE_MODEL = 'auto';
      }
    }
    const readOnlyEnv = isReadOnly
      ? { GOOSE_MODE: 'chat', GOOSE_ENABLE_CODE_EXECUTION: 'false', GEMINI_CLI_TRUST_WORKSPACE: 'false' }
      : {};
    if (mode === 'parallel-research' && !options.runProvider && !runner) {
      const pr = await runParallelResearch(task, { readOnly: isReadOnly, ...options, env: { ...extraProviderEnv, ...(options.env ?? {}), ...readOnlyEnv } });
      return { status: 'succeeded', provider: canonical, output: JSON.stringify(pr) };
    }
    if (mode === 'autonomous-pipeline' && !options.runProvider && !runner) {
      const ap = await runAutonomousPipeline(task, { readOnly: isReadOnly, ...options, env: { ...extraProviderEnv, ...(options.env ?? {}), ...readOnlyEnv } });
      return {
        status: ap.ok ? 'succeeded' : 'blocked',
        provider: canonical,
        output: JSON.stringify(ap),
        ...(ap.ok ? {} : { reason: ap.error ?? `autonomous-pipeline verification ${ap.verdict ?? 'UNVERIFIED'}` }),
      };
    }
    try {
      const { targetAgent: _ignoredTargetAgent, ...forwardOptions } = options;
      const agyProviderOverrides = antigravitySandbox?.ok
        ? {
          cwd: antigravitySandbox.workspace,
          providerOptions: {
            ...(options.providerOptions ?? {}),
            commandPath: antigravitySandbox.agyExe,
            cwd: antigravitySandbox.workspace,
            agent: antigravitySandbox.agentName,
            // agy.exe 1.6.1 advertises built-in tools in init.tools even for bridge-idle-text-v2;
            // zero-tool execution is still enforced via stream-json tool_call/step_type=tool aborts + Low-IL.
            requireZeroTools: false,
            ...(options.spawnInLowIlSandbox ? { spawnInLowIlSandbox: options.spawnInLowIlSandbox } : {}),
            ...(options.platform ? { platform: options.platform } : {}),
          },
        }
        : {};
      const result = await routeTask(task, {
        ...forwardOptions,
        ...agyProviderOverrides,
        targetAgent: canonical === 'antigravity' ? 'agy' : canonical,
        mode,
        readOnly: isReadOnly,
        ...(runner && !antigravitySandbox?.ok ? { runProvider: runner } : {}),
        env: { ...extraProviderEnv, ...(options.env ?? {}), ...readOnlyEnv },
      });
      const attributedProvider = canonical === 'antigravity' && result.provider === 'agy'
        ? 'antigravity'
        : result.provider;
      return { status: 'succeeded', provider: attributedProvider, output: result.output };
    } catch (err) {
      const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|CreateProcessWithLogonW|provisioning service|local execution helper|unavailable|cooldown/i.test(err?.message || '');
      if (typeof err?.exitCode === 'number' && err.exitCode !== 0 && !providerFault) {
        err.isTaskFailure = true;
      }
      err.cloudFailoverEligible = mode !== 'builder-reviewer' && !err.isTaskFailure;
      throw err;
    }
  }));
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (flag, fallback) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback;
  const task = get('--task', '');
  const provider = get('--provider', get('--target-agent', 'chatgpt'));
  const mode = get('--mode', 'ask');
  const result = await routeLocalTask(task, { provider, mode });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'succeeded') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(`${sanitizeProviderError(error.message, [process.env.BRIDGE_SECRET, process.env.GEMINI_API_KEY])}\n`); process.exitCode = 1; });
}
