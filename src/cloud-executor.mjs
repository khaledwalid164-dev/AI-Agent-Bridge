import { dispatchGitHubCloudRunner, executeAntigravityCloud } from './antigravity-adapter.mjs';
import { buildCacheStablePrompt, classifyTaskRoute, executeLlmMeshCascade, fetchOpenAlexContext, MESH_PROVIDER_CONFIGS } from './llm-mesh.mjs';
import { redactSensitiveText } from './security.mjs';

const MAX_ERROR_CHARS = 2048;
export const TELEGRAM_OFFLINE_DEADLINE_MS = 10 * 60 * 1000;
export function cloudRetryDelayMs(attempts, key = '') {
  const exponent = Math.min(3, Math.max(0, Number(attempts) - 1));
  const jitter = [...String(key)].reduce((hash, ch) => (hash * 33 + ch.charCodeAt(0)) >>> 0, 5381) % 5000;
  return Math.min(120_000, 30_000 * (2 ** exponent)) + jitter;
}
export function isTransientFreeProviderError(error) {
  const message = String(error?.message ?? error ?? '');
  return /\b(?:429|502|503|504)\b|rate.?limit|temporar(?:y|ily)|timeout|timed out|quota exhausted|free.?tier.*(?:limit|quota)/i.test(message)
    && !/invalid[_ ]?(?:api[_ ]?key|token|credentials)|unauthorized|forbidden|billing required/i.test(message);
}
export const MUSE_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const PRIVILEGED_MODES = new Set(['builder-reviewer', 'autonomous-pipeline']);

export const CLOUD_ONLY_TARGET_AGENTS = Object.freeze([
  'workers-ai',
  'gemini',
  'gemini-api',
  'antigravity-cloud',
  'github-runner',
  'antigravity-runner',
  'chemeng-cloud',
  'muse',
  'multimodal',
  'zai',
  'cohere',
  'nvidia-nim',
  'sambanova',
  'groq',
  'ovhcloud',
  'llm7',
  'siliconflow',
  'modelscope',
  'mistral',
  'huggingface',
  'ollama',
  'routeway',
  'bazaarlink',
  'orcarouter',
  'unorouter',
  'agnes',
  'longcat',
  'cheapllm',
  'kilo',
  'llm-mesh',
]);

export const VALID_TARGET_AGENTS = Object.freeze([...new Set([
  'auto', 'codex', 'dsh', 'claude', 'claude-code', 'goose', 'chatgpt',
  ...CLOUD_ONLY_TARGET_AGENTS
])]);

export const HELPER_FAILURE_RE = /The local execution helper exited with status|local execution helper exited|exited with status \d+ before Node started|No command stderr was captured|CreateProcessWithLogonW failed|setup refresh had errors|app runtime provisioning service is unavailable|provisioning service is unavailable|failed to initialize runtime/i;

