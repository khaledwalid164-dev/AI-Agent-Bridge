// Telegram Reminders Engine (EN & AR natural language parsing + pure SQLite helpers).
// Designed for Cloudflare DO `sql` (`sql.exec(...)`) and Node `node:sqlite` (`DatabaseSync`).
// Zero idle rowsWritten: schema is ensured lazily only on explicit reminder commands.
// Respects B25 privacy: guest reminders require explicit command invocation and are
// strictly scoped to (user_id, chat_id) and deletable anytime.

import { commandSuffixAllowed } from './telegram-agents.mjs';

export const MAX_REMINDER_TEXT_LEN = 300;
export const MAX_REMINDER_LEAD_MS = 366 * 24 * 60 * 60 * 1000;
export const MAX_ACTIVE_REMINDERS_PER_USER = 20;
export const DEFAULT_REMINDER_TIMEZONE = 'Africa/Cairo';
export const MAX_REMINDER_RETRIES = 5;
export const REMINDER_RETRY_BASE_MS = 30_000;
export const REMINDER_STUCK_SENDING_MS = 5 * 60_000;

export const DEFAULT_REMINDER_PER_CHAT_PACE_MS = 1_000;

export const REMINDERS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telegram_reminders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  is_guest INTEGER NOT NULL DEFAULT 0,
  explicit_command INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  fired_at INTEGER,
  updated_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  thread_id INTEGER,
  lease_generation INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_telegram_reminders_due
  ON telegram_reminders (status, due_at);
CREATE INDEX IF NOT EXISTS idx_telegram_reminders_owner
  ON telegram_reminders (user_id, chat_id, status, due_at);
