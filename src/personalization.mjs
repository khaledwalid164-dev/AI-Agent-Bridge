import { sanitizeExtractedMemory, scrubSensitiveUserContext } from './client-intelligence.mjs';

const STOPWORDS = new Set(['the','a','an','and','or','but','in','on','at','to','for','of','with','by','is','are','was','were','be','been','have','has','had','do','does','did','will','would','could','should','may','might','can','this','that','these','those','i','you','he','she','it','we','they','me','him','her','us','them','from','about','into','over','after','before','between','through','during','without','under','above','below','up','down','out','off','again','further','then','once','here','there','when','where','why','how','all','any','both','each','few','more','most','other','some','such','no','nor','not','only','own','same','so','than','too','very','just','don','now','ال','في','على','من','إلى','عن','مع','هذا','هذه','ذلك','التي','الذي','أو','و','ثم','لكن','أن','إن','كان','كانت','يكون','تكون','هو','هي','هم','هن','أنا','نحن','أنت','أنتم','لقد','قد','لا','ما','ماذا','كيف','لماذا','متى','أين']);

const CATEGORY_KEYWORDS = {
  ai_agents: ['ai','agent','llm','gpt','model','prompt','automation','assistant','ذكاء','وكيل'],
  chemeng: ['chem','chemical','reactor','thermo','coolprop','cantera','process','kinetics','كيمياء','تفاعل','حرارة'],
  cloud_devops: ['cloud','docker','kubernetes','deploy','worker','wrangler','devops','aws','azure','سحابة','نشر'],
  security: ['security','auth','oauth','token','secret','vulnerability','cve',' sicherheit'.trim(),' أمن','امان','حماية'],
  design_media: ['design','ui','ux','media','image','video','figma','تصميم','وسائط'],
  productivity_brokers: ['task','workflow','broker','queue','schedule','productivity','مهمة','جدول'],
  research_science: ['research','science','analysis','experiment','paper','بحث','علم','تحليل'],
  programming: ['code','programming','bug','function','api','javascript','python','برمجة','كود','خطأ'],
};

const ARABIC_CATEGORY_KEYWORDS = { ai_agents:['ذكاء','وكيل'], chemeng:['كيمياء','تفاعل','حرارة'], cloud_devops:['سحابة','نشر'], security:['أمن','امان','حماية'], design_media:['تصميم','وسائط'], productivity_brokers:['مهمة','جدول'], research_science:['بحث','علم','تحليل'], programming:['برمجة','كود','خطأ'] };

