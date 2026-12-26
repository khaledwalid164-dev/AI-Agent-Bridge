// Pure SQLite privacy helpers for Telegram opt-in memory, export, and deletion (B25).
// Tolerates missing tables and works with both real Durable Object storage and test mocks.

import { telegramChatContextStore } from './telegram-context.mjs';
import { safeJsonParse } from './worker-helpers.mjs';

export const DEFAULT_PRIVACY_RETENTION_DAYS = 30;
const PRIVACY_CHANNEL = 'telegram';

function resolveSql(target) {
  if (!target) return null;
  if (typeof target.exec === 'function') return target;
  if (typeof target?.ctx?.storage?.sql?.exec === 'function') return target.ctx.storage.sql;
  if (typeof target?.storage?.sql?.exec === 'function') return target.storage.sql;
  if (typeof target?.sql?.exec === 'function') return target.sql;
  return null;
}

function isMissingTableError(err) {
  const msg = String(err?.message ?? err ?? '');
  return /no such table|no such column/i.test(msg);
}

function isMissingTableOnly(err) {
  const msg = String(err?.message ?? err ?? '');
  return /no such table/i.test(msg);
}

function queryRows(sql, query, ...params) {
  try {
    const res = sql.exec(query, ...params);
    if (res && typeof res.toArray === 'function') return res.toArray();
    if (Array.isArray(res)) return res;
    return [];
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

function execSafe(sql, query, ...params) {
  try {
    return sql.exec(query, ...params);
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

const STANDARD_USER_CHAT_TABLES = Object.freeze([
  'telegram_reminders',
  'telegram_user_events',
  'telegram_user_interests',
  'client_memory_notes',
  'client_plans',
  'sent_digests',
  'conversation_turns',
  'telegram_chat_context',
  'telegram_users',
  'client_profiles',
]);

const CHANNEL_USER_SCOPED_TABLES = Object.freeze([
  'user_preferences',
  'cross_channel_interests',
  'proactive_recommendations',
]);

export const PRIVACY_DELETE_TABLES = Object.freeze([
  ...STANDARD_USER_CHAT_TABLES,
  ...CHANNEL_USER_SCOPED_TABLES,
  'telegram_album_buffer',
  'telegram_inbox',
]);

const ALLOWED_PRIVACY_TABLES = Object.freeze(new Set(PRIVACY_DELETE_TABLES));

const ALLOWED_REMINDER_TS_EXPRS = Object.freeze(new Set([
  'COALESCE(fired_at, updated_at, due_at, created_at)',
  'COALESCE(fired_at, due_at, created_at)',
]));

function assertAllowedPrivacyTable(table) {
  if (!ALLOWED_PRIVACY_TABLES.has(table)) {
    throw new Error(`Disallowed privacy SQL table: ${String(table)}`);
  }
}

function toRowArray(res) {
  if (res && typeof res.toArray === 'function') return res.toArray();
  if (Array.isArray(res)) return res;
  return [];
}

function escapeSqlLike(value) {
  return String(value ?? '').replace(/[%_\\]/g, ch => `\\${ch}`);
}

function albumRowBelongsToUser(row, uid, cid) {
  const key = String(row?.album_key ?? '');
  const items = safeJsonParse(row?.payload_json, null);
  if (Array.isArray(items) && items.length > 0) {
    return items.some((item) => {
      const msg = item?.message ?? item;
      const fromId = msg?.from?.id != null ? String(msg.from.id) : null;
      const msgChatId = msg?.chat?.id != null ? String(msg.chat.id) : null;
      if (fromId !== null) {
        return fromId === uid && (msgChatId === null || msgChatId === cid);
      }
      if (msgChatId !== null) {
        return msgChatId === cid && uid === cid;
      }
      return false;
    });
  }
  return key.startsWith(`${cid}:`) && uid === cid;
}

function inboxRowBelongsToUser(row, uid, cid) {
  const parsed = safeJsonParse(row?.payload_json, null);
  const m = parsed?.message;
  if (m?.from?.id != null && m?.chat?.id != null) {
    return String(m.from.id) === uid && String(m.chat.id) === cid;
  }
  const cb = parsed?.callback_query;
  if (cb?.from?.id != null && cb?.message?.chat?.id != null) {
    return String(cb.from.id) === uid && String(cb.message.chat.id) === cid;
  }
  return false;
}

const SCAN_PAGE_SIZE = 500;
const SCAN_MAX_PAGES = 50; // 25,000 rows max scanned per privacy operation

function readUserAlbumRows(sql, uid, cid, limit = EXPORT_ROW_LIMIT) {
  const prefix = `${escapeSqlLike(cid)}:%`;
  const maxMatches = Math.max(1, limit);
  const matches = [];
  let cursor = null;
  let truncated = false;
  for (let pageIdx = 0; pageIdx < SCAN_MAX_PAGES; pageIdx += 1) {
    const rows = cursor === null
      ? toRowArray(sql.exec(
        "SELECT album_key, status, item_count, payload_json, created_at, updated_at FROM telegram_album_buffer WHERE album_key LIKE ? ESCAPE '\\' ORDER BY created_at DESC, album_key DESC LIMIT ?",
        prefix,
        SCAN_PAGE_SIZE,
      ))
      : toRowArray(sql.exec(
        "SELECT album_key, status, item_count, payload_json, created_at, updated_at FROM telegram_album_buffer WHERE album_key LIKE ? ESCAPE '\\' AND (created_at < ? OR (created_at = ? AND album_key < ?)) ORDER BY created_at DESC, album_key DESC LIMIT ?",
        prefix,
        cursor.created_at,
        cursor.created_at,
        cursor.album_key,
        SCAN_PAGE_SIZE,
      ));
    for (const row of rows) {
      if (albumRowBelongsToUser(row, uid, cid)) {
        if (matches.length < maxMatches) matches.push(row);
        else { truncated = true; break; }
      }
    }
    if (truncated || rows.length < SCAN_PAGE_SIZE) break;
    const last = rows[rows.length - 1];
    cursor = { created_at: last.created_at, album_key: last.album_key };
    if (pageIdx === SCAN_MAX_PAGES - 1) truncated = true;
  }
  return { rows: matches, truncated };
}

function readUserInboxRows(sql, uid, cid, limit = EXPORT_ROW_LIMIT) {
  const maxMatches = Math.max(1, limit);
  const matches = [];
  let cursor = null;
  let truncated = false;
  for (let pageIdx = 0; pageIdx < SCAN_MAX_PAGES; pageIdx += 1) {
    const rows = cursor === null
      ? toRowArray(sql.exec(
        'SELECT update_id, status, payload_json, created_at, updated_at FROM telegram_inbox ORDER BY created_at DESC, update_id DESC LIMIT ?',
        SCAN_PAGE_SIZE,
      ))
      : toRowArray(sql.exec(
        'SELECT update_id, status, payload_json, created_at, updated_at FROM telegram_inbox WHERE (created_at < ? OR (created_at = ? AND update_id < ?)) ORDER BY created_at DESC, update_id DESC LIMIT ?',
        cursor.created_at,
        cursor.created_at,
        cursor.update_id,
        SCAN_PAGE_SIZE,
      ));
    for (const row of rows) {
      if (inboxRowBelongsToUser(row, uid, cid)) {
        if (matches.length < maxMatches) matches.push(row);
        else { truncated = true; break; }
      }
    }
    if (truncated || rows.length < SCAN_PAGE_SIZE) break;
    const last = rows[rows.length - 1];
    cursor = { created_at: last.created_at, update_id: last.update_id };
    if (pageIdx === SCAN_MAX_PAGES - 1) truncated = true;
  }
  return { rows: matches, truncated };
}

function countRows(sql, table, userId, chatId) {
  assertAllowedPrivacyTable(table);
  const rows = queryRows(sql, `SELECT COUNT(*) AS n FROM ${table} WHERE user_id=? AND chat_id=?`, userId, chatId);
  if (!rows || !rows.length) return 0;
  return Number(rows[0]?.n ?? 0) || 0;
}

function normalizeId(value) {
  return String(value ?? '').trim().slice(0, 128);
}

export function ensurePrivacySchema(target) {
  const sql = resolveSql(target);
  if (!sql) return false;
  const cols = queryRows(sql, 'PRAGMA table_info(client_profiles)');
  if (!cols || cols.length === 0) return false;
  const hasCol = name => cols.some(c => c?.name === name);
  if (!hasCol('memory_opt_in')) {
    try { sql.exec('ALTER TABLE client_profiles ADD COLUMN memory_opt_in INTEGER NOT NULL DEFAULT 0'); }
    catch (err) { if (!/duplicate column/i.test(String(err?.message ?? ''))) throw err; }
  }
  if (!hasCol('retention_days')) {
    try { sql.exec('ALTER TABLE client_profiles ADD COLUMN retention_days INTEGER NOT NULL DEFAULT 30'); }
    catch (err) { if (!/duplicate column/i.test(String(err?.message ?? ''))) throw err; }
  }
  return true;
}

export function getClientMemoryOptIn(target, userId, chatId) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  const sql = resolveSql(target);
  if (!sql || !uid || !cid) {
    return { opted_in: false, memory_opt_in: 0, retention_days: DEFAULT_PRIVACY_RETENTION_DAYS, exists: false };
  }
  ensurePrivacySchema(sql);
  const rows = queryRows(
    sql,
    'SELECT memory_opt_in, retention_days FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1',
    uid,
    cid,
  );
  const row = rows?.[0] ?? null;
  const optedIn = Boolean(row && (Number(row.memory_opt_in) === 1 || row.memory_opt_in === true));
  const retentionDays = Number.isFinite(Number(row?.retention_days)) && Number(row.retention_days) > 0
    ? Math.trunc(Number(row.retention_days))
    : DEFAULT_PRIVACY_RETENTION_DAYS;
  return {
    opted_in: optedIn,
    memory_opt_in: optedIn ? 1 : 0,
    retention_days: retentionDays,
    exists: Boolean(row),
  };
}

export function setClientMemoryOptIn(target, userId, chatId, enabled, {
  retentionDays = DEFAULT_PRIVACY_RETENTION_DAYS,
  now = Date.now(),
} = {}) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  if (!uid || !cid) throw new Error('user_id and chat_id are required');
  const sql = resolveSql(target);
  const optVal = enabled ? 1 : 0;
  const safeDays = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0
    ? Math.trunc(Number(retentionDays))
    : DEFAULT_PRIVACY_RETENTION_DAYS;
  if (!sql || !ensurePrivacySchema(sql)) {
    return { user_id: uid, chat_id: cid, memory_opt_in: optVal, retention_days: safeDays, persisted: false };
  }
  if (optVal === 1) {
    execSafe(
      sql,
      `INSERT INTO client_profiles(user_id,chat_id,onboarding_stage,digest_enabled,updated_at,memory_opt_in,retention_days)
       VALUES(?,?,'new',0,?,?,?)
       ON CONFLICT(user_id,chat_id) DO UPDATE SET
         memory_opt_in=excluded.memory_opt_in,
         retention_days=excluded.retention_days,
         updated_at=excluded.updated_at`,
      uid,
      cid,
      now,
      optVal,
      safeDays,
    );
  } else {
    const upd = execSafe(
      sql,
      `UPDATE client_profiles
       SET memory_opt_in=0,
           preferred_name=NULL,
           preferred_model=NULL,
           digest_enabled=0,
           retention_days=?,
           updated_at=?
       WHERE user_id=? AND chat_id=?`,
      safeDays,
      now,
      uid,
      cid,
    );
    const updated = Number(upd?.rowsWritten ?? upd?.changes ?? 0) > 0;
    if (!updated) {
      return {
        ok: true,
        user_id: uid,
        chat_id: cid,
        memory_opt_in: false,
        memory_enabled: false,
        retention_days: safeDays,
        updated: false,
        created: false,
        persisted: true,
      };
    }
    const rows = queryRows(
      sql,
      'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1',
      uid,
      cid,
    );
    return {
      ...(rows?.[0] ?? { user_id: uid, chat_id: cid, memory_opt_in: 0, retention_days: safeDays }),
      ok: true,
      updated: true,
      created: false,
      persisted: true,
    };
  }
  const rows = queryRows(
    sql,
    'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1',
    uid,
    cid,
  );
  return { ...(rows?.[0] ?? { user_id: uid, chat_id: cid, memory_opt_in: optVal, retention_days: safeDays }), ok: true, persisted: true };
}

function formatOwnedAlbumPayloadExcerpt(row, uid, cid) {
  const raw = String(row?.payload_json ?? '');
  if (!raw) return '';
  const items = safeJsonParse(raw, null);
  if (Array.isArray(items) && items.length > 0) {
    const owned = items.filter((item) => {
      const msg = item?.message ?? item;
      const fromId = msg?.from?.id != null ? String(msg.from.id) : null;
      const msgChatId = msg?.chat?.id != null ? String(msg.chat.id) : null;
      if (fromId !== null) return fromId === uid && (msgChatId === null || msgChatId === cid);
      if (msgChatId !== null) return msgChatId === cid && uid === cid;
      return false;
    });
    if (owned.length === items.length) return raw.slice(0, 4096);
    return JSON.stringify(owned).slice(0, 4096);
  }
  return raw.slice(0, 4096);
}

function formatOwnedInboxPayloadExcerpt(row, uid, cid) {
  const raw = String(row?.payload_json ?? '');
  if (!raw) return '';
  if (uid === cid) return raw.slice(0, 4096);
  const parsed = safeJsonParse(raw, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return raw.slice(0, 4096);
  let mutated = false;
  const isOtherUserReply = (reply) => reply && typeof reply === 'object'
    && reply.from?.id != null && String(reply.from.id) !== uid;
  if (isOtherUserReply(parsed.message?.reply_to_message)) {
    delete parsed.message.reply_to_message;
    mutated = true;
  }
  if (isOtherUserReply(parsed.callback_query?.message?.reply_to_message)) {
    delete parsed.callback_query.message.reply_to_message;
    mutated = true;
  }
  return (mutated ? JSON.stringify(parsed) : raw).slice(0, 4096);
}

const EXPORT_ROW_LIMIT = 1000;
const EXPORT_REMINDERS_LIMIT = 1000;

function readExportTable(sql, table, query, params, failedTables) {
  try {
    const res = sql.exec(query, ...params);
    return toRowArray(res);
  } catch (err) {
    if (isMissingTableOnly(err)) return [];
    failedTables.push({ table, error: String(err?.message ?? err).slice(0, 200) });
    return null;
  }
}

function readExportCustom(table, readerFn, failedTables) {
  try {
    return readerFn();
  } catch (err) {
    if (isMissingTableOnly(err)) return [];
    failedTables.push({ table, error: String(err?.message ?? err).slice(0, 200) });
    return null;
  }
}

export function exportClientPrivacyData(target, userId, chatId) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  const sql = resolveSql(target);
  if (!sql || !uid || !cid) return {};
  try {
    ensurePrivacySchema(sql);
  } catch (err) {
    if (!isMissingTableOnly(err)) {
      return { ok: false, error: 'export_read_failed', failed_tables: ['client_profiles'], message: String(err?.message ?? err).slice(0, 200), user_id: uid, chat_id: cid };
    }
  }

  const failedTables = [];
  const profileRows = readExportTable(sql, 'client_profiles', 'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1', [uid, cid], failedTables);
  const userRows = readExportTable(sql, 'telegram_users', 'SELECT * FROM telegram_users WHERE user_id=? AND chat_id=? LIMIT 1', [uid, cid], failedTables);
  const memoryRows = readExportTable(sql, 'client_memory_notes', 'SELECT * FROM client_memory_notes WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 101', [uid, cid], failedTables);
  const turnRows = readExportTable(sql, 'conversation_turns', 'SELECT * FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 100', [uid, cid], failedTables);
  const contextRows = readExportTable(sql, 'telegram_chat_context', 'SELECT * FROM telegram_chat_context WHERE user_id=? AND chat_id=? LIMIT 1', [uid, cid], failedTables);
  const rawReminders = readExportTable(
    sql,
    'telegram_reminders',
    "SELECT id, user_id, chat_id, text, due_at, created_at, is_guest, status, fired_at FROM telegram_reminders WHERE user_id=? AND chat_id=? ORDER BY CASE WHEN status IN ('pending','sending') THEN 0 ELSE 1 END ASC, due_at ASC LIMIT ?",
    [uid, cid, EXPORT_REMINDERS_LIMIT + 1],
    failedTables,
  );
  const userEventsRows = readExportTable(sql, 'telegram_user_events', 'SELECT id, user_id, chat_id, media_type, topics_json, created_at FROM telegram_user_events WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT ?', [uid, cid, EXPORT_ROW_LIMIT], failedTables);
  const userInterestsRows = readExportTable(sql, 'telegram_user_interests', 'SELECT user_id, chat_id, topic, category, score, hit_count, last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY last_seen_at DESC LIMIT ?', [uid, cid, EXPORT_ROW_LIMIT], failedTables);
  const clientPlansRows = readExportTable(sql, 'client_plans', 'SELECT id, user_id, chat_id, title, task_prompt, cadence_minutes, next_run_at, status, last_run_at, last_summary, created_at, updated_at FROM client_plans WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT ?', [uid, cid, EXPORT_ROW_LIMIT], failedTables);
  const sentDigestsRows = readExportTable(sql, 'sent_digests', 'SELECT id, user_id, chat_id, topic, summary, sent_at FROM sent_digests WHERE user_id=? AND chat_id=? ORDER BY sent_at DESC LIMIT ?', [uid, cid, EXPORT_ROW_LIMIT], failedTables);
  const userPrefsRows = readExportTable(sql, 'user_preferences', 'SELECT channel, user_id, display_name, language, preferred_channel, preferred_format, proactive_opt_in, quiet_hours_utc, muted_topics_json, updated_at FROM user_preferences WHERE channel=? AND user_id=? LIMIT 1', [PRIVACY_CHANNEL, uid], failedTables);
  const crossChannelInterestsRows = readExportTable(sql, 'cross_channel_interests', 'SELECT channel, user_id, topic, category, score, hit_count, confidence, source, sentiment, last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? ORDER BY score DESC LIMIT ?', [PRIVACY_CHANNEL, uid, EXPORT_ROW_LIMIT], failedTables);
  const proactiveRecsRows = readExportTable(sql, 'proactive_recommendations', 'SELECT id, channel, user_id, topic, category, title, suggestion_text, reason, status, created_at, sent_at FROM proactive_recommendations WHERE channel=? AND user_id=? ORDER BY created_at DESC LIMIT ?', [PRIVACY_CHANNEL, uid, EXPORT_ROW_LIMIT], failedTables);
  const albumBufferRes = readExportCustom('telegram_album_buffer', () => readUserAlbumRows(sql, uid, cid, EXPORT_ROW_LIMIT), failedTables);
  const inboxRes = readExportCustom('telegram_inbox', () => readUserInboxRows(sql, uid, cid, EXPORT_ROW_LIMIT), failedTables);

  const profile = profileRows?.[0] ?? null;
  const telegramUser = userRows?.[0] ?? null;
  const memoryNotesList = memoryRows ?? [];
  const memoryNotesHasMore = memoryNotesList.length > 100;
  const memoryNotes = memoryNotesHasMore ? memoryNotesList.slice(0, 100) : memoryNotesList;
  const albumTruncated = Boolean(albumBufferRes?.truncated);
  const inboxTruncated = Boolean(inboxRes?.truncated);
  const albumBufferRows = Array.isArray(albumBufferRes) ? albumBufferRes : (albumBufferRes?.rows ?? []);
  const inboxRows = Array.isArray(inboxRes) ? inboxRes : (inboxRes?.rows ?? []);
  const conversationTurns = turnRows ?? [];
  const chatContext = contextRows?.[0] ?? null;
  const remindersList = rawReminders ?? [];
  const remindersHasMore = remindersList.length > EXPORT_REMINDERS_LIMIT;
  const reminders = remindersHasMore ? remindersList.slice(0, EXPORT_REMINDERS_LIMIT) : remindersList;
  const userEvents = userEventsRows ?? [];
  const userInterests = userInterestsRows ?? [];
  const clientPlans = clientPlansRows ?? [];
  const sentDigests = sentDigestsRows ?? [];
  const userPreferences = userPrefsRows ?? [];
  const crossChannelInterests = crossChannelInterestsRows ?? [];
  const proactiveRecommendations = proactiveRecsRows ?? [];
  const telegramAlbumBuffer = (albumBufferRows ?? []).map(r => ({
    album_key: r.album_key,
    status: r.status,
    item_count: r.item_count,
    payload_excerpt: formatOwnedAlbumPayloadExcerpt(r, uid, cid),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
  const telegramInbox = (inboxRows ?? []).map(r => ({
    update_id: r.update_id,
    status: r.status,
    payload_excerpt: formatOwnedInboxPayloadExcerpt(r, uid, cid),
    created_at: r.created_at,
    updated_at: r.updated_at,
  }));
  const memCtxEntry = uid === cid ? telegramChatContextStore?._chats?.get?.(cid) : null;
  const memChatContext = memCtxEntry && (memCtxEntry.text?.length || memCtxEntry.media?.length || memCtxEntry.task?.length)
    ? {
      text: [...(memCtxEntry.text ?? [])],
      media: [...(memCtxEntry.media ?? [])],
      task: [...(memCtxEntry.task ?? [])],
    }
    : null;

  let remindersTotal = reminders.length;
  if (remindersHasMore) {
    const cntRows = readExportTable(sql, 'telegram_reminders', 'SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id=? AND chat_id=?', [uid, cid], failedTables);
    if (cntRows?.[0]?.n != null) remindersTotal = Number(cntRows[0].n) || reminders.length;
  }

  const hasAny = Boolean(
    profile || telegramUser || memoryNotes.length || conversationTurns.length || chatContext || memChatContext
    || reminders.length || userEvents.length || userInterests.length || clientPlans.length || sentDigests.length
    || userPreferences.length || crossChannelInterests.length || proactiveRecommendations.length
    || telegramAlbumBuffer.length || telegramInbox.length,
  );

  if (failedTables.length > 0) {
    const errOut = {
      ok: false,
      error: 'export_read_failed',
      partial: hasAny,
      failed_tables: [...new Set(failedTables.map(f => f.table))],
      details: failedTables,
      user_id: uid,
      chat_id: cid,
    };
    if (profile) errOut.profile = profile;
    if (telegramUser) errOut.telegram_user = telegramUser;
    if (memoryNotes.length) errOut.memory_notes = memoryNotes;
    if (conversationTurns.length) errOut.conversation_turns = conversationTurns;
    if (chatContext) errOut.chat_context = chatContext;
    if (memChatContext) errOut.telegram_chat_context_memory = memChatContext;
    if (reminders.length) errOut.reminders = reminders;
    if (userEvents.length) errOut.telegram_user_events = userEvents;
    if (userInterests.length) errOut.telegram_user_interests = userInterests;
    if (clientPlans.length) errOut.client_plans = clientPlans;
    if (sentDigests.length) errOut.sent_digests = sentDigests;
    if (userPreferences.length) errOut.user_preferences = userPreferences;
    if (crossChannelInterests.length) errOut.cross_channel_interests = crossChannelInterests;
    if (proactiveRecommendations.length) errOut.proactive_recommendations = proactiveRecommendations;
    if (telegramAlbumBuffer.length) errOut.telegram_album_buffer = telegramAlbumBuffer;
    if (telegramInbox.length) errOut.telegram_inbox = telegramInbox;
    return errOut;
  }

  if (!hasAny) {
    return {};
  }

  const memoryEnabled = Boolean(profile && (Number(profile.memory_opt_in) === 1 || profile.memory_opt_in === true));
  const retentionDays = Number.isFinite(Number(profile?.retention_days)) && Number(profile.retention_days) > 0
    ? Math.trunc(Number(profile.retention_days))
    : DEFAULT_PRIVACY_RETENTION_DAYS;

  const out = {
    user_id: uid,
    chat_id: cid,
    memory_opt_in: memoryEnabled,
    mode: memoryEnabled ? 'memory' : 'guest',
    retention_days: retentionDays,
  };
  if (profile) out.profile = profile;
  if (telegramUser) out.telegram_user = telegramUser;
  if (memoryNotes.length) out.memory_notes = memoryNotes;
  if (conversationTurns.length) out.conversation_turns = conversationTurns;
  if (chatContext) out.chat_context = chatContext;
  if (memChatContext) out.telegram_chat_context_memory = memChatContext;
  if (reminders.length) out.reminders = reminders;
  if (remindersHasMore || memoryNotesHasMore || albumTruncated || inboxTruncated) {
    out.has_more = true;
    out.truncated = true;
  }
  if (remindersHasMore) {
    out.reminders_has_more = true;
    out.reminders_total = remindersTotal;
  }
  if (memoryNotesHasMore) out.memory_notes_has_more = true;
  if (albumTruncated) out.telegram_album_buffer_truncated = true;
  if (inboxTruncated) out.telegram_inbox_truncated = true;
  if (userEvents.length) out.telegram_user_events = userEvents;
  if (userInterests.length) out.telegram_user_interests = userInterests;
  if (clientPlans.length) out.client_plans = clientPlans;
  if (sentDigests.length) out.sent_digests = sentDigests;
  if (userPreferences.length) out.user_preferences = userPreferences;
  if (crossChannelInterests.length) out.cross_channel_interests = crossChannelInterests;
  if (proactiveRecommendations.length) out.proactive_recommendations = proactiveRecommendations;
  if (telegramAlbumBuffer.length) out.telegram_album_buffer = telegramAlbumBuffer;
  if (telegramInbox.length) out.telegram_inbox = telegramInbox;
  return out;
}

export function pruneExpiredReminders(target, {
  now = Date.now(),
  retentionDays = DEFAULT_PRIVACY_RETENTION_DAYS,
  retentionMs = null,
  limit = 500,
} = {}) {
  const sql = resolveSql(target);
  if (!sql) return 0;
  const cols = queryRows(sql, 'PRAGMA table_info(telegram_reminders)');
  if (!cols || cols.length === 0) return 0;
  const colNames = new Set(cols.map(c => c?.name).filter(Boolean));
  const hasRetentionMs = retentionMs !== null && retentionMs !== undefined && retentionMs !== '';
  const parsedRetentionMs = hasRetentionMs ? Number(retentionMs) : Number.NaN;
  const parsedRetentionDays = Number(retentionDays);
  const effectiveDays = Number.isFinite(parsedRetentionDays) && parsedRetentionDays > 0
    ? parsedRetentionDays
    : DEFAULT_PRIVACY_RETENTION_DAYS;
  const safeMs = Number.isFinite(parsedRetentionMs) && parsedRetentionMs >= 0
    ? parsedRetentionMs
    : effectiveDays * 86_400_000;
  const cutoff = Math.trunc(now - safeMs);
  const safeLimit = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 500)));
  const tsExpr = colNames.has('updated_at')
    ? 'COALESCE(fired_at, updated_at, due_at, created_at)'
    : 'COALESCE(fired_at, due_at, created_at)';
  if (!ALLOWED_REMINDER_TS_EXPRS.has(tsExpr)) {
    throw new Error(`Disallowed reminder timestamp expression: ${String(tsExpr)}`);
  }
  const res = execSafe(
    sql,
    `DELETE FROM telegram_reminders WHERE rowid IN (SELECT rowid FROM telegram_reminders WHERE status IN ('fired','cancelled','failed') AND ${tsExpr} < ? LIMIT ?)`,
    cutoff,
    safeLimit,
  );
  return Number(res?.rowsWritten ?? res?.changes ?? 0) || 0;
}

export function deleteClientPrivacyData(target, userId, chatId) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  const sql = resolveSql(target);
  if (!sql || !uid || !cid) return { ok: false, deleted: false, partial: false, remaining: 0, counts: {} };
  try {
    ensurePrivacySchema(sql);
  } catch (err) {
    if (!isMissingTableOnly(err)) {
      return {
        ok: false,
        deleted: false,
        partial: false,
        remaining: 0,
        counts: {},
        failed_tables: ['client_profiles'],
        error: String(err?.message ?? err).slice(0, 200),
      };
    }
  }

  const counts = {};
  const failedTables = [];
  const remainingByTable = {};
  let lastError = null;
  let totalDeleted = 0;
  let remaining = 0;

  const deleteByPredicate = (table, whereSql, params) => {
    assertAllowedPrivacyTable(table);
    const countRowsFn = () => {
      const rows = toRowArray(sql.exec(`SELECT COUNT(*) AS n FROM ${table} WHERE ${whereSql}`, ...params));
      return Number(rows[0]?.n ?? 0) || 0;
    };
    let before = 0;
    try {
      before = countRowsFn();
      if (before > 0) {
        sql.exec(`DELETE FROM ${table} WHERE ${whereSql}`, ...params);
      }
      counts[table] = before;
    } catch (err) {
      if (isMissingTableOnly(err)) {
        counts[table] = 0;
        return;
      }
      counts[table] = 0;
      failedTables.push(table);
      lastError = String(err?.message ?? err).slice(0, 200);
    }
    try {
      const after = countRowsFn();
      if (after > 0) {
        remainingByTable[table] = after;
        remaining += after;
        counts[table] = Math.max(0, before - after);
      }
      totalDeleted += counts[table];
    } catch (err) {
      if (!isMissingTableOnly(err)) {
        if (!failedTables.includes(table)) failedTables.push(table);
        lastError = lastError ?? String(err?.message ?? err).slice(0, 200);
      }
    }
  };

  for (const table of STANDARD_USER_CHAT_TABLES) {
    deleteByPredicate(table, 'user_id=? AND chat_id=?', [uid, cid]);
  }
  for (const table of CHANNEL_USER_SCOPED_TABLES) {
    deleteByPredicate(table, 'channel=? AND user_id=?', [PRIVACY_CHANNEL, uid]);
  }

  // Delete matching telegram_album_buffer rows (scoped by album_key chat prefix + payload user_id)
  {
    const table = 'telegram_album_buffer';
    assertAllowedPrivacyTable(table);
    let before = 0;
    const findAlbumMatches = () => {
      const prefix = `${escapeSqlLike(cid)}:%`;
      const rows = toRowArray(sql.exec(
        "SELECT album_key, payload_json FROM telegram_album_buffer WHERE album_key LIKE ? ESCAPE '\\'",
        prefix,
      ));
      return rows.filter(r => albumRowBelongsToUser(r, uid, cid));
    };
    try {
      const matches = findAlbumMatches();
      before = matches.length;
      for (const row of matches) {
        sql.exec('DELETE FROM telegram_album_buffer WHERE album_key=?', row.album_key);
      }
      counts[table] = before;
      const after = findAlbumMatches().length;
      if (after > 0) {
        remainingByTable[table] = after;
        remaining += after;
        counts[table] = Math.max(0, before - after);
      }
      totalDeleted += counts[table];
    } catch (err) {
      if (isMissingTableOnly(err)) {
        counts[table] = 0;
      } else {
        counts[table] = 0;
        failedTables.push(table);
        lastError = lastError ?? String(err?.message ?? err).slice(0, 200);
      }
    }
  }

  // Delete matching telegram_inbox rows in bounded keyset chunks and record privacy_erased marker
  let inboxTruncated = false;
  {
    const table = 'telegram_inbox';
    assertAllowedPrivacyTable(table);
    const scanInboxChunked = (deleteMatches) => {
      let matched = 0;
      let lastId = null;
      let capped = false;
      for (let pageIdx = 0; pageIdx < SCAN_MAX_PAGES; pageIdx += 1) {
        const rows = lastId === null
          ? toRowArray(sql.exec('SELECT update_id, payload_json FROM telegram_inbox ORDER BY update_id ASC LIMIT ?', SCAN_PAGE_SIZE))
          : toRowArray(sql.exec('SELECT update_id, payload_json FROM telegram_inbox WHERE update_id > ? ORDER BY update_id ASC LIMIT ?', lastId, SCAN_PAGE_SIZE));
        for (const row of rows) {
          if (inboxRowBelongsToUser(row, uid, cid)) {
            matched += 1;
            if (deleteMatches) sql.exec('DELETE FROM telegram_inbox WHERE update_id=?', row.update_id);
          }
        }
        if (rows.length < SCAN_PAGE_SIZE) break;
        lastId = rows[rows.length - 1].update_id;
        if (pageIdx === SCAN_MAX_PAGES - 1) capped = true;
      }
      return { matched, capped };
    };
    try {
      const pass = scanInboxChunked(true);
      const before = pass.matched;
      inboxTruncated = pass.capped;
      counts[table] = before;
      if (before > 0) {
        const verify = scanInboxChunked(false);
        const after = verify.matched;
        inboxTruncated = inboxTruncated || verify.capped;
        if (after > 0) {
          remainingByTable[table] = after;
          remaining += after;
          counts[table] = Math.max(0, before - after);
        }
      }
      totalDeleted += counts[table];
      try {
        sql.exec(
          'INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
          `privacy_erased:${uid}:${cid}`,
          String(Math.floor(Date.now())),
        );
      } catch { /* non-fatal: optional bridge_meta table absent */ }
    } catch (err) {
      if (isMissingTableOnly(err)) {
        counts[table] = 0;
      } else {
        counts[table] = 0;
        failedTables.push(table);
        lastError = lastError ?? String(err?.message ?? err).slice(0, 200);
      }
    }
  }

  // Evict in-memory telegramChatContextStore entry only for DM chats (uid === cid)
  let memoryEvicted = 0;
  try {
    const map = telegramChatContextStore?._chats;
    if (map instanceof Map && uid === cid) {
      if (map.delete(cid)) memoryEvicted += 1;
    }
  } catch { /* non-fatal */ }
  counts.telegram_chat_context_store = memoryEvicted;
  totalDeleted += memoryEvicted;

  const ok = failedTables.length === 0 && remaining === 0;
  return {
    ok,
    deleted: ok && totalDeleted > 0,
    partial: !ok && totalDeleted > 0,
    total_deleted: totalDeleted,
    remaining,
    counts,
    ...(inboxTruncated ? { truncated: true, telegram_inbox_truncated: true } : {}),
    ...(failedTables.length ? { failed_tables: failedTables } : {}),
    ...(Object.keys(remainingByTable).length ? { remaining_by_table: remainingByTable } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}