`;

function normalizeCmdText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/')
    .trim();
}

function normalizeArabicIndicDigits(text) {
  return String(text ?? '')
    .replace(/[\u0660-\u0669]/g, ch => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, ch => String(ch.charCodeAt(0) - 0x06F0));
}

function sliceCodePointsSafe(text, maxLen = MAX_REMINDER_TEXT_LEN) {
  const s = String(text ?? '');
  if (s.length <= maxLen) return s;
  let end = maxLen;
  const prev = s.charCodeAt(end - 1);
  const next = s.charCodeAt(end);
  if (prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
    end -= 1;
  }
  return s.slice(0, end);
}

const tzFormatterCache = new Map();

function getTzFormatter(timeZone) {
  const requested = typeof timeZone === 'string' && timeZone.trim() ? timeZone.trim() : 'UTC';
  let fmt = tzFormatterCache.get(requested);
  if (fmt) return fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: requested,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    if (requested === 'UTC') throw new Error('UTC_TIMEZONE_FORMATTER_FAILED');
    return getTzFormatter('UTC');
  }
  if (tzFormatterCache.size >= 64) {
    const oldest = tzFormatterCache.keys().next().value;
    tzFormatterCache.delete(oldest);
  }
  tzFormatterCache.set(requested, fmt);
  return fmt;
}

function getTzParts(timeZone, timestamp) {
  const parts = getTzFormatter(timeZone).formatToParts(new Date(timestamp));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

function getTzOffsetMs(timeZone, timestamp) {
  const p = getTzParts(timeZone, timestamp);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - timestamp;
}

function resolveLocalWallTimeMs(year, month, day, hour, minute, timeZone = DEFAULT_REMINDER_TIMEZONE) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const matchesTarget = (ts) => {
    const p = getTzParts(timeZone, ts);
    return p.year === year && p.month === month && p.day === day
      && p.hour === hour && p.minute === minute && p.second === 0;
  };
  // Bracket across [-24h, +24h] so every IANA zone (UTC-12..UTC+14, including
  // 30m/45m DST zones like Lord Howe & Chatham) is covered, then run 3
  // fixed-point passes per seed and verify exact wall-clock round-trip.
  const offsets = new Set();
  for (const delta of [-86_400_000, -43_200_000, 0, 43_200_000, 86_400_000]) {
    offsets.add(getTzOffsetMs(timeZone, targetUtc + delta));
  }
  const matches = new Set();
  for (const off of offsets) {
    const direct = targetUtc - off;
    if (matchesTarget(direct)) matches.add(direct);
    let ts = direct;
    for (let pass = 0; pass < 3; pass += 1) {
      ts = targetUtc - getTzOffsetMs(timeZone, ts);
      if (matchesTarget(ts)) matches.add(ts);
    }
  }
  const sorted = [...matches].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return {
      error: 'dst_nonexistent_time',
      requested: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      timeZone,
    };
  }
  if (sorted.length > 1) {
    return { dueAt: sorted[0], dstAmbiguous: true, occurrences: sorted };
  }
  return { dueAt: sorted[0], dstAmbiguous: false };
}

function comparePartsToTarget(p, year, month, day, hour, minute) {
  if (p.year !== year) return p.year < year ? -1 : 1;
  if (p.month !== month) return p.month < month ? -1 : 1;
  if (p.day !== day) return p.day < day ? -1 : 1;
  const pMin = p.hour * 60 + p.minute;
  const tMin = hour * 60 + minute;
  return pMin < tMin ? -1 : (pMin > tMin ? 1 : 0);
}

function shiftDstGapSameDay(year, month, day, hour, minute, timeZone = DEFAULT_REMINDER_TIMEZONE) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  let loMin = Math.floor((targetUtc - 18 * 3_600_000) / 60_000);
  let hiMin = Math.ceil((targetUtc + 18 * 3_600_000) / 60_000);
  while (loMin < hiMin) {
    const mid = Math.floor((loMin + hiMin) / 2);
    const cmp = comparePartsToTarget(getTzParts(timeZone, mid * 60_000), year, month, day, hour, minute);
    if (cmp >= 0) hiMin = mid;
    else loMin = mid + 1;
  }
  const shiftedTs = loMin * 60_000;
  const p = getTzParts(timeZone, shiftedTs);
  if (p.year !== year || p.month !== month || p.day !== day) {
    return {
      error: 'dst_nonexistent_time',
      requested: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
      timeZone,
    };
  }
  return {
    dueAt: shiftedTs,
    hh: p.hour,
    mm: p.minute,
    dstAmbiguous: false,
    dstShifted: true,
  };
}

function tomorrowAtLocalTimeMs(hour, minute, now, timeZone = DEFAULT_REMINDER_TIMEZONE) {
  const today = getTzParts(timeZone, now);
  const nextDay = new Date(Date.UTC(today.year, today.month - 1, today.day + 1, 12, 0, 0));
  return resolveLocalWallTimeMs(
    nextDay.getUTCFullYear(),
    nextDay.getUTCMonth() + 1,
    nextDay.getUTCDate(),
    hour,
    minute,
    timeZone,
  );
}

const ARABIC_DURATION_MS = Object.freeze({
  'دقيقة': 60_000,
  'دقيقه': 60_000,
  'دقيقتين': 120_000,
  'ساعة': 3_600_000,
  'ساعه': 3_600_000,
  'ساعتين': 7_200_000,
  'يوم': 86_400_000,
  'يومين': 172_800_000,
});

function parseUnitMs(unit) {
  const u = String(unit ?? '').toLowerCase();
  if (/^(s|sec|secs|second|seconds|ث|ثانية|ثانيه|ثوان|ثواني)$/.test(u)) return 1_000;
  if (/^(m|min|mins|minute|minutes|د|دقيقة|دقيقه|دقائق)$/.test(u)) return 60_000;
  if (/^(h|hr|hrs|hour|hours|س|ساعة|ساعه|ساعات)$/.test(u)) return 3_600_000;
  if (/^(d|day|days|يوم|ايام|أيام)$/.test(u)) return 86_400_000;
  return null;
}

export function parseNaturalReminderExpression(arg, { now = Date.now(), timeZone = DEFAULT_REMINDER_TIMEZONE } = {}) {
  const raw = normalizeArabicIndicDigits(normalizeCmdText(arg));
  if (!raw) return null;

  // EN: "in 2h <text>", "in 30m <text>", "in 3 days <text>"
  const enRel = raw.match(/^in\s+(\d{1,4})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s+([\s\S]+)$/i);
  if (enRel) {
    const qty = Number(enRel[1]);
    const unitMs = parseUnitMs(enRel[2]);
    const reminderText = sliceCodePointsSafe(enRel[3].trim(), MAX_REMINDER_TEXT_LEN);
    if (qty > 0 && unitMs && reminderText && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: reminderText, scheduleLabel: `in ${qty}${enRel[2].toLowerCase()[0]}`, lang: 'en' };
    }
  }

  // EN bare relative duration: "in 20 minutes", "in 2h"
  const enRelBare = raw.match(/^in\s+(\d{1,4})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/i);
  if (enRelBare) {
    const qty = Number(enRelBare[1]);
    const unitMs = parseUnitMs(enRelBare[2]);
    if (qty > 0 && unitMs && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: 'Reminder', scheduleLabel: `in ${qty}${enRelBare[2].toLowerCase()[0]}`, lang: 'en' };
    }
  }

  // EN: "tomorrow 09:00 <text>" or "tomorrow at 9:30 <text>"
  const enTom = raw.match(/^tomorrow(?:\s+at)?\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/i);
  if (enTom) {
    const hh = Number(enTom[1]);
    const mm = Number(enTom[2]);
    const reminderText = sliceCodePointsSafe(enTom[3].trim(), MAX_REMINDER_TEXT_LEN);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && reminderText) {
      const resolved = tomorrowAtLocalTimeMs(hh, mm, now, timeZone);
      if (resolved?.error) return { ...resolved, lang: 'en' };
      return {
        dueAt: resolved.dueAt,
        text: reminderText,
        scheduleLabel: `tomorrow ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} (${timeZone})${resolved.dstAmbiguous ? ' [DST ambiguous: earlier occurrence]' : ''}`,
        timeZone,
        ...(resolved.dstAmbiguous ? { dstAmbiguous: true } : {}),
        lang: 'en',
      };
    }
  }

  // AR: "بعد ساعتين <نص>", "بعد دقيقة <نص>", "بعد ساعة <نص>", "بعد يومين <نص>"
  const arWord = raw.match(/^بعد\s+(دقيقتين|دقيقة|دقيقه|ساعتين|ساعة|ساعه|يومين|يوم)\s+([\s\S]+)$/);
  if (arWord) {
    const delta = ARABIC_DURATION_MS[arWord[1]];
    const reminderText = sliceCodePointsSafe(arWord[2].trim(), MAX_REMINDER_TEXT_LEN);
    if (delta && reminderText) {
      return { dueAt: now + delta, text: reminderText, scheduleLabel: `بعد ${arWord[1]}`, lang: 'ar' };
    }
  }

  // AR bare word duration: "بعد ساعتين", "بعد ساعة", "بعد نص ساعة", "بعد ربع ساعة"
  const arWordBare = raw.match(/^بعد\s+(دقيقتين|دقيقة|دقيقه|ساعتين|ساعة|ساعه|يومين|يوم|نص\s+ساع[ةه]|نصف\s+ساع[ةه]|ربع\s+ساع[ةه])$/);
  if (arWordBare) {
    const key = arWordBare[1].replace(/\s+/g, ' ');
    const delta = key === 'نص ساعة' || key === 'نص ساعه' || key === 'نصف ساعة' || key === 'نصف ساعه'
      ? 30 * 60_000
      : (key === 'ربع ساعة' || key === 'ربع ساعه' ? 15 * 60_000 : ARABIC_DURATION_MS[key]);
    if (delta) {
      return { dueAt: now + delta, text: 'تذكير', scheduleLabel: `بعد ${key}`, lang: 'ar' };
    }
  }

  // AR: "بعد 30 دقيقة <نص>", "بعد 3 ساعات <نص>"
  const arNum = raw.match(/^بعد\s+(\d{1,4})\s*(ثانية|ثانيه|ثوان|ثواني|دقيقة|دقيقه|دقائق|ساعة|ساعه|ساعات|يوم|ايام|أيام)\s+([\s\S]+)$/);
  if (arNum) {
    const qty = Number(arNum[1]);
    const unitMs = parseUnitMs(arNum[2]);
    const reminderText = sliceCodePointsSafe(arNum[3].trim(), MAX_REMINDER_TEXT_LEN);
    if (qty > 0 && unitMs && reminderText && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: reminderText, scheduleLabel: `بعد ${qty} ${arNum[2]}`, lang: 'ar' };
    }
  }

  // AR bare numeric relative duration: "بعد 20 دقيقة", "بعد 3 ساعات"
  const arNumBare = raw.match(/^بعد\s+(\d{1,4})\s*(ثانية|ثانيه|ثوان|ثواني|دقيقة|دقيقه|دقائق|ساعة|ساعه|ساعات|يوم|ايام|أيام)$/);
  if (arNumBare) {
    const qty = Number(arNumBare[1]);
    const unitMs = parseUnitMs(arNumBare[2]);
    if (qty > 0 && unitMs && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: 'تذكير', scheduleLabel: `بعد ${qty} ${arNumBare[2]}`, lang: 'ar' };
    }
  }

  // AR: "بكرة 09:00 <نص>" / "غدا 09:00 <نص>"
  const arTom = raw.match(/^(?:بكرة|بكره|غدا|غداً)\s+(?:الساعة\s+)?(\d{1,2}):(\d{2})\s+([\s\S]+)$/);
  if (arTom) {
    const hh = Number(arTom[1]);
    const mm = Number(arTom[2]);
    const reminderText = sliceCodePointsSafe(arTom[3].trim(), MAX_REMINDER_TEXT_LEN);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && reminderText) {
      const resolved = tomorrowAtLocalTimeMs(hh, mm, now, timeZone);
      if (resolved?.error) return { ...resolved, lang: 'ar' };
      return {
        dueAt: resolved.dueAt,
        text: reminderText,
        scheduleLabel: `بكرة ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} (${timeZone})${resolved.dstAmbiguous ? ' [توقيت صيفي ملتبس: الموعد الأبكر]' : ''}`,
        timeZone,
        ...(resolved.dstAmbiguous ? { dstAmbiguous: true } : {}),
        lang: 'ar',
      };
    }
  }

  // EN/AR natural clock-time helper: supports 12h (am/pm, الصبح/مساء) & 24h, optional "tomorrow"/"بكرة", strips leading "to "/"أن ".
  const resolveClock = (hhRaw, mmRaw, meridiem, forceTomorrow) => {
    let hh = Number(hhRaw);
    const mm = mmRaw === undefined || mmRaw === '' ? 0 : Number(mmRaw);
    if (!Number.isInteger(hh) || !Number.isInteger(mm) || mm < 0 || mm > 59) return null;
    const mer = String(meridiem || '').toLowerCase();
    if (/^(?:pm|p\.m\.|مساء|مساءً|بالليل|العصر|المغرب|الضهر|الظهر)$/.test(mer)) {
      if (hh < 1 || hh > 12) return null;
      if (hh !== 12) hh += 12;
    } else if (/^(?:am|a\.m\.|صباحا|صباحاً|الصبح|فجرا|فجراً)$/.test(mer)) {
      if (hh < 1 || hh > 12) return null;
      if (hh === 12) hh = 0;
    } else if (hh < 0 || hh > 23) {
      return null;
    }
    const resolveWithGapShift = (y, m, d) => {
      const resolved = resolveLocalWallTimeMs(y, m, d, hh, mm, timeZone);
      if (resolved?.error === 'dst_nonexistent_time') {
        return shiftDstGapSameDay(y, m, d, hh, mm, timeZone);
      }
      return { ...resolved, hh, mm };
    };
    const today = getTzParts(timeZone, now);
    const nextDay = new Date(Date.UTC(today.year, today.month - 1, today.day + 1, 12, 0, 0));
    const tomorrowY = nextDay.getUTCFullYear();
    const tomorrowM = nextDay.getUTCMonth() + 1;
    const tomorrowD = nextDay.getUTCDate();
    if (forceTomorrow) return resolveWithGapShift(tomorrowY, tomorrowM, tomorrowD);
    const todayResolved = resolveWithGapShift(today.year, today.month, today.day);
    if (!todayResolved?.error && todayResolved.dueAt > now + 5_000) return todayResolved;
    return resolveWithGapShift(tomorrowY, tomorrowM, tomorrowD);
  };

  // EN: "tomorrow at 5pm to call Ali", "at 9pm review thermo", "at 21:30 standup"
  const enClock = raw.match(/^(?:(tomorrow)\s+)?at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s+(?:to\s+)?([\s\S]+)$/i);
  if (enClock) {
    const resolved = resolveClock(enClock[2], enClock[3], enClock[4], Boolean(enClock[1]));
    const reminderText = sliceCodePointsSafe(enClock[5].trim(), MAX_REMINDER_TEXT_LEN);
    if (resolved && !resolved.error && Number.isFinite(resolved.dueAt) && reminderText) {
      const label = `${enClock[1] ? 'tomorrow ' : ''}${String(resolved.hh).padStart(2, '0')}:${String(resolved.mm).padStart(2, '0')} (${timeZone})`;
      return {
        dueAt: resolved.dueAt,
        text: reminderText,
        scheduleLabel: label,
        timeZone,
        ...(resolved.dstAmbiguous ? { dstAmbiguous: true } : {}),
        ...(resolved.dstShifted ? { dstShifted: true } : {}),
        lang: 'en',
      };
    }
  }

  // AR: "بكرة الساعة 9 أراجع", "بكرة الساعة 8 الصبح أذاكر", "الساعة 7 مساء اتصل بعلي"
  const arClock = raw.match(/^(?:(بكرة|بكره|غدا|غداً)\s+)?الساع[ةه]\s+(\d{1,2})(?::(\d{2}))?(?:\s+(الصبح|صباحا|صباحاً|مساء|مساءً|بالليل|الظهر|الضهر|العصر|المغرب|فجرا|فجراً))?\s+(?:(?:أن|ان)\s+)?([\s\S]+)$/u);
  if (arClock) {
    const resolved = resolveClock(arClock[2], arClock[3], arClock[4], Boolean(arClock[1]));
    const reminderText = sliceCodePointsSafe(arClock[5].trim(), MAX_REMINDER_TEXT_LEN);
    if (resolved && !resolved.error && Number.isFinite(resolved.dueAt) && reminderText) {
      const label = `${arClock[1] ? 'بكرة ' : ''}${String(resolved.hh).padStart(2, '0')}:${String(resolved.mm).padStart(2, '0')} (${timeZone})`;
      return {
        dueAt: resolved.dueAt,
        text: reminderText,
        scheduleLabel: label,
        timeZone,
        ...(resolved.dstAmbiguous ? { dstAmbiguous: true } : {}),
        ...(resolved.dstShifted ? { dstShifted: true } : {}),
        lang: 'ar',
      };
    }
  }

  return null;
}

export function parseTelegramReminderCommand(text, { expectedBotUsername, now = Date.now(), timeZone = DEFAULT_REMINDER_TIMEZONE } = {}) {
  const normalized = normalizeCmdText(text);
  const m = normalized.match(/^\/(remind|reminders)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!m) return null;
  if (!commandSuffixAllowed(m[2], expectedBotUsername)) return null;
  const cmd = m[1].toLowerCase();
  const arg = String(m[3] ?? '').trim();

  if (cmd === 'reminders') {
    const delMatch = arg.match(/^(?:delete|del|remove|cancel|حذف)\s+([A-Za-z0-9_-]{1,64})$/i);
    if (delMatch) {
      return { command: 'reminders', action: 'delete', id: delMatch[1], explicitCommand: true };
    }
    const pageMatch = arg.match(/^(?:page\s+|p\s*)?(\d{1,3})$/i);
    const page = pageMatch ? Math.max(1, Number(pageMatch[1]) || 1) : 1;
    return { command: 'reminders', action: 'list', page, explicitCommand: true };
  }

  if (!arg) {
    return { command: 'remind', action: 'usage', explicitCommand: true };
  }

  // FIX-08: explicit resolution for ambiguous reminders.
  const resolveMatch = arg.match(/^(retry|cancel|إعادة|اعد|إلغاء|الغاء)\s+([A-Za-z0-9_-]{1,64})$/i);
  if (resolveMatch) {
    const rawResolution = resolveMatch[1].toLowerCase();
    const resolution = (rawResolution === 'cancel' || rawResolution === 'إلغاء' || rawResolution === 'الغاء')
      ? 'cancel'
      : 'retry';
    return {
      command: 'remind',
      action: 'resolve',
      resolution,
      id: resolveMatch[2],
      explicitCommand: true,
    };
  }

  const delMatch = arg.match(/^(?:delete|del|remove|حذف)\s+([A-Za-z0-9_-]{1,64})$/i);
  if (delMatch) {
    return { command: 'remind', action: 'delete', id: delMatch[1], explicitCommand: true };
  }

  const parsed = parseNaturalReminderExpression(arg, { now, timeZone });
  if (!parsed) {
    return { command: 'remind', action: 'invalid', rawArg: arg, explicitCommand: true };
  }
  if (parsed.error === 'dst_nonexistent_time') {
    return {
      command: 'remind',
      action: 'invalid',
      error: 'dst_nonexistent_time',
      reason: 'dst_nonexistent_time',
      timeZone: parsed.timeZone,
      requested: parsed.requested,
      rawArg: arg,
      explicitCommand: true,
    };
  }

  return {
    command: 'remind',
    action: 'create',
    explicitCommand: true,
    ...parsed,
  };
}

function sqlExec(sql, query, params = []) {
  if (!sql) throw new Error('REMINDERS_SQL_REQUIRED');
  if (typeof sql.prepare === 'function') {
    const stmt = sql.prepare(query);
    if (/^\s*(?:SELECT|PRAGMA)\b/i.test(query)) return stmt.all(...params);
    return stmt.run(...params);
  }
  if (typeof sql.exec === 'function') {
    const cursor = sql.exec(query, ...params);
    if (/^\s*(?:SELECT|PRAGMA)\b/i.test(query)) {
      return typeof cursor?.toArray === 'function' ? cursor.toArray() : [];
    }
    return cursor;
  }
  throw new Error('REMINDERS_SQL_UNSUPPORTED_DRIVER');
}

function changedRowCount(res) {
  return Number(res?.changes ?? res?.rowsWritten ?? 0) || 0;
}

export function ensureRemindersSchema(sql) {
  for (const statement of REMINDERS_SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) {
    sqlExec(sql, `${statement};`);
  }
  const cols = new Set((sqlExec(sql, 'PRAGMA table_info(telegram_reminders)') || []).map(c => c?.name).filter(Boolean));
  const migrations = [
    ['updated_at', 'ALTER TABLE telegram_reminders ADD COLUMN updated_at INTEGER'],
    ['retry_count', 'ALTER TABLE telegram_reminders ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0'],
    ['next_retry_at', 'ALTER TABLE telegram_reminders ADD COLUMN next_retry_at INTEGER'],
    ['thread_id', 'ALTER TABLE telegram_reminders ADD COLUMN thread_id INTEGER'],
    ['lease_generation', 'ALTER TABLE telegram_reminders ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0'],
  ];
  for (const [col, ddl] of migrations) {
    if (cols.has(col)) continue;
    try {
      sqlExec(sql, ddl);
    } catch (err) {
      if (!/duplicate column name/i.test(String(err?.message ?? err))) throw err;
    }
  }
}

export function generateReminderId(now = Date.now()) {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `rem-${now.toString(36)}-${rand}`;
}

function normalizeThreadId(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeReminderText(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ');
}

function isPrimaryKeyCollision(err) {
  const msg = String(err?.message ?? err ?? '');
  const code = String(err?.code ?? err?.errcode ?? '');
  return /UNIQUE constraint failed:\s*telegram_reminders\.id/i.test(msg)
    || /PRIMARY KEY/i.test(msg)
    || code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
    || code === 'SQLITE_CONSTRAINT_UNIQUE';
}

function formatReminderRow(row) {
  if (!row) return null;
  return {
    ...row,
    is_guest: Boolean(row.is_guest),
    thread_id: normalizeThreadId(row.thread_id),
  };
}

export function createReminder(sql, {
  now = Date.now(),
  id = undefined,
  userId,
  chatId,
  threadId = null,
  thread_id = null,
  message_thread_id = null,
  text,
  dueAt,
  isGuest = false,
  explicitCommand = false,
  maxPerUser = MAX_ACTIVE_REMINDERS_PER_USER,
} = {}) {
  // B25 privacy: guest reminders require explicit command invocation.
  if (isGuest && !explicitCommand) {
    return { ok: false, reason: 'guest_explicit_command_required' };
  }
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  const tid = normalizeThreadId(threadId ?? thread_id ?? message_thread_id);
  const hasExplicitId = id !== undefined && id !== null && String(id).trim() !== '';
  const body = sliceCodePointsSafe(String(text ?? '').trim(), MAX_REMINDER_TEXT_LEN);
  if (!uid || !cid) return { ok: false, reason: 'user_and_chat_required' };
  if (!body) return { ok: false, reason: 'text_required' };
  if (!Number.isFinite(dueAt) || dueAt <= now - 5_000 || dueAt > now + MAX_REMINDER_LEAD_MS) {
    return { ok: false, reason: 'invalid_due_at' };
  }

  ensureRemindersSchema(sql);
  const floorDueAt = Math.floor(dueAt);
  const floorNow = Math.floor(now);
  const normalizedBody = normalizeReminderText(body);

  const evaluateExisting = (row) => {
    if (!row) return null;
    if (row.user_id !== uid || row.chat_id !== cid) {
      return { ok: false, reason: 'id_conflict' };
    }
    const sameText = normalizeReminderText(row.text) === normalizedBody;
    const sameDue = Math.abs(Number(row.due_at) - floorDueAt) <= 60_000;
    if (sameText && sameDue) {
      return { ok: true, deduplicated: true, reminder: formatReminderRow(row) };
    }
    // FIX-14: same explicit id with changed text/schedule must be a conflict,
    // never silently deduplicated or overwritten.
    return {
      ok: false,
      conflict: true,
      reason: 'reminder_id_conflict',
      existing_id: row.id,
      existing: formatReminderRow(row),
    };
  };

  const lookupRow = (rid) => {
    const rows = sqlExec(
      sql,
      `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, thread_id
       FROM telegram_reminders WHERE id = ? LIMIT 1`,
      [rid],
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  };

  if (hasExplicitId) {
    const rid = String(id).trim();
    const existing = lookupRow(rid);
    if (existing) return evaluateExisting(existing);
  }

  const rawMax = maxPerUser === undefined || maxPerUser === null ? MAX_ACTIVE_REMINDERS_PER_USER : Number(maxPerUser);
  const cap = Number.isFinite(rawMax) ? Math.max(1, Math.min(50, Math.trunc(rawMax))) : MAX_ACTIVE_REMINDERS_PER_USER;
  const activeRows = sqlExec(
    sql,
    `SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id = ? AND status IN ('pending', 'sending')`,
    [uid],
  );
  const activeCount = Number(activeRows?.[0]?.n ?? 0) || 0;
  if (activeCount >= cap) {
    return { ok: false, error: 'reminder_limit_exceeded', reason: 'reminder_limit_exceeded', limit: cap, active: activeCount };
  }

  const maxAttempts = hasExplicitId ? 1 : 5;
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const rid = hasExplicitId ? String(id).trim() : generateReminderId(now);
    try {
      sqlExec(
        sql,
        `INSERT INTO telegram_reminders (id, user_id, chat_id, text, due_at, created_at, is_guest, explicit_command, status, fired_at, thread_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
        [rid, uid, cid, body, floorDueAt, floorNow, isGuest ? 1 : 0, explicitCommand ? 1 : 0, tid],
      );
      return {
        ok: true,
        reminder: {
          id: rid,
          user_id: uid,
          chat_id: cid,
          text: body,
          due_at: floorDueAt,
          created_at: floorNow,
          is_guest: Boolean(isGuest),
          status: 'pending',
          thread_id: tid,
        },
      };
    } catch (err) {
      lastError = err;
      if (isPrimaryKeyCollision(err)) {
        if (hasExplicitId) {
          const row = lookupRow(rid);
          if (row) return evaluateExisting(row);
          return { ok: false, conflict: true, reason: 'reminder_id_conflict', existing_id: rid };
        }
        // Auto-generated collision: retry with a fresh random ID; never
        // falsely deduplicate a brand-new user intent.
        continue;
      }
      throw err;
    }
  }
  return {
    ok: false,
    reason: 'reminder_id_generation_failed',
    error: 'reminder_id_generation_failed',
    ...(lastError ? { detail: String(lastError?.message ?? lastError).slice(0, 160) } : {}),
  };
}