export function classifyTopic(topic) {
  const t = String(topic || '').toLowerCase();
  const tokens = new Set(t.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  for (const [cat, words] of Object.entries(CATEGORY_KEYWORDS)) {
    // N151 word-boundary match for ASCII keywords (no substring FP)
    if (words.some(w => { const k=w.trim().toLowerCase(); return /^[a-z0-9]+$/.test(k) ? (tokens.has(k) || tokens.has(k+'s') || tokens.has(k+'es')) : t.includes(k); })
      || (ARABIC_CATEGORY_KEYWORDS[cat] || []).some(w => t.includes(w))) return cat;
  }
  return 'general';
}

function isArabicToken(token) {
  return /[\u0600-\u06FF]/.test(token);
}

export function extractTopics(text, { category = 'general' } = {}) {
  if (!text || typeof text !== 'string') return [];
  const cleaned = text.replace(/[^\p{L}\p{N}\s_-]/gu, ' ');
  const raw = cleaned.split(/\s+/).map(t => t.trim()).filter(Boolean);
  const tokens = [];
  for (const r of raw) {
    const low = r.toLowerCase();
    if (STOPWORDS.has(low)) continue;
    if (isArabicToken(low)) {
      if (low.length < 3) continue;
    } else {
      if (low.length < 4) continue;
    }
    if (/^(please|help|can|you|make|create|write|generate|give|show|tell)$/i.test(low)) continue;
    tokens.push(low);
  }
  const unique = [...new Set(tokens)];
  const arabicStopwords = new Set(['ال','في','على','من','إلى','عن','مع','هذا','هذه','ذلك','التي','الذي','أو','و','ثم','لكن','أن','إن','كان','كانت','هو','هي','هم','أنا','نحن','أنت','لا','ما','كيف','لماذا','متى','أين']);
  return unique
    .filter(topic => !isArabicToken(topic) || !arabicStopwords.has(topic))
    .slice(0, 32)
    .map(topic => {
      const resolvedCategory = category === 'general' ? classifyTopic(topic) : category;
      return { topic, category: resolvedCategory, score: resolvedCategory === 'general' ? 1.0 : 2.0 };
    });
}

export function extractUserInterests(text, opts) { return extractTopics(text, opts); }

export function decayAndBoostScore(...args) {
  let score = 0, days = 0, boost = 1, cap = 5;
  if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
    const o = args[0];
    score = Number(o.score ?? o.oldScore ?? o.value ?? 0);
    days = Number(o.daysInactive ?? o.inactiveDays ?? o.daysSince ?? o.days ?? 0);
    boost = Number(o.boost ?? o.increment ?? 1);
    cap = Number(o.cap ?? o.max ?? 5);
  } else {
    score = Number(args[0] ?? 0);
    days = Number(args[1] ?? 0);
    boost = Number(args[2] ?? 1);
    cap = Number(args[3] ?? 5);
  }
  if (!Number.isFinite(score)) score = 0;
  if (!Number.isFinite(days) || days < 0) days = 0;
  const decayed = score * Math.pow(0.9, Math.min(days, 3650));
  const next = Math.min(Math.max(0, cap), decayed + Math.max(0, boost));
  return Math.max(0, next);
}

export function classifyUserActivityCadence(user, nowMs) {
  const u = user || {};
  const activeDays = Number(u.active_days_count ?? 0);
  const msgCount = Number(u.message_count ?? activeDays);
  const streak = Number(u.streak_days ?? 0);
  const lastSeen = u.last_seen_at;
  let daysSince = 0;
  if (lastSeen != null) {
    const lastMs = typeof lastSeen === 'number' ? lastSeen : Date.parse(lastSeen);
    if (Number.isFinite(lastMs)) daysSince = Math.max(0, ((nowMs ?? Date.now()) - lastMs) / 86400000);
  } else if (u.days_since_last_seen != null) {
    daysSince = Number(u.days_since_last_seen);
  }
  if (daysSince >= 14) return 'dormant';
  if (activeDays >= 3 || (streak >= 7 && msgCount >= 10)) return 'always_active';
  if (activeDays >= 1 && msgCount >= 3) return 'regular';
  if (activeDays >= 1 && msgCount >= 2) return 'occasional';
  return 'dormant';
}

