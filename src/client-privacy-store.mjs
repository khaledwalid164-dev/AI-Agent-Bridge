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

const PRIVACY_DELETE_TABLES = Object.freeze([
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

const EXPORT_ROW_LIMIT = 1000;
const EXPORT_REMINDERS_LIMIT = 1000;

function readExportTable(sql, table, query, params, failedTables) {
  try {
    const res = sql.exec(query, ...params);
    if (res && typeof res.toArray === 'function') return res.toArray();
    if (Array.isArray(res)) return res;
    return [];
  } catch (err) {
    if (isMissingTableError(err)) return [];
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
    return { ok: false, error: 'export_read_failed', failed_tables: ['client_profiles'], message: String(err?.message ?? err).slice(0, 200), user_id: uid, chat_id: cid };
  }

  const failedTables = [];
  const profileRows = readExportTable(sql, 'client_profiles', 'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=? LIMIT 1', [uid, cid], failedTables);
  const userRows = readExportTable(sql, 'telegram_users', 'SELECT * FROM telegram_users WHERE user_id=? AND chat_id=? LIMIT 1', [uid, cid], failedTables);
  const memoryRows = readExportTable(sql, 'client_memory_notes', 'SELECT * FROM client_memory_notes WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 100', [uid, cid], failedTables);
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

  const profile = profileRows?.[0] ?? null;
  const telegramUser = userRows?.[0] ?? null;
  const memoryNotes = memoryRows ?? [];
  const conversationTurns = turnRows ?? [];
  const chatContext = contextRows?.[0] ?? null;
  const remindersList = rawReminders ?? [];
  const remindersHasMore = remindersList.length > EXPORT_REMINDERS_LIMIT;
  const reminders = remindersHasMore ? remindersList.slice(0, EXPORT_REMINDERS_LIMIT) : remindersList;
  const userEvents = userEventsRows ?? [];
  const userInterests = userInterestsRows ?? [];
  const clientPlans = clientPlansRows ?? [];
  const sentDigests = sentDigestsRows ?? [];

  let remindersTotal = reminders.length;
  if (remindersHasMore) {
    const cntRows = readExportTable(sql, 'telegram_reminders', 'SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id=? AND chat_id=?', [uid, cid], failedTables);
    if (cntRows?.[0]?.n != null) remindersTotal = Number(cntRows[0].n) || reminders.length;
  }

  const hasAny = Boolean(
    profile || telegramUser || memoryNotes.length || conversationTurns.length || chatContext
    || reminders.length || userEvents.length || userInterests.length || clientPlans.length || sentDigests.length,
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
    if (reminders.length) errOut.reminders = reminders;
    if (userEvents.length) errOut.telegram_user_events = userEvents;
    if (userInterests.length) errOut.telegram_user_interests = userInterests;
    if (clientPlans.length) errOut.client_plans = clientPlans;
    if (sentDigests.length) errOut.sent_digests = sentDigests;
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
  if (reminders.length) out.reminders = reminders;
  if (remindersHasMore) {
    out.has_more = true;
    out.truncated = true;
    out.reminders_has_more = true;
    out.reminders_total = remindersTotal;
  }
  if (userEvents.length) out.telegram_user_events = userEvents;
  if (userInterests.length) out.telegram_user_interests = userInterests;
  if (clientPlans.length) out.client_plans = clientPlans;
  if (sentDigests.length) out.sent_digests = sentDigests;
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
  ensurePrivacySchema(sql);

  const counts = {};
  const failedTables = [];
  const remainingByTable = {};
  let lastError = null;
  let totalDeleted = 0;
  let remaining = 0;
  const isMissingTableOnly = err => /no such table/i.test(String(err?.message ?? err ?? ''));
  const countTableRows = table => {
    assertAllowedPrivacyTable(table);
    const res = sql.exec(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id=? AND chat_id=?`, uid, cid);
    const rows = res && typeof res.toArray === 'function' ? res.toArray() : (Array.isArray(res) ? res : []);
    return Number(rows[0]?.n ?? 0) || 0;
  };
  for (const table of PRIVACY_DELETE_TABLES) {
    let before = 0;
    try {
      before = countTableRows(table);
      if (before > 0) {
        assertAllowedPrivacyTable(table);
        sql.exec(`DELETE FROM ${table} WHERE user_id=? AND chat_id=?`, uid, cid);
      }
      counts[table] = before;
    } catch (err) {
      if (isMissingTableOnly(err)) {
        counts[table] = 0;
        continue;
      }
      counts[table] = 0;
      failedTables.push(table);
      lastError = String(err?.message ?? err).slice(0, 200);
    }
    try {
      const after = countTableRows(table);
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
  }
  const ok = failedTables.length === 0 && remaining === 0;
  return {
    ok,
    deleted: ok && totalDeleted > 0,
    partial: !ok && totalDeleted > 0,
    total_deleted: totalDeleted,
    remaining,
    counts,
    ...(failedTables.length ? { failed_tables: failedTables } : {}),
    ...(Object.keys(remainingByTable).length ? { remaining_by_table: remainingByTable } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}