export function countReminders(sql, { userId, chatId, includeFired = false } = {}) {
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  if (!uid || !cid) return 0;
  ensureRemindersSchema(sql);
  const rows = includeFired
    ? sqlExec(sql, `SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id = ? AND chat_id = ?`, [uid, cid])
    : sqlExec(sql, `SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id = ? AND chat_id = ? AND status IN ('pending', 'sending')`, [uid, cid]);
  return Number(rows?.[0]?.n ?? 0) || 0;
}

export function listReminders(sql, { userId, chatId, includeFired = false, limit = 20, offset = 0 } = {}) {
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  if (!uid || !cid) return [];
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  const skip = Math.max(0, Math.trunc(Number(offset) || 0));
  if (includeFired) {
    return sqlExec(
      sql,
      `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, thread_id
       FROM telegram_reminders
       WHERE user_id = ? AND chat_id = ?
       ORDER BY due_at ASC
       LIMIT ? OFFSET ?`,
      [uid, cid, cap, skip],
    );
  }
  return sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, thread_id
     FROM telegram_reminders
     WHERE user_id = ? AND chat_id = ? AND status IN ('pending', 'sending')
     ORDER BY due_at ASC
     LIMIT ? OFFSET ?`,
    [uid, cid, cap, skip],
  );
}

export function deleteReminder(sql, { userId, chatId, id } = {}) {
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  const rid = String(id ?? '').trim();
  if (!uid || !cid || !rid) return { ok: false, deleted: false, reason: 'missing_params' };
  ensureRemindersSchema(sql);
  const rows = sqlExec(
    sql,
    `SELECT id, status FROM telegram_reminders WHERE id = ? AND user_id = ? AND chat_id = ? LIMIT 1`,
    [rid, uid, cid],
  );
  if (!rows.length) return { ok: true, deleted: false };
  // FND-20: Do not silently delete an in-flight reminder mid-send.
  if (rows[0].status === 'sending') {
    return { ok: true, deleted: false, in_flight: true, reason: 'sending_in_progress', status: 'sending', id: rid };
  }
  const del = sqlExec(
    sql,
    `DELETE FROM telegram_reminders WHERE id = ? AND user_id = ? AND chat_id = ? AND status <> 'sending'`,
    [rid, uid, cid],
  );
  if (changedRowCount(del) === 0) {
    return { ok: true, deleted: false, in_flight: true, reason: 'sending_in_progress', status: 'sending', id: rid };
  }
  return { ok: true, deleted: true, id: rid };
}

export function listAmbiguousReminders(sql, { userId, chatId = null, limit = 20 } = {}) {
  const uid = String(userId ?? '').trim();
  if (!uid) return [];
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const cid = chatId === null || chatId === undefined || String(chatId).trim() === ''
    ? null
    : String(chatId).trim();
  if (cid) {
    return sqlExec(
      sql,
      `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, updated_at, retry_count, next_retry_at, thread_id, lease_generation
       FROM telegram_reminders
       WHERE user_id = ? AND chat_id = ? AND status = 'ambiguous'
       ORDER BY due_at ASC, id ASC
       LIMIT ?`,
      [uid, cid, cap],
    );
  }
  return sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, updated_at, retry_count, next_retry_at, thread_id, lease_generation
     FROM telegram_reminders
     WHERE user_id = ? AND status = 'ambiguous'
     ORDER BY due_at ASC, id ASC
     LIMIT ?`,
    [uid, cap],
  );
}