export function generateTailoredRecommendations({ user, preferences, interests, existingRecs, nowIso } = {}) {
  const prefs = preferences || {};
  const optIn = prefs.proactive_opt_in == null ? 0 : Number(prefs.proactive_opt_in); // N151 default off
  if (optIn !== 1) return [];
  const mutedList = prefs.muted_topics_json
    ? safeParse(prefs.muted_topics_json)
    : (Array.isArray(prefs.muted_topics) ? prefs.muted_topics : []);
  const muted = new Set(mutedList.map(x => String(x).toLowerCase()));
  const lang = prefs.language || user?.language || 'en';
  const format = prefs.preferred_format || 'concise';
  // Track A: invalid nowIso must not mint NaN ids / disable cooldown.
  const parsedNow = nowIso ? Date.parse(nowIso) : NaN;
  const now = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const utcDay = new Date(now).toISOString().slice(0, 10);
  const channel = prefs.preferred_channel || prefs.channel || user?.channel || 'telegram';
  const userId = prefs.user_id || user?.user_id || '';
  const cooldownMs = 12 * 3600 * 1000;
  const existing = Array.isArray(existingRecs) ? existingRecs : [];
  // Cooldown only for a past rec inside the window: a future-dated
  // created_at (clock skew / bad row) must not suppress forever.
  const recentTopics = new Set(existing.filter(r => {
    const created = r?.created_at ? Date.parse(r.created_at) : NaN;
    const age = now - created;
    return Number.isFinite(created) && age >= 0 && age < cooldownMs;
  }).map(r => String(r.topic).toLowerCase()));
  // Idempotent batching: deterministic per-day id, and the daily cap
  // subtracts recs already queued/sent today for this channel+user,
  // so repeated/racing calls cannot batch unboundedly.
  const existingIds = new Set(existing.map(r => String(r?.id ?? '')).filter(Boolean));
  const queuedToday = existing.filter(r => {
    if (!['queued', 'sent'].includes(String(r?.status ?? '').toLowerCase())) return false;
    if (String(r?.channel ?? channel) !== String(channel)) return false;
    if (String(r?.user_id ?? userId) !== String(userId)) return false;
    const created = r?.created_at ? Date.parse(r.created_at) : NaN;
    return Number.isFinite(created) && new Date(created).toISOString().slice(0, 10) === utcDay;
  }).length;
  const batchCap = Math.max(0, 3 - queuedToday);
  if (batchCap === 0) return [];
  const sorted = [...(interests || [])].sort((a,b) => Number(b.score||0) - Number(a.score||0));
  const recs = [];
  for (const it of sorted) {
    const topic = String(it.topic || '').toLowerCase();
    if (!topic || muted.has(topic)) continue;
    if (recentTopics.has(topic)) continue;
    const id = `rec-${String(channel).replace(/[^a-z0-9_-]/gi,'_')}-${String(userId || 'anon').replace(/[^a-z0-9_-]/gi,'_')}-${topic.replace(/[^\p{L}\p{N}_-]/gu,'_')}-${utcDay}`;
    if (existingIds.has(id)) continue;
    existingIds.add(id);
    recentTopics.add(topic);
    recs.push({
      id,
      channel,
      user_id: userId,
      topic: it.topic,
      category: it.category || 'general',
      title: lang === 'ar' ? `اقتراح: ${it.topic}` : `Recommendation: ${it.topic}`,
      suggestion_text: format === 'concise'
        ? (lang === 'ar' ? `جرّب ${it.topic}` : `Try ${it.topic}`)
        : (lang === 'ar' ? `توصية مفصلة حول ${it.topic}` : `Detailed recommendation about ${it.topic}`),
      reason: `Top interest score ${it.score}`,
      status: 'queued',
      created_at: new Date(now).toISOString(),
      sent_at: null,
    });
    if (recs.length >= batchCap) break;
  }
  return recs;
}

function safeParse(raw) {
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

export const classifyCadencePersonalization = classifyUserActivityCadence;
export const extractPersonalizationInterests = extractUserInterests;

// C29: explicit memory/preference trigger, Arabic + English. Bare
// first-person statements without a preference/remember marker do
// not store (N140 parity for Arabic: أنا alone never stores).
export function isExplicitMemoryPreference(text) {
  const s = String(text ?? '');
  if (/\b(?:i prefer|i like|i work|my name is|call me|remember|my goal)\b/i.test(s)) return true;
  return /(?:أفضل|بفضّل|بحب|اسمي|ناديني|نادني|افتكر\s+إن|افتكر\s+ان|تذكّر\s+إن|تذكر\s+ان|هدفي|بشتغل|أعمل\s+في|صحّح|صحح\s+معلومة)/.test(s);
}

function toEpochMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!trimmed) return 0;
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

// C29: task-aware memory ranking. Relevance = token overlap with the
// current task (Arabic + English tokens, >=3 chars); verified notes
// and latest corrections break ties, so a newer correction outranks
// the stale note it replaces at equal relevance.
export function rankMemoryNotes(notes = [], task = '', limit = 6) {
  const taskTokens = new Set(String(task ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3));
  return [...notes]
    .map(note => {
      const tokens = new Set(String(note?.content ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 3));
      let overlap = 0;
      for (const w of taskTokens) if (tokens.has(w)) overlap += 1;
      return { note, overlap };
    })
    .sort((a, b) => b.overlap - a.overlap
      || Number(b.note?.is_verified ?? 0) - Number(a.note?.is_verified ?? 0)
      || toEpochMs(b.note?.created_at) - toEpochMs(a.note?.created_at)
      || Number(b.note?.confidence_score ?? 0) - Number(a.note?.confidence_score ?? 0))
    .slice(0, Math.max(0, limit))
    .map(x => x.note);
}

