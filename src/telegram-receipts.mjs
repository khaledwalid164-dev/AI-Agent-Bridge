// Privacy-safe Telegram update effect receipts (Wave 13).
// Zero dependencies on worker.mjs / ingress.mjs so it can run in the DO,
// in Node tests, and inside the durable inbox mixin without import cycles.
//
// The receipt table stores NO user message text, phone numbers, or chat
// content: only the numeric update_id, a compact action/outcome code, an
// optional target id (reminder id) and the reply delivery state. This keeps
// late replayed update_ids deduplicated even after a queue row is deleted,
// while remaining safe after /mydata delete.

export const TELEGRAM_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const TELEGRAM_RECEIPT_MAX_ROWS = 5_000;
export const TELEGRAM_RECEIPT_REPLY_STATES = Object.freeze([
  'pending',
  'sending',
  'delivered',
  'ambiguous',
  'failed',
]);

const REPLY_STATE_SET = new Set(TELEGRAM_RECEIPT_REPLY_STATES);
const ensuredSqlObjects = new WeakSet();
const insertPruneCounters = new WeakMap();
let fallbackInsertCounter = 0;

function shouldPruneReceipts(sql) {
  if (sql && (typeof sql === 'object' || typeof sql === 'function')) {
    const next = (insertPruneCounters.get(sql) ?? 0) + 1;
    insertPruneCounters.set(sql, next);
    return next % 64 === 0;
  }
  fallbackInsertCounter = (fallbackInsertCounter + 1) % 64;
  return fallbackInsertCounter === 0;
}