export function resolveAmbiguousReminder(sql, {
  userId,
  chatId = null,
  id,
  resolution,
  now = Date.now(),
} = {}) {
  const uid = String(userId ?? '').trim();
  const rid = String(id ?? '').trim();
  const mode = String(resolution ?? '').trim().toLowerCase();
  if (!uid || !rid) return { ok: false, reason: 'missing_params' };
  if (mode !== 'retry' && mode !== 'cancel') return { ok: false, reason: 'invalid_resolution' };
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const cid = chatId === null || chatId === undefined || String(chatId).trim() === ''
    ? null
    : String(chatId).trim();
  const ownerFilter = cid ? ' AND chat_id = ?' : '';
  const ownerParams = cid ? [rid, uid, cid] : [rid, uid];
  const nextStatus = mode === 'retry' ? 'pending' : 'cancelled';
  const res = mode === 'retry'
    ? sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'pending', due_at = ?, next_retry_at = NULL, retry_count = 0,
             lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ?
         WHERE id = ? AND user_id = ?${ownerFilter} AND status = 'ambiguous'`,
        [nowMs, nowMs, ...ownerParams],
      )
    : sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'cancelled', next_retry_at = NULL, updated_at = ?
         WHERE id = ? AND user_id = ?${ownerFilter} AND status = 'ambiguous'`,
        [nowMs, ...ownerParams],
      );
  if (changedRowCount(res) === 1) {
    const rows = sqlExec(
      sql,
      `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at, updated_at, retry_count, next_retry_at, thread_id, lease_generation
       FROM telegram_reminders WHERE id = ? AND user_id = ?${ownerFilter} LIMIT 1`,
      ownerParams,
    );
    return {
      ok: true,
      resolved: true,
      id: rid,
      resolution: mode,
      status: nextStatus,
      reminder: rows?.[0] ?? null,
    };
  }
  const existing = sqlExec(
    sql,
    `SELECT id, status FROM telegram_reminders WHERE id = ? AND user_id = ?${ownerFilter} LIMIT 1`,
    ownerParams,
  );
  if (!existing?.length) return { ok: false, resolved: false, id: rid, resolution: mode, reason: 'not_found' };
  return {
    ok: false,
    resolved: false,
    id: rid,
    resolution: mode,
    status: existing[0].status,
    reason: existing[0].status === 'ambiguous' ? 'update_failed' : 'not_ambiguous',
  };
}

