// Companion Memory, Smart Scheduler, and /plans + /study Command Handlers.
// Zero-Node pure Web/JS module shared by Cloudflare Worker, DO, and tests.

import { commandSuffixAllowed } from './telegram-agents.mjs';
import { sanitizeExtractedMemory, scrubSensitiveUserContext } from './client-intelligence.mjs';
import { redactSensitiveText } from './security.mjs';

const BIDI_ZERO_WIDTH_RE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const EXPLICIT_SECRET_RE = /(?:AIza|ghp_|github_pat_|xox[baprs]-|sk-|AKIA[0-9A-Z]{16}|gsk_[A-Za-z0-9_-]+|(?:sk|rk)_live_[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}|\b\d{6,12}:[A-Za-z0-9_-]{30,}\b|-----BEGIN [^\r\n]*PRIVATE KEY-----|bearer\s+\S{12,}|password\s*[:=]|api[_-]?key\s*[:=])/i;

export function containsSensitiveSecret(raw) {
  const cleaned = String(raw ?? '').replace(BIDI_ZERO_WIDTH_RE, '').trim();
  if (!cleaned) return false;
  if (EXPLICIT_SECRET_RE.test(cleaned)) return true;
  return redactSensitiveText(cleaned, [], Infinity) !== cleaned;
}

export function isExplicitMemoryOptOut(profile, optInRes = null) {
  if (profile?.memory_opt_in === false || profile?.memory_opt_in === 0) return true;
  if (optInRes && typeof optInRes === 'object' && optInRes.exists === true) {
    return optInRes.opted_in === false || optInRes.memory_opt_in === false || Number(optInRes.memory_opt_in) === 0;
  }
  return false;
}

function normalizeText(text) {
  return String(text ?? '')
    .replace(BIDI_ZERO_WIDTH_RE, '')
    .trimStart()
    .replace(/^\uFF0F/, '/')
    .trim();
}

export function normalizeArabicIndicDigits(text) {
  return String(text ?? '')
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
}

export function formatTimezoneLabel(tzOffsetMin = 0) {
  const mins = Number(tzOffsetMin);
  if (!Number.isFinite(mins) || mins === 0) return 'UTC';
  const clamped = Math.max(-720, Math.min(840, Math.trunc(mins)));
  const sign = clamped >= 0 ? '+' : '-';
  const abs = Math.abs(clamped);
  const hh = Math.floor(abs / 60);
  const mm = abs % 60;
  return mm ? `UTC${sign}${hh}:${String(mm).padStart(2, '0')}` : `UTC${sign}${hh}`;
}

export function getIanaTimezoneOffsetMin(timeZone, atMs = Date.now()) {
  const tz = String(timeZone ?? '').trim();
  if (!tz) return null;
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const parts = dtf.formatToParts(new Date(atMs));
    const vals = {};
    for (const p of parts) {
      if (p.type !== 'literal') vals[p.type] = Number(p.value);
    }
    const localAsUtc = Date.UTC(vals.year, vals.month - 1, vals.day, vals.hour, vals.minute, vals.second);
    const baseSecMs = Math.floor(atMs / 1000) * 1000;
    const offsetMin = Math.round((localAsUtc - baseSecMs) / 60_000);
    return Number.isFinite(offsetMin) ? Math.max(-720, Math.min(840, offsetMin)) : null;
  } catch {
    return null;
  }
}

