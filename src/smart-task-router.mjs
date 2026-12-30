// Smart cloud-first model-to-task router (laptop-off full capability).
//
// Works 100% on Cloudflare Edge / cloud runners when the local laptop daemon
// is offline — zero local-daemon hard dependency. Maps 11 task domains to
// healthy $0 cloud model chains, with optional local harness boosts when a
// daemon is online.
//
// Honesty invariants:
// - Strictly honors llm-mesh.mjs $0 policy (isMeshProviderCostAllowed).
// - Preserves exact provider/model attribution (B05); never invents a route.
// - Never silently claims laptop-only tools ran when the laptop is offline.
// - Respects user language (ar/en), interests, muted topics, and preferences.

import { MESH_PROVIDER_CONFIGS, isMeshProviderCostAllowed } from './llm-mesh.mjs';
import { orderProvidersWithHalfOpen } from './resilience.mjs';
import { classifyTask, evaluateTaskPolicy } from './task-taxonomy.mjs';

export const SMART_TASK_DOMAINS = Object.freeze([
  'fast-chat',
  'code',
  'math-physics',
  'chemeng',
  'medical-literature',
  'deep-research',
  'url-analysis',
  'image-gen',
  'video-analysis',
  'file-gen',
  'multilingual',
]);

export const LOCAL_HARNESS_BOOSTS = Object.freeze({
  dsh: Object.freeze({ id: 'dsh', gate: 'DSH_ENABLED', strengths: Object.freeze(['code', 'math-physics', 'chemeng', 'deep-research']) }),
  'claude-code': Object.freeze({ id: 'claude-code', gate: 'CLAUDE_CODE_ENABLED', strengths: Object.freeze(['code', 'deep-research', 'file-gen']) }),
  codex: Object.freeze({ id: 'codex', gate: 'CODEX_ENABLED', model_ceiling: 'gpt-6-luna low', strengths: Object.freeze(['code', 'file-gen']) }),
  goose: Object.freeze({ id: 'goose', gate: 'GOOSE_ENABLED', strengths: Object.freeze(['code', 'file-gen']) }),
  opencode: Object.freeze({ id: 'opencode', gate: 'OPENCODE_ENABLED', model: 'opencode/deepseek-v4.1-flash-free', cost_tier: 'free', strengths: Object.freeze(['code', 'math-physics', 'deep-research']) }),
  openbot: Object.freeze({ id: 'openbot', gate: 'OPENBOT_ENABLED', cost_tier: 'free', strengths: Object.freeze(['code', 'deep-research', 'url-analysis', 'fast-chat']) }),
  freefall: Object.freeze({ id: 'freefall', gate: 'FREEFALL_ENABLED', altGate: 'BRIDGE_ALLOW_FREEFALL_OBSERVE', read_only: true, mode: 'read-only', cost_tier: 'free', strengths: Object.freeze(['deep-research', 'url-analysis']) }),
});

export const HARD_PROBLEM_REASONING = Object.freeze({
  'math-physics': Object.freeze({
    deeper_reasoning: true,
    verifier: 'verifyPhysicsConsistency',
    hint: 'Derive step-by-step, check SI base dimensions, conservation laws, and numeric tolerance before answering.',
  }),
  chemeng: Object.freeze({
    deeper_reasoning: true,
    verifier: 'verifyPhysicsConsistency',
    hint: 'Verify mass/energy balance closure (< 1e-6), SI units, and thermodynamic consistency before answering.',
  }),
  code: Object.freeze({
    deeper_reasoning: true,
    verifier: 'deterministic_test_or_static_check',
    hint: 'Plan minimal change, trace edge cases & failure modes, and verify with focused tests before claiming pass.',
  }),
  'medical-literature': Object.freeze({
    deeper_reasoning: true,
    verifier: 'guardMedicalResponse',
    hint: 'Cite peer-reviewed PMID/DOI/OpenAlex sources, block ungrounded dosing or definitive diagnosis, and add emergency red-flag framing.',
  }),
  'deep-research': Object.freeze({
    deeper_reasoning: true,
    verifier: 'claim_source_contradiction_check',
    hint: 'Cross-check primary sources, separate verified facts from unverified links, and surface contradictions explicitly.',
  }),
});

const FREE_ROUTE = (provider, model, extra = {}) => Object.freeze({
  provider,
  model,
  cost_tier: 'free',
  plane: extra.plane ?? 'cloudflare-edge',
  ...extra,
});

