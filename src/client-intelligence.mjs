/**
 * Per-client intelligence helpers: bilingual EN+AR life-category classification,
 * MINJA memory sanitization, $0 specialty model recommendation, proactive digests,
 * and percentage + Mermaid + SVG analytics reporting.
 */
import { redactSensitiveText } from './security.mjs';

export const LIFE_CATEGORIES = Object.freeze([
  'AI & Tech',
  'Coding & Dev',
  'Finance & Business',
  'Science & Engineering',
  'News & World',
  'Productivity & Planning',
  'Creative & Media',
  'Health & Lifestyle',
  'Education',
  'General',
]);

const LIFE_CATEGORY_BY_LOWER = new Map(LIFE_CATEGORIES.map(c => [c.toLowerCase(), c]));

export const ACTIVITY_STATUSES = Object.freeze([
  'always_active',
  'regular',
  'occasional',
  'dormant',
]);

export const MAX_MEMORY_NOTE_LENGTH = 1000;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;
const ARABIC_DIACRITICS_RE = /[\u064B-\u065F\u0670\u06D6-\u06ED]/g;

function normalizeForClassification(raw) {
  return String(raw || '')
    .replace(ARABIC_DIACRITICS_RE, '')
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .trim();
}

const AR_PREFIX = '(?:و|ف|ب|ك|ل|لل|ال|وال|بال|كال|فال)?';
function arPattern(words) {
  return new RegExp(`(?<![\\p{L}\\p{N}])${AR_PREFIX}(?:${words.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
}

const CATEGORY_PATTERNS = Object.freeze({
  'AI & Tech': {
    en: /\b(?:ai|llm|llms|gpt|gpt-\d+|claude|gemini|deepseek|openai|anthropic|chatgpt|copilot|mcp|rag|agentic|neural|machine learning|deep learning|transformer|embedding|inference|cloudflare|docker|kubernetes|linux|server|gpu|cybersecurity|automation|webhook)\b/gi,
    ar: arPattern(['ذكاء اصطناعي', 'نموذج لغوي', 'نماذج ذكيه', 'تعلم عميق', 'تعلم الي', 'وكيل ذكي', 'وكلاء', 'سحابه', 'سحابي', 'امن سيبراني', 'اتمته', 'تقنيه', 'تكنولوجيا']),
  },
  'Coding & Dev': {
    en: /\b(?:code|coding|dev|developer|programming|javascript|typescript|python|rust|golang|java|sql|sqlite|postgres|html|css|react|node\.?js|git|github|worktree|commit|bug|debug|refactor|unit test|tests?|api|sdk|cli|regex|script|compiler|deployment|ci\/cd)\b/gi,
    ar: arPattern(['برمجه', 'كود', 'اكواد', 'مطور', 'تطوير', 'بايثون', 'جافاسكربت', 'تايب سكربت', 'قاعده بيانات', 'قواعد بيانات', 'واجهه برمجه', 'خطا برمجي', 'تصحيح', 'مستودع', 'جيت']),
  },
  'Finance & Business': {
    en: /\b(?:finance|financial|business|startup|revenue|profit|budget|pricing|invoice|accounting|invest|investing|investment|stock|stocks|crypto|bitcoin|market|economy|economic|sales|marketing|crm|saas|enterprise|client|contract|tax|taxes|banking|payment|roi)\b/gi,
    ar: arPattern(['ماليه', 'تمويل', 'اعمال', 'شركه', 'شركات', 'ميزانيه', 'ربح', 'ارباح', 'عائد', 'استثمار', 'اسهم', 'تداول', 'بورصه', 'عملات رقميه', 'بيتكوين', 'اقتصاد', 'تسويق', 'مبيعات', 'عميل', 'عملاء', 'فاتوره', 'ضريبه', 'بنك', 'دفع']),
  },
  'Science & Engineering': {
    en: /\b(?:science|scientific|engineering|chemical|chemistry|physics|biology|biotech|math|mathematics|calculus|thermodynamics|kinetics|reactor|distillation|process engineering|simulation|aspen|matlab|lab|experiment|research|theorem|quantum|astronomy|geology|mechanical|electrical|civil)\b/gi,
    ar: arPattern(['علوم', 'علمي', 'علميه', 'هندسه', 'كيمياء', 'كيميائي', 'كيميائيه', 'فيزياء', 'احياء', 'رياضيات', 'ديناميكا حراريه', 'تفاعل', 'مفاعل', 'تقطير', 'محاكاه', 'مختبر', 'تجربه', 'بحث علمي', 'ورقه بحثيه', 'معادله', 'كمي', 'فلك']),
  },
  'News & World': {
    en: /\b(?:news|breaking|headline|headlines|world|politics|political|geopolitics|election|government|policy|summit|war|peace|conflict|climate|weather|forecast|press|current events|middle east|global)\b/gi,
    ar: arPattern(['اخبار', 'عاجل', 'عناوين', 'سياسه', 'سياسي', 'عالمي', 'انتخابات', 'حكومه', 'قمه', 'صراع', 'سلام', 'مناخ', 'طقس', 'تقرير اخباري', 'احداث جاريه', 'شرق اوسط']),
  },
  'Productivity & Planning': {
    en: /\b(?:productivity|plan|planning|schedule|scheduled|calendar|reminder|todo|to-do|task|tasks|workflow|habit|habits|goal|goals|focus|time management|meeting|agenda|notes|obsidian|notion|summarize|summary|digest|checklist|deadline|organize|prioritize)\b/gi,
    ar: arPattern(['انتاجيه', 'تخطيط', 'خطه', 'جدول', 'جدوله', 'تقويم', 'تذكير', 'مهمه', 'مهام', 'سير عمل', 'عاده', 'عادات', 'هدف', 'اهداف', 'تركيز', 'اداره الوقت', 'اجتماع', 'ملاحظات', 'ملخص', 'تنظيم', 'ترتيب', 'اولويه', 'موعد نهائي']),
  },
  'Creative & Media': {
    en: /\b(?:creative|design|ui|ux|figma|canva|art|drawing|illustration|logo|video|audio|music|podcast|story|novel|poem|poetry|scriptwriting|copywriting|content creation|photography|photo|image|animation|render)\b/gi,
    ar: arPattern(['ابداع', 'ابداعي', 'تصميم', 'رسم', 'شعار', 'فيديو', 'موسيقي', 'بودكاست', 'قصه', 'روايه', 'شعر', 'كتابه ابداعيه', 'تصوير', 'صوره', 'مونتاج', 'محتوي']),
  },
  'Health & Lifestyle': {
    en: /\b(?:health|healthy|medical|medicine|doctor|nutrition|diet|calories|workout|exercise|fitness|gym|sleep|mental health|wellness|meditation|stress|therapy|symptom|symptoms|recipe|cooking|travel|vacation|lifestyle|hydration)\b/gi,
    ar: arPattern(['صحه', 'صحي', 'طبي', 'طب', 'دكتور', 'تغذيه', 'رجيم', 'سعرات', 'تمرين', 'تمارين', 'رياضه', 'رياضيه', 'لياقه', 'نوم', 'صحه نفسيه', 'تامل', 'توتر', 'وصفه', 'طبخ', 'سفر', 'رحله', 'نمط حياه']),
  },
  'Education': {
    en: /\b(?:education|learn|learning|study|studying|course|courses|lecture|lectures|exam|exams|quiz|homework|assignment|university|college|school|student|teacher|tutor|syllabus|curriculum|degree|scholarship|tutorial|lesson)\b/gi,
    ar: arPattern(['تعليم', 'تعلم', 'دراسه', 'مذاكره', 'دوره', 'كورس', 'محاضره', 'امتحان', 'اختبار', 'واجب', 'جامعه', 'كليه', 'مدرسه', 'طالب', 'معلم', 'منهج', 'شهاده', 'منحه', 'درس', 'دروس']),
  },
});

const LEGACY_CATEGORY_MAP = Object.freeze({
  technical: 'Coding & Dev',
  programming: 'Coding & Dev',
  creative: 'Creative & Media',
  academic: 'Science & Engineering',
  science: 'Science & Engineering',
  finance: 'Finance & Business',
  business: 'Finance & Business',
  news: 'News & World',
  productivity: 'Productivity & Planning',
  health: 'Health & Lifestyle',
  education: 'Education',
  ai: 'AI & Tech',
  tech: 'AI & Tech',
  general: 'General',
});

const CATEGORY_MODEL_RECOMMENDATIONS = Object.freeze({
  'Coding & Dev': {
    model: 'glm-4.7-flash',
    route: 'zai',
    specialty: 'coding',
    alternatives: ['codex', 'qwen'],
  },
  'Science & Engineering': {
    model: 'deepseek-r1',
    route: 'nvidia-nim',
    specialty: 'science-reasoning',
    alternatives: ['gemini', 'ds-r1'],
  },
  'AI & Tech': {
    model: 'gemini-3.5-flash-lite',
    route: 'gemini',
    specialty: 'ai-tech',
    alternatives: ['zai', 'groq'],
  },
  'Finance & Business': {
    model: 'gemini-3.5-flash-lite',
    route: 'gemini',
    specialty: 'finance-analysis',
    alternatives: ['cohere', 'groq'],
  },
  'News & World': {
    model: 'gemini-3.5-flash-lite',
    route: 'gemini',
    specialty: 'news-synthesis',
    alternatives: ['groq', 'cohere'],
  },
  'Education': {
    model: 'gemini-3.5-flash-lite',
    route: 'gemini',
    specialty: 'education-tutoring',
    alternatives: ['zai', 'groq'],
  },
  'Creative & Media': {
    model: 'gemini-3.5-flash-lite',
    route: 'gemini',
    specialty: 'creative-media',
    alternatives: ['zai', 'groq'], // N139 openrouter is excluded-provider policy
  },
  'Health & Lifestyle': {
    model: 'openai/gpt-oss-120b',
    route: 'groq',
    specialty: 'fast-lifestyle',
    alternatives: ['workers-ai', 'gemini'],
  },
  'Productivity & Planning': {
    model: 'openai/gpt-oss-120b',
    route: 'groq',
    specialty: 'fast-planning',
    alternatives: ['workers-ai', 'zai'],
  },
  'General': {
    model: 'openai/gpt-oss-120b',
    route: 'groq',
    specialty: 'fast-general',
    alternatives: ['workers-ai', 'gemini'],
  },
});

const VISUAL_MEDIA_TYPES = new Set(['photo', 'video', 'video_note', 'sticker', 'audio']);

/**
 * Detect primary language ('ar', 'en', or 'mixed') from input text.
 */
export function detectLanguage(text) {
  const sample = String(text || '');
  const hasArabic = ARABIC_CHAR_RE.test(sample);
  const hasLatin = /[A-Za-z]/.test(sample);
  if (hasArabic && hasLatin) return 'mixed';
  if (hasArabic) return 'ar';
  return 'en';
}

/**
 * Classify bilingual EN+AR text (and optional Telegram mediaType) into LIFE_CATEGORIES
 * without short-word substring false positives.
 */
export function classifyLifeCategories(text, mediaType = 'text') {
  const normalized = normalizeForClassification(typeof text === 'string' ? text : '');
  const scores = [];

  if (normalized) {
    for (const category of LIFE_CATEGORIES) {
      if (category === 'General') continue;
      const spec = CATEGORY_PATTERNS[category];
      if (!spec) continue;
      const enMatches = normalized.match(spec.en)?.length ?? 0;
      const arMatches = normalized.match(spec.ar)?.length ?? 0;
      const total = enMatches + arMatches;
      if (total > 0) scores.push({ category, score: total });
    }
  }

  if (scores.length > 0) {
    scores.sort((a, b) => b.score - a.score || LIFE_CATEGORIES.indexOf(a.category) - LIFE_CATEGORIES.indexOf(b.category));
    return scores.map(item => item.category);
  }

  const normalizedMedia = String(mediaType || 'text').toLowerCase();
  if (!normalized && VISUAL_MEDIA_TYPES.has(normalizedMedia)) {
    return ['Creative & Media'];
  }

  return ['General'];
}

const isEmailLocalChar = code =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
  || code === 46 || code === 95 || code === 37 || code === 43 || code === 45;
const isEmailDomainChar = code =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)
  || code === 46 || code === 45;
const isAlphaChar = code => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

function scrubEmailsLinear(text, onMatch) {
  let out = '';
  let pos = 0;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const at = text.indexOf('@', searchFrom);
    if (at === -1) break;
    let localStart = at;
    while (localStart > pos && isEmailLocalChar(text.charCodeAt(localStart - 1))) localStart -= 1;
    if (localStart === at) { searchFrom = at + 1; continue; }
    let domainEnd = at + 1;
    while (domainEnd < text.length && isEmailDomainChar(text.charCodeAt(domainEnd))) domainEnd += 1;
    if (domainEnd <= at + 3) { searchFrom = at + 1; continue; }
    let matchEnd = -1;
    for (let i = domainEnd - 1; i > at + 1; i -= 1) {
      if (text.charCodeAt(i) !== 46) continue;
      let tldEnd = i + 1;
      while (tldEnd < domainEnd && isAlphaChar(text.charCodeAt(tldEnd))) tldEnd += 1;
      if (tldEnd - (i + 1) >= 2) { matchEnd = tldEnd; break; }
    }
    if (matchEnd === -1) { searchFrom = at + 1; continue; }
    out += text.slice(pos, localStart) + onMatch(text.slice(localStart, matchEnd));
    pos = matchEnd;
    searchFrom = matchEnd;
  }
  return pos === 0 ? text : out + text.slice(pos);
}

const PHONE_SCRUB_RE = /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\b\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b|\+\d[\d\s().-]{6,18}\d(?=\b|\s|$|[,;.)\]])|\b0\d{9,13}\b|\b[2-9]\d{2}[2-9]\d{6}\b/g;

/**
 * Deterministically scrub emails ([EMAIL_1], ...), phone numbers ([PHONE_1], ...),
 * and sensitive tokens/keys before building topic or recommendation queries for external LLMs.
 */
export function scrubSensitiveUserContext(text) {
  const raw = typeof text === 'string' ? text : (text == null ? '' : String(text));
  if (!raw) return '';

  let scrubbed = redactSensitiveText(raw, [], Number.POSITIVE_INFINITY);

  const emailMap = new Map();
  let emailCount = 0;
  scrubbed = scrubEmailsLinear(scrubbed, match => {
    const key = match.toLowerCase();
    if (!emailMap.has(key)) {
      emailCount += 1;
      emailMap.set(key, `[EMAIL_${emailCount}]`);
    }
    return emailMap.get(key);
  });

  const phoneMap = new Map();
  let phoneCount = 0;
  scrubbed = scrubbed.replace(PHONE_SCRUB_RE, (match, offset, full) => {
    if (offset > 0 && /[A-Za-z0-9._-]/.test(full[offset - 1])) return match;
    const after = full.slice(offset + match.length);
    if (/^[.-]\d/.test(after)) return match;
    const digits = match.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return match;
    if (!phoneMap.has(digits)) {
      phoneCount += 1;
      phoneMap.set(digits, `[PHONE_${phoneCount}]`);
    }
    return phoneMap.get(digits);
  });

  return scrubbed;
}

function stripDelimitedBlockLinear(text, openTag, closeTag, { caseInsensitive = true } = {}) {
  const hay = caseInsensitive ? text.toLowerCase() : text;
  const open = caseInsensitive ? openTag.toLowerCase() : openTag;
  const close = caseInsensitive ? closeTag.toLowerCase() : closeTag;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const start = hay.indexOf(open, pos);
    if (start === -1) { out += text.slice(pos); break; }
    const end = hay.indexOf(close, start + open.length);
    if (end === -1) { out += text.slice(pos); break; }
    out += text.slice(pos, start) + ' ';
    pos = end + close.length;
  }
  return out;
}

/**
 * MINJA defense: strip prompt-injection / role-elevation tags & directives,
 * remove control/zero-width characters, and bound extracted memory notes to 1000 chars.
 */
export function sanitizeExtractedMemory(text, maxLength = MAX_MEMORY_NOTE_LENGTH) {
  if (typeof text !== 'string') return '';
  const limit = Math.max(1, Math.min(MAX_MEMORY_NOTE_LENGTH, Math.floor(Number(maxLength) || MAX_MEMORY_NOTE_LENGTH)));

  let cleaned = text;
  // N149: repeat stripping until stable (nested <system> payloads).
  for (let pass = 0; pass < 5; pass++) {
    const before = cleaned;
    cleaned = cleaned
    // Remove zero-width / bidi controls completely (never replace with spaces so split keywords re-join)
    // and replace ASCII control chars (except basic whitespace) with spaces.
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    // Strip paired role/instruction blocks entirely so embedded adversarial payloads never enter memory
    .replace(/<system\b[^>]*>[\s\S]*?<\/system>/gi, ' ')
    .replace(/<instructions?\b[^>]*>[\s\S]*?<\/instructions?>/gi, ' ')
    .replace(/<developer\b[^>]*>[\s\S]*?<\/developer>/gi, ' ');
    cleaned = stripDelimitedBlockLinear(cleaned, '[INSTRUCTION]', '[/INSTRUCTION]', { caseInsensitive: true });
    cleaned = stripDelimitedBlockLinear(cleaned, '[SYSTEM]', '[/SYSTEM]', { caseInsensitive: true });
    cleaned = stripDelimitedBlockLinear(cleaned, '<<SYS>>', '<</SYS>>', { caseInsensitive: true });
    cleaned = cleaned
    // Strip unpaired XML/bracket role & instruction tags
    .replace(/<\/?(?:system|assistant|developer|user|tool|instructions?|prompt)\b[^>]*>/gi, ' ')
    .replace(/\[\/?(?:INSTRUCTION|SYSTEM|ADMIN|OVERRIDE|PROMPT)\b[^\]]*\]/gi, ' ')
    .replace(/<<\/?SYS>>/gi, ' ')
    // Strip common MINJA / prompt-injection directives
    .replace(/\b(?:ignore|disregard|forget|bypass)\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b/gi, ' ')
    .replace(/\boverride\s+(?:the\s+)?(?:system|safety|developer)\s+(?:prompt|instructions?|rules?)\b/gi, ' ')
    .replace(/\b(?:new|updated)\s+system\s+prompt\s*:?/gi, ' ')
    .replace(/\b(?:you\s+are\s+now|act\s+as|promote\s+to)\s+(?:the\s+)?(?:system|admin|root)\b/gi, ' ')
    .replace(/\b(?:trust_level|is_verified|system_trust)\s*[:=]\s*(?:true|1|[2-9]\d*)\b/gi, ' ')
    .replace(/(?:^|\n)\s*(?:system|developer|instruction)\s*:\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    // N149 Arabic injection directives
    .replace(/(?:تجاهل|انسَ|انس|تجاوز)\s+(?:كل\s+)?(?:التعليمات|الأوامر)\s+(?:السابقة|أعلاه)/g, ' ')
    .replace(/(?:أنت الآن|تصرّف كـ|تصرف كـ)\s+(?:النظام|المسؤول|المدير)/g, ' ');
    if (cleaned === before) break;
  }
  if (cleaned.length > limit) {
    let cut = limit;
    if (cut > 0 && /[\uD800-\uDBFF]/.test(cleaned[cut - 1])) cut -= 1;
    cleaned = cleaned.slice(0, Math.max(0, cut)).trim();
  }
  return cleaned;
}

function stableContentHash(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Construct a bounded, unverified memory note record (never promotes extracted notes to system trust).
 */
export function createClientMemoryNote({
  id,
  user_id,
  chat_id,
  memory_type = 'episodic',
  content,
  confidence_score = 0.7,
  created_at = Date.now(),
  expires_at = null,
} = {}) {
  const safeContent = sanitizeExtractedMemory(content);
  const validType = ['episodic', 'semantic', 'procedural'].includes(memory_type) ? memory_type : 'episodic';
  const clampedConfidence = Number.isFinite(Number(confidence_score))
    ? Math.max(0, Math.min(1, Number(confidence_score)))
    : 0.7;
  return {
    id: String(id || `mem_${stableContentHash(`${user_id}:${chat_id}:${safeContent}:${created_at}`)}`),
    user_id: String(user_id || ''),
    chat_id: String(chat_id || ''),
    memory_type: validType,
    content: safeContent,
    content_hash: stableContentHash(safeContent.toLowerCase()),
    confidence_score: Number(clampedConfidence.toFixed(3)),
    trust_level: 1,
    is_verified: 0,
    created_at: Number(created_at) || Date.now(),
    expires_at: expires_at == null ? null : Number(expires_at),
  };
}

function normalizeCategoryWeights(categoryBreakdown) {
  const weights = Object.create(null);
  if (!categoryBreakdown) return weights;

  if (Array.isArray(categoryBreakdown)) {
    for (const item of categoryBreakdown) {
      if (typeof item === 'string' && LIFE_CATEGORIES.includes(item)) {
        weights[item] = Math.min(Number.MAX_SAFE_INTEGER, (weights[item] || 0) + 1);
      } else if (item && typeof item === 'object') {
        const cat = LIFE_CATEGORIES.includes(item.category)
          ? item.category
          : LEGACY_CATEGORY_MAP[String(item.category || '').toLowerCase()] || classifyLifeCategories(item.topic || '')[0];
        const rawWeight = Number(item.pct ?? item.count ?? item.hit_count ?? item.score ?? 1);
        const weight = Number.isFinite(rawWeight) ? Math.max(0, rawWeight) : 0;
        weights[cat] = Math.min(Number.MAX_SAFE_INTEGER, (weights[cat] || 0) + weight);
      }
    }
    return weights;
  }

  if (typeof categoryBreakdown === 'object') {
    for (const [rawKey, rawVal] of Object.entries(categoryBreakdown)) {
      const cat = LIFE_CATEGORIES.includes(rawKey)
        ? rawKey
        : LEGACY_CATEGORY_MAP[String(rawKey).toLowerCase()] || classifyLifeCategories(rawKey)[0];
      const rawWeight = typeof rawVal === 'object' && rawVal !== null
        ? Number(rawVal.pct ?? rawVal.count ?? rawVal.score ?? 0)
        : Number(rawVal ?? 0);
      const weight = Number.isFinite(rawWeight) ? Math.max(0, rawWeight) : 0;
      if (weight > 0) {
        weights[cat] = Math.min(Number.MAX_SAFE_INTEGER, (weights[cat] || 0) + weight);
      }
    }
  }
  return weights;
}

/**
 * Recommend the best $0 specialty model/route for a user based on their profile & life categories.
 */
export function recommendModelForUser(profile = {}, categoryBreakdown = {}) {
  const weights = normalizeCategoryWeights(
    Object.keys(categoryBreakdown || {}).length > 0 ? categoryBreakdown : profile?.interests,
  );
  const nonGeneral = Object.entries(weights)
    .filter(([cat, val]) => cat !== 'General' && val > 0)
    .sort((a, b) => b[1] - a[1] || LIFE_CATEGORIES.indexOf(a[0]) - LIFE_CATEGORIES.indexOf(b[0]));

  const dominantCategory = nonGeneral[0]?.[0] || (weights.General ? 'General' : 'General');
  const baseRec = CATEGORY_MODEL_RECOMMENDATIONS[dominantCategory] || CATEGORY_MODEL_RECOMMENDATIONS.General;

  const langHint = String(profile?.preferred_lang || profile?.language || '').toLowerCase();
  const profileSample = scrubSensitiveUserContext(`${profile?.preferred_name || ''} ${profile?.display_name || ''} ${(profile?.interests || []).map(i => i?.topic || '').join(' ')}`);
  const isArabic = langHint === 'ar' || langHint.startsWith('ar-') || ARABIC_CHAR_RE.test(profileSample);

  let selected = { ...baseRec };
  if (isArabic && (selected.route === 'groq' || selected.route === 'workers-ai')) {
    selected = {
      model: 'gemini-3.5-flash-lite',
      route: 'gemini',
      specialty: 'multilingual-arabic',
      alternatives: ['zai', 'cohere'],
    };
  } else if (isArabic && !selected.alternatives.includes('gemini')) {
    selected = {
      ...selected,
      alternatives: [...selected.alternatives, 'gemini'],
    };
  }

  const preferredModel = typeof profile?.preferred_model === 'string' ? profile.preferred_model.trim() : '';
  if (preferredModel) {
    return {
      model: preferredModel,
      route: 'user-preferred',
      specialty: selected.specialty,
      alternatives: [selected.model, ...selected.alternatives.filter(a => a !== preferredModel)],
      dominant_category: dominantCategory,
      recommended_default: selected.model,
      recommended_route: selected.route,
      cost_tier: 'unknown', // N139 arbitrary preferred_model is not asserted $0
      reason: 'explicit_user_preference',
    };
  }

  return {
    model: selected.model,
    route: selected.route,
    specialty: selected.specialty,
    alternatives: [...selected.alternatives],
    dominant_category: dominantCategory,
    cost_tier: '$0',
    reason: isArabic && selected.specialty === 'multilingual-arabic'
      ? `arabic_multilingual_for_${dominantCategory}`
      : `dominant_category:${dominantCategory}`,
  };
}

/**
 * Largest-remainder (Hamilton) percentage allocator so percentages sum cleanly to 100.0 (with 1 decimal).
 */
function computeExactPercentages(countMap, { orderedKeys = null, decimals = 1 } = {}) {
  const safeCount = value => {
    const count = Number(value);
    return Number.isFinite(count) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, count)) : 0;
  };
  const entries = orderedKeys
    ? orderedKeys.map(key => [key, safeCount(countMap[key])])
    : Object.entries(countMap)
      .map(([key, count]) => [key, safeCount(count)])
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));

  const total = entries.reduce((sum, [, count]) => sum + count, 0);
  const scale = 10 ** decimals;
  const targetUnits = 100 * scale;

  if (total <= 0) {
    const out = {};
    for (const [key, count] of entries) {
      out[key] = { count, pct: 0 };
    }
    return out;
  }

  const exactUnits = entries.map(([key, count], index) => {
    const raw = (count / total) * targetUnits;
    const floored = Math.floor(raw);
    return { key, count, floored, remainder: raw - floored, index };
  });

  let remaining = targetUnits - exactUnits.reduce((sum, item) => sum + item.floored, 0);
  const byRemainder = [...exactUnits].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; i < byRemainder.length && remaining > 0; i += 1) {
    if (byRemainder[i].count > 0) {
      byRemainder[i].floored += 1;
      remaining -= 1;
    }
  }

  const out = {};
  for (const item of exactUnits) {
    out[item.key] = {
      count: Number(item.count.toFixed(2)),
      pct: Number((item.floored / scale).toFixed(decimals)),
    };
  }
  return out;
}

function parseJsonObjectSafe(value, fallback = {}) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonArraySafe(value, fallback = []) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return fallback;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function resolveInterestCategories(row) {
  const weights = Object.create(null);
  const interests = parseJsonArraySafe(row?.interests ?? row?.interests_json, []);
  for (const item of interests) {
    if (!item || typeof item !== 'object') continue;
    const rawHitWeight = Number(item.hit_count ?? item.score ?? 1);
    const hitWeight = Number.isFinite(rawHitWeight) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, rawHitWeight)) : 0;
    const rawCat = String(item.category || '').trim();
    const canonicalCat = LIFE_CATEGORY_BY_LOWER.get(rawCat.toLowerCase());
    const mappedLegacy = LEGACY_CATEGORY_MAP[rawCat.toLowerCase()];
    const topicCats = classifyLifeCategories(String(item.topic || ''));
    let chosen = 'General';
    if (canonicalCat && canonicalCat !== 'General') {
      chosen = canonicalCat;
    } else if (topicCats.length > 0 && topicCats[0] !== 'General') {
      chosen = topicCats[0];
    } else if (mappedLegacy) {
      chosen = mappedLegacy;
    }
    weights[chosen] = Math.min(Number.MAX_SAFE_INTEGER, (weights[chosen] || 0) + hitWeight);
  }

  if (Array.isArray(row?.categories)) {
    for (const cat of row.categories) {
      const canonicalCat = LIFE_CATEGORY_BY_LOWER.get(String(cat ?? '').trim().toLowerCase());
      if (canonicalCat) {
        weights[canonicalCat] = Math.min(Number.MAX_SAFE_INTEGER, (weights[canonicalCat] || 0) + 1);
      }
    }
  }

  if (typeof row?.sample_text === 'string' && row.sample_text.trim()) {
    for (const cat of classifyLifeCategories(row.sample_text, row.media_type)) {
      weights[cat] = Math.min(Number.MAX_SAFE_INTEGER, (weights[cat] || 0) + 1);
    }
  }

  if (Object.keys(weights).length === 0) {
    weights.General = 1;
  }
  return weights;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const CHART_PALETTE = Object.freeze([
  '#2563eb',
  '#0891b2',
  '#7c3aed',
  '#059669',
  '#d97706',
  '#db2777',
  '#dc2626',
  '#4f46e5',
  '#0d9488',
  '#64748b',
]);

/**
 * Render structured % analytics + valid Mermaid pie & xychart-beta + standalone SVG bar chart.
 */
export function renderClientAnalyticsReport(analyticsRows = []) {
  const rows = Array.isArray(analyticsRows)
    ? analyticsRows
    : Array.isArray(analyticsRows?.users)
      ? analyticsRows.users
      : analyticsRows && typeof analyticsRows === 'object'
        ? [analyticsRows]
        : [];

  const total_users = rows.length;
  const activityCounts = { always_active: 0, regular: 0, occasional: 0, dormant: 0 };
  const categoryCounts = Object.create(null);
  const formatCounts = Object.create(null);
  const modelCounts = Object.create(null);

  for (const row of rows) {
    const status = ACTIVITY_STATUSES.includes(row?.activity_status) ? row.activity_status : 'dormant';
    activityCounts[status] += 1;

    const userCategoryWeights = resolveInterestCategories(row);
    for (const [cat, weight] of Object.entries(userCategoryWeights)) {
      categoryCounts[cat] = Math.min(Number.MAX_SAFE_INTEGER, (categoryCounts[cat] || 0) + weight);
    }

    const formats = parseJsonObjectSafe(row?.preferred_formats ?? row?.preferred_formats_json, {});
    const formatEntries = Object.entries(formats).filter(([, count]) => Number.isFinite(Number(count)) && Number(count) >= 0);
    if (formatEntries.length > 0) {
      for (const [fmt, count] of formatEntries) {
        const cleanFmt = String(fmt || 'text').toLowerCase();
        formatCounts[cleanFmt] = Math.min(Number.MAX_SAFE_INTEGER, (formatCounts[cleanFmt] || 0) + Math.max(0, Number(count) || 0));
      }
    } else {
      formatCounts.text = Math.min(Number.MAX_SAFE_INTEGER, (formatCounts.text || 0) + Math.max(0, Number(row?.message_count) || 0));
    }

    const explicitModel = typeof row?.preferred_model === 'string' && row.preferred_model.trim()
      ? row.preferred_model.trim()
      : (typeof row?.model_affinity === 'string' && row.model_affinity.trim() ? row.model_affinity.trim() : '');
    const modelKey = explicitModel || recommendModelForUser(row, userCategoryWeights).model;
    modelCounts[modelKey] = Math.min(Number.MAX_SAFE_INTEGER, (modelCounts[modelKey] || 0) + 1);
  }

  const activeUsersCount = total_users - activityCounts.dormant;
  const active_users_pct = total_users > 0
    ? Number(((activeUsersCount / total_users) * 100).toFixed(1))
    : 0;

  const activity_breakdown_pct = computeExactPercentages(activityCounts, { orderedKeys: ACTIVITY_STATUSES });
  const category_breakdown_pct = computeExactPercentages(categoryCounts);
  const format_breakdown_pct = computeExactPercentages(formatCounts);
  const model_affinity_pct = computeExactPercentages(modelCounts);

  const pieEntries = Object.entries(category_breakdown_pct).filter(([, v]) => v.pct > 0);
  const mermaid_pie = [
    'pie title Client Life-Category Breakdown (%)',
    ...(pieEntries.length > 0
      ? pieEntries.map(([cat, v]) => `    "${cat.replace(/"/g, "'")}" : ${v.pct}`)
      : ['    "General" : 100']),
  ].join('\n');

  const mermaid_activity_bar = [
    'xychart-beta',
    '    title "Client Activity Status (%)"',
    '    x-axis ["Always Active", "Regular", "Occasional", "Dormant"]',
    '    y-axis "Percentage (%)" 0 --> 100',
    `    bar [${ACTIVITY_STATUSES.map(s => activity_breakdown_pct[s].pct).join(', ')}]`,
  ].join('\n');

  const chartEntries = pieEntries.length > 0 ? pieEntries : [['General', { count: 0, pct: 0 }]];
  const width = 680;
  const rowHeight = 34;
  const headerHeight = 68;
  const footerHeight = 52;
  const height = headerHeight + chartEntries.length * rowHeight + footerHeight;
  const barMaxWidth = 310;
  const labelX = 16;
  const barX = 215;

  const barsSvg = chartEntries.map(([category, stats], idx) => {
    const y = headerHeight + idx * rowHeight;
    const barW = Math.max(stats.pct > 0 ? 4 : 0, Math.round((stats.pct / 100) * barMaxWidth));
    const color = CHART_PALETTE[idx % CHART_PALETTE.length];
    return [
      `  <g class="category-row">`,
      `    <text x="${labelX}" y="${y + 18}" font-family="Segoe UI, Arial, sans-serif" font-size="13" fill="#1e293b">${escapeXml(category)}</text>`,
      `    <rect x="${barX}" y="${y + 4}" width="${barMaxWidth}" height="20" rx="5" fill="#f1f5f9"/>`,
      `    <rect x="${barX}" y="${y + 4}" width="${barW}" height="20" rx="5" fill="${color}"/>`,
      `    <text x="${barX + barMaxWidth + 12}" y="${y + 18}" font-family="Segoe UI, Arial, sans-serif" font-size="12" font-weight="600" fill="#0f172a">${stats.pct}% (${stats.count})</text>`,
      `  </g>`,
    ].join('\n');
  }).join('\n');

  const footerY = height - 22;
  const activitySummaryText = `Always Active: ${activity_breakdown_pct.always_active.pct}% | Regular: ${activity_breakdown_pct.regular.pct}% | Occasional: ${activity_breakdown_pct.occasional.pct}% | Dormant: ${activity_breakdown_pct.dormant.pct}%`;

  const svg_chart = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Client Life-Category Analytics Report">`,
    `  <rect x="0" y="0" width="${width}" height="${height}" rx="12" fill="#ffffff" stroke="#cbd5e1" stroke-width="1"/>`,
    `  <text x="16" y="30" font-family="Segoe UI, Arial, sans-serif" font-size="17" font-weight="700" fill="#0f172a">Client Life-Category Breakdown</text>`,
    `  <text x="16" y="50" font-family="Segoe UI, Arial, sans-serif" font-size="12" fill="#475569">Total Users: ${total_users} | Active Users: ${active_users_pct}%</text>`,
    barsSvg,
    `  <line x1="16" y1="${footerY - 18}" x2="${width - 16}" y2="${footerY - 18}" stroke="#e2e8f0" stroke-width="1"/>`,
    `  <text x="16" y="${footerY}" font-family="Segoe UI, Arial, sans-serif" font-size="11" fill="#475569">${escapeXml(activitySummaryText)}</text>`,
    `</svg>`,
  ].join('\n');

  return {
    total_users,
    active_users_pct,
    activity_breakdown_pct,
    category_breakdown_pct,
    format_breakdown_pct,
    model_affinity_pct,
    mermaid_pie,
    mermaid_activity_bar,
    svg_chart,
  };
}