export function listDuePendingReminders(sql, { now = Date.now(), limit = 25 } = {}) {
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const poolCap = Math.min(cap * 4, 200);
  const nowMs = Math.floor(now);
  const rows = sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, retry_count, next_retry_at, thread_id, lease_generation
     FROM telegram_reminders
     WHERE status = 'pending' AND due_at <= ? AND (next_retry_at IS NULL OR next_retry_at <= ?)
     ORDER BY due_at ASC
     LIMIT ?`,
    [nowMs, nowMs, poolCap],
  );
  return fairPickRemindersByChat(rows, cap);
}

// FIX-09: earliest wake must include both pending retry-ready times and
// in-flight 'sending' lease expiries (so a crashed send is recovered on time).
// Terminal/review states (ambiguous/fired/cancelled/failed) are ignored.
export function earliestReminderWakeMs(sql) {
  ensureRemindersSchema(sql);
  const rows = sqlExec(
    sql,
    `SELECT MIN(wake_ms) AS wake_ms FROM (
       SELECT CASE
         WHEN COALESCE(next_retry_at, due_at) > due_at THEN COALESCE(next_retry_at, due_at)
         ELSE due_at
       END AS wake_ms
       FROM telegram_reminders
       WHERE status = 'pending'
       UNION ALL
       SELECT COALESCE(updated_at, created_at) + ? AS wake_ms
       FROM telegram_reminders
       WHERE status = 'sending'
     )`,
    [REMINDER_STUCK_SENDING_MS],
  );
  const wake = rows?.[0]?.wake_ms;
  if (wake === null || wake === undefined) return null;
  const n = Number(wake);
  return Number.isFinite(n) ? n : null;
}

// FIX-10: round-robin 1 row per distinct chat_id per pass so one heavy chat
// cannot starve 124 other users sharing the same due window.
export function fairPickRemindersByChat(rows, limit = 25) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const cap = Math.max(1, Math.trunc(Number(limit) || 25));
  const queues = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = row.chat_id === null || row.chat_id === undefined ? '' : String(row.chat_id);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(row);
  }
  const picked = [];
  while (picked.length < cap && queues.size > 0) {
    for (const [key, queue] of [...queues.entries()]) {
      if (picked.length >= cap) break;
      const next = queue.shift();
      if (next) picked.push(next);
      if (queue.length === 0) queues.delete(key);
    }
  }
  return picked;
}

export function selectAndPaceRemindersForFlush(sql, candidateDue, { now = Date.now(), limit = 25, perChatPaceMs = DEFAULT_REMINDER_PER_CHAT_PACE_MS } = {}) {
  if (!Array.isArray(candidateDue) || candidateDue.length === 0) {
    return { picked: [], deferred: 0, nextWakeMs: null };
  }
  const cap = Math.max(1, Math.trunc(Number(limit) || 25));
  const nowMs = Math.floor(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  const stepMs = Number(perChatPaceMs);
  if (!(stepMs > 0)) {
    const picked = fairPickRemindersByChat(candidateDue, cap);
    const hasOverflow = candidateDue.length > picked.length;
    return { picked, deferred: 0, nextWakeMs: hasOverflow ? nowMs + DEFAULT_REMINDER_PER_CHAT_PACE_MS : null };
  }
  const paceStep = Math.floor(stepMs);
  const queues = new Map();
  for (const row of candidateDue) {
    if (!row || typeof row !== 'object') continue;
    const key = row.chat_id === null || row.chat_id === undefined ? '' : String(row.chat_id);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(row);
  }
  const picked = [];
  let deferred = 0;
  let nextWakeMs = null;
  let hasOverflow = false;
  for (const [, queue] of queues.entries()) {
    if (picked.length < cap) {
      picked.push(queue.shift());
      for (let idx = 0; idx < queue.length; idx += 1) {
        const row = queue[idx];
        const pacedAt = nowMs + paceStep * (idx + 1);
        if (sql) {
          sqlExec(
            sql,
            `UPDATE telegram_reminders
             SET next_retry_at = CASE WHEN next_retry_at IS NULL OR next_retry_at < ? THEN ? ELSE next_retry_at END,
                 updated_at = ?
             WHERE id = ? AND status = 'pending'`,
            [pacedAt, pacedAt, nowMs, row.id],
          );
        }
        deferred += 1;
        if (nextWakeMs === null || pacedAt < nextWakeMs) {
          nextWakeMs = pacedAt;
        }
      }
    } else if (queue.length > 0) {
      hasOverflow = true;
    }
  }
  if (hasOverflow) {
    const overflowWakeMs = nowMs + DEFAULT_REMINDER_PER_CHAT_PACE_MS;
    nextWakeMs = nextWakeMs === null ? overflowWakeMs : Math.min(nextWakeMs, overflowWakeMs);
  }
  return { picked, deferred, nextWakeMs };
}

export function claimReminderWithLease(sql, { id, now = Date.now(), expectedDueAt = null } = {}) {
  const rid = String(id ?? '').trim();
  if (!rid) return { claimed: false, leaseGeneration: null };
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const dueFilter = expectedDueAt != null && Number.isFinite(Number(expectedDueAt))
    ? ' AND due_at = ? AND due_at <= ?'
    : ' AND due_at <= ?';
  const dueParams = expectedDueAt != null && Number.isFinite(Number(expectedDueAt))
    ? [Math.floor(Number(expectedDueAt)), nowMs]
    : [nowMs];
  // FND-05 + FND-21: Monotonic lease_generation fencing token + due_at check at claim time.
  const res = sqlExec(
    sql,
    `UPDATE telegram_reminders
     SET status = 'sending', lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ?
     WHERE id = ? AND status = 'pending'${dueFilter} AND (next_retry_at IS NULL OR next_retry_at <= ?)`,
    [nowMs, rid, ...dueParams, nowMs],
  );
  if (changedRowCount(res) !== 1) return { claimed: false, leaseGeneration: null };
  const row = sqlExec(sql, `SELECT lease_generation FROM telegram_reminders WHERE id = ? LIMIT 1`, [rid])[0];
  return { claimed: true, leaseGeneration: Number(row?.lease_generation ?? 1) };
}

export function claimReminderForSend(sql, opts = {}) {
  return claimReminderWithLease(sql, opts).claimed;
}

export function markReminderFired(sql, { id, now = Date.now(), leaseGeneration = null } = {}) {
  const rid = String(id ?? '').trim();
  if (!rid) return false;
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const hasGen = leaseGeneration !== null && leaseGeneration !== undefined;
  const res = hasGen
    ? sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'fired', fired_at = ?, updated_at = ?, next_retry_at = NULL
         WHERE id = ? AND status = 'sending' AND lease_generation = ?`,
        [nowMs, nowMs, rid, Number(leaseGeneration)],
      )
    : sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'fired', fired_at = ?, updated_at = ?, next_retry_at = NULL
         WHERE id = ? AND status = 'sending'`,
        [nowMs, nowMs, rid],
      );
  return changedRowCount(res) === 1;
}

export function markReminderSendFailed(sql, {
  id,
  now = Date.now(),
  leaseGeneration = null,
  maxRetries = MAX_REMINDER_RETRIES,
  baseBackoffMs = REMINDER_RETRY_BASE_MS,
  retryAfterSec = 0,
  permanent = false,
} = {}) {
  const rid = String(id ?? '').trim();
  if (!rid) return { ok: false, status: 'missing', retryCount: 0, nextRetryAt: null };
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const hasGen = leaseGeneration !== null && leaseGeneration !== undefined;
  const rows = hasGen
    ? sqlExec(
        sql,
        `SELECT retry_count FROM telegram_reminders WHERE id = ? AND status = 'sending' AND lease_generation = ? LIMIT 1`,
        [rid, Number(leaseGeneration)],
      )
    : sqlExec(
        sql,
        `SELECT retry_count FROM telegram_reminders WHERE id = ? AND status = 'sending' LIMIT 1`,
        [rid],
      );
  if (!rows.length) return { ok: false, status: hasGen ? 'fenced' : 'not_sending', fenced: hasGen, retryCount: 0, nextRetryAt: null };
  const nextRetryCount = (Number(rows[0]?.retry_count) || 0) + 1;
  const maxAttempts = Math.max(1, Number(maxRetries) || MAX_REMINDER_RETRIES);
  if (permanent || nextRetryCount >= maxAttempts) {
    const res = hasGen
      ? sqlExec(
          sql,
          `UPDATE telegram_reminders
           SET status = 'failed', retry_count = ?, next_retry_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'sending' AND lease_generation = ?`,
          [nextRetryCount, nowMs, rid, Number(leaseGeneration)],
        )
      : sqlExec(
          sql,
          `UPDATE telegram_reminders
           SET status = 'failed', retry_count = ?, next_retry_at = NULL, updated_at = ?
           WHERE id = ? AND status = 'sending'`,
          [nextRetryCount, nowMs, rid],
        );
    return { ok: changedRowCount(res) === 1, status: 'failed', retryCount: nextRetryCount, nextRetryAt: null };
  }
  const base = Math.max(1_000, Number(baseBackoffMs) || REMINDER_RETRY_BASE_MS);
  const backoffMs = base * (2 ** (nextRetryCount - 1));
  const retryAfterMsRaw = Number(retryAfterSec);
  const retryAfterMs = Number.isFinite(retryAfterMsRaw) && retryAfterMsRaw > 0
    ? Math.ceil(retryAfterMsRaw * 1000)
    : 0;
  // FIX-10: honor Telegram retry_after (e.g. 429 asked for 90s) instead of
  // retrying too early on the default 30s backoff.
  const nextRetryAt = nowMs + Math.max(backoffMs, retryAfterMs);
  const res = hasGen
    ? sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'pending', retry_count = ?, next_retry_at = ?, updated_at = ?
         WHERE id = ? AND status = 'sending' AND lease_generation = ?`,
        [nextRetryCount, nextRetryAt, nowMs, rid, Number(leaseGeneration)],
      )
    : sqlExec(
        sql,
        `UPDATE telegram_reminders
         SET status = 'pending', retry_count = ?, next_retry_at = ?, updated_at = ?
         WHERE id = ? AND status = 'sending'`,
        [nextRetryCount, nextRetryAt, nowMs, rid],
      );
  return { ok: changedRowCount(res) === 1, status: 'pending', retryCount: nextRetryCount, nextRetryAt };
}