// Pure cloud-ready routing table (laptop-off first).
// Note: openrouter is in BLOCKED_PAID_OR_EXCLUDED_PROVIDERS by default in llm-mesh.mjs;
// it is intentionally NOT a default free route unless operator opts in explicitly.
export const SMART_TASK_ROUTING_TABLE = Object.freeze({
  'fast-chat': Object.freeze({
    domain: 'fast-chat',
    cloudChain: Object.freeze([
      FREE_ROUTE('groq', 'openai/gpt-oss-20b'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('ovhcloud', 'Qwen3.8-27B'),
      FREE_ROUTE('llm7', 'default'),
    ]),
    localHarnessBoost: Object.freeze(['openbot']),
    laptopOnlyTools: Object.freeze([]),
    cloudFallbackStrategy: 'direct-edge-reply',
    timeoutMs: 9_000,
  }),
  code: Object.freeze({
    domain: 'code',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('groq', 'qwen/qwen3.8-27b'),
      FREE_ROUTE('cohere', 'command-a-plus-05-2026'),
      FREE_ROUTE('ovhcloud', 'Qwen3.5-397B-A17B'),
      FREE_ROUTE('kilo', 'nvidia/nemotron-3.5-lightning:free'),
      FREE_ROUTE('workers-ai', '@cf/qwen/qwen2.5-coder-32b-instruct'),
      FREE_ROUTE('llm7', 'default'),
      FREE_ROUTE('github-runner', 'actions-code-runner', { plane: 'github-actions' }),
    ]),
    localHarnessBoost: Object.freeze(['dsh', 'claude-code', 'codex', 'goose', 'opencode', 'openbot']),
    laptopOnlyTools: Object.freeze(['local-fs-edit', 'local-git-worktree', 'local-test-shell']),
    cloudFallbackStrategy: 'cloud-code-patch-or-github-runner',
    timeoutMs: 25_000,
  }),
  'math-physics': Object.freeze({
    domain: 'math-physics',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.1-pro-preview'),
      FREE_ROUTE('groq', 'openai/gpt-oss-120b'),
      FREE_ROUTE('cohere', 'command-a-reasoning-08-2025'),
      FREE_ROUTE('ovhcloud', 'DeepSeek-V4.1-Flash-1017'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('workers-ai', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'),
      FREE_ROUTE('github-runner', 'actions-sympy-verifier', { plane: 'github-actions' }),
    ]),
    localHarnessBoost: Object.freeze(['dsh', 'claude-code', 'opencode']),
    laptopOnlyTools: Object.freeze(['local-python-scipy']),
    cloudFallbackStrategy: 'step-by-step-derivation-with-dimensional-check',
    timeoutMs: 30_000,
  }),
  chemeng: Object.freeze({
    domain: 'chemeng',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.1-pro-preview'),
      FREE_ROUTE('cohere', 'command-a-reasoning-08-2025'),
      FREE_ROUTE('groq', 'openai/gpt-oss-120b'),
      FREE_ROUTE('ovhcloud', 'DeepSeek-V4.1-Flash-1017'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('github-runner', 'chemeng-cloud', { plane: 'github-actions' }),
      FREE_ROUTE('workers-ai', '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b'),
    ]),
    localHarnessBoost: Object.freeze(['dsh']),
    laptopOnlyTools: Object.freeze(['local-coolprop-cantera', 'local-aspen-dwsim']),
    cloudFallbackStrategy: 'deterministic-conservation-balance-or-chemeng-cloud-runner',
    timeoutMs: 30_000,
  }),
  'medical-literature': Object.freeze({
    domain: 'medical-literature',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('cohere', 'command-a-plus-05-2026'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('groq', 'openai/gpt-oss-120b'),
      FREE_ROUTE('ovhcloud', 'Qwen3.8-27B'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      FREE_ROUTE('llm7', 'default'),
    ]),
    localHarnessBoost: Object.freeze([]),
    laptopOnlyTools: Object.freeze([]),
    cloudFallbackStrategy: 'cited-literature-synthesis-non-diagnostic',
    timeoutMs: 25_000,
  }),
  'deep-research': Object.freeze({
    domain: 'deep-research',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.1-pro-preview'),
      FREE_ROUTE('cohere', 'command-a-reasoning-08-2025'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('groq', 'openai/gpt-oss-120b'),
      FREE_ROUTE('ovhcloud', 'DeepSeek-V4.1-Flash-1017'),
      FREE_ROUTE('kilo', 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      FREE_ROUTE('llm7', 'default'),
    ]),
    localHarnessBoost: Object.freeze(['dsh', 'claude-code', 'opencode', 'openbot', 'freefall']),
    laptopOnlyTools: Object.freeze(['local-browser-cdp']),
    cloudFallbackStrategy: 'cloud-openalex-and-multi-provider-synthesis',
    timeoutMs: 35_000,
  }),
  'url-analysis': Object.freeze({
    domain: 'url-analysis',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('groq', 'openai/gpt-oss-120b'),
      FREE_ROUTE('cohere', 'command-a-plus-05-2026'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
    ]),
    localHarnessBoost: Object.freeze(['openbot', 'freefall']),
    laptopOnlyTools: Object.freeze(['local-browser-cdp']),
    cloudFallbackStrategy: 'safe-https-443-fetch-and-summarize',
    timeoutMs: 20_000,
  }),
  'image-gen': Object.freeze({
    domain: 'image-gen',
    cloudChain: Object.freeze([
      FREE_ROUTE('workers-ai', '@cf/black-forest-labs/flux-1-schnell'),
      FREE_ROUTE('gemini', 'gemini-3.1-flash-image'),
    ]),
    localHarnessBoost: Object.freeze([]),
    laptopOnlyTools: Object.freeze(['local-comfyui']),
    cloudFallbackStrategy: 'edge-flux-or-honest-gate-notice',
    timeoutMs: 30_000,
  }),
  'video-analysis': Object.freeze({
    domain: 'video-analysis',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('zai', 'glm-4.6v-flash'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.2-11b-vision-instruct'),
    ]),
    localHarnessBoost: Object.freeze([]),
    laptopOnlyTools: Object.freeze(['local-ffmpeg-full-video']),
    cloudFallbackStrategy: 'cloud-file-api-under-19.5mib-or-thumbnail-notice',
    timeoutMs: 30_000,
  }),
  'file-gen': Object.freeze({
    domain: 'file-gen',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('cohere', 'command-a-plus-05-2026'),
      FREE_ROUTE('groq', 'qwen/qwen3.8-27b'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      FREE_ROUTE('github-runner', 'actions-artifact-builder', { plane: 'github-actions' }),
    ]),
    localHarnessBoost: Object.freeze(['claude-code', 'codex', 'goose']),
    laptopOnlyTools: Object.freeze(['local-office-render', 'local-fs-write']),
    cloudFallbackStrategy: 'cloud-artifact-attachment-or-inline-markdown',
    timeoutMs: 25_000,
  }),
  multilingual: Object.freeze({
    domain: 'multilingual',
    cloudChain: Object.freeze([
      FREE_ROUTE('gemini', 'gemini-3.5-flash-lite'),
      FREE_ROUTE('cohere', 'command-a-plus-05-2026'),
      FREE_ROUTE('zai', 'glm-4.7-flash'),
      FREE_ROUTE('groq', 'qwen/qwen3.8-27b'),
      FREE_ROUTE('ovhcloud', 'Qwen3.8-27B'),
      FREE_ROUTE('workers-ai', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
      FREE_ROUTE('llm7', 'default'),
    ]),
    localHarnessBoost: Object.freeze([]),
    laptopOnlyTools: Object.freeze([]),
    cloudFallbackStrategy: 'arabic-english-native-edge-reply',
    timeoutMs: 18_000,
  }),
});