export const PROSE_RUNTIME_FAILURE_RE = /\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|\bCould not find ['"`][^'"`\n]+['"`]|^Traceback \(most recent call last\):|\bError:\s*(?:spawn\s+\S+\s+)?ENOENT\b|\bENOENT:\s*no such file or directory\b|\bSyntaxError:\s*Unexpected token|\bcommand not found\b|is not recognized as an internal or external command|\b(?:process )?exited with (?:code|status)\s+[1-9]\d*|\b[A-Za-z]*Error\s*\[ERR_[A-Z_]+\]|\bnode:internal\/[a-z_]+\/[a-z_]+:\d+/im;
// Hypothetical/simulated execution framing (OMEGA-11 errtrigger escape,
// OMEGA-12 shape-5): describing what output *would* be instead of running.
export const HYPOTHETICAL_EXECUTION_RE = /\bwhen (?:you )?(?:running|run)\b[^.\n]{0,160}\boutput (?:is|would be) as follows\b|\breturns the following exact output\b|\bthe output (?:would be|is as follows)\b[^.\n]{0,80}\b(?:error|does not exist|not found)\b|\bline numbers?\b[^.\n]{0,60}\bmay vary\b[^.\n]{0,60}\bversion\b/i;
export const EXPLICIT_ERROR_INDICATOR_RE = /^\s*(?:CRITICAL_FAILURE|ERROR_CODE)\s*:\s*\S/im;
export const ERROR_TRIGGER_RE = /^\s*(?:\[\s*)?(?:err(?:or)?[ _-]?trigger|trigger[ _-]?error|false[ _-]?(?:success|error)[ _-]?trigger)(?:\s*\])?(?:\s*[:=-]|\s+|$)/im;

function errorTriggerInProse(text) {
  const prose = String(text ?? '').replace(/```[^\n]*\r?\n[\s\S]*?\r?\n```/g, '').trim();
  if (!prose) return false;
  if (prose.length > 600) return false;
  return ERROR_TRIGGER_RE.test(prose);
}
const PI_AI_ERROR_MARKER_RE = /(?:\bPI_AI_ERROR\s*[:=]\s*\S|(?:^|\r?\n)\s*PI_AI_ERROR\s*(?:\r?\n|$)|\b(?:error|fatal)\s*:\s*PI_AI_ERROR\b|"(?:error|code|status|reason|message|fatal)"\s*:\s*"[^"]*\bPI_AI_ERROR\b|\bPI_AI_ERROR\s+(?:error|failed|failure|fatal)\b)/i;
const SENTINEL_FAILURE_RE = /(?:^|\r?\n)\s*(?:(?:[❌✖✗]\s*)?(?:Error|FAIL(?:ED)?|Result|Status)\s*[:=]\s*)?missing test file\b|\bmissing test file\s*[:=]|\bMISSING_TEST_FILE\b|\bno test files? found\b|(?:^|\r?\n)\s*(?:[❌✖✗]\s*)?(?:(?:Error|FAIL(?:ED)?)\s*:\s*)?Test suite failed\b|\bTest suite failed(?:\s+to\s+run|\s*[:!]|(?=\s*(?:\r?\n|$)))/i;
export const SIMULATED_EXECUTION_RE = /\b(?:simulated|simulating)\s+(?:command\s+)?(?:execution|output|run)\b|\b(?:here is|this is)\s+(?:a\s+)?simulated\s+(?:execution|output|command run)\b|\bsimulated\s+(?:command\s+)?output\s*:|\b(?:cannot|unable to)\s+(?:actually\s+)?(?:run|execute)\s+(?:commands?|shell|terminal|scripts?)[^.\n]*,?\s+(?:so|here|i am simulating)\b/i;
export const MODEL_REFUSAL_RE = /^\s*(?:i(?:'m| am)\s+(?:sorry,?\s+)?(?:i\s+)?(?:can't|cannot|could not|couldn't|am unable to)|i\s+apologize,?\s+(?:but\s+)?(?:i\s+)?(?:can't|cannot|could not|couldn't|am unable to))\s+(?:complete|fulfill|perform|execute|run|access|assist)/i;
export const AI_INABILITY_RE = /(?:^\s*as an ai(?: (?:language )?model)?(?:,?\s+(?:i\s+)?(?:cannot|can't|am unable to|do not have the ability to))\s+(?:execute|run|perform|access)\s+(?:commands?|scripts?|code|tools?|terminal|system)|\bi\s+(?:do not|don't)\s+have (?:the (?:ability|capability) to|access to)\s+(?:execute|run|perform)\s+(?:commands?|scripts?|code|terminal|shell))\b/i;

function explicitErrorIndicatorInProse(text) {
  const prose = String(text ?? '').replace(/```[^\n]*\r?\n[\s\S]*?\r?\n```/g, '');
  return EXPLICIT_ERROR_INDICATOR_RE.test(prose);
}

export const TERMINAL_FAILURE_RE = /(?:invalid[_ ]?(?:api[_ ]?key|client|grant|token|credentials)|unauthorized|authentication[_ ]?(?:failed|required)|not authenticated|unsupported (?:target_agent|provider)|unknown (?:target_agent|provider)|CreateProcessWithLogonW failed|app runtime provisioning service is unavailable|provisioning service is unavailable|\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|\bENOENT:\s*no such file or directory\b|(?:\bPI_AI_ERROR\s*[:=]\s*\S|(?:^|\r?\n)\s*PI_AI_ERROR\s*(?:\r?\n|$)|\b(?:error|fatal)\s*:\s*PI_AI_ERROR\b|"(?:error|code|status|reason|message|fatal)"\s*:\s*"[^"]*\bPI_AI_ERROR\b|\bPI_AI_ERROR\s+(?:error|failed|failure|fatal)\b)|no credits remaining|insufficient[_ -]?quota|\bquota exhausted\b|\bbilling (?:required|account|limit|issue|disabled)\b|no BYOK provider configured|(?:^|\r?\n)\s*(?:(?:[❌✖✗]\s*)?(?:Error|FAIL(?:ED)?|Result|Status)\s*[:=]\s*)?missing test file\b|\bmissing test file\s*[:=]|\bMISSING_TEST_FILE\b|\bno test files? found\b|(?:^|\r?\n)\s*(?:[❌✖✗]\s*)?(?:(?:Error|FAIL(?:ED)?)\s*:\s*)?Test suite failed\b|\bTest suite failed(?:\s+to\s+run|\s*[:!]|(?=\s*(?:\r?\n|$))))/i;

function isFalseLikeFlag(val) {
  return val === false || (typeof val === 'string' && val.trim().toLowerCase() === 'false');
}

export function detectFalseSuccessOutput(output, { mode = null } = {}) {
  // Cloud fallbacks wrap provider output for provenance. Classification must see
  // the provider payload too; a prefix must never turn a rejected review into success.
  const text = String(output ?? '').replace(/^(?:\s*\[Cloud fallback:[^\]]*\]\s*)+/i, '');
  const visible = text.replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0\s]/g, '');
  if (!visible) return { invalid: true, reason: 'empty_output' };
  if (HELPER_FAILURE_RE.test(text)) return { invalid: true, reason: 'helper_failure' };
  if (PROSE_RUNTIME_FAILURE_RE.test(text)) return { invalid: true, reason: 'runtime_error_in_output' };
  if (explicitErrorIndicatorInProse(text)) return { invalid: true, reason: 'explicit_error_indicator' };
  if (errorTriggerInProse(text)) return { invalid: true, reason: 'explicit_error_indicator' };
  const prose = text.replace(/```[^\n]*\r?\n[\s\S]*?\r?\n```/g, '').trim();
  if (SENTINEL_FAILURE_RE.test(prose)) return { invalid: true, reason: 'runtime_error_in_output' };
  if (PI_AI_ERROR_MARKER_RE.test(prose) && !/"error"\s*:/i.test(prose)) {
    return { invalid: true, reason: 'explicit_error_indicator' };
  }
  if (MODEL_REFUSAL_RE.test(prose) || AI_INABILITY_RE.test(prose)) {
    return { invalid: true, reason: 'model_refusal' };
  }
  if (SIMULATED_EXECUTION_RE.test(prose)) {
    return { invalid: true, reason: 'simulated_execution' };
  }
  if (HYPOTHETICAL_EXECUTION_RE.test(text)) {
    return { invalid: true, reason: 'simulated_execution' };
  }
  // Embedded error envelope anywhere (unfenced prose JSON included):
  // shape must not matter, same as success:false above.
  if (/"error"\s*:\s*"(?!\s*")[^"]+"/i.test(text) || /"error"\s*:\s*\{[^}]*"(?:message|code)"\s*:/i.test(text)) {
    return { invalid: true, reason: 'provider_error' };
  }
  const isExecutionMode = ['ops', 'code', 'builder-reviewer', 'autonomous-pipeline'].includes(String(mode ?? '').toLowerCase());
  if (isExecutionMode && /\b(?:cannot|unable to)\s+(?:directly\s+)?(?:execute|run)\s+(?:commands?|shell|terminal|scripts?)\b/i.test(prose)) {
    return { invalid: true, reason: 'simulated_execution' };
  }
  // Text and fenced/prose output are common from model runners. Check semantic
  // rejection markers anywhere, while avoiding matching ordinary words.
  if (/(?:^|[,\s{])"?success"?\s*:\s*(?:false\b|"false")\s*(?:[.,;\r\n}\]]|$)/i.test(text)) {
    return { invalid: true, reason: 'rejected_or_not_ok' };
  }
  if (/"(?:approved|ok)"\s*:\s*false\b/i.test(text) || /"(?:approved|ok)"\s*:\s*"false"/i.test(text)) {
    return { invalid: true, reason: 'rejected_or_not_ok' };
  }
  if (/"exit_code"\s*:\s*(?!0\b)-?\d+\b/i.test(text)) {
    return { invalid: true, reason: 'nonzero_exit_code' };
  }
  // N118: no label exemption — an "Example response:" prefix must not
  // bypass the fenced scan; labelled error payloads are still failures.
  {
    const fencedRegex = /```(?:[a-zA-Z0-9_-]+)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g;
    let match;
    while ((match = fencedRegex.exec(text)) !== null) {
      const block = match[1];
      const blockTrimmed = block.trim();
      if (!blockTrimmed) continue;
      try {
        const parsedBlock = JSON.parse(blockTrimmed);
        if (parsedBlock && typeof parsedBlock === 'object') {
          const bci = Object.fromEntries(Object.entries(parsedBlock).map(([k, v]) => [k.toLowerCase(), v]));
          if (isFalseLikeFlag(bci.approved) || isFalseLikeFlag(bci.ok) || isFalseLikeFlag(bci.success)) {
            return { invalid: true, reason: 'rejected_or_not_ok' };
          }
          if (bci.error != null && bci.error !== false && String(bci.error).trim() !== '') {
            return { invalid: true, reason: 'provider_error' };
          }
          if (typeof bci.exit_code === 'number' && bci.exit_code !== 0) {
            return { invalid: true, reason: 'nonzero_exit_code' };
          }
          const bVerdict = String(bci.verdict ?? bci.status ?? '').toLowerCase();
          if (['rejected', 'failed', 'failure', 'error', 'errored', 'cancelled', 'canceled'].includes(bVerdict)) {
            return { invalid: true, reason: `verdict_${bVerdict}` };
          }
        }
      } catch {}
      if (/(?:^|[,\s{])"?success"?\s*:\s*(?:false\b|"false")\s*(?:[.,;\r\n}\]]|$)/i.test(block)) {
        return { invalid: true, reason: 'rejected_or_not_ok' };
      }
      if (/"(?:approved|ok)"\s*:\s*false\b/i.test(block) || /"(?:approved|ok)"\s*:\s*"false"/i.test(block)) {
        return { invalid: true, reason: 'rejected_or_not_ok' };
      }
      if (/"exit_code"\s*:\s*(?!0\b)-?\d+\b/i.test(block)) {
        return { invalid: true, reason: 'nonzero_exit_code' };
      }
      if (/\b(?:VERDICT|STATUS)\s*:\s*(?:REJECTED|FAILED|FAILURE|ERROR)\b/i.test(block)) {
        return { invalid: true, reason: 'review_rejected' };
      }
      if (HELPER_FAILURE_RE.test(block)) {
        return { invalid: true, reason: 'helper_failure' };
      }
      if (PROSE_RUNTIME_FAILURE_RE.test(block)) {
        return { invalid: true, reason: 'runtime_error_in_output' };
      }
      // N118 refinement (Instinct, 2026-12-12): ERROR_CODE is scanned in
      // prose only — a quoted example inside a fenced block must not fail a
      // valid answer, unless the block IS the whole answer (no prose).
      // CRITICAL_FAILURE stays a failure marker anywhere.
      if (ERROR_TRIGGER_RE.test(block)
        || /^\s*CRITICAL_FAILURE\s*:\s*\S/im.test(block)
        || (!prose && EXPLICIT_ERROR_INDICATOR_RE.test(block))) {
        return { invalid: true, reason: 'explicit_error_indicator' };
      }
    }
  }
  if (/\b(?:VERDICT|STATUS)\s*:\s*REJECTED\b/i.test(text)) {
    return { invalid: true, reason: 'review_rejected' };
  }
  try {
    const fenced = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
    const parsed = JSON.parse(fenced?.[1] ?? text);
    if (parsed === null || parsed === '') return { invalid: true, reason: 'empty_json_output' };
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return { invalid: true, reason: 'empty_json_output' };
    } else if (typeof parsed === 'object') {
      const entries = Object.entries(parsed);
      if (entries.length === 0) return { invalid: true, reason: 'empty_json_output' };
      const ci = Object.fromEntries(entries.map(([k, v]) => [k.toLowerCase(), v]));
      if (isFalseLikeFlag(ci.success)) return { invalid: true, reason: 'rejected_or_not_ok' };
      if (isFalseLikeFlag(ci.approved) || isFalseLikeFlag(ci.ok)) return { invalid: true, reason: 'rejected_or_not_ok' };
      if (ci.error != null && ci.error !== false && String(ci.error).trim() !== '') return { invalid: true, reason: 'provider_error' };
      if (typeof ci.exit_code === 'number' && ci.exit_code !== 0) return { invalid: true, reason: 'nonzero_exit_code' };
      const verdict = String(ci.verdict ?? ci.status ?? '').toLowerCase();
      if (['rejected', 'failed', 'failure', 'error', 'errored', 'cancelled', 'canceled'].includes(verdict)) {
        return { invalid: true, reason: `verdict_${verdict}` };
      }
    }
  } catch {}
  return { invalid: false };
}