export function sweepStuckSendingReminders(sql, { now = Date.now(), staleMs = REMINDER_STUCK_SENDING_MS } = {}) {
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const cutoff = nowMs - Math.max(1_000, Number(staleMs) || REMINDER_STUCK_SENDING_MS);
  // FND-04 + FND-05: Stale 'sending' rows (crash mid-send) move to explicit
  // 'ambiguous' state with bumped lease_generation instead of blind auto-resend.
  const res = sqlExec(
    sql,
    `UPDATE telegram_reminders
     SET status = 'ambiguous', lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ?
     WHERE status = 'sending' AND (updated_at IS NULL OR updated_at <= ?)`,
    [nowMs, cutoff],
  );
  return { ambiguous: changedRowCount(res) };
}

export function resetStuckSendingReminders(sql, { now = Date.now(), staleMs = REMINDER_STUCK_SENDING_MS } = {}) {
  ensureRemindersSchema(sql);
  const nowMs = Math.floor(now);
  const cutoff = nowMs - Math.max(1_000, Number(staleMs) || REMINDER_STUCK_SENDING_MS);
  const res = sqlExec(
    sql,
    `UPDATE telegram_reminders
     SET status = 'pending', lease_generation = COALESCE(lease_generation, 0) + 1, updated_at = ?
     WHERE status = 'sending' AND (updated_at IS NULL OR updated_at <= ?)`,
    [nowMs, cutoff],
  );
  return { reset: changedRowCount(res) };
}

