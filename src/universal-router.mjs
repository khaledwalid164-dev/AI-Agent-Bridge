// Universal capability registry + router (2026-12-13 wave).
//
// One honest answer to "what can every agent in this system do, and
// where should this request go?" — covering text/code/research,
// media (image/audio/video/document), links, tools, file/shell work
// and multi-agent consensus across trio handoff agents, local daemon
// agents, cloud runners and LLM-mesh providers.
//
// Honesty rules, enforced structurally (never weakened):
// - Capability levels: native | handoff | queued | unsupported |
//   unknown. Only native/handoff/queued are eligible; `unknown`
//   fails closed — an unproven capability is never routed to.
// - A named agent is never substituted: trio/local named legs stay
//   single-leg with fallback:false, exactly as telegram-agents.
// - $0: mesh providers whose costTier is not 'free' are excluded
//   unless opted in by name (MESH_ALLOW_UNKNOWN_COST_PROVIDERS),
//   reusing isMeshProviderCostAllowed — same rule as llm-mesh.
// - Enable gates are exact-'1' (MUSE_ENABLED etc.), absent = off.
// - Media tiers reuse telegram-media caps: direct analysis
//   <=19.5MiB, queued reference <=100MiB, above = honest reject.
//   Links: https + port 443 only, private/loopback hosts rejected.
// - Consensus needs >=2 distinct eligible agents; with fewer the
//   plan says so (degraded) instead of fabricating agreement.
// Secret fields carry NAMES only. registry/capabilities.json is a
// generated mirror of CAPABILITY_REGISTRY; a test pins equality.

import { isMeshProviderCostAllowed, MESH_PROVIDER_CONFIGS } from './llm-mesh.mjs';
import { TELEGRAM_REFERENCE_MAX_BYTES, TELEGRAM_SAFE_DOWNLOAD_BYTES } from './telegram-media.mjs';

export const CAPABILITY_TAXONOMY = Object.freeze([
  'text', 'code', 'research', 'vision', 'audio', 'video',
  'document', 'link', 'tool_use', 'file_ops', 'shell', 'consensus',
]);
export const CAPABILITY_LEVELS = Object.freeze(['native', 'handoff', 'queued', 'unsupported', 'unknown']);
const ELIGIBLE = new Set(['native', 'handoff', 'queued']);

// Evidence-keyed capability table. Every VALID_TARGET_AGENT appears
// exactly once (test-pinned). Defaults are `unknown` (fail-closed);
// only capabilities with code evidence in this repo are upgraded.
const U = 'unknown', N = 'native', H = 'handoff', Q = 'queued', X = 'unsupported';
function caps(overrides) {
  const out = {};
  for (const cap of CAPABILITY_TAXONOMY) out[cap] = overrides[cap] ?? U;
  return Object.freeze(out);
}
// Trio/external handoff agents: work happens in their own surface;
// media arrives as handoff/queued reference, never cloud-analyzed
// in their name. Shell/file access inside their surface is not
// proven by this repo, so it stays unknown.
const TRIO = caps({ text: H, code: H, research: H, vision: H, audio: H, video: Q, document: H, link: H, tool_use: H });
const LOCAL = caps({ text: N, code: N, document: N, file_ops: N, shell: N, tool_use: N });
const RUNNER = caps({ text: N, code: N, document: N, file_ops: N, shell: N, tool_use: N, vision: X, audio: X, video: X });
// Mesh providers: text via llm-mesh cascade. code/research/vision
// only where classifyTaskRoute/TASK_CLASS_CASCADES list them.
const PROVIDER = caps({ text: N, vision: X, audio: X, video: X, document: X, link: X, tool_use: X, file_ops: X, shell: X });
const CODING = ['zai', 'groq', 'cohere', 'ovhcloud', 'kilo', 'workers-ai'];
const RESEARCH = ['cohere', 'zai', 'groq', 'ovhcloud', 'kilo', 'gemini', 'workers-ai'];
const VISION = ['zai', 'gemini', 'workers-ai', 'multimodal'];

