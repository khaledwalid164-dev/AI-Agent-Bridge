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
  fired_at INTEGER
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

function getTzOffsetMs(timeZone, timestamp) {
  const date = new Date(timestamp);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const asUtc = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    Number(map.hour),
    Number(map.minute),
    Number(map.second),
  );
  return asUtc - date.getTime();
}

function tomorrowAtLocalTimeMs(hour, minute, now, timeZone = DEFAULT_REMINDER_TIMEZONE) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const approxUtc = Date.UTC(Number(map.year), Number(map.month) - 1, Number(map.day) + 1, hour, minute, 0);
  const offset = getTzOffsetMs(timeZone, approxUtc);
  return approxUtc - offset;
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
  const raw = normalizeCmdText(arg);
  if (!raw) return null;

  // EN: "in 2h <text>", "in 30m <text>", "in 3 days <text>"
  const enRel = raw.match(/^in\s+(\d{1,4})\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\s+([\s\S]+)$/i);
  if (enRel) {
    const qty = Number(enRel[1]);
    const unitMs = parseUnitMs(enRel[2]);
    const reminderText = enRel[3].trim().slice(0, MAX_REMINDER_TEXT_LEN);
    if (qty > 0 && unitMs && reminderText && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: reminderText, scheduleLabel: `in ${qty}${enRel[2].toLowerCase()[0]}`, lang: 'en' };
    }
  }

  // EN: "tomorrow 09:00 <text>" or "tomorrow at 9:30 <text>"
  const enTom = raw.match(/^tomorrow(?:\s+at)?\s+(\d{1,2}):(\d{2})\s+([\s\S]+)$/i);
  if (enTom) {
    const hh = Number(enTom[1]);
    const mm = Number(enTom[2]);
    const reminderText = enTom[3].trim().slice(0, MAX_REMINDER_TEXT_LEN);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && reminderText) {
      return {
        dueAt: tomorrowAtLocalTimeMs(hh, mm, now, timeZone),
        text: reminderText,
        scheduleLabel: `tomorrow ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} (${timeZone})`,
        lang: 'en',
      };
    }
  }

  // AR: "بعد ساعتين <نص>", "بعد دقيقة <نص>", "بعد ساعة <نص>", "بعد يومين <نص>"
  const arWord = raw.match(/^بعد\s+(دقيقتين|دقيقة|دقيقه|ساعتين|ساعة|ساعه|يومين|يوم)\s+([\s\S]+)$/);
  if (arWord) {
    const delta = ARABIC_DURATION_MS[arWord[1]];
    const reminderText = arWord[2].trim().slice(0, MAX_REMINDER_TEXT_LEN);
    if (delta && reminderText) {
      return { dueAt: now + delta, text: reminderText, scheduleLabel: `بعد ${arWord[1]}`, lang: 'ar' };
    }
  }

  // AR: "بعد 30 دقيقة <نص>", "بعد 3 ساعات <نص>"
  const arNum = raw.match(/^بعد\s+(\d{1,4})\s*(ثانية|ثانيه|ثوان|ثواني|دقيقة|دقيقه|دقائق|ساعة|ساعه|ساعات|يوم|ايام|أيام)\s+([\s\S]+)$/);
  if (arNum) {
    const qty = Number(arNum[1]);
    const unitMs = parseUnitMs(arNum[2]);
    const reminderText = arNum[3].trim().slice(0, MAX_REMINDER_TEXT_LEN);
    if (qty > 0 && unitMs && reminderText && qty * unitMs <= MAX_REMINDER_LEAD_MS) {
      return { dueAt: now + qty * unitMs, text: reminderText, scheduleLabel: `بعد ${qty} ${arNum[2]}`, lang: 'ar' };
    }
  }

  // AR: "بكرة 09:00 <نص>" / "غدا 09:00 <نص>"
  const arTom = raw.match(/^(?:بكرة|بكره|غدا|غداً)\s+(?:الساعة\s+)?(\d{1,2}):(\d{2})\s+([\s\S]+)$/);
  if (arTom) {
    const hh = Number(arTom[1]);
    const mm = Number(arTom[2]);
    const reminderText = arTom[3].trim().slice(0, MAX_REMINDER_TEXT_LEN);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && reminderText) {
      return {
        dueAt: tomorrowAtLocalTimeMs(hh, mm, now, timeZone),
        text: reminderText,
        scheduleLabel: `بكرة ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} (${timeZone})`,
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
    return { command: 'reminders', action: 'list', explicitCommand: true };
  }

  if (!arg) {
    return { command: 'remind', action: 'usage', explicitCommand: true };
  }

  const delMatch = arg.match(/^(?:delete|del|remove|cancel|حذف)\s+([A-Za-z0-9_-]{1,64})$/i);
  if (delMatch) {
    return { command: 'remind', action: 'delete', id: delMatch[1], explicitCommand: true };
  }

  const parsed = parseNaturalReminderExpression(arg, { now, timeZone });
  if (!parsed) {
    return { command: 'remind', action: 'invalid', rawArg: arg, explicitCommand: true };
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
    if (/^\s*SELECT\b/i.test(query)) return stmt.all(...params);
    return stmt.run(...params);
  }
  if (typeof sql.exec === 'function') {
    const cursor = sql.exec(query, ...params);
    if (/^\s*SELECT\b/i.test(query)) {
      return typeof cursor?.toArray === 'function' ? cursor.toArray() : [];
    }
    return cursor;
  }
  throw new Error('REMINDERS_SQL_UNSUPPORTED_DRIVER');
}

