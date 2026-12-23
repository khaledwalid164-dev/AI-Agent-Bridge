// Pure SQLite privacy helpers for Telegram opt-in memory, export, and deletion (B25).
// Tolerates missing tables and works with both real Durable Object storage and test mocks.

export const DEFAULT_PRIVACY_RETENTION_DAYS = 30;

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

function countRows(sql, table, userId, chatId) {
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
    execSafe(
      sql,
      `INSERT INTO client_profiles(user_id,chat_id,preferred_name,preferred_model,onboarding_stage,digest_enabled,updated_at,memory_opt_in,retention_days)
       VALUES(?,?,NULL,NULL,'new',0,?,?,?)
       ON CONFLICT(user_id,chat_id) DO UPDATE SET
         memory_opt_in=0,
         preferred_name=NULL,
         preferred_model=NULL,
         digest_enabled=0,
         retention_days=excluded.retention_days,
         updated_at=excluded.updated_at`,
      uid,
      cid,
      now,
      optVal,
      safeDays,
    );
  }
  const rows = queryRows(
    sql,
    'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1',
    uid,
    cid,
  );
  return rows?.[0] ?? { user_id: uid, chat_id: cid, memory_opt_in: optVal, retention_days: safeDays };
}

export function exportClientPrivacyData(target, userId, chatId) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  const sql = resolveSql(target);
  if (!sql || !uid || !cid) return {};
  ensurePrivacySchema(sql);

  const profileRows = queryRows(sql, 'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1', uid, cid);
  const userRows = queryRows(sql, 'SELECT * FROM telegram_users WHERE user_id=? AND chat_id=? LIMIT 1', uid, cid);
  const memoryRows = queryRows(sql, 'SELECT * FROM client_memory_notes WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 100', uid, cid);
  const turnRows = queryRows(sql, 'SELECT * FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 100', uid, cid);
  const contextRows = queryRows(sql, 'SELECT * FROM telegram_chat_context WHERE user_id=? AND chat_id=? LIMIT 1', uid, cid);

  const profile = profileRows?.[0] ?? null;
  const telegramUser = userRows?.[0] ?? null;
  const memoryNotes = memoryRows ?? [];
  const conversationTurns = turnRows ?? [];
  const chatContext = contextRows?.[0] ?? null;

  if (!profile && !telegramUser && memoryNotes.length === 0 && conversationTurns.length === 0 && !chatContext) {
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
  return out;
}

const PRIVACY_DELETE_TABLES = [
  'telegram_user_events',
  'telegram_user_interests',
  'client_memory_notes',
  'client_plans',
  'sent_digests',
  'conversation_turns',
  'telegram_chat_context',
  'telegram_users',
  'client_profiles',
];

export function deleteClientPrivacyData(target, userId, chatId) {
  const uid = normalizeId(userId);
  const cid = normalizeId(chatId);
  const sql = resolveSql(target);
  if (!sql || !uid || !cid) return { deleted: false, counts: {} };
  ensurePrivacySchema(sql);

  const counts = {};
  let total = 0;
  for (const table of PRIVACY_DELETE_TABLES) {
    const before = countRows(sql, table, uid, cid);
    if (before > 0) {
      execSafe(sql, `DELETE FROM ${table} WHERE user_id=? AND chat_id=?`, uid, cid);
    }
    counts[table] = before;
    total += before;
  }
  return { deleted: total > 0, counts };
}