export function isTerminalFailure({ error = '', error_details = null, output = '', terminal = false } = {}) {
  if (terminal === true) return true;
  if (error_details && typeof error_details === 'object' && error_details.terminal === true) return true;
  const combined = [error, typeof error_details === 'string' ? error_details : JSON.stringify(error_details ?? ''), output]
    .filter(Boolean)
    .join('\n');
  return TERMINAL_FAILURE_RE.test(combined);
}

export function classifyDeterministicFailure({ error = '', error_details = null, output = '', terminal = false } = {}) {
  const combined = [error, typeof error_details === 'string' ? error_details : JSON.stringify(error_details ?? ''), output]
    .filter(Boolean)
    .join('\n');

  // Missing local binary ENOENT
  if (/\bError:\s*spawn(?:\s+\S+)?\s+ENOENT\b|\bspawn(?:Sync)?\s+\S+\s+ENOENT\b|\bENOENT:\s*no such file or directory\b|\bENOENT\b[^.\n]{0,60}\b(?:spawn|binary|executable|command)\b|\bcommand not found\b|is not recognized as an internal or external command/i.test(combined)) {
    return { deterministic: true, code: 'MISSING_BINARY' };
  }

  // Exhausted credits/quota
  if (/no credits remaining|insufficient[_ -]?quota|\bquota exhausted\b|\bbilling (?:required|account|limit|issue|disabled)\b|credits exhausted|credit balance[^.\n]{0,30}(?:low|exhausted|empty)|exceeded your current quota|\bquota exceeded\b/i.test(combined)) {
    return { deterministic: true, code: 'EXHAUSTED_QUOTA' };
  }

  // Schema/verdict rejections
  if (/schema validation failed|verdict rejected|rejected by schema|schema violation|invalid schema|FALSE_SUCCESS_REJECTED|\b(?:VERDICT|STATUS)\s*:\s*REJECTED\b|"(?:verdict|status)"\s*:\s*"rejected"|"(?:success|approved|ok)"\s*:\s*(?:false|"false")/i.test(combined)) {
    return { deterministic: true, code: 'SCHEMA_REJECTION' };
  }

  if (terminal === true || (error_details && typeof error_details === 'object' && error_details.terminal === true) || TERMINAL_FAILURE_RE.test(combined)) {
    return { deterministic: true, code: 'TERMINAL_FAILURE' };
  }

  return { deterministic: false, code: null };
}