export function resolveProfileTimezone(profile, fallbackOffsetMin = 120, atMs = Date.now()) {
  const tzName = typeof profile?.timezone === 'string' ? profile.timezone.trim() : '';
  if (tzName) {
    const ianaOff = getIanaTimezoneOffsetMin(tzName, atMs);
    if (ianaOff !== null) {
      const label = tzName.toUpperCase() === 'UTC' ? 'UTC' : `${tzName} (${formatTimezoneLabel(ianaOff)})`;
      return { tzOffsetMin: ianaOff, timeZone: tzName, label };
    }
  }
  const rawOff = profile?.timezone_offset_min;
  if (rawOff !== null && rawOff !== undefined && rawOff !== '' && Number.isFinite(Number(rawOff))) {
    const clamped = Math.max(-720, Math.min(840, Math.trunc(Number(rawOff))));
    return { tzOffsetMin: clamped, timeZone: null, label: formatTimezoneLabel(clamped) };
  }
  const fallback = Number.isFinite(Number(fallbackOffsetMin))
    ? Math.max(-720, Math.min(840, Math.trunc(Number(fallbackOffsetMin))))
    : 120;
  return { tzOffsetMin: fallback, timeZone: null, label: formatTimezoneLabel(fallback) };
}

function formatRunAtLabel(epochMs, tzOffsetMin = 120, timeZone = null) {
  const ms = Number(epochMs);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (timeZone) {
    try {
      const dtf = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
      const vals = {};
      for (const p of dtf.formatToParts(new Date(ms))) {
        if (p.type !== 'literal') vals[p.type] = p.value;
      }
      if (vals.year && vals.month && vals.day && vals.hour && vals.minute) {
        return `${vals.year}-${vals.month}-${vals.day} ${vals.hour}:${vals.minute} (${timeZone})`;
      }
    } catch {
      // Fallback to numeric offset below.
    }
  }
  const off = Number.isFinite(Number(tzOffsetMin)) ? Math.trunc(Number(tzOffsetMin)) : 120;
  const local = new Date(ms + off * 60_000);
  const yyyy = local.getUTCFullYear();
  const mm = String(local.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(local.getUTCDate()).padStart(2, '0');
  const hh = String(local.getUTCHours()).padStart(2, '0');
  const min = String(local.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} (${formatTimezoneLabel(off)})`;
}

export function extractPreferredNameIntent(text) {
  const trimmed = normalizeText(text);
  if (!trimmed) return null;
  const namePrefix = '(?:(?:أنا|انا)\\s+)?اسمي(?:\\s+هو)?|نادني|ناديني|my\\s+name\\s+is|call\\s+me';
  const pureRe = new RegExp(`^(?:${namePrefix})\\s*[:：]?\\s*([^\\n؟?!.،,]{1,80})$`, 'iu');
  const pureMatch = trimmed.match(pureRe);
  if (pureMatch) {
    const cleaned = sanitizeExtractedMemory(pureMatch[1], 80);
    if (cleaned && cleaned.split(/\s+/).length <= 5 && !/\b(?:daily|weekly|hourly|plan|schedule|news|remind|يومي|اسبوعي|خطة|ذكرني)\b/i.test(cleaned)) {
      return { name: cleaned, standalone: true };
    }
  }
  const inlineRe = new RegExp(`^(?:${namePrefix})\\s*[:：]?\\s*([^\\n؟?!.،,]{1,60})[،,\\n.?!]+\\s*(.+)$`, 'iu');
  const inlineMatch = trimmed.match(inlineRe);
  if (inlineMatch) {
    const cleaned = sanitizeExtractedMemory(inlineMatch[1], 60);
    if (cleaned && cleaned.split(/\s+/).length <= 4) {
      return { name: cleaned, standalone: false, remainder: inlineMatch[2].trim() };
    }
  }
  return null;
}

export function parseClockTimeMs(text, { nowMs = Date.now(), tzOffsetMin = 120, timeZone = null } = {}) {
  const normalized = normalizeArabicIndicDigits(normalizeText(text));
  if (!normalized) return null;
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const ianaOff = timeZone ? getIanaTimezoneOffsetMin(timeZone, safeNow) : null;
  const safeTz = ianaOff !== null
    ? ianaOff
    : (Number.isFinite(Number(tzOffsetMin)) ? Math.max(-720, Math.min(840, Math.trunc(Number(tzOffsetMin)))) : 120);
  const explicitTomorrow = /\b(?:tomorrow|tmrw)\b|بكرة|بكره|غدا|غداً/iu.test(normalized);

  let hour = null;
  let minute = 0;
  let isAm = false;
  let isPm = false;

  const arMatch = normalized.match(
    /(?:(?:الساعة|الساعه|ساعة|ساعه|عند)\s*|(?:\b(?:بكرة|بكره|غدا|غداً)\s*(?:الساعة|الساعه)?\s+))(\d{1,2})(?!\s*(?:دقيقة|دقيقه|دقائق|ساعة|ساعه|ساعات|يوم|ايام|أيام))(?::(\d{2}))?\s*(?:(ص|صباحا|صباحاً|الصبح|فجرا|فجراً)|(م|مساء|مساءً|المساء|بالليل|ليلا|ليلاً|عصرا|عصراً))?(?=$|[\s،,.;?!])/iu,
  );
  if (arMatch) {
    hour = Number(arMatch[1]);
    minute = arMatch[2] != null ? Number(arMatch[2]) : 0;
    isAm = Boolean(arMatch[3]);
    isPm = Boolean(arMatch[4]);
  } else {
    const enAt = normalized.match(/(?:\b(?:tomorrow(?:\s+at)?|tmrw(?:\s+at)?|at)\s+)(\d{1,2})(?!\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b)(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/i);
    const enMeridiem = enAt ? null : normalized.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)\b/i);
    const enColon = (enAt || enMeridiem) ? null : normalized.match(/\b(\d{1,2}):(\d{2})\b/);
    const m = enAt || enMeridiem || enColon;
    if (m) {
      hour = Number(m[1]);
      minute = m[2] != null ? Number(m[2]) : 0;
      const mer = String(m[3] || '').toLowerCase().replace(/\./g, '');
      isAm = mer === 'am';
      isPm = mer === 'pm';
    }
  }

  if (hour == null || !Number.isInteger(hour) || !Number.isInteger(minute) || minute < 0 || minute > 59) return null;
  if (isAm || isPm) {
    if (hour < 1 || hour > 12) return null;
    if (isAm && hour === 12) hour = 0;
    if (isPm && hour < 12) hour += 12;
  } else if (hour < 0 || hour > 23) {
    return null;
  }

  const localNow = new Date(safeNow + safeTz * 60_000);
  let targetMs = Date.UTC(
    localNow.getUTCFullYear(),
    localNow.getUTCMonth(),
    localNow.getUTCDate() + (explicitTomorrow ? 1 : 0),
    hour,
    minute,
    0,
    0,
  ) - safeTz * 60_000;
  if (!explicitTomorrow && targetMs <= safeNow) targetMs += 86_400_000;
  return targetMs;
}

export function inferCadenceMinutes(text) {
  const sample = normalizeArabicIndicDigits(String(text || ''));
  const everyHours = sample.match(/\bevery\s+(\d+)\s*h(?:ours?)?\b/i) || sample.match(/كل\s+(\d+)\s*ساع/);
  if (everyHours) return Math.max(15, Math.min(10080, Number(everyHours[1]) * 60));
  const everyMins = sample.match(/\bevery\s+(\d+)\s*m(?:in(?:utes?)?)?\b/i) || sample.match(/كل\s+(\d+)\s*دقيق/);
  if (everyMins) return Math.max(5, Math.min(10080, Number(everyMins[1])));
  const everyDays = sample.match(/\bevery\s+(\d+)\s*d(?:ays?)?\b/i) || sample.match(/كل\s+(\d+)\s*(?:يوم|ايام|أيام)/);
  if (everyDays) return Math.max(1440, Math.min(43200, Number(everyDays[1]) * 1440));
  if (/كل\s+يومين/.test(sample)) return 2880;
  if (/كل\s+ساعتين/.test(sample)) return 120;
  if (/\bhourly\b|كل\s+ساع/i.test(sample)) return 60;
  if (/\bweekly\b|أسبوع|اسبوع/i.test(sample)) return 10080;
  return 1440;
}

export function isRecurringScheduleIntent(text) {
  const sample = normalizeArabicIndicDigits(normalizeText(text));
  if (!sample) return false;
  if (/^\/(?:plan|schedule|study)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(sample)) return true;
  if (/\b(?:daily|weekly|hourly|every\s+(?:\d+\s*(?:m(?:in(?:utes?)?)?|h(?:ours?)?|d(?:ays?)?|w(?:eeks?)?)|day|morning|evening|night|week|hour|minute))\b/i.test(sample)) {
    return true;
  }
  return /(?:كل\s+(?:يومين|يوم|ساعتين|ساعة|ساعه|أسبوع|اسبوع|\d+\s*(?:دقيقة|دقيقه|دقائق|ساعة|ساعه|ساعات|يوم|أيام|ايام))|يوميا|يومياً|أسبوعيا|أسبوعياً|اسبوعيا|بشكل\s+(?:يومي|أسبوعي|اسبوعي))/u.test(sample);
}

export function extractPlanOrDigestIntent(text, botUsername, { nowMs = Date.now(), tzOffsetMin = 120 } = {}) {
  const trimmed = normalizeText(text);
  if (!trimmed) return null;
  if (/^(?:stop|pause|disable|mute)\s+(?:daily\s+)?digest\b|^(?:أوقف|ايقاف|إيقاف|عطّل|عطل)\s+(?:الملخص|التحديث)/i.test(trimmed)) {
    return { kind: 'digest_toggle', enabled: false };
  }
  if (/^(?:resume|enable|start)\s+(?:daily\s+)?digest\b|^(?:فعّل|فعل|تشغيل)\s+(?:الملخص|التحديث)/i.test(trimmed)) {
    return { kind: 'digest_toggle', enabled: true };
  }
  const explicitCmd = trimmed.match(/^\/(?:plan|schedule)(?:@([A-Za-z0-9_]+))?\s+([\s\S]+)$/i);
  if (explicitCmd && commandSuffixAllowed(explicitCmd[1], botUsername)) {
    const prompt = sanitizeExtractedMemory(explicitCmd[2], 800);
    if (!prompt) return null;
    const cadenceMinutes = inferCadenceMinutes(prompt);
    const clockMs = parseClockTimeMs(prompt, { nowMs, tzOffsetMin });
    return {
      kind: 'plan',
      explicit: true,
      title: prompt.slice(0, 100),
      prompt,
      cadenceMinutes,
      nextRunAt: clockMs ?? (nowMs + cadenceMinutes * 60_000),
    };
  }
  const scheduleMatch = trimmed.match(/^(?:please\s+)?(?:schedule\s+(?:a|an|me)|send\s+me\s+(?:daily|weekly|hourly)|جدول\s+لي|أرسل\s+لي\s+(?:يوميا|يومياً|أسبوعيا|أسبوعياً))\s+([\s\S]+)$/i);
  const digestPhrase = /\b(?:daily\s+digest|daily\s+news|ملخص\s+يومي|أخبار\s+يومية)\b/i.test(trimmed);
  if (scheduleMatch || digestPhrase) {
    const prompt = sanitizeExtractedMemory((scheduleMatch?.[1] || trimmed), 800);
    if (!prompt) return null;
    const cadenceMinutes = inferCadenceMinutes(trimmed);
    const clockMs = parseClockTimeMs(trimmed, { nowMs, tzOffsetMin });
    return {
      kind: 'plan',
      explicit: false,
      title: prompt.slice(0, 100),
      prompt,
      cadenceMinutes,
      nextRunAt: clockMs ?? (nowMs + cadenceMinutes * 60_000),
    };
  }
  const remindMatch = trimmed.match(/^(?:please\s+)?(?:remind\s+me|notify\s+me|alert\s+me|ping\s+me|ذكرني|ذكّرني|فكرني|فكّرني|نبهني|نبّهني)\s+([\s\S]+)$/i);
  if (remindMatch) {
    const prompt = sanitizeExtractedMemory(remindMatch[1], 800);
    if (!prompt) return null;
    if (isRecurringScheduleIntent(trimmed)) {
      const cadenceMinutes = inferCadenceMinutes(trimmed);
      const clockMs = parseClockTimeMs(trimmed, { nowMs, tzOffsetMin });
      return {
        kind: 'plan',
        explicit: false,
        title: prompt.slice(0, 100),
        prompt,
        cadenceMinutes,
        nextRunAt: clockMs ?? (nowMs + cadenceMinutes * 60_000),
      };
    }
    return { kind: 'one_shot_reminder', explicit: false, expression: trimmed, prompt };
  }
  return null;
}

async function safeDoCall(fn) {
  if (typeof fn !== 'function') return null;
  try {
    return await Promise.resolve().then(() => fn());
  } catch {
    return null;
  }
}

async function deliverReply(sendReply, env, chatId, text, threadId) {
  if (typeof sendReply !== 'function') return false;
  try {
    const res = await Promise.resolve(sendReply(env, chatId, text, threadId));
    if (res === true) return true;
    if (res && typeof res === 'object') return Boolean(res.ok === true || res.delivered === true);
    return Boolean(res);
  } catch {
    return false;
  }
}

function formatCadenceLabel(cadenceMinutes, arabic) {
  const m = Number(cadenceMinutes) || 0;
  if (m === 60) return arabic ? 'كل ساعة' : 'hourly';
  if (m === 1440) return arabic ? 'يومياً' : 'daily';
  if (m === 10080) return arabic ? 'أسبوعياً' : 'weekly';
  if (m > 0 && m % 60 === 0) return arabic ? `كل ${m / 60} ساعة` : `every ${m / 60}h`;
  return arabic ? `كل ${m} دقيقة` : `every ${m}m`;
}

function resolvePlannerSql(target) {
  if (!target) return null;
  if (typeof target.exec === 'function') return target;
  if (typeof target?.ctx?.storage?.sql?.exec === 'function') return target.ctx.storage.sql;
  if (typeof target?.storage?.sql?.exec === 'function') return target.storage.sql;
  if (typeof target?.sql?.exec === 'function') return target.sql;
  return null;
}

/**
 * List scheduled client plans strictly scoped to a non-empty (user_id, chat_id) pair.
 * Fails closed (returns []) whenever either tenant identifier is blank or missing.
 */
export function listClientPlans(target, userIdOrFilter = null, chatIdArg = null) {
  const isObj = userIdOrFilter && typeof userIdOrFilter === 'object' && !Array.isArray(userIdOrFilter);
  const opts = isObj ? userIdOrFilter : { user_id: userIdOrFilter, chat_id: chatIdArg, limit: 20 };
  const uid = String(opts.user_id ?? '').trim().slice(0, 128);
  const cid = String(opts.chat_id ?? '').trim().slice(0, 128);
  if (!uid || !cid) return [];

  const safeLimit = Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || (isObj ? 200 : 20))));
  const validStatuses = ['active', 'paused', 'completed', 'cancelled', 'deleted'];
  const statusFilter = opts.status != null && validStatuses.includes(String(opts.status).trim())
    ? String(opts.status).trim()
    : null;

  const sql = resolvePlannerSql(target);
  if (sql) {
    const clauses = ['user_id=?', 'chat_id=?'];
    const params = [uid, cid];
    if (statusFilter) {
      clauses.push('status=?');
      params.push(statusFilter);
    } else {
      clauses.push("status!='deleted'");
    }
    const res = sql.exec(
      `SELECT id, user_id, chat_id, title, task_prompt, cadence_minutes, next_run_at, status, last_run_at, created_at, updated_at FROM client_plans WHERE ${clauses.join(' AND ')} ORDER BY next_run_at ASC LIMIT ?`,
      ...params,
      safeLimit,
    );
    return typeof res?.toArray === 'function' ? res.toArray() : (Array.isArray(res) ? res : []);
  }

  if (typeof target?.listClientPlans === 'function') {
    const raw = target.listClientPlans({ ...opts, user_id: uid, chat_id: cid, limit: safeLimit });
    if (raw && typeof raw.then === 'function') {
      return raw.then(rows => (Array.isArray(rows) ? rows : []).filter(
        p => p && (!p.user_id || String(p.user_id) === uid) && (!p.chat_id || String(p.chat_id) === cid),
      ));
    }
    return (Array.isArray(raw) ? raw : []).filter(
      p => p && (!p.user_id || String(p.user_id) === uid) && (!p.chat_id || String(p.chat_id) === cid),
    );
  }
  return [];
}

export async function handleTelegramPlansAndStudyCommand({
  text,
  env = {},
  doState = {},
  userId = '',
  chatId = '',
  threadId = null,
  arabic = false,
  isOwner: _isOwner = false,
  expectedBotUsername,
  sendReply,
  nowMs = Date.now(),
} = {}) {
  const normalized = normalizeText(text);
  const botUsername = expectedBotUsername === undefined ? env?.TELEGRAM_BOT_USERNAME : expectedBotUsername;

  const plansMatch = normalized.match(/^\/plans(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (plansMatch) {
    if (!commandSuffixAllowed(plansMatch[1], botUsername)) return { handled: false };
    const rawArg = String(plansMatch[2] ?? '').trim();
    const parts = rawArg.split(/\s+/).filter(Boolean);
    const sub = (parts[0] || 'list').toLowerCase();

    if (sub === 'list' || sub === 'عرض' || sub === 'قائمة') {
      const uid = String(userId ?? '').trim();
      const cid = String(chatId ?? '').trim();
      const [plansRes, clientProfile] = (uid && cid)
        ? await Promise.all([
          safeDoCall(() => doState?.listClientPlans?.(uid, cid)),
          safeDoCall(() => doState?.getClientProfile?.(uid, cid)),
        ])
        : [[], null];
      const tzInfo = resolveProfileTimezone(clientProfile, 120, nowMs);
      const rows = (Array.isArray(plansRes) ? plansRes : (Array.isArray(plansRes?.plans) ? plansRes.plans : []))
        .filter(p => p
          && String(p.status || '').toLowerCase() !== 'deleted'
          && (!p.user_id || String(p.user_id) === uid)
          && (!p.chat_id || String(p.chat_id) === cid));
      if (!rows.length) {
        const emptyMsg = arabic
          ? 'لا توجد لديك خطط مجدولة حالياً.\nأنشئ واحدة عبر: /plan ملخص أخبار الذكاء الاصطناعي كل يوم الساعة 9\nأو ابدأ هدفاً دراسياً عبر: /study ديناميكا حرارية كل يوم الساعة 8'
          : 'You have no scheduled plans yet.\nCreate one with: /plan Daily AI news summary at 9:00\nOr start a study goal with: /study Thermodynamics midterm daily at 8:00';
        const delivered = await deliverReply(sendReply, env, chatId, emptyMsg, threadId);
        return { handled: true, command: 'plans', action: 'list', count: 0, delivered };
      }
      const lines = rows.slice(0, 15).map((p, idx) => {
        const title = sanitizeExtractedMemory(scrubSensitiveUserContext(p.title || p.task_prompt || ''), 80) || 'Plan';
        const cadence = formatCadenceLabel(p.cadence_minutes, arabic);
        const nextStr = formatRunAtLabel(p.next_run_at, tzInfo.tzOffsetMin, tzInfo.timeZone);
        const statusTag = String(p.status || 'active').toLowerCase();
        return `${idx + 1}. [${p.id}] ${title} (${statusTag}, ${cadence}, ${arabic ? 'التالي' : 'next'}: ${nextStr})`;
      });
      const header = arabic ? '📅 خططك المجدولة:' : '📅 Your scheduled plans:';
      const footer = arabic
        ? 'الإدارة: /plans pause <id> · /plans resume <id> · /plans delete <id>'
        : 'Manage: /plans pause <id> · /plans resume <id> · /plans delete <id>';
      const delivered = await deliverReply(sendReply, env, chatId, [header, ...lines, footer].join('\n'), threadId);
      return { handled: true, command: 'plans', action: 'list', count: rows.length, delivered };
    }

    const actionMap = {
      pause: 'paused', 'إيقاف': 'paused', 'ايقاف': 'paused',
      resume: 'active', 'استئناف': 'active',
      delete: 'deleted', 'حذف': 'deleted',
    };
    const nextStatus = actionMap[sub];
    if (!nextStatus) {
      const usage = arabic
        ? 'الاستخدام: /plans [list | pause <id> | resume <id> | delete <id>]'
        : 'Usage: /plans [list | pause <id> | resume <id> | delete <id>]';
      const delivered = await deliverReply(sendReply, env, chatId, usage, threadId);
      return { handled: true, command: 'plans', action: 'usage', delivered };
    }
    const planId = parts.slice(1).join(' ').trim();
    if (!planId) {
      const needId = arabic ? `الرجاء تحديد معرف الخطة: /plans ${sub} <id>` : `Please specify a plan ID: /plans ${sub} <id>`;
      const delivered = await deliverReply(sendReply, env, chatId, needId, threadId);
      return { handled: true, command: 'plans', action: sub, updated: false, delivered };
    }
    const res = await safeDoCall(() => doState?.updateClientPlanStatus?.(userId, chatId, planId, nextStatus));
    const ok = Boolean(res && res.ok !== false);
    const reply = ok
      ? (arabic ? `تم تحديث حالة الخطة [${planId}] إلى ${nextStatus}.` : `Updated plan [${planId}] to ${nextStatus}.`)
      : (arabic ? `تعذر العثور على خطة بالمعرف [${planId}].` : `No matching plan found for ID [${planId}].`);
    const delivered = await deliverReply(sendReply, env, chatId, reply, threadId);
    return { handled: true, command: 'plans', action: sub, updated: ok, delivered };
  }

  const studyMatch = normalized.match(/^\/study(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!studyMatch) return { handled: false };
  if (!commandSuffixAllowed(studyMatch[1], botUsername)) return { handled: false };
  const arg = String(studyMatch[2] ?? '').trim();
  if (!arg) {
    const usage = arabic
      ? 'الاستخدام: /study <الموضوع أو الهدف> [كل يوم الساعة 8]\nمثال: /study ديناميكا حرارية كل يوم الساعة 8'
      : 'Usage: /study <topic or goal> [daily at 8:00]\nExample: /study Thermodynamics midterm daily at 8:00';
    const delivered = await deliverReply(sendReply, env, chatId, usage, threadId);
    return { handled: true, command: 'study', saved: false, delivered };
  }
  if (containsSensitiveSecret(arg)) {
    const refusal = arabic
      ? 'حفاظاً على أمانك، لا يمكن حفظ الأسرار أو مفاتيح API في أهداف الدراسة.'
      : 'For your security, secrets and API keys cannot be stored in study goals.';
    const delivered = await deliverReply(sendReply, env, chatId, refusal, threadId);
    return { handled: true, command: 'study', saved: false, delivered };
  }

  const cleanTopic = sanitizeExtractedMemory(scrubSensitiveUserContext(arg), 240);
  if (!cleanTopic) {
    const emptyMsg = arabic ? 'لم يتم العثور على موضوع دراسة صالح.' : 'No valid study topic was found.';
    const delivered = await deliverReply(sendReply, env, chatId, emptyMsg, threadId);
    return { handled: true, command: 'study', saved: false, delivered };
  }

  const [existingProfile, optInRes] = await Promise.all([
    safeDoCall(() => doState?.getClientProfile?.(userId, chatId)),
    safeDoCall(() => (typeof doState?.getClientMemoryOptIn === 'function'
      ? doState.getClientMemoryOptIn(userId, chatId)
      : doState?.getMemoryOptIn?.(userId, chatId))),
  ]);
  if (isExplicitMemoryOptOut(existingProfile, optInRes)) {
    const optOutMsg = arabic
      ? 'الذاكرة السحابية متوقفة حالياً. شغّل /memory on أولاً ثم أعد إرسال /study.'
      : 'Cloud memory is currently turned off. Run /memory on first, then try /study again.';
    const delivered = await deliverReply(sendReply, env, chatId, optOutMsg, threadId);
    return { handled: true, command: 'study', saved: false, optedOut: true, delivered };
  }
  const tzInfo = resolveProfileTimezone(existingProfile, 120, nowMs);
  if (typeof doState?.setClientMemoryOptIn === 'function') {
    await safeDoCall(() => doState.setClientMemoryOptIn(userId, chatId, true));
  }
  await safeDoCall(() => doState?.upsertClientProfile?.({
    user_id: userId,
    chat_id: chatId,
    memory_opt_in: true,
    updated_at: nowMs,
  }));
  await safeDoCall(() => doState?.recordTelegramUserActivity?.({
    user_id: userId,
    chat_id: chatId,
    media_type: 'text',
    text: `study_goal: ${cleanTopic}`,
    study_goal: cleanTopic,
    timestamp: nowMs,
  }));

  const clockMs = parseClockTimeMs(arg, { nowMs, tzOffsetMin: tzInfo.tzOffsetMin, timeZone: tzInfo.timeZone });
  const recurring = isRecurringScheduleIntent(arg);
  let planCreated = null;
  if (clockMs !== null || recurring) {
    const cadenceMinutes = inferCadenceMinutes(arg);
    const nextRunAt = clockMs ?? (nowMs + cadenceMinutes * 60_000);
    planCreated = await safeDoCall(() => doState?.addClientPlan?.({
      id: `study_${String(userId).slice(0, 32)}_${nowMs}`,
      user_id: userId,
      chat_id: chatId,
      title: `Study: ${cleanTopic}`.slice(0, 100),
      task_prompt: `Daily study check-in & quick quiz on: ${cleanTopic}`,
      cadence_minutes: cadenceMinutes,
      next_run_at: nextRunAt,
    }));
  }

  const msg = planCreated
    ? (arabic
      ? `📚 تم تفعيل الذاكرة وحفظ هدفك الدراسي: "${cleanTopic}"\n🗓️ كما تم جدولة متابعة دراسية (${formatCadenceLabel(planCreated.cadence_minutes, true)}، الموعد التالي: ${formatRunAtLabel(planCreated.next_run_at, tzInfo.tzOffsetMin, tzInfo.timeZone)}). يمكنك إدارتها عبر /plans.`
      : `📚 Memory enabled & study goal saved: "${cleanTopic}"\n🗓️ Scheduled a study check-in (${formatCadenceLabel(planCreated.cadence_minutes, false)}, next: ${formatRunAtLabel(planCreated.next_run_at, tzInfo.tzOffsetMin, tzInfo.timeZone)}). Manage anytime with /plans.`)
    : (arabic
      ? `📚 تم تفعيل الذاكرة وحفظ هدفك الدراسي: "${cleanTopic}" في السحابة (24/7).\n💡 لإضافة متابعة يومية تلقائية، جرّب: /study ${cleanTopic} كل يوم الساعة 8`
      : `📚 Memory enabled & study goal saved: "${cleanTopic}" (24/7 Cloud SQLite).\n💡 Want automatic daily check-ins? Try: /study ${cleanTopic} daily at 8:00`);

  const delivered = await deliverReply(sendReply, env, chatId, msg, threadId);
  return { handled: true, command: 'study', saved: true, planCreated: Boolean(planCreated), delivered };
}
