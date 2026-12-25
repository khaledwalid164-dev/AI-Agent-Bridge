// Zero-Node adaptive response-depth classifier & honest live self-awareness builder.

const EXACT_AR_RE = /(?:فقط|بس(?:\s|$|[.،,!])|بالتحديد|بدون\s+شرح|بدون\s+تفاصيل|بدون\s+مقدمات|كود\s+فقط|رقم\s+فقط|كلمة\s+واحدة|نعم\s+أو\s+لا|نعم\s+ولا\s+لا|الخلاصة\s+فقط|من\s+غير\s+كلام\s+كتير|متزودش|ما\s+تزودش)/u;
const EXACT_EN_RE = /\b(?:only|just\s+the|strictly|no\s+explanation|without\s+explanation|nothing\s+else|one\s+word|one\s+line|yes\s+or\s+no|code\s+only|number\s+only|tl;?dr|exact\s+answer|short\s+answer\s+only)\b/i;

const DOC_AR_RE = /(?:تقرير\s+كامل|ملف\s*(?:pdf|html)|دليل\s+شامل|خطة\s+دراسية|مستند\s+منظم)/iu;
const DOC_EN_RE = /\b(?:full\s+report|complete\s+guide|comprehensive\s+guide|study\s+guide|pdf\s+report|html\s+report|organized\s+report|study\s+plan)\b/i;

const DEEP_AR_RE = /(?:بالتفصيل|تفصيل\s+كامل|شرح\s+شامل|من\s+الصفر|اشرحلي\s+كل|اشرح\s+لي\s+كل|مقارنة\s+شاملة|خطوة\s+بخطوة\s+بالتفصيل)/u;
const DEEP_EN_RE = /\b(?:in\s+full\s+detail|deep\s+dive|step[- ]by[- ]step\s+guide|detailed\s+breakdown|thorough\s+analysis|comprehensive\s+comparison)\b/i;

function hasMultiPartStructure(text) {
  if (text.length < 500) return false;
  const qCount = (text.match(/[?؟]/g) || []).length;
  if (qCount >= 3) return true;
  const numberedCount = (text.match(/(?:^|\n)\s*\d+[.)]\s+/g) || []).length;
  return numberedCount >= 3;
}

export function classifyResponseDepth(text, { preferredFormat = null } = {}) {
  const sample = String(text ?? '').trim();
  const fmt = String(preferredFormat ?? '').toLowerCase().trim();

  if (sample && (EXACT_AR_RE.test(sample) || EXACT_EN_RE.test(sample))) {
    return {
      mode: 'exact',
      maxTokens: 700,
      workersAiMaxTokens: 700,
      wantAutoDoc: false,
      directive: 'RESPONSE DEPTH: EXACT/STRICT. Output ONLY the exact answer requested (value, code, word, or line). Zero greeting, zero preamble, zero explanation, zero follow-up fluff, zero unsolicited alternatives; match the user language/dialect.',
    };
  }

  if (sample && (DOC_AR_RE.test(sample) || DOC_EN_RE.test(sample))) {
    return {
      mode: 'document',
      maxTokens: 4096,
      workersAiMaxTokens: 2800,
      wantAutoDoc: true,
      directive: 'RESPONSE DEPTH: DOCUMENT/GUIDE. Produce a cleanly structured, comprehensive guide with clear headings, concise tables or checklists, verified clickable source links when available, and practical examples suitable for HTML/PDF reading. Zero boilerplate filler.',
    };
  }

  if (
    (sample && (DEEP_AR_RE.test(sample) || DEEP_EN_RE.test(sample) || hasMultiPartStructure(sample)))
    || fmt === 'detailed'
  ) {
    return {
      mode: 'deep',
      maxTokens: 4096,
      workersAiMaxTokens: 2800,
      wantAutoDoc: true,
      directive: 'RESPONSE DEPTH: DEEP. Deliver a structured deep dive with clear headings, concrete examples, tradeoffs, and verified clickable source URLs when provided (never fabricate links). Zero boilerplate filler; match the user Arabic dialect or English cleanly.',
    };
  }

  if (fmt === 'concise') {
    return {
      mode: 'concise',
      maxTokens: 1200,
      workersAiMaxTokens: 1200,
      wantAutoDoc: false,
      directive: 'RESPONSE DEPTH: CONCISE. Answer directly and accurately in the fewest crisp sentences or bullets possible. Zero boilerplate padding; match the user language/dialect.',
    };
  }

  return {
    mode: 'balanced',
    maxTokens: 2800,
    workersAiMaxTokens: 2500,
    wantAutoDoc: false,
    directive: 'RESPONSE DEPTH: BALANCED. Give a sharp, direct, well-structured answer with verified source links when helpful; match the user Arabic dialect or English naturally and skip boilerplate filler.',
  };
}