export const TELEGRAM_RECEIPTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS telegram_update_receipts (
  update_id INTEGER PRIMARY KEY,
  scope TEXT NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  result_code TEXT,
  target_id TEXT,
  reply_state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telegram_update_receipts_updated
  ON telegram_update_receipts (updated_at);
CREATE INDEX IF NOT EXISTS idx_tg_receipts_updated
  ON telegram_update_receipts (updated_at DESC, update_id DESC);
`;

export function sqlExec(sql, query, params = []) {
  if (!sql) throw new Error('TELEGRAM_RECEIPTS_SQL_REQUIRED');
  if (typeof sql.prepare === 'function') {
    const stmt = sql.prepare(query);
    if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) return stmt.all(...params);
    return stmt.run(...params);
  }
  if (typeof sql.exec === 'function') {
    const cursor = sql.exec(query, ...params);
    if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) {
      return typeof cursor?.toArray === 'function' ? cursor.toArray() : [];
    }
    return cursor;
  }
  throw new Error('TELEGRAM_RECEIPTS_SQL_UNSUPPORTED_DRIVER');
}

function changedRowCount(res) {
  return Number(res?.changes ?? res?.rowsWritten ?? 0) || 0;
}

function isMissingTableError(err) {
  return /no such table/i.test(String(err?.message ?? err));
}

function normalizeUpdateId(updateId) {
  if (updateId === null || updateId === undefined || updateId === '') return null;
  const n = Number(updateId);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function compactText(value, maxLength) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s ? s.slice(0, maxLength) : null;
}

export function ensureTelegramReceiptsSchema(sql) {
  if (!sql) throw new Error('TELEGRAM_RECEIPTS_SQL_REQUIRED');
  if (typeof sql === 'object' || typeof sql === 'function') {
    if (ensuredSqlObjects.has(sql)) return;
  }
  for (const statement of TELEGRAM_RECEIPTS_SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean)) {
    sqlExec(sql, `${statement};`);
  }
  if (typeof sql === 'object' || typeof sql === 'function') ensuredSqlObjects.add(sql);
}

export function getTelegramUpdateReceipt(sql, updateId) {
  const id = normalizeUpdateId(updateId);
  if (!sql || id === null) return null;
  try {
    const rows = sqlExec(
      sql,
      `SELECT update_id, scope, action, outcome, result_code, target_id, reply_state, created_at, updated_at
       FROM telegram_update_receipts
       WHERE update_id = ?
       LIMIT 1`,
      [id],
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
}

export function isCompletedTelegramUpdate(sql, updateId) {
  return Boolean(getTelegramUpdateReceipt(sql, updateId));
}

export function pruneTelegramReceipts(sql, nowMs = Date.now(), maxRows = TELEGRAM_RECEIPT_MAX_ROWS) {
  const cutoff = nowMs - TELEGRAM_RECEIPT_RETENTION_MS;
  sqlExec(sql, `DELETE FROM telegram_update_receipts WHERE updated_at < ?`, [cutoff]);
  const cap = Math.max(1, Math.trunc(Number(maxRows) || TELEGRAM_RECEIPT_MAX_ROWS));
  const cutoffRows = sqlExec(
    sql,
    `SELECT updated_at, update_id
     FROM telegram_update_receipts
     ORDER BY updated_at DESC, update_id DESC
     LIMIT 1 OFFSET ?`,
    [cap],
  );
  const cutoffRow = Array.isArray(cutoffRows) && cutoffRows.length ? cutoffRows[0] : null;
  if (cutoffRow) {
    // Keep the newest `cap` rows (indices 0..cap-1); OFFSET `cap` is the first row to prune.
    sqlExec(
      sql,
      `DELETE FROM telegram_update_receipts
       WHERE rowid IN (
         SELECT rowid FROM telegram_update_receipts
         WHERE updated_at < ? OR (updated_at = ? AND update_id <= ?)
         LIMIT 200
       )`,
      [cutoffRow.updated_at, cutoffRow.updated_at, cutoffRow.update_id],
    );
  }
}

export function recordTelegramEffectReceipt(sql, {
  updateId,
  scope = 'default',
  action,
  outcome,
  resultCode = null,
  targetId = null,
  replyState = 'pending',
  now = Date.now(),
} = {}) {
  const id = normalizeUpdateId(updateId);
  if (id === null) throw new Error('TELEGRAM_RECEIPT_UPDATE_ID_REQUIRED');
  const safeAction = compactText(action, 64);
  const safeOutcome = compactText(outcome, 64);
  if (!safeAction) throw new Error('TELEGRAM_RECEIPT_ACTION_REQUIRED');
  if (!safeOutcome) throw new Error('TELEGRAM_RECEIPT_OUTCOME_REQUIRED');
  const safeScope = compactText(scope, 64) || 'default';
  const safeResultCode = compactText(resultCode, 120);
  const safeTargetId = compactText(targetId, 128);
  const safeReplyState = REPLY_STATE_SET.has(replyState) ? replyState : 'pending';
  const nowMs = Math.floor(Number.isFinite(Number(now)) ? Number(now) : Date.now());

  ensureTelegramReceiptsSchema(sql);
  const res = sqlExec(
    sql,
    `INSERT INTO telegram_update_receipts
       (update_id, scope, action, outcome, result_code, target_id, reply_state, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(update_id) DO NOTHING`,
    [id, safeScope, safeAction, safeOutcome, safeResultCode, safeTargetId, safeReplyState, nowMs, nowMs],
  );
  const recorded = changedRowCount(res) > 0;
  if (recorded && shouldPruneReceipts(sql)) {
    pruneTelegramReceipts(sql, nowMs);
  }
  return { recorded, receipt: getTelegramUpdateReceipt(sql, id) };
}

export function markTelegramReceiptReply(sql, {
  updateId,
  replyState,
  now = Date.now(),
} = {}) {
  const id = normalizeUpdateId(updateId);
  if (id === null) return false;
  if (!REPLY_STATE_SET.has(replyState)) {
    throw new Error('TELEGRAM_RECEIPT_INVALID_REPLY_STATE');
  }
  const nowMs = Math.floor(Number.isFinite(Number(now)) ? Number(now) : Date.now());
  if (!sql) return false;
  try {
    const res = sqlExec(
      sql,
      `UPDATE telegram_update_receipts
       SET reply_state = ?, updated_at = ?
       WHERE update_id = ?`,
      [replyState, nowMs, id],
    );
    return changedRowCount(res) > 0;
  } catch (err) {
    if (isMissingTableError(err)) return false;
    throw err;
  }
}

function replyStateOf(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  return receipt.reply_state ?? receipt.replyState ?? null;
}

function parseSendReplyOutcome(raw) {
  if (raw === true) return { ok: true, permanent: false, retryAfterSec: 0, status: null, error: null };
  if (raw === false || raw === null || raw === undefined) {
    return { ok: false, permanent: false, retryAfterSec: 0, status: null, error: 'telegram_reply_rejected' };
  }
  if (typeof raw === 'object') {
    if (raw.ok === true || raw.delivered === true) {
      return { ok: true, permanent: false, retryAfterSec: 0, status: null, error: null };
    }
    const status = Number(raw.status ?? raw.status_code ?? raw.statusCode);
    const rawRetry = Number(raw.retryAfterSec ?? raw.retry_after_sec ?? raw.retry_after ?? 0);
    const retryAfterSec = Number.isFinite(rawRetry) && rawRetry > 0 ? rawRetry : 0;
    const statusPermanent = Number.isFinite(status) && status >= 400 && status < 500 && status !== 429;
    const permanent = raw.permanent === true || statusPermanent;
    return {
      ok: false,
      permanent,
      retryAfterSec,
      status: Number.isFinite(status) ? status : null,
      error: raw.error ?? raw.description ?? 'telegram_reply_rejected',
    };
  }
  return { ok: false, permanent: false, retryAfterSec: 0, status: null, error: 'telegram_reply_rejected' };
}

export async function deliverDirectCommandReply({
  env = {},
  doState = null,
  update = null,
  eventId = null,
  command = 'command',
  chatId = null,
  threadId = null,
  text = '',
  replyMarkup = null,
  sendReply,
} = {}) {
  const updateId = normalizeUpdateId(update?.update_id);
  const canReadReceipt = updateId !== null && typeof doState?.getTelegramUpdateReceipt === 'function';
  const canRecordReceipt = updateId !== null && typeof doState?.recordTelegramEffectReceipt === 'function';
  const canMarkReceipt = updateId !== null && typeof doState?.markTelegramReceiptReply === 'function';
  const nowMs = Date.now();

  let existing = null;
  if (canReadReceipt) {
    existing = await Promise.resolve(doState.getTelegramUpdateReceipt(updateId));
  }
  if (existing) {
    const state = replyStateOf(existing);
    if (state === 'delivered') {
      return { ok: true, delivered: true, skippedDuplicate: true };
    }
    if (state === 'ambiguous') {
      return { ok: false, delivered: false, ambiguous: true };
    }
    if (state === 'sending') {
      if (canMarkReceipt) {
        await Promise.resolve(doState.markTelegramReceiptReply({ updateId, replyState: 'ambiguous', now: nowMs }));
      }
      return { ok: false, delivered: false, ambiguous: true };
    }
  }

  if (typeof sendReply !== 'function') {
    const outcome = parseSendReplyOutcome({ ok: false, permanent: true, error: 'sendReply_unavailable' });
    if (canMarkReceipt) {
      await Promise.resolve(doState.markTelegramReceiptReply({ updateId, replyState: 'failed', now: nowMs }));
    }
    return { ok: false, delivered: false, permanent: outcome.permanent, error: outcome.error };
  }

  const markState = async (state) => {
    if (canMarkReceipt) {
      await Promise.resolve(doState.markTelegramReceiptReply({ updateId, replyState: state, now: nowMs }));
      return;
    }
    if (canRecordReceipt && !existing) {
      await Promise.resolve(doState.recordTelegramEffectReceipt({
        updateId,
        scope: 'direct_command',
        action: String(command || 'command').slice(0, 64),
        outcome: 'dispatched',
        resultCode: eventId != null ? String(eventId).slice(0, 120) : null,
        targetId: chatId != null ? String(chatId).slice(0, 128) : null,
        replyState: state,
        now: nowMs,
      }));
    }
  };

  if (!existing && canRecordReceipt) {
    const recorded = await Promise.resolve(doState.recordTelegramEffectReceipt({
      updateId,
      scope: 'direct_command',
      action: String(command || 'command').slice(0, 64),
      outcome: 'dispatched',
      resultCode: eventId != null ? String(eventId).slice(0, 120) : null,
      targetId: chatId != null ? String(chatId).slice(0, 128) : null,
      replyState: 'sending',
      now: nowMs,
    }));
    if (recorded?.recorded === false) {
      return { ok: false, delivered: false, duplicate: true };
    }
    if (recorded?.receipt) existing = recorded.receipt;
  } else if (existing && canMarkReceipt) {
    await Promise.resolve(doState.markTelegramReceiptReply({ updateId, replyState: 'sending', now: nowMs }));
  }

  let rawResult;
  let thrownError = null;
  try {
    rawResult = await sendReply(env, chatId, text, threadId, null, replyMarkup);
  } catch (err) {
    thrownError = err;
    rawResult = { ok: false, error: err?.message ?? String(err) };
  }
  const outcome = parseSendReplyOutcome(rawResult);

  if (outcome.ok) {
    await markState('delivered');
    return { ok: true, delivered: true, skippedDuplicate: false };
  }

  await markState('failed');
  if (outcome.permanent) {
    return {
      ok: false,
      delivered: false,
      permanent: true,
      ...(outcome.status != null ? { status: outcome.status } : {}),
      error: outcome.error ?? 'telegram_reply_permanent_failure',
    };
  }

  const transientError = thrownError instanceof Error
    ? thrownError
    : Object.assign(
      new Error(`telegram_reply_transient_failure${outcome.status != null ? `:${outcome.status}` : ''}${eventId != null ? `:${String(eventId).slice(0, 80)}` : ''}`),
      {
        status: outcome.status,
        retryAfterSec: outcome.retryAfterSec,
        transient: true,
      },
    );
  const shouldThrow = Boolean(env?.TELEGRAM_BOT_TOKEN);
  if (shouldThrow) throw transientError;
  return {
    ok: false,
    delivered: false,
    transient: true,
    ...(outcome.status != null ? { status: outcome.status } : {}),
    ...(outcome.retryAfterSec > 0 ? { retryAfterSec: outcome.retryAfterSec } : {}),
    error: outcome.error ?? transientError.message,
  };
}