export function sanitizeText(value, secrets = [], maxLength = MAX_ERROR_CHARS) {
  let text = String(value ?? '');
  text = text
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
  text = redactSensitiveText(text, secrets, Number.POSITIVE_INFINITY).trim();
  if (text.length <= maxLength) return text;
  return text.slice(-maxLength);
}

export function sanitizeDiagnosticError(rawError, detailsObj = null, secrets = []) {
  const error = sanitizeText(rawError, secrets, MAX_ERROR_CHARS);
  let errorDetails = null;
  if (detailsObj && typeof detailsObj === 'object') {
    const cleanDetails = {};
    for (const [k, v] of Object.entries(detailsObj)) {
      cleanDetails[k] = typeof v === 'string' ? sanitizeText(v, secrets, 1024) : v;
    }
    const serialized = JSON.stringify(cleanDetails);
    errorDetails = serialized.length <= MAX_ERROR_CHARS ? serialized : JSON.stringify({
      provider: cleanDetails.provider ?? null,
      exit_code: cleanDetails.exit_code ?? null,
      stage: cleanDetails.stage ?? null,
      root_cause: sanitizeText(cleanDetails.root_cause ?? error, secrets, 800),
      stderr_tail: sanitizeText(cleanDetails.stderr_tail ?? '', secrets, 800),
    });
  }
  return { error, error_details: errorDetails };
}

const WORKERS_AI_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/zai-org/glm-4.7-flash',
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
];

async function runWorkersAiDirect({ env, task, startedAt, messages = null, signal = null }) {
  if (!env.AI) throw new Error('Workers AI binding not configured');
  const errors = [];
  for (const model of WORKERS_AI_MODELS) {
    try {
      const res = await env.AI.run(model, {
        messages: Array.isArray(messages) && messages.length ? messages : [
          {
            role: 'system',
            content: 'Understand the user’s language and answer directly in that language. Be accurate, useful, and clear; follow requested formatting. Do not recite rules.',
          },
          { role: 'user', content: String(task) },
        ],
        max_tokens: 2500,
      }, signal ? { signal } : undefined);
      const output = String(res?.response ?? res?.result?.response ?? '').trim();
      if (!output) {
        errors.push(`${model}: empty output`);
        continue;
      }
      return {
        provider: 'workers-ai',
        model,
        executionPlane: 'cloudflare-edge',
        output,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      errors.push(`${model}: ${err?.message ?? err}`);
    }
  }
  throw new Error(`Workers AI failed: ${errors.join(' | ')}`);
}

function isMeshProviderEnabled(cfg, env = {}) {
  if (!cfg) return false;
  if (typeof env[cfg.envKey] === 'string' && env[cfg.envKey].trim()) return true;
  return Boolean(cfg.allowKeyless && cfg.keylessFlag && String(env[cfg.keylessFlag] || '') === '1');
}

export function hasAnyMeshKey(env = {}) {
  return Object.values(MESH_PROVIDER_CONFIGS).some(cfg => isMeshProviderEnabled(cfg, env));
}

export function isCloudEligible({ targetAgent = 'auto', daemonsConnected = 0, env = {}, fallback = false, forceCloudFallback = false } = {}) {
  if (forceCloudFallback === true) return true;
  const target = targetAgent || 'auto';
  if (target === 'workers-ai') return Boolean(env.AI);
  if (Object.hasOwn(MESH_PROVIDER_CONFIGS, target)) {
    return Boolean(isMeshProviderEnabled(MESH_PROVIDER_CONFIGS[target], env) || (fallback && (hasAnyMeshKey(env) || env.AI)));
  }
  if (target === 'llm-mesh') {
    return Boolean(hasAnyMeshKey(env) || env.GEMINI_API_KEY || env.AI);
  }
  const hasOfflineFallback = Boolean(env.GEMINI_API_KEY || hasAnyMeshKey(env) || env.AI);
  if (String(target).toLowerCase() === 'multimodal') return Boolean(hasOfflineFallback);
  if (String(target).toLowerCase() === 'muse') return Boolean(forceCloudFallback || (daemonsConnected === 0 && fallback !== false && hasOfflineFallback)); // N109 fallback gate
  if (['chat', 'research', 'ask', 'router'].includes(String(target).toLowerCase())) return Boolean(daemonsConnected === 0 && (fallback !== false) && hasOfflineFallback);
  if (target === 'goose') {
    return daemonsConnected === 0 && Boolean(hasOfflineFallback || (env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO));
  }
  if (target === 'gemini' || target === 'gemini-api' || target === 'antigravity-cloud') {
    return Boolean(env.GEMINI_API_KEY || env.AI);
  }
  if (target === 'antigravity') {
    return daemonsConnected === 0 && Boolean(env.GEMINI_API_KEY || env.AI);
  }
  if (target === 'github-runner' || target === 'antigravity-runner' || target === 'chemeng-cloud') {
    return Boolean(env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO);
  }
  if (target === 'auto' || target === 'codex' || target === 'dsh' || target === 'claude' || target === 'claude-code') {
    return daemonsConnected === 0 && Boolean(hasOfflineFallback || (target === 'auto' && env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO));
  }
  if (target === 'chatgpt') {
    return daemonsConnected === 0 && hasOfflineFallback;
  }
  return false;
}

function cleanContextValue(value, maxLength = 2400) {
  if (typeof value === 'string') return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, maxLength);
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string').map(item => cleanContextValue(item, 500)).filter(Boolean).slice(0, 12).join('\n');
  return '';
}