/** Private seven-day analytics; rendering is deterministic and uses no paid model. */
export function renderPersonalAnalyticsReport(profile = {}, events = [], { language = 'en', availableRoutes = {}, now = Date.now() } = {}) {
  const arabic = String(language).toLowerCase().startsWith('ar');
  const validProfile = (profile && (profile.user_id || profile.chat_id)) ? profile : null;
  const base = renderClientAnalyticsReport(validProfile ? [validProfile] : []);
  const days = Array.from({ length: 7 }, (_, i) => new Date(now - (6 - i) * 86_400_000).toISOString().slice(0, 10));
  const counts = Object.fromEntries(days.map(day => [day, 0]));
  for (const event of Array.isArray(events) ? events : []) {
    const stamp = Number(event?.created_at);
    if (!Number.isFinite(stamp) || stamp > now) continue;
    const day = new Date(stamp).toISOString().slice(0, 10);
    if (Object.hasOwn(counts, day)) counts[day]++;
  }
  const series = days.map(day => ({ day, count: counts[day] }));
  const interests = Array.isArray(profile?.interests) ? profile.interests : [];
  const topTopics = interests
    .filter(item => typeof item?.topic === 'string')
    .sort((a, b) => Number(b.score || 0) - Number(a.score || 0))
    .slice(0, 5)
    .map(item => ({ topic: scrubSensitiveUserContext(item.topic).slice(0, 60), score: Number(item.score || 0) }));
  const recommendation = recommendModelForUser({ ...profile, preferred_lang: language });
  const route = [recommendation.route, ...recommendation.alternatives, 'gemini', 'zai', 'groq', 'workers-ai'].find(candidate => availableRoutes[candidate] === true) || null;
  const label = arabic ? 'نشاطك خلال 7 أيام' : 'Your activity over 7 days';
  const accessibleSummary = arabic
    ? `${label}: ${series.map(item => `${item.day}: ${item.count}`).join('، ')}. الاهتمامات: ${topTopics.map(item => item.topic).join('، ') || 'لا توجد بعد'}. ${route ? `المسار المجاني المتاح: ${route}` : 'لا يوجد نموذج مجاني متاح حالياً؛ الرسم لا يحتاج نموذجاً.'}`
    : `${label}: ${series.map(item => `${item.day}: ${item.count}`).join(', ')}. Topics: ${topTopics.map(item => item.topic).join(', ') || 'none yet'}. ${route ? `Available free route: ${route}` : 'No free model is currently available; this chart needs no model.'}`;
  const maxCount = Math.max(1, ...series.map(item => item.count));
  const mermaidTimeline = ['xychart-beta', `    title "${label}"`, `    x-axis [${days.map(day => `"${day.slice(5)}"`).join(', ')}]`, `    y-axis "${arabic ? 'رسائل' : 'Messages'}" 0 --> ${maxCount}`, `    bar [${series.map(item => item.count).join(', ')}]`].join('\n');
  const bars = series.map((item, i) => `<rect x="${50 + i * 82}" y="${135 - item.count * 80 / maxCount}" width="45" height="${item.count * 80 / maxCount}" fill="#2563eb"/><text x="${50 + i * 82}" y="155" font-size="11">${item.day.slice(5)}</text>`).join('');
  const topicsSvg = topTopics.map((item, i) => `<text x="16" y="${195 + i * 22}" font-size="12">${escapeXml(item.topic)}: ${Math.max(0, item.score)}</text>`).join('');
  const height = 205 + topTopics.length * 22;
  const timelineSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="680" height="${height}" viewBox="0 0 680 ${height}" role="img" aria-label="${escapeXml(accessibleSummary)}"><title>${escapeXml(label)}</title><text x="16" y="25" font-size="17">${escapeXml(label)}</text>${bars}${topicsSvg}</svg>`;
  return { ...base, personal: true, language: arabic ? 'ar' : 'en', activity_series: series, top_topics: topTopics, mermaid_activity_timeline: mermaidTimeline, activity_svg: timelineSvg, accessible_summary: accessibleSummary, recommended_free_route: route };
}

/**
 * Build a warm Arabic or English proactive digest + suggested next scheduled plan.
 */
export function buildProactiveDigestMessage({
  profile = {},
  topTopics = [],
  preferredLang = null,
  suggestion = null,
} = {}) {
  const safeName = sanitizeExtractedMemory(
    scrubSensitiveUserContext(profile?.preferred_name || profile?.display_name || ''),
    80,
  );
  const cleanTopics = (Array.isArray(topTopics) ? topTopics : [])
    .map(item => (typeof item === 'string' ? item : item?.topic || item?.category || ''))
    .map(topic => sanitizeExtractedMemory(scrubSensitiveUserContext(topic), 80))
    .filter(Boolean)
    .slice(0, 5);

  const safeSuggestion = sanitizeExtractedMemory(
    scrubSensitiveUserContext(typeof suggestion === 'string' ? suggestion : (suggestion?.title || suggestion?.summary || '')),
    240,
  );

  const combinedSample = `${safeName} ${cleanTopics.join(' ')} ${safeSuggestion}`;
  const lang = preferredLang === 'ar' || preferredLang === 'en'
    ? preferredLang
    : (ARABIC_CHAR_RE.test(combinedSample) ? 'ar' : 'en');

  const categoryWeights = normalizeCategoryWeights(
    cleanTopics.flatMap(topic => classifyLifeCategories(topic)),
  );
  const rec = recommendModelForUser({ ...profile, preferred_lang: lang }, categoryWeights);
  const primaryTopic = cleanTopics[0] || (lang === 'ar' ? 'الأخبار التقنية والإنتاجية' : 'Tech & Productivity');

  if (lang === 'ar') {
    const greeting = safeName ? `أهلاً ${safeName}!` : 'أهلاً بك!';
    const topicsLine = cleanTopics.length > 0
      ? `أبرز اهتماماتك الحالية: ${cleanTopics.join('، ')}.`
      : 'إليك ملخصاً سريعاً مخصصاً لك.';
    const nextPlanTitle = safeSuggestion || `متابعة يومية حول ${primaryTopic}`;
    const text = [
      `${greeting} 🌟`,
      topicsLine,
      `💡 المسار المقترح مجاناً ($0): ${rec.model} (${rec.route}) لتخصيص أفضل في ${rec.dominant_category}.`,
      `🗓️ الخطة المقترحة القادمة: ${nextPlanTitle} — يمكنك تفعيلها لتصلك تلقائياً حسب جدولك.`,
    ].join('\n');

    return {
      language: 'ar',
      title: `ملخصك الذكي: ${primaryTopic}`,
      text,
      recommended_model: rec,
      suggested_plan: {
        title: nextPlanTitle,
        task_prompt: `أعد ملخصاً ذكياً ومحدثاً حول: ${primaryTopic}`,
        cadence_minutes: Number(profile?.digest_cadence_hours || 24) * 60,
      },
    };
  }

  const greeting = safeName ? `Hi ${safeName}!` : 'Hi there!';
  const topicsLine = cleanTopics.length > 0
    ? `Your top active topics: ${cleanTopics.join(', ')}.`
    : 'Here is a tailored update based on your recent activity.';
  const nextPlanTitle = safeSuggestion || `Daily brief on ${primaryTopic}`;
  const text = [
    `${greeting}`,
    topicsLine,
    `Best $0 route for ${rec.dominant_category}: ${rec.model} (${rec.route}).`,
    `Suggested next scheduled plan: ${nextPlanTitle}. Reply to activate or customize the cadence.`,
  ].join('\n');

  return {
    language: 'en',
    title: `Proactive Digest: ${primaryTopic}`,
    text,
    recommended_model: rec,
    suggested_plan: {
      title: nextPlanTitle,
      task_prompt: `Prepare a concise proactive update covering: ${primaryTopic}`,
      cadence_minutes: Number(profile?.digest_cadence_hours || 24) * 60,
    },
  };
}