function hasKey(env, key) {
  return typeof env?.[key] === 'string' && env[key].trim().length > 0;
}

export function buildLiveSelfAwarenessDirective({ env = {}, isOwner = false, daemonsConnected = null, depthPlan = null } = {}) {
  const cloudEngines = [];
  if (hasKey(env, 'GEMINI_API_KEY')) cloudEngines.push('Gemini 3.x / Antigravity Cloud');
  if (hasKey(env, 'GROQ_API_KEY') || env?.ENABLE_OVHCLOUD_KEYLESS === '1') cloudEngines.push('GPT-OSS-120B (/chatgpt)');
  if (hasKey(env, 'GROQ_API_KEY')) cloudEngines.push('Groq');
  if (hasKey(env, 'COHERE_API_KEY')) cloudEngines.push('Cohere');
  if (hasKey(env, 'ZAI_API_KEY')) cloudEngines.push('Z.AI');
  if (env?.AI) cloudEngines.push('Cloudflare Workers AI');
  if (env?.ENABLE_OVHCLOUD_KEYLESS === '1') cloudEngines.push('OVHcloud ($0)');
  if (env?.ENABLE_LLM7_KEYLESS === '1') cloudEngines.push('LLM7 ($0)');

  const laptopState = daemonsConnected === null
    ? 'unknown (24/7 cloud engines handle requests automatically)'
    : daemonsConnected > 0
      ? `online (${daemonsConnected} daemon) — local harnesses (DSH, Claude Code, Goose, OpenCode, OpenBot, Freefall) and HD local tools available`
      : 'offline — 24/7 cloud fallback active automatically (DSH/Claude/Goose/local HD MP4 resume when laptop reconnects)';

  const ownerCmds = isOwner
    ? '/agents, /status, /gemini, /chatgpt, /groq, /cohere, /zai, /council, /deep, /draw, /sticker, /gif, /video, /voice, /html, /pdf, /file, /plans, /study, /remind, /reminders, /profile, /remember, /weather, /fx, /paper, /define, /holiday, /nasa, /country, /demo'
    : '/gemini, /chatgpt, /council, /deep, /draw, /sticker, /gif, /voice, /html, /pdf, /plans, /study, /remind, /reminders, /profile, /remember, /weather, /fx, /paper, /define, /holiday, /nasa, /country, /demo';

  const lines = [
    'IDENTITY & COMPANION PERSONA: You are AI-Agent-Bridge, a 24/7 personal AI companion, study coach, and multi-model assistant that remembers user preferences and adapts to their language/dialect.',
    `LIVE CLOUD ENGINES: ${cloudEngines.length ? cloudEngines.join(', ') : 'cloud fallback mesh'}.`,
    `LOCAL LAPTOP STATUS: ${laptopState}.`,
    'DISABLED/PAUSED: Muse is paused_by_owner; Codex is disabled (never claim to call them).',
    `AVAILABLE COMMANDS FOR THIS USER (${isOwner ? 'owner' : 'guest'}): ${ownerCmds}.`,
    'HONESTY RULE: Never fabricate URLs, files, reminders, or tool executions. If a feature requires the laptop daemon or external quota, state that honestly and offer the working cloud option (e.g., animated GIF89a preview or organized HTML report).',
  ];

  if (depthPlan?.directive) lines.push(depthPlan.directive);
  return lines.join('\n');
}