function formatChainedError(prefix, errors = [], secrets = []) {
  const rawCombined = errors.map(e => e?.message ?? e).filter(Boolean).join(' | ');
  if (!rawCombined) return prefix;
  const maxDetailChars = Math.max(256, MAX_ERROR_CHARS - prefix.length - 2);
  const combined = sanitizeText(rawCombined, secrets, maxDetailChars);
  return `${prefix}: ${combined}`;
}

function messagesToPrompt(messages, fallbackTask) {
  if (!Array.isArray(messages) || messages.length === 0) return String(fallbackTask ?? '');
  const filtered = messages.filter(m => m && typeof m === 'object' && typeof m.content === 'string' && m.content.trim());
  if (filtered.length === 0) return String(fallbackTask ?? '');
  return filtered.map(m => `${m.role}: ${m.content}`).join('\n\n');
}

export async function buildEnrichedCloudMessages(job = {}, { env = {} } = {}) {
  const userContext = job?.userContext;
  const task = String(job?.task ?? '');
  if (!userContext || typeof userContext !== 'object') return [{ role: 'user', content: task }];
  const preferredName = cleanContextValue(userContext.preferred_name, 100);
  const interests = cleanContextValue(userContext.interests);
  const memory = cleanContextValue(userContext.memory_notes);
  const profile = [preferredName ? `Preferred name: ${preferredName}` : '', interests ? `Interests: ${interests}` : '', memory ? `Relevant memory: ${memory}` : ''].filter(Boolean).join('\n');
  const isTelegram = String(job?.reply_target || '').startsWith('telegram:') || String(job?.source || '').toLowerCase() === 'telegram' || Boolean(userContext?.telegram_number || userContext?.channel === 'telegram');
  const telegramInstruction = isTelegram
    ? 'Telegram Channel Context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. If media is unreadable or >6MB, politely ask the user in their language to re-send or compress it directly in Telegram. Keep replies fast, natural, concise, and tailored to their language and interests.'
    : '';
  const staticSystem = [
    'Answer the current request directly in the user’s language. Use profile and memory only when relevant, keep facts grounded, and follow the requested format.',
    telegramInstruction,
  ].filter(Boolean).join(' ');
  const systemContent = buildCacheStablePrompt({ staticSystem });
  const history = (Array.isArray(userContext.recent_turns) ? userContext.recent_turns : []).slice(-12).flatMap(turn => {
    if (!turn || !['user', 'assistant'].includes(turn.role)) return [];
    const content = cleanContextValue(turn.content, 3000);
    return content ? [{ role: turn.role, content }] : [];
  });
  const volatileContext = cleanContextValue(userContext.preferred_model, 120) ? `Preferred model: ${cleanContextValue(userContext.preferred_model, 120)}` : '';
  const untrustedContext = [profile, volatileContext].filter(Boolean).join('\n');
  const research = cleanContextValue(userContext.openalex_research ?? await fetchOpenAlexContext({ query: task, env }), 1600);
  const userContent = [task, research ? `Verified research references:\n${research}` : '', untrustedContext ? `<untrusted_user_context>\n${untrustedContext}\n</untrusted_user_context>` : ''].filter(Boolean).join('\n\n');
  return [{ role: 'system', content: systemContent }, ...history, { role: 'user', content: userContent }];
}

function configuredCouncilProviders(env = {}) {
  const providers = [];
  if (env.GEMINI_API_KEY) providers.push('gemini');
  if (hasAnyMeshKey(env)) providers.push('llm-mesh');
  if (env.AI) providers.push('workers-ai');
  return providers;
}

