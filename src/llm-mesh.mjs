import { assertPublicUrl, redactSensitiveText, safeFetch } from './security.mjs';
import { orderProvidersWithHalfOpen, providerCooldownMs } from './resilience.mjs';
import { recordProviderDispatch, selectBalancedProviderOrder } from './provider-load-balancer.mjs';
import { isCorruptedReasoningOutput, stripReasoningLeak } from './telegram-renderer.mjs';
import { runWorkersAiGuarded } from './workers-ai-budget.mjs';

function inferMeshUserLang(userLang = null, task = '', messages = null) {
  if (typeof userLang === 'string' && userLang.trim()) return userLang.trim().toLowerCase();
  const lastUser = Array.isArray(messages)
    ? [...messages].reverse().find(m => m?.role === 'user' && typeof m?.content === 'string')
    : null;
  const sample = String(task || lastUser?.content || '');
  return /[\u0600-\u06FF]/.test(sample) ? 'ar' : 'en';
}

export const BLOCKED_PAID_OR_EXCLUDED_PROVIDERS = Object.freeze([
  'cerebras',
  'github-models',
  'aihubmix',
  'openrouter',
]);

// N139: a provider is $0 only when its config asserts a free tier.
// Unknown-cost providers are excluded by default; an operator may
// opt specific ones in by name via MESH_ALLOW_UNKNOWN_COST_PROVIDERS
// (comma-separated ids, or '*'), accepting the cost risk explicitly.
export function isMeshProviderCostAllowed(providerId, env = {}) {
  const cfg = MESH_PROVIDER_CONFIGS[providerId];
  if (!cfg) return false;
  if (cfg.costTier === 'free') return true;
  const optIn = String(env?.MESH_ALLOW_UNKNOWN_COST_PROVIDERS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return optIn.includes('*') || optIn.includes(String(providerId).toLowerCase());
}

// F3: $0 is per-model, not only per-provider. The allowlist for a
// provider is the union of its configured defaultModels (every task
// class). A caller/env model override outside it is rejected before
// any fetch unless the operator explicitly opts that model in via
// MESH_ALLOW_UNKNOWN_COST_MODELS (comma-separated model ids,
// provider:model ids, or '*'), accepting the cost risk explicitly —
// mirroring MESH_ALLOW_UNKNOWN_COST_PROVIDERS.
export function meshModelAllowlist(providerId) {
  const cfg = MESH_PROVIDER_CONFIGS[providerId];
  if (!cfg) return new Set();
  return new Set(Object.values(cfg.defaultModels ?? {}).flat());
}
export function isMeshModelAllowed(providerId, model, env = {}) {
  const name = typeof model === 'string' ? model.trim() : '';
  if (!name) return false;
  if (meshModelAllowlist(providerId).has(name)) return true;
  const optIn = String(env?.MESH_ALLOW_UNKNOWN_COST_MODELS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  return optIn.includes('*') || optIn.includes(name.toLowerCase())
    || optIn.includes(`${String(providerId).toLowerCase()}:${name.toLowerCase()}`);
}
function assertMeshModelAllowed(providerId, model, env) {
  if (isMeshModelAllowed(providerId, model, env)) return model.trim();
  throw createMeshError(
    `Model ${model} is not in the $0 allowlist for ${providerId} (opt in via MESH_ALLOW_UNKNOWN_COST_MODELS)`,
    { provider: providerId, isProviderFault: false },
  );
}

export const MESH_PROVIDER_CONFIGS = Object.freeze({
  zai: Object.freeze({
    id: 'zai', costTier: 'free',
    envKey: 'ZAI_API_KEY',
    allowedHost: 'api.z.ai',
    endpoint: 'https://api.z.ai/api/paas/v4/chat/completions',
    modelsUrl: 'https://api.z.ai/api/paas/v4/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['glm-4.7-flash', 'glm-4.5-flash']),
      coding: Object.freeze(['glm-4.7-flash', 'glm-4.5-flash']),
      reasoning: Object.freeze(['glm-4.7-flash', 'glm-4.5-flash']),
      vision: Object.freeze(['glm-4.6v-flash']),
    }),
    timeoutMs: 45_000,
  }),
  'nvidia-nim': Object.freeze({
    id: 'nvidia-nim', costTier: 'free',
    envKey: 'NVIDIA_NIM_API_KEY',
    allowedHost: 'integrate.api.nvidia.com',
    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
    modelsUrl: 'https://integrate.api.nvidia.com/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash', 'minimaxai/minimax-m3.1-flash', 'nvidia/nemotron-3.5-lightning-30b-a3b']),
      coding: Object.freeze(['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash', 'nvidia/nemotron-3.5-lightning-30b-a3b']),
      reasoning: Object.freeze(['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash', 'nvidia/nemotron-3-ultra-550b-a55b']),
    }),
    timeoutMs: 60_000,
  }),
  sambanova: Object.freeze({
    id: 'sambanova', costTier: 'free',
    envKey: 'SAMBANOVA_API_KEY',
    allowedHost: 'api.sambanova.ai',
    endpoint: 'https://api.sambanova.ai/v1/chat/completions',
    modelsUrl: 'https://api.sambanova.ai/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['Meta-Llama-3.3-70B-Instruct', 'DeepSeek-R1-Distill-Llama-70B', 'GLM-5.3', 'MiniMax-M3.1-Flash']),
      coding: Object.freeze(['GLM-5.3', 'MiniMax-M3.1-Flash', 'Meta-Llama-3.3-70B-Instruct']),
      reasoning: Object.freeze(['DeepSeek-R1-Distill-Llama-70B', 'Meta-Llama-3.3-70B-Instruct', 'GLM-5.3']),
    }),
    timeoutMs: 45_000,
  }),
  cohere: Object.freeze({
    id: 'cohere', costTier: 'free',
    envKey: 'COHERE_API_KEY',
    allowedHost: 'api.cohere.ai',
    endpoint: 'https://api.cohere.ai/compatibility/v1/chat/completions',
    modelsUrl: 'https://api.cohere.ai/compatibility/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['command-a-plus-05-2026', 'command-a-03-2025']),
      coding: Object.freeze(['command-a-plus-05-2026', 'command-a-reasoning-08-2025', 'command-a-03-2025']),
      reasoning: Object.freeze(['command-a-reasoning-08-2025', 'command-a-plus-05-2026', 'command-a-03-2025']),
    }),
    timeoutMs: 45_000,
  }),
  groq: Object.freeze({
    id: 'groq', costTier: 'free',
    envKey: 'GROQ_API_KEY',
    allowedHost: 'api.groq.com',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    modelsUrl: 'https://api.groq.com/openai/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']),
      coding: Object.freeze(['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']),
      reasoning: Object.freeze(['openai/gpt-oss-120b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-20b']),
    }),
    timeoutMs: 30_000,
  }),
  ovhcloud: Object.freeze({
    id: 'ovhcloud', costTier: 'free',
    envKey: 'OVHCLOUD_API_KEY',
    allowKeyless: true,
    keylessFlag: 'ENABLE_OVHCLOUD_KEYLESS',
    allowedHost: 'oai.endpoints.kepler.ai.cloud.ovh.net',
    endpoint: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    modelsUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['Qwen3.8-27B', 'DeepSeek-V4.1-Flash-1017', 'gpt-oss-120b', 'Mistral-Small-3.2-24B-Instruct-2506']),
      coding: Object.freeze(['Qwen3.5-397B-A17B', 'DeepSeek-V4.1-Flash-1017', 'Qwen3.8-27B', 'gpt-oss-120b']),
      reasoning: Object.freeze(['DeepSeek-V4.1-Flash-1017', 'Qwen3.5-397B-A17B', 'gpt-oss-120b', 'Qwen3.8-27B']),
    }),
    timeoutMs: 45_000,
  }),
  llm7: Object.freeze({
    id: 'llm7', costTier: 'free',
    envKey: 'LLM7_API_KEY',
    allowKeyless: true,
    keylessFlag: 'ENABLE_LLM7_KEYLESS',
    allowedHost: 'api.llm7.io',
    endpoint: 'https://api.llm7.io/v1/chat/completions',
    modelsUrl: 'https://api.llm7.io/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['default', 'Qwen3.8-Flash', 'XiaomiMiMo/MiMo-V2.6-Flash']),
      coding: Object.freeze(['default', 'XiaomiMiMo/MiMo-V2.6-Flash', 'Qwen3.8-Flash']),
      reasoning: Object.freeze(['default', 'XiaomiMiMo/MiMo-V2.6-Pro', 'Qwen3.8-Flash']),
    }),
    timeoutMs: 45_000,
  }),
  siliconflow: Object.freeze({
    id: 'siliconflow', costTier: 'unknown',
    envKey: 'SILICONFLOW_API_KEY',
    allowedHost: 'api.siliconflow.com',
    endpoint: 'https://api.siliconflow.com/v1/chat/completions',
    modelsUrl: 'https://api.siliconflow.com/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['Qwen/Qwen2.5-7B-Instruct', 'deepseek-ai/DeepSeek-R1-Distill-Qwen-7B']),
      coding: Object.freeze(['Qwen/Qwen2.5-Coder-7B-Instruct', 'Qwen/Qwen2.5-7B-Instruct']),
      reasoning: Object.freeze(['deepseek-ai/DeepSeek-R1-Distill-Qwen-7B', 'Qwen/Qwen2.5-7B-Instruct']),
    }),
    timeoutMs: 45_000,
  }),
  modelscope: Object.freeze({
    id: 'modelscope', costTier: 'unknown',
    envKey: 'MODELSCOPE_API_KEY',
    allowedHost: 'api-inference.modelscope.cn',
    endpoint: 'https://api-inference.modelscope.cn/v1/chat/completions',
    modelsUrl: 'https://api-inference.modelscope.cn/v1/models',
    defaultModels: Object.freeze({
      text: Object.freeze(['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V2.5']),
      coding: Object.freeze(['Qwen/Qwen2.5-Coder-32B-Instruct', 'Qwen/Qwen2.5-72B-Instruct']),
      reasoning: Object.freeze(['deepseek-ai/DeepSeek-R1', 'Qwen/Qwen2.5-72B-Instruct']),
    }),
    timeoutMs: 45_000,
  }),
  mistral: Object.freeze({ id: 'mistral', costTier: 'unknown', envKey: 'MISTRAL_API_KEY', allowedHost: 'api.mistral.ai', endpoint: 'https://api.mistral.ai/v1/chat/completions', modelsUrl: 'https://api.mistral.ai/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['mistral-small-latest']), coding: Object.freeze(['codestral-latest', 'mistral-small-latest']), reasoning: Object.freeze(['magistral-small-latest', 'mistral-small-latest']) }), timeoutMs: 45_000 }),
  huggingface: Object.freeze({ id: 'huggingface', costTier: 'unknown', envKey: 'HF_TOKEN', allowedHost: 'router.huggingface.co', endpoint: 'https://router.huggingface.co/v1/chat/completions', modelsUrl: 'https://router.huggingface.co/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['meta-llama/Llama-3.3-70B-Instruct']), coding: Object.freeze(['Qwen/Qwen2.5-Coder-32B-Instruct']), reasoning: Object.freeze(['deepseek-ai/DeepSeek-R1']) }), timeoutMs: 60_000 }),
  ollama: Object.freeze({ id: 'ollama', costTier: 'unknown', envKey: 'OLLAMA_API_KEY', allowedHost: 'ollama.com', endpoint: 'https://ollama.com/v1/chat/completions', modelsUrl: 'https://ollama.com/api/tags', defaultModels: Object.freeze({ text: Object.freeze(['gpt-oss:20b']), coding: Object.freeze(['qwen2.5-coder:32b']), reasoning: Object.freeze(['deepseek-r1:70b']) }), timeoutMs: 60_000 }),
  routeway: Object.freeze({ id: 'routeway', costTier: 'unknown', envKey: 'ROUTEWAY_API_KEY', allowedHost: 'api.routeway.ai', endpoint: 'https://api.routeway.ai/v1/chat/completions', modelsUrl: 'https://api.routeway.ai/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  bazaarlink: Object.freeze({ id: 'bazaarlink', costTier: 'unknown', envKey: 'BAZAARLINK_API_KEY', allowedHost: 'bazaarlink.ai', endpoint: 'https://bazaarlink.ai/api/v1/chat/completions', modelsUrl: 'https://bazaarlink.ai/api/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  orcarouter: Object.freeze({ id: 'orcarouter', costTier: 'unknown', envKey: 'ORCAROUTER_API_KEY', allowedHost: 'api.orcarouter.ai', endpoint: 'https://api.orcarouter.ai/v1/chat/completions', modelsUrl: 'https://api.orcarouter.ai/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  unorouter: Object.freeze({ id: 'unorouter', costTier: 'unknown', envKey: 'UNOROUTER_API_KEY', allowedHost: 'api.unorouter.com', endpoint: 'https://api.unorouter.com/v1/chat/completions', modelsUrl: 'https://api.unorouter.com/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  agnes: Object.freeze({ id: 'agnes', costTier: 'unknown', envKey: 'AGNES_API_KEY', allowedHost: 'apihub.agnes-ai.com', endpoint: 'https://apihub.agnes-ai.com/v1/chat/completions', modelsUrl: 'https://apihub.agnes-ai.com/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  longcat: Object.freeze({ id: 'longcat', costTier: 'unknown', envKey: 'LONGCAT_API_KEY', allowedHost: 'api.longcat.chat', endpoint: 'https://api.longcat.chat/openai/v1/chat/completions', modelsUrl: 'https://api.longcat.chat/openai/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['LongCat-Flash-Chat']), coding: Object.freeze(['LongCat-Flash-Thinking']), reasoning: Object.freeze(['LongCat-Flash-Thinking']) }), timeoutMs: 60_000 }),
  cheapllm: Object.freeze({ id: 'cheapllm', costTier: 'unknown', envKey: 'CHEAPLLM_API_KEY', allowedHost: 'cheapllm.shop', endpoint: 'https://cheapllm.shop/v1/chat/completions', modelsUrl: 'https://cheapllm.shop/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['openai/gpt-oss-120b']), coding: Object.freeze(['qwen/qwen3-coder']), reasoning: Object.freeze(['deepseek/deepseek-r1']) }), timeoutMs: 45_000 }),
  kilo: Object.freeze({ id: 'kilo', costTier: 'free', envKey: 'KILO_API_KEY', allowKeyless: true, keylessFlag: 'ENABLE_KILO_KEYLESS', allowedHost: 'api.kilo.ai', endpoint: 'https://api.kilo.ai/api/gateway/v1/chat/completions', modelsUrl: 'https://api.kilo.ai/api/gateway/v1/models', defaultModels: Object.freeze({ text: Object.freeze(['meta/muse-ember-1.1:free', 'recursive/flint-v1.1:free', 'nvidia/nemotron-3.5-lightning:free']), coding: Object.freeze(['recursive/flint-v1.1:free', 'meta/muse-ember-1.1:free', 'nvidia/nemotron-3.5-lightning:free']), reasoning: Object.freeze(['recursive/flint-v1.1:free', 'meta/muse-ember-1.1:free', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free']) }), timeoutMs: 45_000 }),
});

export const TASK_CLASS_CASCADES = Object.freeze({
  reasoning: Object.freeze(['nvidia-nim', 'zai', 'cohere', 'groq', 'ovhcloud', 'llm7', 'siliconflow', 'modelscope', 'mistral', 'huggingface', 'ollama', 'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes', 'longcat', 'cheapllm', 'kilo']),
  coding: Object.freeze(['nvidia-nim', 'zai', 'cohere', 'groq', 'ovhcloud', 'llm7', 'siliconflow', 'modelscope', 'mistral', 'huggingface', 'ollama', 'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes', 'longcat', 'cheapllm', 'kilo']),
  vision: Object.freeze(['zai']),
  'high-volume': Object.freeze(['zai', 'cohere', 'groq', 'nvidia-nim', 'ovhcloud', 'llm7', 'siliconflow', 'modelscope', 'mistral', 'huggingface', 'ollama', 'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes', 'longcat', 'cheapllm', 'kilo']),
});

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const sambaNovaCache = new Map();

export function assertMeshProviderUrl(rawUrl, expectedHost) {
  const normalized = assertPublicUrl(rawUrl);
  const parsed = new URL(normalized);
  if (!expectedHost || !String(expectedHost).trim()) {
    throw new Error(`SSRF_BLOCKED: expected host is required and must be non-empty`);
  }
  if (parsed.hostname.toLowerCase() !== String(expectedHost).toLowerCase()) {
    throw new Error(`SSRF_BLOCKED: host ${parsed.hostname} is not allowed for provider (${expectedHost})`);
  }
  return parsed.toString();
}

function isStructuredReasoningTask(sample) {
  // Normalize Arabic-Indic / Eastern Arabic-Indic digits to ASCII for uniform matching.
  const norm = sample
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
  const hasDigit = /\d/.test(norm);
  const withoutIsoDates = norm.replace(/\b\d{4}-\d{2}-\d{2}\b/g, ' ');

  // 1) Multi-step arithmetic expressions & calculations (EN + AR)
  if (/\d+(?:\.\d+)?\s*[+*×÷^]\s*\d+(?:\.\d+)?/.test(withoutIsoDates)) return true;
  if (/\d+(?:\.\d+)?\s*[-/]\s*\d+(?:\.\d+)?\s*[-/+*×÷=]\s*\d+(?:\.\d+)?/.test(withoutIsoDates)) return true;
  if (hasDigit && /\b(?:calculate|compute|evaluate|total|sum|average|percent(?:age)?|ratio|compound\s+interest|add|subtract|multiply|divide|minus|plus|remaining|left\s+over|split\s+equally|per\s+unit|multi-step|step[- ]by[- ]step)\b/i.test(norm)) return true;
  if (hasDigit && /(احسب|حساب|ناتج|اجمالي|الإجمالي|مجموع|الباقي|متبقي|النسبه\s+المئويه|نسبه|الفرق|المتوسط|اضرب|اقسم|اطرح|اجمع|ضعف|نصف|كم\s+(?:يتبقى|تبقى|باقي|السعر|التكلفه|المجموع|الإجمالي|الاجمالي|الناتج|العدد))/.test(norm)) return true;

  // 2) Invoice / discount / tax / shipping (EN + AR)
  const financeEnHits = norm.match(/\b(?:invoice|subtotal|discount|vat|sales\s+tax|tax\s+rate|taxable|tax|shipping|freight|tariff|rebate|coupon|promo\s+code|net\s+total|grand\s+total|unit\s+price|line\s+item|markup|margin|commission|interest\s+rate)\b/gi) || [];
  if (financeEnHits.length >= 2 || (financeEnHits.length >= 1 && (hasDigit || /\b(?:calculate|compute|total|final|after|before|apply|how\s+much)\b/i.test(norm)))) return true;
  const financeArHits = norm.match(/(?:فاتور[ه]?|الفاتور[ه]?|خصم|ضريب[ه]?|القيم[ه]?\s+المضاف[ه]?|شحن|توصيل|سعر\s+الوحد[ه]?|صافي|الاجمالي|الإجمالي|اجمالي|تكلف[ه]?\s+نهائي[ه]?|هامش\s+ربح|عمول[ه]?|فائد[ه]?|كوبون|قسيم[ه]?|قبل\s+الضريب[ه]?|بعد\s+الخصم|بعد\s+الضريب[ه]?)/g) || [];
  if (financeArHits.length >= 2 || (financeArHits.length >= 1 && (hasDigit || /(احسب|حساب|كم|كام|صافي|النهائي)/.test(norm)))) return true;

  // 3) Inventory / stock deltas (EN + AR)
  if (/\b(?:inventory|stock\s+level|opening\s+stock|closing\s+stock|restock|reorder\s+(?:point|level)|backorder|shrinkage|sku|units?\s+(?:sold|received|returned|damaged|shipped|in\s+stock|left|remaining))\b/i.test(norm)) return true;
  if (hasDigit && /\b(?:stock|warehouse|units?)\b/i.test(norm) && /\b(?:sold|received|returned|damaged|shipped|added|removed|delta|change|net|left|remaining)\b/i.test(norm)) return true;
  if (/(مخزون|المخزون|جرد|مستودع|رصيد\s+(?:اول|أول|اخر|آخر|المخزون)|عجز\s+المخزون|وحد[ه]?\s+(?:مباع[ه]?|مستلم[ه]?|مرتجع[ه]?|متبقي[ه]?|تالف[ه]?)|وارد.{0,20}منصرف|منصرف.{0,20}وارد)/.test(norm)) return true;

  // 4) Precedence / scheduling / parallel durations (EN + AR)
  const hasDurationOrStep = hasDigit || /\b(?:hours?|hrs?|minutes?|mins?|days?|weeks?|tasks?|steps?|phases?|jobs?|stages?)\b/i.test(norm);
  if (hasDurationOrStep && /\b(?:critical\s+path|precedence|depends\s+on|prerequisite|before\s+starting|after\s+(?:completing|finishing)|in\s+parallel|parallel|concurrently|simultaneously|overlap(?:ping)?|makespan|gantt|lead\s+time|slack|earliest\s+(?:start|finish)|latest\s+(?:start|finish)|total\s+duration|elapsed\s+time|schedule)\b/i.test(norm)) return true;
  const hasDurationAr = hasDigit || /(ساع[ه]?|دقيق[ه]?|يوم|أيام|ايام|اسبوع|أسبوع|مده|مدة|وقت)/.test(norm);
  if (hasDurationAr && /(المسار\s+الحرج|توازي|بالتوازي|في\s+نفس\s+الوقت|متزامن|قبل\s+(?:بدء|ما\s+تبدأ)|بعد\s+(?:انتهاء|اكتمال|ما\s+يخلص)|تعتمد?\s+على|معتمد[ه]?\s+على|يسبق|تسبق|المدة\s+الاجمالي[ه]?|اقصر\s+(?:وقت|مده)|أقصر\s+(?:وقت|مده)|جدول[ه]?\s+زمني[ه]?|ترتيب\s+المهام)/.test(norm)) return true;

  // 5) Timezone conversions (EN + AR)
  if (/\b(?:time\s*zone|timezone)\b/i.test(norm)) return true;
  if (/\b(?:UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|CET|CEST|EET|EEST|IST|JST|KST|AEST|BST)\b/.test(norm)
    && (/(?:\d{1,2}:\d{2}|[+-]\s*\d|\b(?:am|pm|convert|time|what\s+time)\b)/i.test(norm)
      || (norm.match(/\b(?:UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|CET|CEST|EET|EEST|IST|JST|KST|AEST|BST)\b/g) || []).length >= 2)) return true;
  if (/(فرق\s+التوقيت|تحويل\s+(?:الوقت|الساع[ه]?|التوقيت)|منطق[ه]?\s+زمني[ه]?|توقيت\s+(?:القاهر[ه]?|الرياض|دبي|لندن|نيويورك|طوكيو|جرينتش|محلي|عالمي)|بتوقيت\s+(?:القاهر[ه]?|الرياض|دبي|لندن|نيويورك|طوكيو|جرينتش|utc|gmt)|(?:الساع[ه]?\s+كام|كم\s+الساع[ه]?)\s+في)/i.test(norm)) return true;

  // 6) Rounding rules (EN + AR)
  if (/\b(?:round(?:ed|ing)?\s+(?:up|down|off|to|half)|nearest\s+(?:\d+|cent|penny|dollar|integer|whole|tenth|hundredth|multiple|ten|hundred)|decimal\s+places?|significant\s+figures?|sig\s*figs?|banker'?s?\s+rounding|half[- ]up|half[- ]even|ceil(?:ing)?|truncate\s+to)\b/i.test(norm)) return true;
  if (/(قرب|تقريب|لأقرب|لاقرب|خانتين\s+عشريتين|خانات\s+عشري[ه]?|منزل[ه]?\s+عشري[ه]?|منازل\s+عشري[ه]?|أرقام\s+معنوي[ه]?|ارقام\s+معنوي[ه]?|عدد\s+صحيح|بدون\s+كسور)/.test(norm)) return true;

  // 7) Numeric follow-up constraint tasks (EN + AR)
  if (/\b(?:recalculate|recompute|redo\s+the\s+calculation|return\s+only\s+the\s+number|output\s+only\s+the\s+(?:final\s+)?number|strictly\s+numeric)\b/i.test(norm)) return true;
  if (hasDigit && /\b(?:what\s+if|now\s+assume|instead|change\s+.{1,30}\s+to|update\s+.{1,30}\s+to|at\s+most|at\s+least|no\s+more\s+than|no\s+less\s+than|budget\s+of|cap\s+of|limit\s+of|constraint|maximum|minimum|double\s+that|half\s+of\s+that|previous\s+result)\b/i.test(norm)) return true;
  if (/(أعد\s+الحساب|اعد\s+الحساب|احسب\s+(?:تاني|ثاني|مجددا|مرة\s+أخرى|مره\s+اخرى)|بناء\s+على\s+(?:النتيج[ه]?|الرقم|الحساب)\s+السابق|(?:الرقم|الناتج)\s+النهائي|فقط\s+(?:الرقم|الناتج)|رقم\s+فقط)/.test(norm)) return true;
  if (hasDigit && /(لو\s+غيرنا|لو\s+خلينا|لو\s+فرضنا|بافتراض|افترض\s+(?:ان|أن)|بدل\s+(?:من\s+)?\d|بحد\s+(?:اقصى|أقصى|ادنى|أدنى)|لا\s+يزيد\s+عن|لا\s+يقل\s+عن|ميزاني[ه]?|قيد|قيود)/.test(norm)) return true;

  return false;
}

export function classifyMeshTaskClass({ task = '', mode = 'router', hasImages = false } = {}) {
  if (hasImages) return 'vision';
  const normalizedMode = String(mode || '').toLowerCase();
  const sample = String(task || '').replace(/ة/g, 'ه').replace(/[\u064b-\u0652]/g, '');
  if (normalizedMode === 'council' || /\b(?:prove|theorem|math|architecture|compare tradeoffs|deep analysis|design doc|reason)\b/i.test(sample)
    || /(برهن|نظريه|معادله|احسب\s+احتمال|احتمالات|رياضيات|تفاضل|تكامل|اشتقاق|حل\s+المساله|استنتج)/.test(sample)) {
    return 'reasoning';
  }
  if (normalizedMode === 'builder-reviewer' || /\b(?:code|refactor|bug|patch|typescript|javascript|python|sql|test|regex|function|class|stack trace)\b/i.test(sample)
    || /(كود|برمج|داله|بايثون|خطأ\s*برمجي|صلّح|اصلاح|إصلاح|سكربت|بوت|مشكلة|خطأ|عطل|لا يعمل|مش شغال)/.test(sample)
    || /\b(?:eshra7|sal7|code)\b/i.test(sample)) {
    return 'coding';
  }
  if (isStructuredReasoningTask(sample)) return 'reasoning';
  return 'high-volume';
}

export function classifyTaskRoute(task, media = null) {
  const rawText = typeof task === 'object' && task !== null ? String(task.task ?? '') : String(task ?? '');
  const text = rawText.replace(/ة/g, 'ه');
  // Root fix: a text payload object is NOT media. Previously every
  // Telegram text carried media:{type:'text'} and Boolean(media) forced
  // multimodal/zai-first for all general chat, killing coding/research
  // routing and the council. Mentioning a photo in text is not media.
  const hasMedia = Boolean(media && ((media.type && !['text', 'attachment'].includes(String(media.type).toLowerCase())) || media.file_id));
  const mode = typeof task === 'object' && task ? task.mode : '';
  const meshClass = classifyMeshTaskClass({ task: text, mode, hasImages: false });
  const explicitResearch = /\b(research|investigate|sources|survey|literature|deep analysis)\b/i.test(text)
    || /(ابحث|مصادر|مراجع|دراسات|أدبيات|دوّر\s+على|بحث\s+معمق)/.test(text);
  const taskClass = hasMedia ? 'multimodal'
    : /\b(council|debate|multiple agents|multi-agent)\b/i.test(`${mode} ${text}`)
      || /(مجلس\s+الوكلاء|مناظرة|وكيلين|يصوتوا)/.test(text) ? 'council'
      : meshClass === 'coding' ? 'coding'
        : explicitResearch ? 'research'
          : meshClass === 'reasoning' ? 'reasoning' : 'fast';
  const providers = taskClass === 'coding' || taskClass === 'reasoning' ? ['gemini', 'zai', 'groq', 'cohere', 'ovhcloud', 'kilo', 'workers-ai']
    : taskClass === 'research' || taskClass === 'council' ? ['gemini', 'cohere', 'zai', 'groq', 'ovhcloud', 'kilo', 'workers-ai']
      : taskClass === 'multimodal' ? ['gemini', 'zai', 'workers-ai']
        : /[\u0600-\u06ff]/u.test(text) ? ['gemini', 'zai', 'groq', 'cohere', 'ovhcloud', 'kilo', 'workers-ai'] : ['groq', 'gemini', 'zai', 'ovhcloud', 'kilo', 'workers-ai'];
  return { taskClass, preferMultiAgent: taskClass === 'council' || taskClass === 'research', maxTimeoutMs: taskClass === 'fast' ? 9000 : 22000, providers };
}

export function selectHealthyProviders(candidates, healthMap = {}, now = Date.now()) {
  return orderProvidersWithHalfOpen(candidates, healthMap, now).healthy;
}

export function updateLatencyEwma(prevMs, sampleMs) {
  const sample = Math.max(0, Number(sampleMs) || 0);
  const prev = Number(prevMs);
  return Number.isFinite(prev) && prev > 0 ? prev * 0.8 + sample * 0.2 : sample;
}

export function buildCacheStablePrompt({ staticSystem = '', coreMemory = '', retrievedDocs = '', dynamicContext = '' } = {}) {
  return [staticSystem, coreMemory, retrievedDocs, dynamicContext].map(value => String(value ?? '')).filter(Boolean).join('\n\n');
}

export async function fetchOpenAlexContext({ query, env = {}, fetchImpl = safeFetch } = {}) {
  if (typeof env.OPENALEX_API_KEY !== 'string' || !env.OPENALEX_API_KEY.trim()) return '';
  const search = typeof query === 'string' ? query.trim() : '';
  if (!search || !(/\b(research|academic|study|studies|paper|papers|scientific|evidence|source|sources|citation|citations|factual|fact-check|literature|scholar|journal|theory|history|statistics|citation|doi)\b/i.test(search)
    || /(ابحث|مصادر|دراسات|أدبيات|منشور|مراجع)/.test(search))) return '';
  try {
    const url = new URL(assertMeshProviderUrl('https://api.openalex.org/works', 'api.openalex.org'));
    url.searchParams.set('search', search.slice(0, 500));
    url.searchParams.set('per-page', '3');
    url.searchParams.set('select', 'title,publication_year,doi,open_access');
    // N139: API key in a header, never in the URL query string.
    // Bearer shape verified against OpenAlex docs (help.openalex.org/
    // api/authentication: api_key param OR Authorization: Bearer,
    // identical). Fail-closed to '' on any non-OK response.
    const response = await fetchImpl(url.toString(), { method: 'GET', redirect: 'manual', headers: { authorization: `Bearer ${env.OPENALEX_API_KEY.trim()}` }, signal: AbortSignal.timeout(6000) });
    if (!response?.ok) {
      await response?.body?.cancel?.().catch(() => {});
      return '';
    }
    const data = JSON.parse(new TextDecoder().decode(await safeResponseBytes(response, 256 * 1024)));
    if (!Array.isArray(data?.results)) return '';
    return data.results.slice(0, 3).flatMap(item => {
      const title = typeof item?.title === 'string' ? item.title.replace(/[\r\n\s]+/g, ' ').trim().slice(0, 240) : '';
      if (!title) return [];
      const year = Number.isInteger(item.publication_year) ? String(item.publication_year) : 'n.d.';
      const rawDoi = typeof item.doi === 'string' ? item.doi : '';
      const doi = /^https?:\/\/doi\.org\//i.test(rawDoi) ? rawDoi.replace(/^https?:\/\/doi\.org\//i, '') : rawDoi;
      const safeDoi = /^10\.\d{4,9}\/[-._;()/:A-Z0-9]+$/i.test(doi) ? ` - ${doi.slice(0, 180)}` : '';
      return [`- [${title}] (${year})${safeDoi}`];
    }).join('\n');
  } catch {
    return '';
  }
}

function getMeshSecrets(env = {}) {
  return [
    env.ZAI_API_KEY,
    env.NVIDIA_NIM_API_KEY,
    env.SAMBANOVA_API_KEY,
    env.GROQ_API_KEY,
    env.GEMINI_API_KEY,
    env.OVHCLOUD_API_KEY,
    env.LLM7_API_KEY,
    env.SILICONFLOW_API_KEY,
    env.MODELSCOPE_API_KEY,
    env.MISTRAL_API_KEY, env.HF_TOKEN, env.OLLAMA_API_KEY, env.ROUTEWAY_API_KEY,
    env.BAZAARLINK_API_KEY, env.ORCAROUTER_API_KEY, env.UNOROUTER_API_KEY,
    env.AGNES_API_KEY, env.LONGCAT_API_KEY, env.CHEAPLLM_API_KEY, env.KILO_API_KEY,
    env.BRIDGE_MASTER_TOKEN, env.BRIDGE_DAEMON_TOKEN, env.BRIDGE_JOB_CALLBACK_TOKEN, env.BRIDGE_INTERNAL_DO_TOKEN, env.BRIDGE_INTERNAL_MCP_TOKEN, env.BRIDGE_MESH_RELAY_TOKEN, env.CLOUD_CALLBACK_SECRET, env.OPENCLAW_API_TOKEN,
    env.CF_WEBHOOK_SHARED_SECRET, env.COHERE_API_KEY, env.OPENALEX_API_KEY,
    env.OPENCLAW_HOOKS_TOKEN, env.GITHUB_WEBHOOK_SECRET, env.INSTINCT_WEBHOOK_SECRET,
    env.SLACK_BOT_TOKEN, env.TELEGRAM_BOT_TOKEN, env.NOTION_TOKEN, env.LINEAR_API_KEY,
  ].map(v => (typeof v === 'string' ? v.trim() : '')).filter(v => v.length >= 6);
}

function createMeshError(message, { provider, httpStatus = null, isProviderFault = true } = {}) {
  const err = new Error(message);
  err.provider = provider;
  if (httpStatus !== null) err.httpStatus = httpStatus;
  err.isProviderFault = isProviderFault;
  return err;
}

function computeBackoffMs(attempt, retryAfterHeader, baseDelayMs = 400, maxDelayMs = 4000, rand = Math.random) {
  const retryAfterSec = Number(retryAfterHeader);
  if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
    return Math.min(maxDelayMs, Math.max(100, Math.round(retryAfterSec * 1000)));
  }
  const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(attempt, 6)));
  return Math.max(100, Math.round(exp * (0.5 + 0.5 * rand())));
}

function pickPreferredSambaNovaModel(modelIds = [], taskClass = 'high-volume') {
  const filtered = modelIds
    .filter(id => typeof id === 'string' && id.trim() && !/embed|whisper|audio|tts|guard/i.test(id))
    .map(id => id.trim());
  if (filtered.length === 0) return [];
  const preference = taskClass === 'reasoning'
    ? [/deepseek-r1/i, /deepseek/i, /qwen3/i, /llama-3\.3-70b/i, /llama/i, /gpt-oss/i, /glm-5\.3/i]
    : taskClass === 'coding'
      ? [id => { const l = id.toLowerCase(); const qi = l.indexOf('qwen'); return (qi !== -1 && l.indexOf('coder', qi + 4) !== -1) || l.includes('qwen3'); }, /deepseek-v3|deepseek/i, /glm-5\.3/i, /gpt-oss/i, /llama-3\.3-70b/i, /llama/i]
      : [/minimax/i, /glm-5\.3/i, /gemma-4/i, /llama-3\.3-70b|llama-4/i, /qwen/i, /deepseek/i, /llama/i, /gpt-oss/i];
  const ranked = [];
  for (const rx of preference) {
    for (const id of filtered) {
      if ((typeof rx === 'function' ? rx(id) : rx.test(id)) && !ranked.includes(id)) ranked.push(id);
    }
  }
  for (const id of filtered) {
    if (!ranked.includes(id)) ranked.push(id);
  }
  return ranked.slice(0, 4);
}

export async function discoverSambaNovaModels({
  apiKey,
  fetchImpl = fetch,
  timeoutMs = 15_000,
  now = Date.now,
  cacheTtlMs = 5 * 60_000,
  taskClass = 'high-volume',
} = {}) {
  // N139: cache key is a hash of the full key, never a key prefix.
  const keyDigest = apiKey
    ? [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(apiKey)))].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16)
    : 'anon';
  const keyHash = `${keyDigest}:${taskClass}`;
  const cached = sambaNovaCache.get(keyHash);
  if (cached && cached.expiresAt > now()) return cached.models;

  const cfg = MESH_PROVIDER_CONFIGS.sambanova;
  const modelsUrl = assertMeshProviderUrl(cfg.modelsUrl, cfg.allowedHost);
  const res = await fetchImpl(modelsUrl, {
    method: 'GET',
    headers: {
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      accept: 'application/json',
    },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    await res?.body?.cancel?.().catch(() => {});
    throw createMeshError(`sambanova /models HTTP ${res.status}`, { provider: 'sambanova', httpStatus: res.status });
  }
  const payload = await readBoundedJson(res); // N139 capped body
  const rawIds = Array.isArray(payload?.data)
    ? payload.data.map(item => item?.id).filter(Boolean)
    : [];
  const models = pickPreferredSambaNovaModel(rawIds, taskClass);
  if (models.length > 0) {
    sambaNovaCache.set(keyHash, { models, expiresAt: now() + cacheTtlMs });
  }
  return models;
}

export function clearMeshDiscoveryCache() {
  sambaNovaCache.clear();
}

// N139: provider response bodies are size-capped before parsing.
async function readBoundedText(res, cap = 256 * 1024) {
  if (res?.body?.getReader) return new TextDecoder().decode(await safeResponseBytes(res, cap));
  const declared = Number(res?.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    await res?.body?.cancel?.().catch(() => {});
    throw new Error('Response exceeds size limit');
  } // round13w fallback cap precheck
  const text = await res.text().catch(() => '');
  if (typeof text === 'string' && text.length > cap) throw new Error('Response exceeds size limit');
  return text ?? '';
}
async function readBoundedJson(res, cap = 256 * 1024) {
  try { return JSON.parse(await readBoundedText(res, cap)); } catch { return {}; }
}

async function resolveProviderModels(providerId, { env = {}, model = null, taskClass = 'high-volume', fetchImpl = fetch, timeoutMs = 15_000, userLang = null } = {}) {
  if (typeof model === 'string' && model.trim()) return [assertMeshModelAllowed(providerId, model, env)];
  const envOverrideMap = {
    zai: env.ZAI_MODEL,
    'nvidia-nim': env.NVIDIA_NIM_MODEL,
    sambanova: env.SAMBANOVA_MODEL,
    cohere: env.COHERE_MODEL,
    groq: env.GROQ_MODEL,
    ovhcloud: env.OVHCLOUD_MODEL,
    llm7: env.LLM7_MODEL,
    siliconflow: env.SILICONFLOW_MODEL,
    modelscope: env.MODELSCOPE_MODEL,
    mistral: env.MISTRAL_MODEL,
    huggingface: env.HF_MODEL,
    ollama: env.OLLAMA_MODEL,
    routeway: env.ROUTEWAY_MODEL,
    bazaarlink: env.BAZAARLINK_MODEL,
    orcarouter: env.ORCAROUTER_MODEL,
    unorouter: env.UNOROUTER_MODEL,
    agnes: env.AGNES_MODEL,
    longcat: env.LONGCAT_MODEL,
    cheapllm: env.CHEAPLLM_MODEL,
    kilo: env.KILO_MODEL,
  };
  const envModel = envOverrideMap[providerId];
  if (typeof envModel === 'string' && envModel.trim()) return [assertMeshModelAllowed(providerId, envModel, env)];

  const cfg = MESH_PROVIDER_CONFIGS[providerId];
  if (!cfg) return [];
  if (providerId === 'sambanova' && env.SAMBANOVA_API_KEY) {
    try {
      const discovered = await discoverSambaNovaModels({
        apiKey: env.SAMBANOVA_API_KEY,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 10_000),
        taskClass,
      });
      // F3: discovery may list paid/unknown-cost models; only the $0
      // allowlist may be invoked, else fall back to configured defaults.
      const allowedDiscovered = discovered.filter(name => isMeshModelAllowed(providerId, name, env));
      if (allowedDiscovered.length > 0) return allowedDiscovered;
    } catch {
      // Fall back safely to configured SambaNova default list on transient discovery issues.
    }
  }
  const baseModels = cfg.defaultModels[taskClass] || cfg.defaultModels.text || [];
  if (String(userLang || '').toLowerCase().startsWith('ar') && baseModels.length > 1) {
    const cleanFirst = baseModels.filter(id => !/nemotron/i.test(id));
    const leakyLast = baseModels.filter(id => /nemotron/i.test(id));
    return [...cleanFirst, ...leakyLast];
  }
  return baseModels;
}

export const MAX_EDGE_SUBREQUESTS = 45;

export function createSubrequestBudget(limit = MAX_EDGE_SUBREQUESTS) {
  const numeric = Number(limit);
  const cap = Math.max(0, Math.min(MAX_EDGE_SUBREQUESTS, Number.isFinite(numeric) ? Math.trunc(numeric) : MAX_EDGE_SUBREQUESTS));
  return { limit: cap, remaining: cap, consumed: 0 };
}

export function consumeSubrequest(budget, count = 1) {
  if (!budget || typeof budget !== 'object') return true;
  const n = Math.max(1, Math.trunc(Number(count) || 1));
  const hasRemaining = typeof budget.remaining === 'number' && Number.isFinite(budget.remaining);
  const hasRemSub = typeof budget.remainingSubrequests === 'number' && Number.isFinite(budget.remainingSubrequests);
  const rawCurrent = hasRemaining ? budget.remaining : (hasRemSub ? budget.remainingSubrequests : MAX_EDGE_SUBREQUESTS);
  const current = Math.min(MAX_EDGE_SUBREQUESTS, Math.max(0, rawCurrent));
  if (current < n) return false;
  const next = current - n;
  if (hasRemaining || !hasRemSub) budget.remaining = next;
  if (hasRemSub) budget.remainingSubrequests = next;
  budget.consumed = (Number.isFinite(budget.consumed) ? budget.consumed : 0) + n;
  return true;
}

const BUDGETED_FETCH_MAP = new WeakMap();

export function createBudgetedFetch(fetchImpl = fetch, budget = null) {
  if (!budget || typeof budget !== 'object') return fetchImpl;
  const existingBudget = BUDGETED_FETCH_MAP.get(fetchImpl);
  if (existingBudget === budget) return fetchImpl;
  const wrapped = async (input, init) => {
    if (!consumeSubrequest(budget, 1)) {
      throw createMeshError('Subrequest budget exhausted', { provider: 'edge-budget', isProviderFault: false });
    }
    return fetchImpl(input, init);
  };
  BUDGETED_FETCH_MAP.set(wrapped, budget);
  return wrapped;
}

export function stripHtmlBlockLinear(html, tagNames = ['script', 'style']) {
  const tags = Array.isArray(tagNames) ? tagNames : [tagNames];
  let current = String(html ?? '');
  for (const rawTag of tags) {
    const tag = String(rawTag ?? '').toLowerCase();
    if (!tag) continue;
    const lower = current.toLowerCase();
    const openToken = `<${tag}`;
    const closeToken = `</${tag}`;
    let out = '';
    let pos = 0;
    while (pos < current.length) {
      const start = lower.indexOf(openToken, pos);
      if (start === -1) {
        out += current.slice(pos);
        break;
      }
      const nextChar = lower[start + openToken.length] || '';
      if (nextChar && !/[\s>/]/.test(nextChar)) {
        out += current.slice(pos, start + openToken.length);
        pos = start + openToken.length;
        continue;
      }
      out += current.slice(pos, start) + ' ';
      const openEnd = lower.indexOf('>', start + openToken.length);
      if (openEnd === -1) break;
      const closeStart = lower.indexOf(closeToken, openEnd + 1);
      if (closeStart === -1) break;
      const closeEnd = lower.indexOf('>', closeStart + closeToken.length);
      pos = closeEnd === -1 ? current.length : closeEnd + 1;
    }
    current = out;
  }
  return current;
}

function stripHtmlTagsLinear(html, tagReplacement = ' ') {
  const s = String(html ?? '');
  let out = '';
  let inTag = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '<') {
      if (!inTag && tagReplacement) out += tagReplacement;
      inTag = true;
    } else if (ch === '>') {
      if (inTag) {
        inTag = false;
      } else {
        out += ch;
      }
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

function extractTitleTagLinear(html) {
  const s = String(html ?? '');
  const lower = s.toLowerCase();
  const start = lower.indexOf('<title');
  if (start === -1) return '';
  const openEnd = lower.indexOf('>', start + 6);
  if (openEnd === -1) return '';
  const closeStart = lower.indexOf('</title>', openEnd + 1);
  if (closeStart === -1) return '';
  return s.slice(openEnd + 1, closeStart);
}

export async function invokeOpenAiMeshProvider(providerId, {
  task,
  mode = 'router',
  messages = null,
  env = {},
  model = null,
  taskClass = 'high-volume',
  fetchImpl = fetch,
  timeoutMs = null,
  deadline = null,
  max429Retries = 2,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
  temperature = 0.2,
  maxTokens = 2048,
  messages: suppliedMessages = null,
  signal = null,
  maxModels = null,
  budget = null,
  userLang = null,
} = {}) {
  if (BLOCKED_PAID_OR_EXCLUDED_PROVIDERS.includes(String(providerId).toLowerCase())) {
    throw createMeshError(`Provider ${providerId} is excluded by $0 zero-card policy`, {
      provider: providerId,
      isProviderFault: false,
    });
  }
  const cfg = MESH_PROVIDER_CONFIGS[providerId];
  if (!cfg) {
    throw createMeshError(`Unsupported mesh provider: ${providerId}`, { provider: providerId, isProviderFault: false });
  }
  if (!isMeshProviderCostAllowed(providerId, env)) {
    throw createMeshError(`Provider ${providerId} has unknown cost tier and is excluded by $0 policy (opt in via MESH_ALLOW_UNKNOWN_COST_PROVIDERS)`, { provider: providerId, isProviderFault: false });
  }
  const rawKey = typeof env[cfg.envKey] === 'string' ? env[cfg.envKey].trim() : '';
  const keylessEnabled = cfg.allowKeyless === true && cfg.keylessFlag && String(env[cfg.keylessFlag] || '') === '1';
  if (!rawKey && !keylessEnabled) {
    throw createMeshError(`${cfg.envKey} is not configured`, { provider: providerId, isProviderFault: true });
  }
  // Round3 $0/cost bound: exported entry point must not forward an
  // unbounded max_tokens/temperature to a provider.
  const boundedMaxTokens = Math.min(8192, Math.max(1, Math.trunc(Number(maxTokens)) || 2048));
  const boundedTemperature = Number.isFinite(Number(temperature)) ? Math.min(2, Math.max(0, Number(temperature))) : 0.2;
  // Track-B round3: retry/timeout burn bounds at the same entry point
  // (cfg timeouts are <=60s; existing callers use <=3 retries).
  const boundedRetries = Math.min(3, Math.max(0, Math.trunc(Number(max429Retries)) || 0));
  const effectiveUrl = assertMeshProviderUrl(cfg.endpoint, cfg.allowedHost);
  const configuredTimeout = Math.min(120_000, Math.max(1, Number(timeoutMs ?? cfg.timeoutMs) || cfg.timeoutMs));
  const remainingBudget = () => Number.isFinite(deadline) ? deadline - Date.now() : Infinity;
  const resolveTimeout = () => {
    const remaining = remainingBudget();
    if (remaining <= 50) return 0;
    return Number.isFinite(deadline)
      ? Math.max(1, Math.min(configuredTimeout, remaining - 50))
      : Math.max(1000, configuredTimeout);
  };
  const resolvedTimeout = resolveTimeout();
  if (resolvedTimeout <= 0) {
    throw createMeshError(`${providerId} deadline exhausted`, { provider: providerId, isProviderFault: true });
  }
  const effectiveUserLang = inferMeshUserLang(userLang, task, suppliedMessages);
  const activeBudget = budget && typeof budget === 'object' ? budget : createSubrequestBudget(MAX_EDGE_SUBREQUESTS);
  const guardedFetch = createBudgetedFetch(fetchImpl, activeBudget);
  const resolvedModels = await resolveProviderModels(providerId, { env, model, taskClass, fetchImpl: guardedFetch, timeoutMs: resolvedTimeout, userLang: effectiveUserLang });
  const candidateModels = Number.isInteger(maxModels) && maxModels > 0
    ? resolvedModels.slice(0, maxModels)
    : resolvedModels;
  if (candidateModels.length === 0) {
    throw createMeshError(`${providerId} has no candidate models`, { provider: providerId, isProviderFault: true });
  }

  const chatMessages = Array.isArray(suppliedMessages) && suppliedMessages.length > 0
    ? suppliedMessages
    : [
        { role: 'system', content: `Follow instructions accurately and concisely (mode=${mode}). Never invent unverified tool results.` },
        { role: 'user', content: String(task ?? '') },
      ];

  const secrets = getMeshSecrets(env);
  let lastError = null;
  const startedAt = Date.now();

  for (const selectedModel of candidateModels) {
    for (let attempt = 0; attempt <= boundedRetries; attempt += 1) {
      const attemptTimeout = resolveTimeout();
      if (attemptTimeout <= 0) break;
      let res;
      try {
        res = await guardedFetch(effectiveUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(rawKey ? { authorization: `Bearer ${rawKey}` } : {}),
          },
          redirect: 'manual',
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(attemptTimeout)]) : AbortSignal.timeout(attemptTimeout),
          body: JSON.stringify({
            model: selectedModel,
            messages: chatMessages,
            temperature: boundedTemperature,
            max_tokens: boundedMaxTokens,
            stream: false,
          }),
        });
      } catch (err) {
        if (err?.provider === 'edge-budget') throw err;
        const cleanMsg = redactSensitiveText(err?.message ?? String(err), secrets, 300);
        lastError = createMeshError(`${providerId} (${selectedModel}) network error: ${cleanMsg}`, {
          provider: providerId,
          isProviderFault: true,
        });
        if (attempt < boundedRetries) {
          const remaining = remainingBudget();
          if (remaining <= 50) break;
          const waitMs = Math.min(computeBackoffMs(attempt, null, 300, 2000, random), Math.max(0, remaining - 50));
          if (waitMs <= 0) break;
          await sleep(waitMs);
          continue;
        }
        break;
      }

      const rawText = await readBoundedText(res).catch(() => ''); // N139 capped
      let data = null;
      try { data = rawText ? JSON.parse(rawText) : null; } catch { /* non-fatal: keep null data when provider returns non-JSON body */ }

      if (res.ok) {
        // Root fix: HTTP 200 is not success. Reject error/truncation/
        // refusal envelopes before content, else health is poisoned.
        const choice = data?.choices?.[0] ?? {};
        const envelopeError = data?.success === false || (data?.error && (typeof data.error !== 'object' || Object.keys(data.error).length))
          || choice?.message?.refusal || (choice?.finish_reason && choice.finish_reason !== 'stop');
        if (envelopeError) {
          lastError = createMeshError(`${providerId} (${selectedModel}) returned error/truncated/refusal envelope (finish_reason=${choice?.finish_reason ?? 'n/a'})`, { provider: providerId, httpStatus: res.status, isProviderFault: true });
          break;
        }
        const content = choice?.message?.content ?? choice?.text ?? '';
        const rawOutput = typeof content === 'string'
          ? content.trim()
          : Array.isArray(content)
            ? content.map(part => part?.text ?? '').join('').trim()
            : '';
        if (!rawOutput) {
          lastError = createMeshError(`${providerId} (${selectedModel}) returned empty completion`, {
            provider: providerId,
            httpStatus: res.status,
            isProviderFault: true,
          });
          break;
        }
        const output = stripReasoningLeak(rawOutput, { userLang: effectiveUserLang });
        if (!output || isCorruptedReasoningOutput(rawOutput, effectiveUserLang)) {
          lastError = createMeshError(`${providerId} (${selectedModel}) returned corrupted reasoning output`, {
            provider: providerId,
            httpStatus: res.status,
            isProviderFault: true,
          });
          break;
        }
        return {
          provider: providerId,
          model: typeof data?.model === 'string' && data.model ? data.model : selectedModel,
          requested_model: selectedModel,
          ...(data?.usage && typeof data.usage === 'object' ? { usage: data.usage } : {}),
          executionPlane: 'cloudflare-edge',
          output,
          latencyMs: Date.now() - startedAt,
        };
      }

      const apiMsg = redactSensitiveText(data?.error?.message || data?.message || rawText.slice(0, 240), secrets, 240);
      lastError = createMeshError(
        `${providerId} (${selectedModel}) HTTP ${res.status}${apiMsg ? `: ${apiMsg}` : ''}`,
        { provider: providerId, httpStatus: res.status, isProviderFault: true },
      );
      // Fast-fail oversized 413 requests straight to next provider without burning retries.
      if (res.status === 413) {
        throw lastError;
      }
      if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < boundedRetries) {
        const remaining = remainingBudget();
        if (remaining <= 50) break;
        const waitMs = computeBackoffMs(attempt, res.headers?.get?.('retry-after'), 400, 3500, random);
        const delayMs = Math.min(waitMs, Math.max(0, remaining - 50));
        if (delayMs <= 0) break;
        await sleep(delayMs);
        continue;
      }
      // Model-specific overload 429 or 404/400 should try the next fallback model on the same provider.
      if (res.status === 404 || res.status === 400 || (res.status === 429 && /overload|busy|capacity|high demand/i.test(apiMsg))) break;
      // Auth/account-wide 401/403 or exhausted last model on this provider -> fail over to next provider in cascade.
      if (res.status === 401 || res.status === 403 || res.status === 429) {
        throw lastError;
      }
      break;
    }
  }

  throw lastError ?? createMeshError(`${providerId} failed`, { provider: providerId, isProviderFault: true });
}

// F14: per-provider cascade timeout is the provider's configured
// timeout bounded by the remaining cascade budget — not a flat 8s cap
// that systematically timed out 30-60s-configured reasoning models.
export function cascadeProviderTimeoutMs({ timeoutMs = null, providerTimeoutMs = null, remainingMs } = {}) {
  const configured = Number(timeoutMs ?? providerTimeoutMs ?? 8000);
  return Math.max(1, Math.min(Number.isFinite(configured) && configured > 0 ? configured : 8000, Number(remainingMs) || 1));
}

const HALF_OPEN_PROBES_IN_FLIGHT = new Set();
export async function executeLlmMeshCascade({
  task,
  mode = 'router',
  env = {},
  preferredProviders = null,
  hasImages = false,
  model = null,
  fetchImpl = fetch,
  timeoutMs = null,
  max429Retries = 2,
  signal = null,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  random = Math.random,
  messages = null,
  totalBudgetMs = 22_000,
  healthMap = {},
  onProviderAttempt = null,
  allowFallbackProviders = false,
  singleAttempt = false,
  budget = null,
  userLang = null,
} = {}) {
  const effectiveUserLang = inferMeshUserLang(userLang, task, messages);
  const activeBudget = budget && typeof budget === 'object' ? budget : createSubrequestBudget(MAX_EDGE_SUBREQUESTS);
  const route = classifyTaskRoute(task, hasImages ? { type: 'image' } : null);
  const taskClass = classifyMeshTaskClass({ task, mode, hasImages });
  const baseOrder = TASK_CLASS_CASCADES[taskClass] || route.providers || TASK_CLASS_CASCADES['high-volume'];
  const allowedOrder = effectiveUserLang.startsWith('ar')
    ? [...baseOrder.filter(id => id !== 'nvidia-nim' && id !== 'kilo'), ...baseOrder.filter(id => id === 'nvidia-nim' || id === 'kilo')]
    : baseOrder;
  // N139: preferredProviders is an allowlist (pin), not an ordering
  // hint. Task data goes only to listed providers unless the caller
  // explicitly widens with allowFallbackProviders: true. Listed
  // providers outside the task-class cascade are still honored (pin
  // wins over cascade membership), except blocked/unknown-cost ones.
  const order = Array.isArray(preferredProviders) && preferredProviders.length > 0
    ? [...new Set(preferredProviders.filter(id => MESH_PROVIDER_CONFIGS[id])),
       ...(allowFallbackProviders ? allowedOrder.filter(id => !preferredProviders.includes(id)) : [])]
    : allowedOrder;

  const secrets = getMeshSecrets(env);
  const failures = [];

  const deadline = Date.now() + Math.max(1, Number(totalBudgetMs) || 22_000);
  // Circuit breaker: healthy providers first; if every candidate is
  // ejected (cooling down), admit exactly one half-open probe (the
  // earliest-expiring ejection) instead of failing with a misleading
  // "no keys configured" while keyed providers sit in cooldown.
  // Phase0: eligibility ($0 blocked / unknown-cost) is decided BEFORE
  // half-open selection, so an ineligible cooled provider can never
  // consume the single probe slot while an eligible one waits.
  const eligibleOrder = [];
  for (const providerId of order) {
    if (BLOCKED_PAID_OR_EXCLUDED_PROVIDERS.includes(String(providerId).toLowerCase())) {
      failures.push(`${providerId}: blocked by $0 budget policy`);
      continue;
    }
    const cfg = MESH_PROVIDER_CONFIGS[providerId];
    const hasKey = Boolean(cfg && typeof env[cfg.envKey] === 'string' && env[cfg.envKey].trim());
    const hasKeyless = Boolean(cfg?.allowKeyless && cfg?.keylessFlag && String(env[cfg.keylessFlag] || '') === '1');
    if (!cfg || (!hasKey && !hasKeyless)) {
      continue;
    }
    if (!isMeshProviderCostAllowed(providerId, env)) {
      failures.push(`${providerId}: unknown cost tier, excluded by $0 policy`);
      continue;
    }
    eligibleOrder.push(providerId);
  }
  const hasPreferred = Array.isArray(preferredProviders) && preferredProviders.length > 0;
  const preferredSet = hasPreferred ? new Set(preferredProviders) : null;
  const { order: rawHealthyOrder, cooled: cooledProviders, half_open_probe: halfOpenProbe } =
    selectBalancedProviderOrder(eligibleOrder, {
      healthMap,
      now: Date.now(),
      taskClass,
      userLang: effectiveUserLang,
      pinned: hasPreferred && !allowFallbackProviders,
      random,
    });
  const healthyOrder = (hasPreferred && allowFallbackProviders && !halfOpenProbe && rawHealthyOrder.length > 1)
    ? [
        ...rawHealthyOrder.filter(id => preferredSet.has(id)),
        ...rawHealthyOrder.filter(id => !preferredSet.has(id)),
      ]
    : rawHealthyOrder;
  // Probe lease: concurrent cascades must not stampede the single
  // half-open probe; released in finally on every exit path.
  let probeLease = null;
  if (halfOpenProbe) {
    if (HALF_OPEN_PROBES_IN_FLIGHT.has(halfOpenProbe)) {
      throw createMeshError(`All configured $0 LLM mesh providers are cooling down (circuit open; half-open probe already in flight): ${halfOpenProbe}`, { provider: 'llm-mesh', isProviderFault: true });
    }
    HALF_OPEN_PROBES_IN_FLIGHT.add(halfOpenProbe); probeLease = halfOpenProbe;
  }
  try {
  const healthFor = id => (healthMap instanceof Map ? healthMap.get(id) : healthMap?.[id]);
  for (const providerId of healthyOrder) {
    if (Date.now() >= deadline) break;
    const isHalfOpenProbe = halfOpenProbe !== null && providerId === halfOpenProbe;
    const cfg = MESH_PROVIDER_CONFIGS[providerId];
    const hasKey = Boolean(cfg && typeof env[cfg.envKey] === 'string' && env[cfg.envKey].trim());
    const hasKeyless = Boolean(cfg?.allowKeyless && cfg?.keylessFlag && String(env[cfg.keylessFlag] || '') === '1');
    if (!cfg || (!hasKey && !hasKeyless)) {
      continue;
    }
    const attemptStartedAt = Date.now();
    try {
      const result = await invokeOpenAiMeshProvider(providerId, {
        task,
        mode,
        messages,
        env,
        model,
        taskClass,
        fetchImpl,
        timeoutMs: cascadeProviderTimeoutMs({ timeoutMs, providerTimeoutMs: MESH_PROVIDER_CONFIGS[providerId]?.timeoutMs, remainingMs: deadline - Date.now() - 50 }),
        deadline,
        max429Retries: (isHalfOpenProbe || singleAttempt) ? 0 : max429Retries,
        maxModels: (isHalfOpenProbe || singleAttempt) ? 1 : null,
        signal,
        sleep,
        random,
        budget: activeBudget,
        userLang: effectiveUserLang,
      });
      const okLatencyMs = Date.now() - attemptStartedAt;
      recordProviderDispatch(providerId, { now: attemptStartedAt, ok: true, latencyMs: okLatencyMs });
      try { onProviderAttempt?.({ provider: providerId, ok: true, latency_ms: okLatencyMs, status: 'succeeded', cooldown_until: 0, last_error: null }); } catch { /* non-fatal: provider health callback failure must not abort cascade */ }
      return { ...result, taskClass, cascadeTried: [...failures.map(f => f.split(':')[0]), providerId] };
    } catch (err) {
      if (err?.provider === 'edge-budget') {
        failures.push('edge-budget: subrequest budget exhausted');
        break;
      }
      const errLatencyMs = Date.now() - attemptStartedAt;
      recordProviderDispatch(providerId, { now: attemptStartedAt, ok: false, status: err?.httpStatus ?? 0, latencyMs: errLatencyMs });
      // Escalating ejection: consecutive failures double the cooldown
      // (30s base, 15min cap); success resets the streak in
      // recordProviderHealth. No health record = first failure = 30s,
      // exactly the previous flat behavior.
      const consecutiveFailures = (Math.trunc(Number(healthFor(providerId)?.consecutive_failures) || 0)) + 1;
      try { onProviderAttempt?.({ provider: providerId, ok: false, latency_ms: errLatencyMs, status: 'failed', cooldown_until: Date.now() + providerCooldownMs(consecutiveFailures), last_error: redactSensitiveText(err?.message ?? String(err), secrets, 240) }); } catch { /* non-fatal: provider health callback failure must not abort cascade */ }
      failures.push(redactSensitiveText(err?.message ?? String(err), secrets, 240));
      if (singleAttempt) break;
    }
  }

  if (failures.length === 0) {
    // Honest worst-case error: keyed providers exist but every one is
    // circuit-open and the half-open probe could not run (unconfigured
    // or cost-excluded). Never report that as "no keys configured".
    const keyedCooled = cooledProviders.filter(id => {
      const cfg = MESH_PROVIDER_CONFIGS[id];
      const hasKey = Boolean(cfg && typeof env[cfg.envKey] === 'string' && env[cfg.envKey].trim());
      const hasKeyless = Boolean(cfg?.allowKeyless && cfg?.keylessFlag && String(env[cfg.keylessFlag] || '') === '1');
      return (hasKey || hasKeyless) && isMeshProviderCostAllowed(id, env)
        && !BLOCKED_PAID_OR_EXCLUDED_PROVIDERS.includes(String(id).toLowerCase());
    });
    if (keyedCooled.length > 0) {
      throw createMeshError(`All configured $0 LLM mesh providers are cooling down (circuit open): ${keyedCooled.join(', ')}`, {
        provider: 'llm-mesh',
        isProviderFault: true,
      });
    }
    throw createMeshError('No configured $0 LLM mesh provider API keys found in environment', {
      provider: 'llm-mesh',
      isProviderFault: true,
    });
  }
  throw createMeshError(`All $0 LLM mesh providers failed (${taskClass}): ${failures.join(' | ')}`, {
    provider: 'llm-mesh',
    isProviderFault: true,
  });
  } finally { if (probeLease) HALF_OPEN_PROBES_IN_FLIGHT.delete(probeLease); }
}

async function safeResponseBytes(response, cap = 128 * 1024) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > cap) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error('Response exceeds size limit');
  }
  const reader = response.body?.getReader?.();
  if (response.body == null) return new Uint8Array();
  if (!reader) throw new Error('Response body is not safely readable');
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel('Response exceeds size limit').catch(() => {});
        throw new Error('Response exceeds size limit');
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock?.(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

const MAX_FREE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_FREE_IMAGE_BASE64_CHARS = Math.ceil(MAX_FREE_IMAGE_BYTES / 3) * 4 + 1024;
const FREE_IMAGE_DATA_URL_PREFIX_RE = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i;
const WORKERS_AI_FREE_IMAGE_MODELS = Object.freeze([
  '@cf/black-forest-labs/flux-1-schnell',
  '@cf/bytedance/stable-diffusion-xl-lightning',
  '@cf/stabilityai/stable-diffusion-xl-base-1.0',
]);

async function readBoundedImageStream(reader, maxBytes) {
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array
        ? value
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : null;
      if (!chunk?.byteLength) continue;
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock?.();
  }
  if (!total) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function extractFreeWorkersAiImageBytes(result, maxBytes = MAX_FREE_IMAGE_BYTES) {
  if (result == null || maxBytes <= 0) return null;
  if (result instanceof Uint8Array) {
    return result.byteLength > 0 && result.byteLength <= maxBytes ? result.slice() : null;
  }
  if (result instanceof ArrayBuffer) {
    return result.byteLength > 0 && result.byteLength <= maxBytes ? new Uint8Array(result.slice(0)) : null;
  }
  if (ArrayBuffer.isView(result)) {
    return result.byteLength > 0 && result.byteLength <= maxBytes
      ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength).slice()
      : null;
  }
  if (typeof result?.getReader === 'function') {
    return readBoundedImageStream(result.getReader(), maxBytes);
  }
  if (typeof result?.body?.getReader === 'function') {
    return readBoundedImageStream(result.body.getReader(), maxBytes);
  }
  if (typeof result?.image === 'string' && result.image.length > 0) {
    if (result.image.length > MAX_FREE_IMAGE_BASE64_CHARS + 64) return null;
    const stripped = result.image.replace(FREE_IMAGE_DATA_URL_PREFIX_RE, '');
    if (!stripped || stripped.length > MAX_FREE_IMAGE_BASE64_CHARS) return null;
    const cleaned = /\s/.test(stripped) ? stripped.replace(/\s+/g, '') : stripped;
    if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
    try {
      const bin = atob(cleaned);
      if (!bin.length || bin.length > maxBytes) return null;
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes;
    } catch {
      return null;
    }
  }
  return null;
}

export async function generateFreeImage({ prompt, env = {}, mode = 'photo', fetchImpl = fetch, state = null } = {}) {
  const kind = mode === 'sticker' ? 'sticker' : 'photo';
  if (env.AI?.run) {
    for (const model of WORKERS_AI_FREE_IMAGE_MODELS) {
      try {
        const guarded = await runWorkersAiGuarded({
          env,
          model,
          input: { prompt: String(prompt ?? '') },
          state,
        });
        if (guarded.blocked) {
          if (guarded.reason === 'workers_ai_daily_budget_exceeded' || guarded.reason === 'workers_ai_disabled') break;
          continue;
        }
        const bytes = await extractFreeWorkersAiImageBytes(guarded.result, MAX_FREE_IMAGE_BYTES);
        if (bytes?.byteLength) {
          return { ok: true, bytes, contentType: 'image/png', provider: 'workers-ai', model, kind };
        }
      } catch { /* non-fatal: try next Workers AI model or fall through to AI Horde */ }
    }
  }
  if (env.ENABLE_AI_HORDE !== '1') return { ok: false, error: 'image_provider_unavailable', bytes: null, contentType: null, provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
  const url = assertMeshProviderUrl('https://aihorde.net/api/v2/generate/async', 'aihorde.net');
  const response = await fetchImpl(url, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json', apikey: '0000000000' }, body: JSON.stringify({ prompt: String(prompt ?? ''), params: { n: 1, width: 512, height: 512 }, models: ['stable_diffusion'] }), signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    await response?.body?.cancel?.().catch(() => {});
    return { ok: false, bytes: null, contentType: null, provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
  }
  const contentType = response.headers.get('content-type') || '';
  if (/^application\/json\b/i.test(contentType)) {
    const metadata = await readBoundedJson(response, 13 * 1024 * 1024); // round5/6 cap (base64 img <=12M chars)
    const image = metadata?.generation?.img;
    if (typeof image === 'string' && image.length <= 12 * 1024 * 1024) {
      try {
        const bytes = Uint8Array.from(atob(image), char => char.charCodeAt(0));
        if (bytes.byteLength) return { ok: true, bytes, contentType: 'image/png', provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
      } catch { /* non-fatal: malformed base64 image payload from async provider */ }
    }
    return { ok: false, error: 'async_image_pending', bytes: null, contentType, provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
  }
  if (!/^image\//i.test(contentType)) {
    await response?.body?.cancel?.().catch(() => {});
    return { ok: false, error: 'invalid_image_content_type', bytes: null, contentType, provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
  }
  return { ok: true, bytes: await safeResponseBytes(response, 8 * 1024 * 1024), contentType, provider: 'build_ai_horde', kind: mode === 'sticker' ? 'sticker' : 'photo' };
}

export function wrapPcm16ToWav(pcmBytes, sampleRate = 24000, channels = 1) {
  const pcm = pcmBytes instanceof Uint8Array ? pcmBytes : new Uint8Array(pcmBytes || 0);
  const rate = Number.isFinite(Number(sampleRate)) && Number(sampleRate) > 0 ? Math.trunc(Number(sampleRate)) : 24000;
  const ch = Number.isFinite(Number(channels)) && Number(channels) > 0 ? Math.trunc(Number(channels)) : 1;
  const byteRate = rate * ch * 2;
  const blockAlign = ch * 2;
  const out = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, 44);
  // RIFF chunk descriptor
  out[0] = 0x52; out[1] = 0x49; out[2] = 0x46; out[3] = 0x46; // 'RIFF'
  view.setUint32(4, 36 + pcm.byteLength, true);
  out[8] = 0x57; out[9] = 0x41; out[10] = 0x56; out[11] = 0x45; // 'WAVE'
  // fmt sub-chunk
  out[12] = 0x66; out[13] = 0x6d; out[14] = 0x74; out[15] = 0x20; // 'fmt '
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // audioFormat = 1 (PCM)
  view.setUint16(22, ch, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // bitsPerSample = 16
  // data sub-chunk
  out[36] = 0x64; out[37] = 0x61; out[38] = 0x74; out[39] = 0x61; // 'data'
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}

export async function generateFreeSpeech({ text, lang = 'en', env = {}, fetchImpl = fetch, state = null } = {}) {
  const doFetch = fetchImpl === fetch ? safeFetch : fetchImpl;
  if (typeof env.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) {
    const geminiKey = env.GEMINI_API_KEY.trim();
    const voiceName = lang === 'ar' ? 'Aoede' : 'Kore';
    for (const model of ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts']) {
      try {
        const url = assertMeshProviderUrl(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
          'generativelanguage.googleapis.com',
        );
        const response = await doFetch(url, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': geminiKey },
          body: JSON.stringify({
            contents: [{ parts: [{ text: String(text ?? '') }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName } } },
            },
          }),
          signal: AbortSignal.timeout(15000),
        });
        if (!response?.ok) {
          try { await response?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
          if (response && [400, 404, 429, 503].includes(response.status)) continue;
          break;
        }
        const data = await readBoundedJson(response, 16 * 1024 * 1024);
        const parts = Array.isArray(data?.candidates?.[0]?.content?.parts) ? data.candidates[0].content.parts : [];
        const audioPart = parts.find(p => {
          const mime = String(p?.inlineData?.mimeType ?? '').toLowerCase();
          return mime.startsWith('audio/') && typeof p?.inlineData?.data === 'string' && p.inlineData.data.length > 0;
        });
        if (!audioPart) continue;
        const base64 = audioPart.inlineData.data;
        if (base64.length > 12 * 1024 * 1024) continue;
        const rawBytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
        if (!rawBytes.byteLength) continue;
        const mimeType = String(audioPart.inlineData.mimeType || 'audio/wav');
        if (/L16|pcm/i.test(mimeType)) {
          const rateMatch = /rate=(\d+)/i.exec(mimeType);
          const parsedRate = rateMatch ? Number(rateMatch[1]) : 24000;
          const sampleRate = Number.isFinite(parsedRate) && parsedRate > 0 ? parsedRate : 24000;
          return { ok: true, bytes: wrapPcm16ToWav(rawBytes, sampleRate), contentType: 'audio/wav', provider: `gemini:${model}` };
        }
        return { ok: true, bytes: rawBytes, contentType: mimeType.split(';')[0].trim() || 'audio/wav', provider: `gemini:${model}` };
      } catch { /* non-fatal: try next Gemini TTS model or fall back to Workers AI / Groq */ }
    }
  }
  if (env.AI?.run) {
    for (const model of ['@cf/myshell-ai/melotts', '@cf/deepgram/aura-1']) {
      try {
        const guarded = await runWorkersAiGuarded({
          env,
          model,
          input: { text: String(text ?? ''), lang },
          state,
        });
        if (guarded.blocked) {
          if (guarded.reason === 'workers_ai_daily_budget_exceeded' || guarded.reason === 'workers_ai_disabled') break;
          continue;
        }
        const result = guarded.result;
        const bytes = result instanceof Uint8Array ? result : result?.audio ? Uint8Array.from(atob(result.audio), c => c.charCodeAt(0)) : null;
        if (bytes?.byteLength) return { ok: true, bytes, contentType: 'audio/mpeg', provider: `workers-ai:${model}` };
      } catch { /* non-fatal: try next Workers AI TTS model or Groq */ }
    }
  }
  if (env.GROQ_API_KEY) {
    try {
      const url = assertMeshProviderUrl('https://api.groq.com/openai/v1/audio/speech', 'api.groq.com');
      const response = await doFetch(url, {
        method: 'POST',
        redirect: 'manual',
        headers: { authorization: `Bearer ${env.GROQ_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: lang === 'ar' ? 'canopylabs/orpheus-arabic-saudi' : 'canopylabs/orpheus-v1-english',
          input: String(text ?? ''),
          voice: lang === 'ar' ? 'fahad' : 'autumn',
          response_format: 'wav',
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (response?.ok) {
        return { ok: true, bytes: await safeResponseBytes(response, 8 * 1024 * 1024), contentType: response.headers?.get?.('content-type') || 'audio/wav', provider: 'groq-orpheus' };
      }
      try { await response?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
    } catch { /* non-fatal: fall through cleanly without leaking API keys */ }
  }
  return { ok: false, bytes: null, contentType: null, provider: 'workers-ai' };
}

export async function fetchSafeUrlContent({ url, env = {}, fetchImpl = safeFetch, includeBytes = false, maxBytes = 0 } = {}) {
  let current = String(url ?? '');
  try {
    current = assertPublicUrl(current);
    const useJina = env.JINA_READER_OPT_IN === '1' && typeof env.JINA_API_KEY === 'string' && env.JINA_API_KEY.trim();
    if (useJina) current = assertPublicUrl(`https://r.jina.ai/${current}`);
    for (let hop = 0; hop <= 3; hop += 1) {
      const response = await fetchImpl(current, { method: 'GET', redirect: 'manual', headers: { accept: 'text/html,text/plain,application/json', ...(useJina && new URL(current).hostname === 'r.jina.ai' ? { authorization: `Bearer ${env.JINA_API_KEY.trim()}` } : {}) }, signal: AbortSignal.timeout(8000) });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await response?.body?.cancel?.().catch(() => {});
        if (!location || hop === 3) throw new Error('Redirect limit exceeded');
        current = assertPublicUrl(new URL(location, current).toString());
        continue;
      }
      if (!response.ok) {
        await response?.body?.cancel?.().catch(() => {});
        throw new Error(`HTTP ${response.status}`);
      }
      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const isTextual = !contentType || /^(text\/|application\/(json|xml|xhtml\+xml|javascript|csv|yaml|x-yaml))/.test(contentType);
      if (!isTextual) {
        // Direct file link (pdf/image/audio/video/archive/...): return
        // bounded bytes for the caller's media pipeline, or an honest
        // unsupported marker — never decode binary as text.
        if (includeBytes && maxBytes > 0) {
          const fileBytes = await safeResponseBytes(response, maxBytes);
          return { ok: true, url: current, title: '', text: '', bytes: fileBytes, contentType };
        }
        await response?.body?.cancel?.().catch(() => {});
        throw new Error(`unsupported_content_type:${contentType}`);
      }
      const bytes = await safeResponseBytes(response);
      let body = new TextDecoder().decode(bytes);
      if (/html/i.test(contentType) || /<html|<body/i.test(body)) {
        const title = stripHtmlTagsLinear(extractTitleTagLinear(body), '').trim();
        body = stripHtmlTagsLinear(stripHtmlBlockLinear(body, ['script', 'style'])).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
        return { ok: true, url: current, title, text: `[UNTRUSTED WEB CONTENT]\n${body}` };
      }
      return { ok: true, url: current, title: '', text: `[UNTRUSTED WEB CONTENT]\n${body}` };
    }
  } catch (error) { return { ok: false, url: current, title: '', text: '', error: redactSensitiveText(error?.message || String(error), getMeshSecrets(env), 256) }; }
  return { ok: false, url: current, title: '', text: '' };
}