export function ensureRemindersSchema(sql) {
  for (const statement of REMINDERS_SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean)) {
    sqlExec(sql, `${statement};`);
  }
}

export function generateReminderId(now = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 7);
  return `rem-${now.toString(36)}-${rand}`;
}

export function createReminder(sql, {
  now = Date.now(),
  id = generateReminderId(now),
  userId,
  chatId,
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
  const body = String(text ?? '').trim().slice(0, MAX_REMINDER_TEXT_LEN);
  if (!uid || !cid) return { ok: false, reason: 'user_and_chat_required' };
  if (!body) return { ok: false, reason: 'text_required' };
  if (!Number.isFinite(dueAt) || dueAt <= now - 5_000 || dueAt > now + MAX_REMINDER_LEAD_MS) {
    return { ok: false, reason: 'invalid_due_at' };
  }

  ensureRemindersSchema(sql);
  const rawMax = maxPerUser === undefined || maxPerUser === null ? MAX_ACTIVE_REMINDERS_PER_USER : Number(maxPerUser);
  const cap = Number.isFinite(rawMax) ? Math.max(1, Math.min(50, Math.trunc(rawMax))) : MAX_ACTIVE_REMINDERS_PER_USER;
  const activeRows = sqlExec(
    sql,
    `SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id = ? AND status = 'pending'`,
    [uid],
  );
  const activeCount = Number(activeRows?.[0]?.n ?? 0) || 0;
  if (activeCount >= cap) {
    return { ok: false, error: 'reminder_limit_exceeded', reason: 'reminder_limit_exceeded', limit: cap, active: activeCount };
  }

  sqlExec(
    sql,
    `INSERT INTO telegram_reminders (id, user_id, chat_id, text, due_at, created_at, is_guest, explicit_command, status, fired_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL)`,
    [id, uid, cid, body, Math.floor(dueAt), Math.floor(now), isGuest ? 1 : 0, explicitCommand ? 1 : 0],
  );
  return {
    ok: true,
    reminder: {
      id,
      user_id: uid,
      chat_id: cid,
      text: body,
      due_at: Math.floor(dueAt),
      created_at: Math.floor(now),
      is_guest: Boolean(isGuest),
      status: 'pending',
    },
  };
}

export function listReminders(sql, { userId, chatId, includeFired = false, limit = 20 } = {}) {
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  if (!uid || !cid) return [];
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  if (includeFired) {
    return sqlExec(
      sql,
      `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at
       FROM telegram_reminders
       WHERE user_id = ? AND chat_id = ?
       ORDER BY due_at ASC
       LIMIT ?`,
      [uid, cid, cap],
    );
  }
  return sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at
     FROM telegram_reminders
     WHERE user_id = ? AND chat_id = ? AND status = 'pending'
     ORDER BY due_at ASC
     LIMIT ?`,
    [uid, cid, cap],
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
    `SELECT id FROM telegram_reminders WHERE id = ? AND user_id = ? AND chat_id = ? LIMIT 1`,
    [rid, uid, cid],
  );
  if (!rows.length) return { ok: true, deleted: false };
  sqlExec(
    sql,
    `DELETE FROM telegram_reminders WHERE id = ? AND user_id = ? AND chat_id = ?`,
    [rid, uid, cid],
  );
  return { ok: true, deleted: true, id: rid };
}

export function collectDueReminders(sql, { now = Date.now(), limit = 25 } = {}) {
  ensureRemindersSchema(sql);
  const cap = Math.max(1, Math.min(100, Number(limit) || 25));
  const due = sqlExec(
    sql,
    `SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status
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
      `UPDATE telegram_reminders SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'pending'`,
      [Math.floor(now), row.id],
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
  ].join('\n');
}

export function resolveTelegramReminderCommandSync(text, { arabic = false, expectedBotUsername, now = Date.now(), timeZone = DEFAULT_REMINDER_TIMEZONE } = {}) {
  const parsed = parseTelegramReminderCommand(text, { expectedBotUsername, now, timeZone });
  if (!parsed) return null;

  if (parsed.action === 'usage' || parsed.action === 'invalid') {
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