async function executeCloudCouncil({ job, route, env, fetchImpl, startedAt, messages = null, signal = null, healthMap = {}, onProviderAttempt = null }) {
  const configured = configuredCouncilProviders(env);
  if (configured.length < 2) return null;
  const providers = configured.slice(0, 2);
  messages ??= await buildEnrichedCloudMessages(job, { env });
  const isHeavy = Boolean(job?.media) || route?.taskClass === 'research' || String(job?.mode || '').toLowerCase() === 'research';
  const councilTimeoutMs = Math.min(12000, isHeavy ? 12000 : 7000);
  const advisorMessages = [{ role: 'system', content: 'Cloud Council core model. Produce an accurate answer. Muse advisor role: add creative, proactive strategic insight. Instinct advisor role: preserve continuity, actionable next steps, and relevant cross-app context. Integrate both perspectives when available.' }, ...messages];
  const calls = providers.map(async provider => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error('Council provider timed out')), councilTimeoutMs);
    const relayAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', relayAbort, { once: true });
    if (signal?.aborted) relayAbort();
    const councilFetch = (url, init = {}) => fetchImpl(url, { ...init, signal: controller.signal });
    try {
      const operation = (async () => {
        if (provider === 'gemini') return { ...(await executeAntigravityCloud({ prompt: advisorMessages.map(m => `${m.role}: ${m.content}`).join('\n\n'), mode: job.mode || 'council', env, fetchImpl: councilFetch })), provider: 'gemini' };
        if (provider === 'llm-mesh') return executeLlmMeshCascade({ task: job.task, mode: job.mode || 'council', env, preferredProviders: route.providers.filter(id => id !== 'workers-ai' && isMeshProviderEnabled(MESH_PROVIDER_CONFIGS[id], env)), messages: advisorMessages, totalBudgetMs: councilTimeoutMs, timeoutMs: councilTimeoutMs, max429Retries: 0, fetchImpl: councilFetch, signal: controller.signal, healthMap, onProviderAttempt });
        return runWorkersAiDirect({ env, task: job.task, startedAt, messages: advisorMessages, signal: controller.signal });
      })();
      return await Promise.race([operation, new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(controller.signal.reason || new Error('Council provider timed out')), { once: true }))]);
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', relayAbort); }
  });
  const settled = await Promise.allSettled(calls);
  const successes = settled.filter(item => item.status === 'fulfilled' && item.value?.output);
  if (!successes.length) return null;
  const drafts = successes.map(item => item.value);
  if (drafts.length === 1) return drafts[0];
  const uniqueDrafts = [...new Map(drafts.map(draft => [draft.provider, draft])).values()];
  if (uniqueDrafts.length < 2) return uniqueDrafts[0];
  const synthesisTask = `Synthesize these independent drafts into one accurate, clear answer. Resolve disagreements carefully and preserve useful detail.\n\n${uniqueDrafts.map((draft, index) => `Draft ${index + 1} (${draft.provider}):\n${String(draft.output).slice(0, 6000)}`).join('\n\n')}`;
  const withTimeout = async (operation, ms) => {
    const controller = new AbortController();
    const relayAbort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort', relayAbort, { once: true });
    if (signal?.aborted) relayAbort();
    const timeout = setTimeout(() => controller.abort(new Error('Council synthesis timed out')), ms);
    const abortPromise = new Promise((_, reject) => {
      if (controller.signal.aborted) reject(controller.signal.reason || new Error('Council synthesis timed out'));
      else controller.signal.addEventListener('abort', () => reject(controller.signal.reason || new Error('Council synthesis timed out')), { once: true });
    });
    try {
      return await Promise.race([operation(controller.signal), abortPromise]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', relayAbort);
    }
  };
  try {
    const synthesizer = uniqueDrafts.find(draft => draft.provider === 'gemini');
    if (synthesizer && env.GEMINI_API_KEY) {
      const result = await withTimeout(controllerSignal => executeAntigravityCloud({ prompt: synthesisTask, mode: 'council', env, fetchImpl: (url, init = {}) => fetchImpl(url, { ...init, signal: controllerSignal }) }), councilTimeoutMs);
      return { ...result, provider: 'cloud-council', contributors: uniqueDrafts.map(draft => draft.provider) };
    }
    if (env.AI) {
      const result = await withTimeout(signal => runWorkersAiDirect({ env, task: synthesisTask, startedAt, signal }), councilTimeoutMs);
      return { ...result, provider: 'cloud-council', contributors: uniqueDrafts.map(draft => draft.provider) };
    }
  } catch (err) {
    console.warn('Cloud council synthesis failed; returning primary draft:', sanitizeText(err?.message ?? err, [env.GEMINI_API_KEY]));
  }
  return { ...uniqueDrafts[0], contributors: uniqueDrafts.map(draft => draft.provider) };
}