export function collectDueReminders(sql, { now = Date.now(), limit = 25 } = {}) {
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const due = sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, thread_id
     FROM telegram_reminders
     WHERE status = 'pending' AND due_at <= ?
     ORDER BY due_at ASC
     LIMIT ?`,
    [Math.floor(now), cap],
  );
  if (!due.length) return [];
  // Mark claimed/fired only when due rows exist (zero idle rowsWritten!).
  for (const row of due) {
    sqlExec(
      sql,
      `UPDATE telegram_reminders SET status = 'fired', fired_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'`,
      [Math.floor(now), Math.floor(now), row.id],
    );
  }
  return due;
}

export function formatReminderUsage({ arabic = false } = {}) {
  if (arabic) {
    return [
      'استخدام التذكيرات:',
      '/remind in 30m <نص>',
      '/remind in 2h <نص>',
      '/remind tomorrow 09:00 <نص>',
      '/remind بعد ساعتين <نص>',
      '/remind بكرة 09:00 <نص>',
      '/reminders — عرض تذكيراتك النشطة',
      '/remind delete <id> — حذف تذكير',
      '/remind retry <id> — إعادة محاولة تذكير ملتبس',
      '/remind cancel <id> — إلغاء تذكير ملتبس',
    ].join('\n');
  }
  return [
    'Reminders usage:',
    '/remind in 30m <text>',
    '/remind in 2h <text>',
    '/remind tomorrow 09:00 <text>',
    '/remind بعد ساعتين <نص>',
    '/reminders — list active reminders',
    '/remind delete <id> — delete a reminder anytime',
    '/remind retry <id> — retry an ambiguous reminder',
    '/remind cancel <id> — cancel an ambiguous reminder',
  ].join('\n');
}