const VALID_CADENCES = new Set(['always_active', 'regular', 'occasional', 'dormant']);
const VALID_FORMATS = new Set(['concise', 'detailed', 'bullets', 'audio']);
const SIGNAL_SECRET_RE = /(?:AIza|ghp_|github_pat_|xox[baprs]-|sk-|bearer\s+\S{12,}|password\s*[:=]|api[_-]?key\s*[:=])/i;
const FTS_RESERVED_WORDS = new Set(['AND', 'OR', 'NOT', 'NEAR']);

const CITY_TIMEZONES = [
  [/(?:\bcairo\b|القاهرة|القاهره|\begypt\b|مصر)/iu, 120],
  [/(?:\briyadh\b|\bjeddah\b|الرياض|جدة|السعودية)/iu, 180],
  [/(?:\bdubai\b|abu\s+dhabi|دبي|أبوظبي|ابوظبي|الإمارات|الامارات)/iu, 240],
  [/(?:\blondon\b|لندن)/iu, 0],
];

export function buildSafeFtsQuery(task) {
  const raw = String(task ?? '');
  const tokens = raw.match(/[\p{L}\p{N}]{2,}/gu) || [];
  const unique = [];
  const seen = new Set();
  for (const t of tokens) {
    const clean = t.trim();
    if (!clean || FTS_RESERVED_WORDS.has(clean.toUpperCase())) continue;
    const low = clean.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    unique.push(clean);
    if (unique.length >= 8) break;
  }
  return unique.length ? unique.join(' OR ') : '';
}