function hasNonEmptyKey(env, key) {
  return typeof env?.[key] === 'string' && env[key].trim().length > 0;
}

export function isCloudRouteConfigured(provider, env = {}) {
  if (!provider) return false;
  if (provider === 'workers-ai' || provider === 'cloudflare-ai') return Boolean(env?.AI);
  if (provider === 'gemini') return hasNonEmptyKey(env, 'GEMINI_API_KEY');
  if (provider === 'github-runner') return hasNonEmptyKey(env, 'GITHUB_DISPATCH_TOKEN') && hasNonEmptyKey(env, 'GITHUB_REPO');
  const meshCfg = MESH_PROVIDER_CONFIGS[provider];
  if (meshCfg) {
    if (!isMeshProviderCostAllowed(provider, env)) return false;
    if (hasNonEmptyKey(env, meshCfg.envKey)) return true;
    if (meshCfg.allowKeyless && meshCfg.keylessFlag && env?.[meshCfg.keylessFlag] === '1') return true;
    return false;
  }
  return false;
}

function normalizeArabicText(text) {
  return String(text ?? '')
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase();
}

export function classifySmartTaskDomain({
  text = '',
  mediaType = 'text',
  hasUrls = false,
  requestedCommand = null,
} = {}) {
  const cmd = String(requestedCommand ?? '').toLowerCase().replace(/^\//, '');
  const raw = String(text ?? '');
  const norm = normalizeArabicText(raw);
  const media = String(mediaType ?? 'text').toLowerCase();
  const signals = [];

  if (cmd === 'image' || /\b(generate|create|draw)\s+(an?\s+)?(image|picture|logo|poster|illustration)\b/i.test(raw)
    || /(ارسم|صمم\s+صوره|ولد\s+صوره|انشئ\s+صوره)/.test(norm)) {
    signals.push('image-gen');
    return { domain: 'image-gen', confidence: 0.95, matchedSignals: signals, requiresLaptopTools: false };
  }
  if (media === 'video' || media === 'video_note'
    || /\b(analyze|summarize|transcribe)\s+(this\s+)?video\b/i.test(raw)
    || /(حلل\s+الفيديو|لخص\s+الفيديو|فرغ\s+الفيديو)/.test(norm)) {
    signals.push('video-analysis');
    return { domain: 'video-analysis', confidence: 0.92, matchedSignals: signals, requiresLaptopTools: media === 'video' };
  }
  if (cmd === 'file' || cmd === 'doc'
    || /\b(generate|create|export|build)\s+(a\s+)?(pdf|docx|xlsx|csv|report\s+file|slide\s+deck|file)\b/i.test(raw)
    || /(انشئ\s+ملف|اعمل\s+ملف|تقرير\s+pdf|ملف\s+وورد|ملف\s+اكسل)/.test(norm)) {
    signals.push('file-gen');
    return { domain: 'file-gen', confidence: 0.88, matchedSignals: signals, requiresLaptopTools: true };
  }
  if (hasUrls || /https:\/\/[^\s]+/i.test(raw)) {
    signals.push('url-analysis');
    return { domain: 'url-analysis', confidence: 0.9, matchedSignals: signals, requiresLaptopTools: false };
  }
  if (/\b(coolprop|cantera|aspen|dwsim|distillation|reactor|enthalpy|gibbs|fugacity|reynolds|nusselt|mass\s+balance|energy\s+balance|chemical\s+engineering|kinetics|pfr|cstr|thermodynamics|heat\s+exchanger)\b/i.test(raw)
    || /(هندسه\s+كيميائيه|مفاعل|تقطير|اتزان\s+حراري|اتزان\s+كتله|انثالبي|ديناميكا\s+حراريه|مبادل\s+حراري)/.test(norm)) {
    signals.push('chemeng');
    return { domain: 'chemeng', confidence: 0.93, matchedSignals: signals, requiresLaptopTools: /\b(coolprop|cantera|aspen|dwsim)\b/i.test(raw) };
  }
  if (/\b(pubmed|clinical\s+trial|meta-analysis|dosage|pharmacology|medical\s+literature|diagnosis\s+paper|pathology|biomedical|cochrane|nejm|lancet)\b/i.test(raw)
    || /(ادبيات\s+طبيه|تجربه\s+سريريه|ابحاث\s+طبيه|دواء|علم\s+الادويه|تحليل\s+طبي|دراسه\s+طبيه)/.test(norm)) {
    signals.push('medical-literature');
    return { domain: 'medical-literature', confidence: 0.9, matchedSignals: signals, requiresLaptopTools: false };
  }
  if (/\b(theorem|proof|eigenvalue|integral|differential\s+equation|lagrangian|hamiltonian|schrodinger|maxwell|navier-stokes|calculus|probability\s+distribution|quantum|relativity)\b/i.test(raw)
    || /(برهن|نظريه|تفاضل|تكامل|معادله\s+تفاضليه|فيزياء|رياضيات|ميكانيكا\s+الكم|احتمالات)/.test(norm)) {
    signals.push('math-physics');
    return { domain: 'math-physics', confidence: 0.9, matchedSignals: signals, requiresLaptopTools: false };
  }
  if (cmd === 'code' || cmd === 'review' || cmd === 'ops'
    || /\b(code|bug|refactor|patch|pull\s+request|function|class|typescript|javascript|python|rust|sql|regex|stack\s+trace|unit\s+test|git\s+worktree)\b/i.test(raw)
    || /(كود|برمج|داله|خطا\s*برمجي|صلح|سكربت|سكريبت|بايثون|جافاسكربت)/.test(norm)) {
    signals.push('code');
    return { domain: 'code', confidence: 0.9, matchedSignals: signals, requiresLaptopTools: /\b(git\s+worktree|local\s+file|run\s+tests\s+locally|pytest|npm\s+test)\b/i.test(raw) };
  }
  if (cmd === 'research' || cmd === 'deep'
    || /\b(deep\s+research|literature\s+review|compare\s+sources|cite\s+papers|systematic\s+review|survey\s+papers|investigate)\b/i.test(raw)
    || /(بحث\s+معمق|مقارنه\s+مصادر|مراجع|دراسات|ادبيات|استقصاء)/.test(norm)) {
    signals.push('deep-research');
    return { domain: 'deep-research', confidence: 0.87, matchedSignals: signals, requiresLaptopTools: false };
  }
  if (/\b(translate|arabic\s+to\s+english|english\s+to\s+arabic|bilingual|localization|french|spanish|german)\b/i.test(raw)
    || /(ترجم|ترجمه|بالعربي|بالانجليزي|بلهجه\s+مصريه)/.test(norm)) {
    signals.push('multilingual');
    return { domain: 'multilingual', confidence: 0.85, matchedSignals: signals, requiresLaptopTools: false };
  }
  return { domain: 'fast-chat', confidence: 0.65, matchedSignals: ['default'], requiresLaptopTools: false };
}

function buildFallbackNotice({ domain, arabic, laptopOnline, missingLaptopTools }) {
  if (laptopOnline || missingLaptopTools.length === 0) return null;
  const tools = missingLaptopTools.join(', ');
  if (arabic) {
    return `ملاحظة صادقة: الحاسوب المحلي غير متصل حالياً، لذلك تم توجيه طلب (${domain}) بالكامل عبر السحابة المجانية. الأدوات المحلية غير المتاحة الآن: ${tools}.`;
  }
  return `Honest notice: your laptop is offline, so this (${domain}) request is routed 100% via $0 cloud providers. Laptop-only tools unavailable right now: ${tools}.`;
}

export function formatAttributionBadge(attribution, { arabic = false } = {}) {
  if (!attribution || !attribution.provider || !attribution.model) {
    return arabic ? '[المزوّد: غير متاح]' : '[provider: unavailable]';
  }
  const boostExecuted = attribution.local_boost_executed === true
    || (attribution.execution_stage !== 'planned' && attribution.local_boost_applied === true);
  const boost = boostExecuted ? (arabic ? ' + تعزيز محلي' : ' + local-boost') : '';
  return `[${attribution.provider} / ${attribution.model} · ${attribution.plane} · $0${boost}]`;
}

export function planSmartTaskRoute({
  text = '',
  mediaType = 'text',
  hasUrls = false,
  requestedCommand = null,
  env = {},
  health = {},
  laptopOnline = false,
  daemonsConnected = 0,
  userContext = {},
  now = Date.now(),
} = {}) {
  const isLaptopUp = Boolean(laptopOnline) || Number(daemonsConnected) > 0;
  const lang = String(userContext?.preferred_lang || userContext?.language || '').toLowerCase();
  const arabic = lang.startsWith('ar') || /[\u0600-\u06FF]/u.test(String(text ?? ''));
  const classified = classifySmartTaskDomain({ text, mediaType, hasUrls, requestedCommand });
  const taxonomy = classifyTask({ text, mediaType, hasUrls, requestedCommand, smartDomain: classified.domain });
  const policyEval = evaluateTaskPolicy(taxonomy.taskClass, {
    target: userContext?.requested_target ?? userContext?.target ?? null,
    model: userContext?.preferred_model ?? null,
    reasoning: userContext?.reasoning_effort ?? null,
    isOwner: userContext?.is_owner ?? true,
    isGuest: Boolean(userContext?.is_guest),
    optedIn: userContext?.memory_opt_in,
    explicitCommand: Boolean(requestedCommand),
    selfServicePrivacy: Boolean(userContext?.self_service_privacy),
    freefallObserveEnabled: env?.BRIDGE_ALLOW_FREEFALL_OBSERVE === '1',
    laptopOnline: isLaptopUp,
    daemonsConnected,
    humanApproved: userContext?.human_approved === true,
  });
  const entry = SMART_TASK_ROUTING_TABLE[classified.domain] ?? SMART_TASK_ROUTING_TABLE['fast-chat'];

  const configured = entry.cloudChain.filter(route => isCloudRouteConfigured(route.provider, env));
  const preferredModel = typeof userContext?.preferred_model === 'string' ? userContext.preferred_model.trim() : '';
  const orderedIds = orderProvidersWithHalfOpen(configured.map(r => r.provider), health, now).order;

  const healthyChain = [];
  for (const pid of orderedIds) {
    for (const route of configured) {
      if (route.provider === pid) healthyChain.push(route);
    }
  }
  // Honor user's preferred model ONLY if it is already in the $0 configured healthy chain.
  if (preferredModel) {
    const idx = healthyChain.findIndex(r => r.model === preferredModel || r.provider === preferredModel);
    if (idx > 0) {
      const [pref] = healthyChain.splice(idx, 1);
      healthyChain.unshift(pref);
    }
  }

  const eligibleLocalBoosts = isLaptopUp
    ? entry.localHarnessBoost
        .map(id => LOCAL_HARNESS_BOOSTS[id])
        .filter(h => h && ((!h.read_only && env?.LOCAL_AGENT_EXEC_ENABLED === '1') || env?.[h.gate] === '1' || (h.altGate && env?.[h.altGate] === '1')))
        .map(h => h.id)
    : [];
  const hardReasoning = HARD_PROBLEM_REASONING[classified.domain] ?? null;
  const honestAgentGates = Object.freeze({
    muse: env?.MUSE_ENABLED === '1' ? 'enabled' : 'paused_by_owner',
    hex: 'temp_mic_locked',
  });

  const selected = policyEval.allowed ? (healthyChain[0] ?? null) : null;
  const effectiveChain = policyEval.allowed ? healthyChain : [];
  const missingLaptopTools = isLaptopUp ? [] : [...entry.laptopOnlyTools];
  const fallbackNotice = buildFallbackNotice({
    domain: classified.domain,
    arabic,
    laptopOnline: isLaptopUp,
    missingLaptopTools,
  });

  const attribution = selected
    ? Object.freeze({
        provider: selected.provider,
        model: selected.model,
        plane: selected.plane,
        cost_tier: selected.cost_tier,
        execution_stage: 'planned',
        local_boost_eligible: eligibleLocalBoosts.length > 0,
        local_boost_executed: false,
        local_boost_applied: eligibleLocalBoosts.length > 0,
        declared_by: 'smart-task-router',
      })
    : null;

  return {
    ok: policyEval.allowed && selected !== null,
    domain: classified.domain,
    confidence: classified.confidence,
    matched_signals: classified.matchedSignals,
    task_taxonomy: Object.freeze({
      task_class: taxonomy.taskClass,
      tier: policyEval.tier,
      sensitivity: taxonomy.sensitivity,
      required_verifier: policyEval.requiredVerifier,
      policy_allowed: policyEval.allowed,
      policy_reason: policyEval.reason,
      fallback_allowed: policyEval.fallbackAllowed,
      escalation: policyEval.escalation,
    }),
    laptop_online: isLaptopUp,
    language: arabic ? 'ar' : 'en',
    user_interests: Array.isArray(userContext?.interests) ? userContext.interests.slice(0, 8) : [],
    muted_topics: Array.isArray(userContext?.muted_topics) ? userContext.muted_topics.slice(0, 8) : [],
    selected,
    cloud_chain: effectiveChain,
    fallback_chain: effectiveChain.slice(1),
    local_boost_available: policyEval.allowed ? eligibleLocalBoosts : [],
    missing_laptop_tools: missingLaptopTools,
    cloud_fallback_strategy: entry.cloudFallbackStrategy,
    fallback_notice: fallbackNotice,
    timeout_ms: entry.timeoutMs,
    attribution,
    attribution_badge: formatAttributionBadge(attribution, { arabic }),
    hard_problem_reasoning: hardReasoning,
    honest_agent_gates: honestAgentGates,
    reason: !policyEval.allowed
      ? policyEval.reason
      : (selected ? 'routed_cloud_first' : 'no_healthy_zero_cost_cloud_provider'),
  };
}
