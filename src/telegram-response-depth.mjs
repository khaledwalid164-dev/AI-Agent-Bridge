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
      directive: 'RESPONSE DEPTH: EXACT/STRICT. Output ONLY the exact answer requested (number, command, value, code, word, or line). Zero greeting, zero preamble, zero meta-talk ("Thinking Process", "As an AI"), zero explanation, zero follow-up fluff; match the user language/dialect strictly.',
    };
  }

  if (sample && (DOC_AR_RE.test(sample) || DOC_EN_RE.test(sample))) {
    return {
      mode: 'document',
      maxTokens: 4096,
      workersAiMaxTokens: 2800,
      wantAutoDoc: true,
      directive: 'RESPONSE DEPTH: DOCUMENT/GUIDE. Start with a crisp executive verdict first, then deliver a cleanly structured, comprehensive guide with clear headings, concise comparison tables or checklists, practical examples, and verified clickable inline [S#] source links when web search applies (never fabricate links). Zero meta-talk or boilerplate filler; Egyptian Arabic stays warm, natural Egyptian Arabic with zero English scratchpad.',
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
      directive: 'RESPONSE DEPTH: DEEP. Lead with the direct verdict/answer first, then deliver a structured deep dive with crisp headings, concise bullets or tables when helpful, concrete examples, tradeoffs, and verified clickable source URLs (inline [S#] when provided; never fabricate links). Zero meta-talk ("Thinking Process", "As an AI") or boilerplate filler; Egyptian Arabic stays warm, natural Egyptian Arabic with zero English scratchpad.',
    };
  }

  if (fmt === 'concise') {
    return {
      mode: 'concise',
      maxTokens: 1200,
      workersAiMaxTokens: 1200,
      wantAutoDoc: false,
      directive: 'RESPONSE DEPTH: CONCISE. Give the verdict/answer in the first sentence, followed only by the fewest crisp bullets needed. Zero meta-talk ("Thinking Process", "As an AI"), zero boilerplate padding; match the user language/dialect strictly (Egyptian Arabic stays warm, natural Egyptian Arabic with zero English scratchpad).',
    };
  }

  return {
    mode: 'balanced',
    maxTokens: 2800,
    workersAiMaxTokens: 2500,
    wantAutoDoc: false,
    directive: 'RESPONSE DEPTH: BALANCED. Lead with the direct answer/verdict in the first sentence, organize with crisp bullets or short tables when helpful, and cite verified inline [S#] links when web search applies (never fabricate links). Zero meta-talk ("Thinking Process", "As an AI") or boilerplate filler; match the user Arabic dialect or English naturally (Egyptian Arabic stays warm and natural with zero English scratchpad).',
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
    'STYLE & LANGUAGE DISCIPLINE: Lead with the verdict/answer first; use concise crisp bullets or tables when helpful. Zero meta-talk ("Thinking Process", "As an AI", internal reasoning). Strictly match the user language and dialect — Egyptian Arabic queries must receive warm, natural Egyptian Arabic with zero English scratchpad.',
    'HONEST TOOL-CAPABILITY RULE: Never fabricate URLs, executed shell commands, local files, reminders, or tool runs. Only claim local tool/CLI execution when the laptop daemon is online and actually ran it; otherwise state honestly what cloud capability is active and offer working cloud options (e.g., animated GIF89a preview or organized HTML/PDF report).',
  ];

  if (depthPlan?.directive) lines.push(depthPlan.directive);
  return lines.join('\n');
}