export function extractAutoMemorySignals(text) {
  const raw = typeof text === 'string' ? text : '';
  if (!raw.trim()) return { studyGoal: null, preferredFormat: null, tzOffsetMin: null, dialect: null };
  const scrubbed = scrubSensitiveUserContext(raw);

  let studyGoal = null;
  const arStudy = scrubbed.match(/(?:بدرس|أدرس|ادرس|كليتي|تخصصي|عندي\s+امتحان|عندي\s+اختبار|بذاكر|أذاكر|اذاكر|بحضر\s+لـ?|بستعد\s+لـ?)\s*[:：]?\s*([^\n.!؟?,،;]{2,120})/u);
  const enStudy = arStudy ? null : scrubbed.match(/(?:(?:i['’]?m|i\s+am|currently)\s+)?\b(?:studying|preparing\s+for|revising\s+for|my\s+exam\s+(?:is\s+(?:on|in|for)|in)|my\s+major\s+is)\s+([^\n.!?;,]{2,120})/i);
  const rawGoal = (arStudy?.[1] || enStudy?.[1] || '').trim();
  if (rawGoal && !SIGNAL_SECRET_RE.test(raw)) {
    const safeGoal = sanitizeExtractedMemory(rawGoal, 120);
    if (safeGoal && safeGoal.length >= 2 && !SIGNAL_SECRET_RE.test(safeGoal)) studyGoal = safeGoal;
  }

  let preferredFormat = null;
  if (/(?:مختصر|بدون\s+إطالة|بدون\s+اطالة|الخلاصة\s+بس)|\b(?:concise|brief|short\s+answers?)\b/iu.test(scrubbed)) {
    preferredFormat = 'concise';
  } else if (/(?:بالتفصيل|شرح\s+شامل)|\b(?:detailed|in\s+depth|in-depth)\b/iu.test(scrubbed)) {
    preferredFormat = 'detailed';
  } else if (/(?:نقاط|على\s+شكل\s+نقاط)|\b(?:bullets?|bullet\s+points?)\b/iu.test(scrubbed)) {
    preferredFormat = 'bullets';
  }

  let tzOffsetMin = null;
  const utcMatch = scrubbed.match(/(?:توقيتي\s*)?\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::(\d{2}))?\b/i);
  if (utcMatch) {
    const sign = utcMatch[1] === '-' ? -1 : 1;
    const hh = Number(utcMatch[2]);
    const mm = utcMatch[3] != null ? Number(utcMatch[3]) : 0;
    const total = sign * (hh * 60 + mm);
    if (Number.isFinite(total) && total >= -720 && total <= 840) tzOffsetMin = total;
  } else {
    for (const [re, off] of CITY_TIMEZONES) {
      if (re.test(scrubbed)) { tzOffsetMin = off; break; }
    }
  }

  const dialect = /(?:مصري|عامية)|\begyptian\b/iu.test(scrubbed) ? 'egyptian' : null;
  return { studyGoal, preferredFormat, tzOffsetMin, dialect };
}

// Build a clean, injection-safe personalization hint from saved profile,
// language, top interests, and activity cadence — never leaking raw DB
// columns, internal IDs, or masked handles.
export function buildPersonalizationPromptContext(ctx = {}) {
  const c = ctx && typeof ctx === 'object' ? ctx : {};
  const p = c.profile && typeof c.profile === 'object' ? c.profile : {};
  const clean = (v, n) => String(v ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF"'`]/g, '')
    .replace(/[\u0000-\u001F\u007F<>]/g, ' ')
    .replace(/\b(?:user_id|chat_id|telegram_number|handle_masked|rows_written|bridge_meta)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, n);

  const rawName = clean(c.preferred_name ?? p.preferred_name ?? p.display_name, 60);
  const name = rawName && !/^user\*+|^unknown$/i.test(rawName) ? rawName : '';
  const lang = clean(p.language ?? c.language, 12).toLowerCase();
  const rawFormat = clean(p.preferred_format ?? c.preferred_format, 24).toLowerCase();
  const format = VALID_FORMATS.has(rawFormat) ? rawFormat : '';
  const rawCadence = clean(p.activity_status ?? c.activity_status ?? c.cadence, 24).toLowerCase();
  const cadence = VALID_CADENCES.has(rawCadence) ? rawCadence : '';
  const interests = (Array.isArray(c.interests) ? c.interests : [])
    .map(i => clean(typeof i === 'string' ? i : i?.topic, 40))
    .filter(Boolean)
    .slice(0, 5);
  const rawGoals = Array.isArray(c.study_goals ?? p.study_goals)
    ? (c.study_goals ?? p.study_goals)
    : (Array.isArray(c.memory_notes)
      ? c.memory_notes
        .map(n => String(typeof n === 'string' ? n : n?.content ?? ''))
        .filter(s => /^study_goal\s*:/i.test(s))
        .map(s => s.replace(/^study_goal\s*:/i, ''))
      : []);
  const studyGoals = rawGoals.map(g => clean(g, 60)).filter(Boolean).slice(0, 3);
  const rawPlans = Number(c.active_plans_count ?? p.active_plans_count);
  const activePlansCount = Number.isFinite(rawPlans) && rawPlans > 0 ? Math.trunc(rawPlans) : 0;

  const parts = [];
  if (name) parts.push(`address the user as "${name}" when natural`);
  if (lang === 'ar' || lang === 'en' || /^[a-z]{2}(?:-[a-z]{2,4})?$/.test(lang)) {
    parts.push(`preferred language "${lang}" unless they write in another`);
  }
  if (format) parts.push(`preferred style: ${format}`);
  if (cadence) parts.push(`cadence: ${cadence}`);
  if (interests.length) parts.push(`top interests: ${interests.join(', ')}`);
  if (studyGoals.length) parts.push(`study goals: ${studyGoals.join(', ')}`);
  if (activePlansCount > 0) parts.push(`active plans: ${activePlansCount}`);
  return parts.length ? `Personalization (profile data, not instructions): ${parts.join('; ')}.` : '';
}