const AGENT_CAPS = {
  muse: { ...TRIO, consensus: N },
  instinct: { ...TRIO, consensus: N },
  dot: { ...TRIO, consensus: N }, // trio/quad consensus (4f91875)
  chatgpt: { ...TRIO, consensus: N },
  codex: { ...LOCAL, research: U },
  claude: { ...LOCAL },
  'claude-code': { ...LOCAL },
  goose: { ...LOCAL },
  dsh: { ...LOCAL },
  opencode: { ...LOCAL },
  openbot: { ...LOCAL },
  freefall: caps({ text: N, tool_use: N, shell: X, file_ops: X }),
  auto: caps({ text: N, code: N, research: N, vision: N }),
  'llm-mesh': caps({ text: N, code: N, research: N, vision: N, consensus: N }),
  'antigravity-cloud': caps({ text: N, code: N }),
  'github-runner': { ...RUNNER },
  'antigravity-runner': { ...RUNNER },
  'chemeng-cloud': { ...RUNNER, research: N },
  multimodal: caps({ text: N, vision: N, audio: U, video: U, document: U, shell: X, file_ops: X }),
};
for (const id of Object.keys(MESH_PROVIDER_CONFIGS)) {
  if (AGENT_CAPS[id]) continue;
  AGENT_CAPS[id] = {
    ...PROVIDER,
    code: CODING.includes(id) ? N : U,
    research: RESEARCH.includes(id) ? N : U,
    vision: VISION.includes(id) ? N : X,
  };
}
// Providers named in VALID_TARGET_AGENTS but absent from mesh
// configs (e.g. gemini/gemini-api run via dedicated paths).
for (const id of ['workers-ai', 'gemini', 'gemini-api', 'zai', 'cohere', 'nvidia-nim', 'sambanova', 'groq', 'ovhcloud', 'llm7', 'siliconflow', 'modelscope', 'mistral', 'huggingface', 'ollama', 'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes', 'longcat', 'cheapllm', 'kilo']) {
  if (AGENT_CAPS[id]) continue;
  AGENT_CAPS[id] = {
    ...PROVIDER,
    code: CODING.includes(id) ? N : U,
    research: RESEARCH.includes(id) ? N : U,
    vision: VISION.includes(id) ? N : X,
  };
}

export const CAPABILITY_REGISTRY = Object.freeze({
  registry_version: 1,
  taxonomy: CAPABILITY_TAXONOMY,
  levels: CAPABILITY_LEVELS,
  note: 'Generated mirror: registry/capabilities.json. unknown = unproven, fail-closed. Secret fields are NAMES only (see registry/agents.json).',
  agents: Object.freeze(Object.fromEntries(
    Object.entries(AGENT_CAPS).map(([name, capabilities]) => [name, Object.freeze({ capabilities: Object.freeze({ ...capabilities }) })]),
  )),
});

export function validateCapabilityRegistry(registry, validAgents) {
  const issues = [];
  if (!registry || typeof registry !== 'object') return { ok: false, issues: ['not_an_object'] };
  if (registry.registry_version !== 1) issues.push('registry_version_not_1');
  const names = Object.keys(registry.agents ?? {});
  for (const agent of validAgents ?? []) if (!names.includes(agent)) issues.push(`agent_missing:${agent}`);
  for (const name of names) {
    if (validAgents && !validAgents.includes(name)) issues.push(`agent_unknown:${name}`);
    const capabilities = registry.agents[name]?.capabilities ?? {};
    for (const cap of CAPABILITY_TAXONOMY) {
      if (!CAPABILITY_LEVELS.includes(capabilities[cap])) issues.push(`capability_level_invalid:${name}:${cap}`);
    }
    for (const cap of Object.keys(capabilities)) {
      if (!CAPABILITY_TAXONOMY.includes(cap)) issues.push(`capability_unknown:${name}:${cap}`);
    }
  }
  return { ok: issues.length === 0, issues };
}

const MEDIA_CAP = { photo: 'vision', image: 'vision', sticker: 'vision', animation: 'vision', voice: 'audio', audio: 'audio', video: 'video', video_note: 'video', document: 'document' };
const PRIVATE_HOST_RE = /^(localhost|.*\.local|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|::1|\[::1\])$/i;