export function resolveTelegramReminderCommandSync(text, { arabic = false, expectedBotUsername, now = Date.now(), timeZone = DEFAULT_REMINDER_TIMEZONE } = {}) {
  const parsed = parseTelegramReminderCommand(text, { expectedBotUsername, now, timeZone });
  if (!parsed) return null;

  if (parsed.action === 'usage' || parsed.action === 'invalid') {
    if (parsed.error === 'dst_nonexistent_time') {
      return {
        handled: true,
        command: parsed.command,
        error: 'dst_nonexistent_time',
        parsed,
        text: arabic
          ? `الوقت المحلي ${parsed.requested} غير موجود في المنطقة الزمنية ${parsed.timeZone} بسبب انتقال التوقيت الصيفي. اختر وقتاً بعد الانتقال.`
          : `Local time ${parsed.requested} does not exist in ${parsed.timeZone} due to a daylight saving spring-forward gap. Please choose a valid time after the transition.`,
      };
    }
    return {
      handled: true,
      command: parsed.command,
      parsed,
      text: formatReminderUsage({ arabic }),
    };
  }
  if (parsed.action === 'list') {
    return {
      handled: true,
      command: 'reminders',
      pendingAsync: true,
      parsed,
      text: arabic
        ? 'تم طلب قائمة التذكيرات (/reminders). الحفظ والقراءة يتمان عبر DO SQLite عند ربط doState.'
        : 'Parsed /reminders list request. Storage reads/writes run via DO SQLite when wired with doState.',
    };
  }
  if (parsed.action === 'delete') {
    return {
      handled: true,
      command: 'remind',
      pendingAsync: true,
      parsed,
      text: arabic
        ? `تم تحليل طلب حذف التذكير "${parsed.id}". الحذف الفعلي يتم عبر deleteReminder.`
        : `Parsed delete request for reminder "${parsed.id}". Persistence runs via deleteReminder.`,
    };
  }
  if (parsed.action === 'resolve') {
    return {
      handled: true,
      command: 'remind',
      pendingAsync: true,
      parsed,
      text: parsed.resolution === 'retry'
        ? (arabic
          ? `تم تحليل طلب إعادة محاولة التذكير "${parsed.id}".`
          : `Parsed retry request for ambiguous reminder "${parsed.id}".`)
        : (arabic
          ? `تم تحليل طلب إلغاء التذكير "${parsed.id}".`
          : `Parsed cancel request for ambiguous reminder "${parsed.id}".`),
    };
  }

  const dueIso = new Date(parsed.dueAt).toISOString();
  return {
    handled: true,
    command: 'remind',
    pendingAsync: true,
    parsed,
    text: arabic
      ? `تم تحليل التذكير: "${parsed.text}" (${parsed.scheduleLabel} | ${dueIso}). الحفظ والجدولة يتمان عبر createReminder و alarm().`
      : `Parsed reminder: "${parsed.text}" (${parsed.scheduleLabel} | ${dueIso}). Persistence & delivery run via createReminder + alarm().`,
  };
}