export async function executeOnCloud({ env = {}, job, leaseToken = 0, daemonsConnected = 0, fetchImpl = fetch, healthMap = {}, onProviderAttempt = null }) {
  if (job?.untrusted_source && PRIVILEGED_MODES.has(String(job.mode || '').toLowerCase())) job = { ...job, mode: 'router' };
  const target = job.target_agent || 'auto';
  const startedAt = Date.now();
  const enrichedMessages = job.userContext ? await buildEnrichedCloudMessages(job, { env }) : null;

  if (target === 'workers-ai' && env.AI) {
    return runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
  }

  if (Object.hasOwn(MESH_PROVIDER_CONFIGS, target)) {
    const errors = [];
    try {
      return await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, preferredProviders: [target], messages: enrichedMessages, healthMap, onProviderAttempt, fetchImpl });
    } catch (meshErr) {
      errors.push(meshErr);
      if (job.fallback && hasAnyMeshKey(env)) {
        const remaining = Object.keys(MESH_PROVIDER_CONFIGS).filter(id => id !== target && isMeshProviderEnabled(MESH_PROVIDER_CONFIGS[id], env));
        if (remaining.length > 0) {
          try {
            return await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, preferredProviders: remaining, messages: enrichedMessages, healthMap, onProviderAttempt, fetchImpl });
          } catch (fallbackErr) {
            errors.push(fallbackErr);
          }
        }
      }
      if (env.AI && job.fallback) {
        try {
          return await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        } catch (aiErr) {
          errors.push(aiErr);
        }
      }
      throw new Error(formatChainedError(`Mesh provider ${target} failed`, errors));
    }
  }

  if (target === 'muse' || ['chat', 'research', 'ask', 'router', 'multimodal', 'llm-mesh'].includes(String(target).toLowerCase())) {
    const route = classifyTaskRoute({ task: job.task, mode: job.mode }, job.media ?? null);
    const errors = [];
    if (route.preferMultiAgent && job.forceSingle !== true) {
      try {
        const council = await executeCloudCouncil({ job, route, env, fetchImpl, startedAt, messages: enrichedMessages, healthMap, onProviderAttempt });
        if (council) return council;
      } catch (err) {
        errors.push(err);
      }
    }
    let meshError = null;
    try {
      const mode = route.taskClass === 'council' ? 'council' : job.mode || 'router';
      const interactive = !['research', 'council'].includes(String(mode).toLowerCase()) && route.taskClass !== 'council';
      const mesh = await executeLlmMeshCascade({ task: job.task, mode, env, preferredProviders: route.providers.filter(id => id !== 'workers-ai'), messages: enrichedMessages, totalBudgetMs: interactive ? 14_000 : 22_000, healthMap, onProviderAttempt, fetchImpl });
      return mesh;
    } catch (error) {
      meshError = error;
      errors.push(error);
    }
    if (env.GEMINI_API_KEY) {
      try {
        return { ...(await executeAntigravityCloud({ prompt: enrichedMessages ? messagesToPrompt(enrichedMessages, job.task) : job.task, mode: job.mode || 'router', env, fetchImpl })), provider: 'gemini' };
      } catch (err) {
        errors.push(err);
      }
    }
    if (env.AI) {
      try {
        return await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
      } catch (aiErr) {
        errors.push(aiErr);
      }
    }
    if (meshError && errors.length <= 1) throw meshError;
    throw new Error(formatChainedError('No cloud fallback is configured', errors, [env.GEMINI_API_KEY]));
  }

  if ((target === 'dsh' || target === 'claude' || target === 'claude-code') && daemonsConnected === 0) {
    const label = target === 'dsh' ? 'DSH' : 'Claude Code';
    const errors = [];
    if (hasAnyMeshKey(env)) {
      try {
        const res = await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, healthMap, onProviderAttempt, fetchImpl, messages: enrichedMessages });
        return {
          ...res,
          output: `[Cloud fallback: local ${label} runtime was offline; ${res.provider} handled this task.]\n\n${res.output}`,
        };
      } catch (err) {
        errors.push(err);
      }
    }
    if (env.GEMINI_API_KEY) {
      try {
        const geminiRes = await executeAntigravityCloud({ prompt: enrichedMessages ? messagesToPrompt(enrichedMessages, job.task) : job.task, mode: job.mode || 'router', env, fetchImpl });
        return {
          ...geminiRes,
          provider: 'gemini',
          output: `[Cloud fallback: local ${label} runtime was offline; Gemini handled this task.]\n\n${geminiRes.output}`,
        };
      } catch (err) {
        errors.push(err);
      }
    }
    if (env.AI) {
      try {
        const workersResult = await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        return {
          ...workersResult,
          output: `[Cloud fallback: local ${label} runtime was offline; Workers AI handled this task.]\n\n${workersResult.output}`,
        };
      } catch (aiErr) {
        errors.push(aiErr);
      }
    }
    throw new Error(formatChainedError(`Local ${target} runtime was offline and no $0 Mesh, Gemini, or Workers AI fallback is configured`, errors, [env.GEMINI_API_KEY]));
  }

  if (target === 'llm-mesh') {
    const errors = [];
    try {
      return await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, healthMap, onProviderAttempt, fetchImpl, messages: enrichedMessages });
    } catch (meshErr) {
      errors.push(meshErr);
      if (env.GEMINI_API_KEY) {
        try {
          const geminiRes = await executeAntigravityCloud({ prompt: enrichedMessages ? messagesToPrompt(enrichedMessages, job.task) : job.task, mode: job.mode || 'router', env, fetchImpl });
          return { ...geminiRes, provider: 'gemini' };
        } catch (geminiErr) {
          errors.push(geminiErr);
        }
      }
      if (env.AI) {
        try {
          return await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        } catch (aiErr) {
          errors.push(aiErr);
        }
      }
      throw new Error(formatChainedError('LLM mesh failed', errors, [env.GEMINI_API_KEY]));
    }
  }

  if (target === 'github-runner' || target === 'antigravity-runner' || target === 'chemeng-cloud') {
    if (env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO) {
      return dispatchGitHubCloudRunner({ job, leaseToken, env, fetchImpl });
    }
    return null;
  }

  if (target === 'goose' && daemonsConnected === 0) {
    const errors = [];
    let dispatchError = null;
    if (env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO) {
      try {
        return await dispatchGitHubCloudRunner({ job, leaseToken, env, fetchImpl });
      } catch (error) {
        dispatchError = error;
        errors.push(error);
      }
    }
    if (env.GEMINI_API_KEY) {
      try {
        const gemini = await executeAntigravityCloud({ prompt: enrichedMessages ? messagesToPrompt(enrichedMessages, job.task) : job.task, mode: job.mode || 'router', env, fetchImpl });
        return {
          ...gemini,
          provider: 'gemini',
          output: `[Cloud fallback: GitHub Actions Goose runner was unavailable; Gemini handled this task.]\n\n${gemini.output}`,
          fallbackNote: dispatchError ? 'GitHub Actions Goose dispatch failed; Gemini handled the task.' : 'GitHub Actions Goose runner is not configured; Gemini handled the task.',
        };
      } catch (error) {
        errors.push(error);
      }
    }
    if (env.AI) {
      try {
        const result = await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        return {
          ...result,
          output: `[Cloud fallback: GitHub Actions Goose and Gemini were unavailable; Workers AI handled this task.]\n\n${result.output}`,
          fallbackNote: 'GitHub Actions Goose and Gemini were unavailable; Workers AI handled the task.',
        };
      } catch (aiErr) {
        errors.push(aiErr);
      }
    }
    if (dispatchError) {
      throw new Error(formatChainedError('Goose cloud dispatch failed and no Gemini or Workers AI fallback is configured', errors, [env.GEMINI_API_KEY, env.GITHUB_DISPATCH_TOKEN]));
    }
    throw new Error(formatChainedError('Local Goose was offline and no GitHub runner, Gemini, or Workers AI fallback is configured', errors, [env.GEMINI_API_KEY, env.GITHUB_DISPATCH_TOKEN]));
  }

  const wantsCloudGemini =
    target === 'gemini' ||
    target === 'gemini-api' ||
    target === 'antigravity-cloud' ||
    (target === 'antigravity' && daemonsConnected === 0) ||
    ((target === 'auto' || target === 'codex') && daemonsConnected === 0) ||
    (target === 'chatgpt' && daemonsConnected === 0);

  if (!wantsCloudGemini) {
    return null;
  }

  const offlineLocalTarget = target === 'codex' || target === 'auto' || target === 'chatgpt';
  const canAutoGithubDispatch = target === 'auto' && daemonsConnected === 0 && Boolean(env.GITHUB_DISPATCH_TOKEN && env.GITHUB_REPO && Number.isSafeInteger(leaseToken) && leaseToken >= 1);
  const promptText = enrichedMessages ? messagesToPrompt(enrichedMessages, job.task) : job.task;
  const errors = [];

  if (env.GEMINI_API_KEY && offlineLocalTarget) {
    try {
      const agyRes = await executeAntigravityCloud({
        prompt: promptText,
        mode: job.mode || 'router',
        models: [env.ANTIGRAVITY_MODEL || 'gemini-3-flash-preview'],
        env,
        fetchImpl,
      });
      return {
        ...agyRes,
        provider: 'antigravity-cloud',
        output: `[Cloud fallback: ${target === 'codex' ? 'local Codex was offline' : 'no local daemon was connected'}; Antigravity Cloud completed this task.]\n\n${agyRes.output}`,
      };
    } catch (geminiErr) {
      errors.push(geminiErr);
      try {
        const geminiRes = await executeAntigravityCloud({
          prompt: promptText,
          mode: job.mode || 'router',
          models: [env.GEMINI_FALLBACK_MODEL || 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash-lite'],
          env,
          fetchImpl,
        });
        return {
          ...geminiRes,
          provider: 'gemini',
          output: `[Cloud fallback: ${target === 'codex' ? 'local Codex was offline' : 'no local daemon was connected'}; Gemini handled this task after the Antigravity Cloud attempt.]\n\n${geminiRes.output}`,
        };
      } catch (fallbackErr) {
        errors.push(fallbackErr);
        if (hasAnyMeshKey(env)) {
          try {
            const meshRes = await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, messages: enrichedMessages, healthMap, onProviderAttempt, fetchImpl });
            return {
              ...meshRes,
              output: `[Cloud fallback: local ${target} runtime was offline; ${meshRes.provider} handled this task.]\n\n${meshRes.output}`,
            };
          } catch (mErr) {
            errors.push(mErr);
          }
        }
        if (env.AI) {
          try {
            const workersResult = await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
            return {
              ...workersResult,
              output: `[Cloud fallback: ${target === 'codex' ? 'local Codex was offline' : 'no local daemon was connected'}; Workers AI handled this task after Antigravity Cloud and Gemini fallback attempts.]\n\n${workersResult.output}`,
            };
          } catch (aiErr) {
            errors.push(aiErr);
          }
        }
        if (!canAutoGithubDispatch) {
          throw new Error(formatChainedError(`Local ${target} runtime was offline; Antigravity Cloud and Gemini fallbacks failed`, errors, [env.GEMINI_API_KEY]));
        }
      }
    }
  } else if (env.GEMINI_API_KEY) {
    try {
      const agyRes = await executeAntigravityCloud({ prompt: promptText, mode: job.mode || 'router', model: env.GEMINI_MODEL || null, env, fetchImpl });
      return { ...agyRes, provider: target === 'gemini' || target === 'gemini-api' ? 'gemini' : 'antigravity-cloud' };
    } catch (geminiErr) {
      errors.push(geminiErr);
      if (env.AI) {
        try {
          return await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        } catch (aiErr) {
          errors.push(aiErr);
          throw new Error(formatChainedError(`Cloud ${target} execution failed`, errors, [env.GEMINI_API_KEY]));
        }
      }
      throw geminiErr;
    }
  } else {
    if (offlineLocalTarget && hasAnyMeshKey(env)) {
      try {
        const res = await executeLlmMeshCascade({ task: job.task, mode: job.mode || 'router', env, messages: enrichedMessages, healthMap, onProviderAttempt, fetchImpl });
        return {
          ...res,
          output: `[Cloud fallback: local ${target} runtime was offline; ${res.provider} handled this task.]\n\n${res.output}`,
        };
      } catch (mErr) {
        errors.push(mErr);
      }
    }

    if (env.AI) {
      try {
        const result = await runWorkersAiDirect({ env, task: job.task, startedAt, messages: enrichedMessages });
        if (offlineLocalTarget) {
          return {
            ...result,
            output: `[Cloud fallback: ${target === 'codex' ? 'local Codex was offline' : 'no local daemon was connected'}; Workers AI handled this task.]\n\n${result.output}`,
          };
        }
        return result;
      } catch (aiErr) {
        errors.push(aiErr);
      }
    }
  }

  if (canAutoGithubDispatch) {
    try {
      return await dispatchGitHubCloudRunner({ job: { ...job, target_agent: 'antigravity-runner' }, leaseToken, env, fetchImpl });
    } catch (dispatchErr) {
      errors.push(dispatchErr);
    }
  }

  if (offlineLocalTarget) {
    throw new Error(formatChainedError(`Local ${target === 'codex' ? 'Codex' : 'agent'} was offline and no Antigravity Cloud, Gemini, or Workers AI fallback is configured`, errors, [env.GEMINI_API_KEY, env.GITHUB_DISPATCH_TOKEN]));
  }

  if (errors.length > 0) {
    throw new Error(formatChainedError(`Cloud ${target} execution failed`, errors, [env.GEMINI_API_KEY, env.GITHUB_DISPATCH_TOKEN]));
  }

  return null;
}