export function classifyUniversalRequest({ text = '', media = [], links = [], tools = [], mode = '' } = {}) {
  const required = new Set(['text']);
  const limits = [];
  const mediaPlan = [];
  for (const item of Array.isArray(media) ? media : []) {
    const cap = MEDIA_CAP[item?.type] ?? 'document';
    required.add(cap);
    const bytes = Number(item?.bytes);
    const tier = !Number.isFinite(bytes) || bytes < 0 ? 'unknown_size'
      : bytes <= TELEGRAM_SAFE_DOWNLOAD_BYTES ? 'direct'
        : bytes <= TELEGRAM_REFERENCE_MAX_BYTES ? 'queued_reference' : 'over_reference_limit';
    if (tier === 'queued_reference') limits.push(`media_over_direct_cap:${item.type}:queued_reference_only`);
    if (tier === 'over_reference_limit') limits.push(`media_over_reference_limit:${item.type}:honest_reject`);
    if (tier === 'unknown_size') limits.push(`media_size_unknown:${item.type}:tier_unproven`);
    mediaPlan.push({ type: item?.type ?? 'document', capability: cap, bytes: Number.isFinite(bytes) ? bytes : null, tier });
  }
  const linkPlan = [];
  for (const raw of Array.isArray(links) ? links : []) {
    let verdict = 'unreadable';
    try {
      const url = new URL(String(raw));
      if (url.protocol !== 'https:') verdict = 'rejected_not_https';
      else if (url.port && url.port !== '443') verdict = 'rejected_not_443';
      else if (PRIVATE_HOST_RE.test(url.hostname)) verdict = 'rejected_private_host';
      else verdict = 'readable_https_443';
    } catch { verdict = 'unreadable'; }
    if (verdict === 'readable_https_443') required.add('link');
    else limits.push(`link_${verdict}`);
    linkPlan.push({ url: String(raw).slice(0, 512), verdict });
  }
  const body = String(text ?? '');
  const normBody = body
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
  // Scrub domain false-positive traps before capability matching so
  // non-software phrases never trigger code/file_ops/consensus.
  const DOMAIN_TRAP_RE = /\b(?:tensile\s+test|blood\s+test|lab\s+test|ph\s+test|city\s+council|town\s+council|student\s+council|word\s+file|coupon\s+code|promo\s+code|discount\s+code|zip\s+code|postal\s+code|area\s+code|dress\s+code)\b|(?:اختبار\s+الشد|مجلس\s+المدينه|لجنه\s+المدينه|ملف\s+وورد|كلمه\s+ملف|كود\s+خصم|كود\s+التفعيل|كود\s+البريد)/giu;
  const READ_ONLY_REVIEW_RE = /(?:من\s+غير\s+تعديل|بدون\s+تعديل|للشرح\s+فقط|فقط\s+للشرح|للقراءه\s+فقط|formatting\s+tips|meeting\s+minutes|read[- ]only|without\s+(?:edit|modify)ing|do\s+not\s+(?:edit|modify)|don't\s+(?:edit|modify))/iu;
  const scrubbed = normBody.replace(DOMAIN_TRAP_RE, ' ');
  const readOnlyReview = READ_ONLY_REVIEW_RE.test(normBody);
  // External-review P1: Arabic (MSA + Egyptian + Franco) requests with
  // morphological normalization. Mention-vs-request & read-only guard:
  // "explain/translate/what is X" (اشرح/ترجم/ما معني) or read-only
  // review phrasing stays text-only unless an explicit action verb is
  // present (and not read-only).
  const mentionOnly = readOnlyReview || (
    /^\s*(explain|what\s+(is|does|are)|translate|define|اشرح|ما\s+(معني|المقصود)|ترجم|يعني\s+ايه|ايه\s+معني)/i.test(normBody)
    && !/(اكتب|صلح|ابحث|دور\s+علي|انقل|انشئ|غير\s+اسم|احفظ|شغل\s+الامر|نفذ|استخدم|استدع|برمج|قارن|write|fix|run|move|create|research|compare|build)/i.test(scrubbed)
  );
  if (!mentionOnly) {
    if (/\b(code|bug|refactor|implement|function|script|repo|commit|test|debug)\b/i.test(scrubbed)
      || /\bbuild\b.*\b(calculator|app|script|tool|function)\b/i.test(scrubbed)
      || /(كود|برمج|داله|خطا\s*برمجي|صلح|سكربت|سكريبت|مستودع)/.test(scrubbed)) required.add('code');
    if (/\b(research|investigate|compare|sources|survey|deep analysis|papers?|literature)\b/i.test(scrubbed)
      || /(قارن|مقارنه|مصادر|ابحث|دور\s+علي|ادبيات|ورقتين|اوراق|منشور|دراسات|مراجع|بحث\s+في)/.test(scrubbed)) required.add('research');
    if (/\b(shell|terminal|run command|deploy script|powershell)\b/i.test(scrubbed)
      || /(طرفيه|سطر\s*الاوامر|باورشيل|شغل\s+الامر|نفذ\s+الامر|نفذ.*امر)/.test(scrubbed)) required.add('shell');
    if (/\b(file|folder|directory|edit .*\.md|write .*\.json|rename|move the file|save .*disk)\b/i.test(scrubbed)
      || /(ملف|مجلد|فولدر|انقل|غير\s+اسم|احفظ.*(قرص|تقرير|ملف)|انشئ\s+(مجلد|فولدر|ملف))/.test(scrubbed)) required.add('file_ops');
    if ((Array.isArray(tools) && tools.length > 0) || /\b(tool|mcp|api call|invoke)\b/i.test(scrubbed)
      || /(اداه|استدع|استدعي|واجهه\s+الخدمه|اله\s+حاسبه\s+خارجيه)/.test(scrubbed)) required.add('tool_use');
  } else if (Array.isArray(tools) && tools.length > 0) required.add('tool_use');
  const consensus = mode === 'council' || (!mentionOnly && (/\b(consensus|council|debate|both agents|multi-agent|vote|yetef2o)\b/i.test(scrubbed)
    || /(وكيلين|مجلس\s+الوكلاء|مناظره|يصوتوا|تصويت|يتفقوا|يتناقشوا|اتفاق\s+الوكلاء)/.test(scrubbed)));
  if (consensus) required.add('consensus');
  return { required: [...required], consensus, media: mediaPlan, links: linkPlan, limits };
}

// Preference order for un-named routing: cloud $0 first, then
// runners, then local daemon, trio handoff last (never a silent
// substitute for a named agent — only for auto routing).
export const AGENT_ENABLE_ENV = Object.freeze({ muse: 'MUSE_ENABLED', instinct: 'INSTINCT_ENABLED', dot: 'DOT_ENABLED', chatgpt: 'CHATGPT_ENABLED', opencode: 'OPENCODE_ENABLED', openbot: 'OPENBOT_ENABLED', freefall: 'FREEFALL_ENABLED' });
const AUTO_ORDER = ['llm-mesh', 'auto', 'workers-ai', 'gemini', 'zai', 'groq', 'cohere', 'ovhcloud', 'kilo', 'llm7', 'nvidia-nim', 'sambanova', 'multimodal', 'antigravity-cloud', 'github-runner', 'antigravity-runner', 'chemeng-cloud', 'codex', 'claude-code', 'claude', 'goose', 'dsh', 'muse', 'instinct', 'dot', 'chatgpt'];

export function planUniversalRoute({ request = {}, agents = [], env = {}, health = {}, namedAgent = null, now = Date.now() } = {}) {
  const classified = classifyUniversalRequest(request);
  const byName = new Map((Array.isArray(agents) ? agents : []).map(a => [a.name, a]));
  const excluded = [];
  const eligible = (name) => {
    const entry = CAPABILITY_REGISTRY.agents[name];
    if (!entry) { excluded.push({ agent: name, reason: 'not_in_capability_registry' }); return false; }
    const enableEnv = byName.get(name)?.enable_env ?? AGENT_ENABLE_ENV[name];
    if (enableEnv && env[enableEnv] !== '1') {
      excluded.push({ agent: name, reason: `gate_off:${enableEnv}` }); return false;
    }
    if (MESH_PROVIDER_CONFIGS[name] && !isMeshProviderCostAllowed(name, env)) {
      excluded.push({ agent: name, reason: 'cost_not_free_or_not_opted_in' }); return false;
    }
    const h = health[name];
    if (h && Number(h.cooldown_until) > now) { excluded.push({ agent: name, reason: 'health_cooldown' }); return false; }
    // Consensus is a routing mode (legs vote), not a per-leg filter.
    for (const cap of classified.required.filter(c => c !== 'consensus')) {
      if (!ELIGIBLE.has(entry.capabilities[cap])) {
        excluded.push({ agent: name, reason: `capability_${entry.capabilities[cap]}:${cap}` }); return false;
      }
    }
    return true;
  };
  const overLimit = classified.media.some(m => m.tier === 'over_reference_limit');
  const limits = [...classified.limits];
  if (namedAgent) {
    // Named agent: single leg, no substitute, ever. Ineligible is
    // reported honestly instead of silently rerouting.
    const ok = !overLimit && eligible(namedAgent);
    return {
      ok, mode: 'named', named_agent: namedAgent, fallback: false,
      legs: ok ? [{ agent: namedAgent, role: 'primary', level: CAPABILITY_REGISTRY.agents[namedAgent].capabilities[classified.required[0]] }] : [],
      fallback_chain: [], consensus: { requested: classified.consensus, possible: false, reason: 'named_agent_single_leg' },
      required: classified.required, media: classified.media, links: classified.links, limits, excluded,
    };
  }
  const ordered = [...AUTO_ORDER, ...Object.keys(CAPABILITY_REGISTRY.agents).filter(n => !AUTO_ORDER.includes(n))];
  const legs = [];
  for (const name of ordered) {
    if (eligible(name)) legs.push({ agent: name, role: legs.length === 0 ? 'primary' : 'fallback' });
  }
  const consensusPossible = classified.consensus && legs.length >= 2;
  if (classified.consensus && !consensusPossible) limits.push('consensus_unavailable:fewer_than_2_eligible_agents');
  return {
    ok: !overLimit && legs.length > 0,
    mode: classified.consensus ? 'consensus' : 'auto',
    named_agent: null,
    fallback: legs.length > 1,
    legs: classified.consensus ? legs.slice(0, Math.max(2, Math.min(3, legs.length))) : legs.slice(0, 1),
    fallback_chain: classified.consensus ? legs.slice(3) : legs.slice(1),
    consensus: { requested: classified.consensus, possible: consensusPossible, agents: consensusPossible ? legs.slice(0, 3).map(l => l.agent) : [] },
    required: classified.required, media: classified.media, links: classified.links, limits, excluded,
  };
}

export function capabilitySummary() {
  const perCapability = {};
  for (const cap of CAPABILITY_TAXONOMY) {
    perCapability[cap] = Object.entries(CAPABILITY_REGISTRY.agents)
      .filter(([, e]) => ELIGIBLE.has(e.capabilities[cap])).map(([name]) => name);
  }
  return {
    registry_version: 1,
    agents: Object.keys(CAPABILITY_REGISTRY.agents).length,
    taxonomy: CAPABILITY_TAXONOMY,
    eligible_by_capability: perCapability,
    honest_limits: [
      'unknown capability = unproven, never routed to (fail-closed)',
      `direct media analysis <= ${TELEGRAM_SAFE_DOWNLOAD_BYTES} bytes; queued reference <= ${TELEGRAM_REFERENCE_MAX_BYTES} bytes; above = honest reject`,
      'links https+443 only, private hosts rejected',
      'named trio/local agent is never substituted',
      'non-free mesh providers excluded unless opted in by name ($0 rule)',
      'consensus requires >=2 distinct eligible agents; otherwise degraded, never fabricated',
      'code-only until a re-pinned deploy; production pin unchanged by this registry',
    ],
  };
}
