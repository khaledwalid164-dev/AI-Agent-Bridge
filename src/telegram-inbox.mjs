// Durable Telegram webhook inbox (Track C, gate-off).
//
// The webhook historically awaited the full media/dispatch path
// before acking Telegram: safe (dedup claim + retry), but ack
// latency equalled the whole pipeline. Acking early without durable
// intake would lose updates on isolate eviction, so ack-fast is
// only allowed behind exact-'1' TELEGRAM_DURABLE_INBOX: the
// allowlist-sanitized update is stored in BridgeState SQLite
// (migration 0015) BEFORE the 200, then drained via waitUntil and
// the DO alarm with a claim lease, bounded backoff and a retained
// dead-letter (never silent loss). Gate absent = previous
// synchronous path byte-for-byte. Drain runs regardless of gate
// state so rows stored before a gate flip off still process.
//
// Stored updates are allowlist-sanitized (album sanitizer + the
// structured-attachment fields ingress actually reads): contact
// phone numbers / vCards and payment charge ids are NEVER stored.
// Updates carrying a shared phone number stay on the synchronous
// path in ingress so onboarding keeps working without persisting
// the number.
import { sanitizeTelegramAlbumMessage } from './telegram-album-buffer.mjs';
import {
  getTelegramUpdateReceipt,
  markTelegramReceiptReply,
  recordTelegramEffectReceipt,
} from './telegram-receipts.mjs';
import { clampInt, safeJsonParse } from './worker-helpers.mjs';

export const TELEGRAM_INBOX_PAYLOAD_MAX_BYTES = 64 * 1024;
export const TELEGRAM_INBOX_MAX_ATTEMPTS = 5;
export const TELEGRAM_INBOX_LEASE_MS = 120_000;
export const TELEGRAM_INBOX_DEAD_LETTER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export function isTelegramDurableInboxEnabled(env = {}) {
  return env?.TELEGRAM_DURABLE_INBOX === '1';
}

export function telegramInboxBackoffMs(attempts) {
  return Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, attempts - 1));
}

const inboxPhaseMigrated = new WeakSet();

export function ensureTelegramInboxPhaseColumns(sql) {
  if (!sql || inboxPhaseMigrated.has(sql)) return;
  try {
    const cols = new Set(sql.exec('PRAGMA table_info(telegram_inbox)').toArray().map(c => c?.name).filter(Boolean));
    if (cols.size === 0) return;
    if (!cols.has('phase')) {
      try { sql.exec("ALTER TABLE telegram_inbox ADD COLUMN phase TEXT NOT NULL DEFAULT 'pending'"); }
      catch (err) { if (!/duplicate column name/i.test(String(err?.message ?? err))) throw err; }
    }
    if (!cols.has('result_json')) {
      try { sql.exec('ALTER TABLE telegram_inbox ADD COLUMN result_json TEXT'); }
      catch (err) { if (!/duplicate column name/i.test(String(err?.message ?? err))) throw err; }
    }
    inboxPhaseMigrated.add(sql);
  } catch { /* table missing or mocked */ }
}

export function extractInboxUserChat(update) {
  const m = update?.message;
  if (m?.from?.id != null && m?.chat?.id != null) {
    return { userId: String(m.from.id), chatId: String(m.chat.id) };
  }
  const cb = update?.callback_query;
  if (cb?.from?.id != null && cb?.message?.chat?.id != null) {
    return { userId: String(cb.from.id), chatId: String(cb.message.chat.id) };
  }
  return null;
}

const PURGE_PAGE_SIZE = 100;
const PURGE_MAX_PAGES = 250;

export function purgeUserTelegramInbox(sql, userId, chatId, now = Date.now()) {
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  if (!sql || !uid || !cid) return { deleted: 0 };
  let deleted = 0;
  try {
    let hasCursor = false;
    let cursor = null;
    for (let page = 0; page < PURGE_MAX_PAGES; page += 1) {
      const rows = hasCursor
        ? sql.exec(
          'SELECT update_id, payload_json FROM telegram_inbox WHERE update_id > ? ORDER BY update_id ASC LIMIT ?',
          cursor,
          PURGE_PAGE_SIZE,
        ).toArray()
        : sql.exec(
          'SELECT update_id, payload_json FROM telegram_inbox ORDER BY update_id ASC LIMIT ?',
          PURGE_PAGE_SIZE,
        ).toArray();
      if (!rows.length) break;
      for (const row of rows) {
        const parsed = safeJsonParse(row.payload_json, null);
        const owner = extractInboxUserChat(parsed);
        if (owner && owner.userId === uid && owner.chatId === cid) {
          const res = sql.exec('DELETE FROM telegram_inbox WHERE update_id=?', row.update_id);
          deleted += Number(res?.rowsWritten ?? res?.changes ?? 0) || 0;
        }
      }
      if (rows.length < PURGE_PAGE_SIZE) break;
      const lastId = rows[rows.length - 1]?.update_id;
      if (lastId == null || (hasCursor && lastId === cursor)) break;
      cursor = lastId;
      hasCursor = true;
    }
  } catch { /* telegram_inbox missing */ }
  try {
    sql.exec(
      "INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      `privacy_erased:${uid}:${cid}`,
      String(Math.floor(now)),
    );
  } catch { /* bridge_meta missing */ }
  return { deleted };
}

function cleanStr(v, max) {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}
function cleanNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// Structured attachments ingress reads via telegramStructuredText /
// parseTelegramMedia, minus every secret-bearing field.
function sanitizeStructured(message, out) {
  const m = message;
  if (m.contact && typeof m.contact === 'object') {
    out.contact = {
      ...(cleanStr(m.contact.first_name, 128) ? { first_name: cleanStr(m.contact.first_name, 128) } : {}),
      ...(cleanStr(m.contact.last_name, 128) ? { last_name: cleanStr(m.contact.last_name, 128) } : {}),
      ...(cleanNum(m.contact.user_id) != null ? { user_id: m.contact.user_id } : {}),
      // phone_number and vcard deliberately dropped.
    };
  }
  if (m.location && cleanNum(m.location.latitude) != null && cleanNum(m.location.longitude) != null) {
    out.location = {
      latitude: m.location.latitude, longitude: m.location.longitude,
      ...(cleanNum(m.location.live_period) != null ? { live_period: m.location.live_period } : {}),
      ...(cleanNum(m.location.heading) != null ? { heading: m.location.heading } : {}),
    };
  }
  if (m.venue && typeof m.venue === 'object') {
    out.venue = {
      ...(cleanStr(m.venue.title, 200) ? { title: cleanStr(m.venue.title, 200) } : {}),
      ...(cleanStr(m.venue.address, 300) ? { address: cleanStr(m.venue.address, 300) } : {}),
      ...(m.venue.location && cleanNum(m.venue.location.latitude) != null
        ? { location: { latitude: m.venue.location.latitude, longitude: m.venue.location.longitude } } : {}),
    };
  }
  if (m.poll && typeof m.poll === 'object') {
    out.poll = {
      ...(cleanStr(m.poll.question, 500) ? { question: cleanStr(m.poll.question, 500) } : {}),
      options: (Array.isArray(m.poll.options) ? m.poll.options : [])
        .slice(0, 12).map(o => ({ text: cleanStr(o?.text, 200) ?? '' })).filter(o => o.text),
    };
  }
  if (m.dice && typeof m.dice === 'object') {
    out.dice = {
      ...(cleanStr(m.dice.emoji, 8) ? { emoji: cleanStr(m.dice.emoji, 8) } : {}),
      ...(cleanNum(m.dice.value) != null ? { value: m.dice.value } : {}),
    };
  }
  if (m.game && typeof m.game === 'object' && cleanStr(m.game.title, 200)) {
    out.game = { title: cleanStr(m.game.title, 200) };
  }
  if (m.checklist && Array.isArray(m.checklist.tasks)) {
    out.checklist = {
      ...(cleanStr(m.checklist.title, 200) ? { title: cleanStr(m.checklist.title, 200) } : {}),
      tasks: m.checklist.tasks.slice(0, 30)
        .map(t => ({ text: cleanStr(t?.text, 200) ?? '' })).filter(t => t.text),
    };
  }
  if (m.story?.id != null) {
    out.story = { id: m.story.id, chat: { id: m.story.chat?.id ?? null } };
  }
  if (m.invoice && typeof m.invoice === 'object') {
    out.invoice = {
      ...(cleanStr(m.invoice.title, 200) ? { title: cleanStr(m.invoice.title, 200) } : {}),
      ...(cleanNum(m.invoice.total_amount) != null ? { total_amount: m.invoice.total_amount } : {}),
      ...(cleanStr(m.invoice.currency, 8) ? { currency: cleanStr(m.invoice.currency, 8) } : {}),
    };
  }
  if (m.successful_payment && typeof m.successful_payment === 'object') {
    out.successful_payment = {
      ...(cleanNum(m.successful_payment.total_amount) != null
        ? { total_amount: m.successful_payment.total_amount } : {}),
      ...(cleanStr(m.successful_payment.currency, 8)
        ? { currency: cleanStr(m.successful_payment.currency, 8) } : {}),
      // charge ids deliberately dropped.
    };
  }
  const gift = m.unique_gift ?? m.gift;
  if (gift && typeof gift === 'object') {
    const g = {
      ...(cleanStr(gift.name, 200) ? { name: cleanStr(gift.name, 200) } : {}),
      ...(gift.id != null ? { id: gift.id } : {}),
    };
    if (Object.keys(g).length) out[m.unique_gift ? 'unique_gift' : 'gift'] = g;
  }
  return out;
}

export function sanitizeTelegramInboxUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const out = {};
  if (update.update_id != null) out.update_id = update.update_id;
  if (update.message && typeof update.message === 'object') {
    const message = sanitizeTelegramAlbumMessage(update.message);
    if (!message) return null;
    // Album sanitizer caps text/caption at 4000; Telegram text can
    // be 4096 — restore the fuller caps for the inbox path.
    if (cleanStr(update.message.text, 8192)) message.text = cleanStr(update.message.text, 8192);
    if (cleanStr(update.message.caption, 2048)) message.caption = cleanStr(update.message.caption, 2048);
    out.message = sanitizeStructured(update.message, message);
  }
  const cb = update.callback_query;
  if (cb && typeof cb === 'object') {
    out.callback_query = {
      id: cleanStr(String(cb.id ?? ''), 128),
      ...(cleanStr(cb.data, 256) ? { data: cleanStr(cb.data, 256) } : {}),
      from: {
        id: cb.from?.id ?? null,
        ...(cleanStr(cb.from?.first_name, 128) ? { first_name: cleanStr(cb.from.first_name, 128) } : {}),
        ...(cleanStr(cb.from?.username, 64) ? { username: cleanStr(cb.from.username, 64) } : {}),
      },
      ...(cb.message && typeof cb.message === 'object'
        ? { message: sanitizeTelegramAlbumMessage(cb.message) } : {}),
    };
  }
  if (!out.message && !out.callback_query) return null;
  if (extractInboxUserChat(out) === null) return null;
  return out;
}

export function withTelegramInbox(Base) {
  return class extends Base {
    // Store one sanitized update before ack. Returns
    // {status:'stored'|'duplicate'|'overflow'|'invalid'}; overflow /
    // invalid callers fall through to the synchronous path (never
    // ack-and-lose).
    storeTelegramInboxUpdate(update, now = Date.now()) {
      const sanitized = sanitizeTelegramInboxUpdate(update);
      if (!sanitized || sanitized.update_id == null) return { status: 'invalid' };
      // NEW-01: A receipt survives queue-row deletion, so a late replay of an
      // already-completed or ambiguous update_id must never re-enter the durable
      // inbox, while a failed receipt without an inbox row may retry.
      const existingReceipt = getTelegramUpdateReceipt(this.ctx.storage.sql, sanitized.update_id);
      if (existingReceipt && (existingReceipt.reply_state === 'delivered' || existingReceipt.reply_state === 'ambiguous')) {
        return { status: 'duplicate', update_id: sanitized.update_id };
      }
      const payload = JSON.stringify(sanitized);
      if (new TextEncoder().encode(payload).length > TELEGRAM_INBOX_PAYLOAD_MAX_BYTES) {
        return { status: 'overflow' };
      }
      const inserted = this.ctx.storage.sql.exec(
        `INSERT INTO telegram_inbox (update_id, status, payload_json, attempts, next_attempt_at, created_at, updated_at)
         VALUES (?, 'pending', ?, 0, ?, ?, ?) ON CONFLICT(update_id) DO NOTHING`,
        sanitized.update_id, payload, now, now, now,
      );
      return { status: inserted.rowsWritten ? 'stored' : 'duplicate', update_id: sanitized.update_id };
    }

    claimDueTelegramInbox(now = Date.now(), limit = 10) {
      const safeLimit = clampInt(limit, 10, 1, 50);
      ensureTelegramInboxPhaseColumns(this.ctx.storage.sql);
      return this.tx(() => {
        const due = this.ctx.storage.sql.exec(
          `SELECT update_id, payload_json, attempts, phase, result_json, created_at FROM telegram_inbox
           WHERE status IN ('pending','processing') AND next_attempt_at<=?
           ORDER BY next_attempt_at ASC, update_id ASC LIMIT ?`,
          now, safeLimit,
        ).toArray();
        const claimed = [];
        for (const row of due) {
          const prevAttempts = Number(row.attempts ?? 0);
          // TR-05: Dead-letter rows whose claim attempts already reached max (e.g. isolate crash loop).
          if (prevAttempts >= TELEGRAM_INBOX_MAX_ATTEMPTS) {
            const dl = this.ctx.storage.sql.exec(
              `UPDATE telegram_inbox SET status='dead_letter', last_error='max_claim_attempts_exceeded', updated_at=?
               WHERE update_id=? AND status IN ('pending','processing') AND next_attempt_at<=?`,
              now, row.update_id, now,
            );
            if (dl.rowsWritten) {
              this.recordHopTelemetry?.(`tg-update:${row.update_id}`, 'telegram_inbox_dead_letter', {
                agent: 'telegram', status: 'dead_letter', source: 'telegram-inbox',
                extra: { attempts: prevAttempts, reason: 'max_claim_attempts_exceeded' },
              }, now);
            }
            continue;
          }
          const nextAttempts = prevAttempts + 1;
          const changed = this.ctx.storage.sql.exec(
            `UPDATE telegram_inbox SET status='processing', attempts=?, next_attempt_at=?, updated_at=?
             WHERE update_id=? AND status IN ('pending','processing') AND next_attempt_at<=?`,
            nextAttempts, now + TELEGRAM_INBOX_LEASE_MS, now, row.update_id, now,
          );
          if (changed.rowsWritten) {
            claimed.push({
              update_id: row.update_id,
              attempts: nextAttempts,
              phase: row.phase || 'pending',
              result: safeJsonParse(row.result_json, null),
              created_at: row.created_at ?? null,
              // Lease-expiry fencing token: complete/fail must present
              // it, so a stale drain cannot delete/requeue a row that
              // was reclaimed after its lease expired.
              lease_until: now + TELEGRAM_INBOX_LEASE_MS,
              update: safeJsonParse(row.payload_json, null),
            });
          }
        }
        return claimed;
      });
    }

    setTelegramInboxPhase(updateId, phase, result = null, leaseUntil = null) {
      ensureTelegramInboxPhaseColumns(this.ctx.storage.sql);
      const safePhase = String(phase || 'pending').slice(0, 32);
      const resultJson = result == null ? null : JSON.stringify(result).slice(0, 4096);
      const res = leaseUntil == null
        ? this.ctx.storage.sql.exec(
          'UPDATE telegram_inbox SET phase=?, result_json=?, updated_at=? WHERE update_id=?',
          safePhase, resultJson, Date.now(), updateId,
        )
        : this.ctx.storage.sql.exec(
          "UPDATE telegram_inbox SET phase=?, result_json=?, updated_at=? WHERE update_id=? AND status='processing' AND next_attempt_at=?",
          safePhase, resultJson, Date.now(), updateId, leaseUntil,
        );
      return { updated: Number(res?.rowsWritten ?? res?.changes ?? 0) || 0 };
    }

    isTelegramInboxUpdateErased(update, createdAt = null) {
      const owner = extractInboxUserChat(update);
      if (!owner) return false;
      try {
        const row = this.ctx.storage.sql.exec(
          'SELECT value FROM bridge_meta WHERE key=?',
          `privacy_erased:${owner.userId}:${owner.chatId}`,
        ).toArray()[0];
        if (!row) return false;
        const erasedAt = Number(row.value);
        if (!Number.isFinite(erasedAt)) return false;
        return createdAt == null ? true : Number(createdAt) <= erasedAt;
      } catch {
        return false;
      }
    }

    completeTelegramInboxUpdate(updateId, leaseUntil = null, receiptMeta = null) {
      const sql = this.ctx.storage.sql;
      const result = leaseUntil == null
        ? sql.exec('DELETE FROM telegram_inbox WHERE update_id=?', updateId)
        : sql.exec(
          "DELETE FROM telegram_inbox WHERE update_id=? AND status='processing' AND next_attempt_at=?",
          updateId, leaseUntil,
        );
      const deleted = Number(result?.rowsWritten ?? result?.changes ?? 0) || 0;
      const fenced = leaseUntil != null && deleted === 0;
      if (deleted === 0) return { deleted: 0, fenced };
      // NEW-01/NEW-03: leave a compact privacy-safe effect receipt so late
      // replays of this update_id can never re-run local mutations (e.g. a
      // deleted reminder is never re-created, newer data is never re-deleted).
      const meta = receiptMeta && typeof receiptMeta === 'object' ? receiptMeta : {};
      const recorded = recordTelegramEffectReceipt(sql, {
        updateId: meta.updateId ?? meta.update_id ?? updateId,
        scope: meta.scope ?? 'inbox',
        action: meta.action ?? 'inbox_complete',
        outcome: meta.outcome ?? 'completed',
        resultCode: meta.resultCode ?? meta.result_code ?? null,
        targetId: meta.targetId ?? meta.target_id ?? null,
        replyState: meta.replyState ?? meta.reply_state ?? 'delivered',
        now: meta.now ?? Date.now(),
      });
      return { deleted, fenced: false, receipt: recorded?.receipt ?? null };
    }

    getTelegramUpdateReceipt(updateId) {
      return getTelegramUpdateReceipt(this.ctx.storage.sql, updateId);
    }

    recordTelegramEffectReceipt(meta = {}) {
      return recordTelegramEffectReceipt(this.ctx.storage.sql, meta);
    }

    markTelegramReceiptReply(meta = {}) {
      return markTelegramReceiptReply(this.ctx.storage.sql, meta);
    }

    failTelegramInboxUpdate(updateId, error, now = Date.now(), leaseUntil = null) {
      const safeNow = now !== null && now !== '' && Number.isFinite(Number(now))
        ? Math.floor(Number(now))
        : Date.now();
      return this.tx(() => {
        const row = this.ctx.storage.sql.exec(
          'SELECT attempts, status, next_attempt_at FROM telegram_inbox WHERE update_id=?', updateId,
        ).toArray()[0];
        if (!row) return { status: 'missing' };
        if (leaseUntil != null && (row.status !== 'processing' || row.next_attempt_at !== leaseUntil)) {
          return { status: 'fenced' };
        }
        const attempts = row.status === 'processing'
          ? Math.max(1, Number(row.attempts ?? 1))
          : (Number(row.attempts ?? 0) + 1);
        const message = String(error?.message ?? error ?? 'inbox_process_failed').slice(0, 200);
        if (attempts >= TELEGRAM_INBOX_MAX_ATTEMPTS) {
          this.ctx.storage.sql.exec(
            "UPDATE telegram_inbox SET status='dead_letter', attempts=?, last_error=?, updated_at=? WHERE update_id=?",
            attempts, message, safeNow, updateId,
          );
          this.recordHopTelemetry(`tg-update:${updateId}`, 'telegram_inbox_dead_letter', {
            agent: 'telegram', status: 'dead_letter', source: 'telegram-inbox',
            extra: { attempts },
          }, safeNow);
          return { status: 'dead_letter', attempts };
        }
        const rawRetrySec = Number(error?.retryAfterSec);
        const retryAfterMs = Number.isFinite(rawRetrySec) && rawRetrySec > 0 ? Math.ceil(rawRetrySec * 1000) : 0;
        const nextAttemptAt = safeNow + Math.max(telegramInboxBackoffMs(attempts), retryAfterMs);
        this.ctx.storage.sql.exec(
          "UPDATE telegram_inbox SET status='pending', attempts=?, last_error=?, next_attempt_at=?, updated_at=? WHERE update_id=?",
          attempts, message, nextAttemptAt, safeNow, updateId,
        );
        return { status: 'requeued', attempts, next_attempt_at: nextAttemptAt };
      });
    }
  };
}

// Drain due inbox rows via the caller's processUpdate(update)
// (ingress owns processTelegramUpdate; this module stays
// cycle-free). Runs regardless of gate state.
export async function drainTelegramInboxRows(doState, now = Date.now(), processUpdate, limit = 10) {
  if (!doState || typeof doState.claimDueTelegramInbox !== 'function') return 0;
  const safeLimit = clampInt(limit, 10, 1, 50);
  const startedWall = Date.now();
  const seenIds = new Set();
  let drained = 0;
  for (let i = 0; i < safeLimit; i += 1) {
    const claimNow = (typeof now === 'number' ? now : Date.now()) + Math.max(0, Date.now() - startedWall);
    const batch = await doState.claimDueTelegramInbox(claimNow, 1);
    if (!Array.isArray(batch) || batch.length === 0) break;
    let progressed = false;
    for (const row of batch) {
      if (seenIds.has(row?.update_id)) continue;
      seenIds.add(row?.update_id);
      progressed = true;
      try {
        if (!row.update) throw new Error('inbox_payload_invalid');
        // I03: Drop queued updates created before the user invoked /mydata delete.
        if (typeof doState.isTelegramInboxUpdateErased === 'function'
          && await doState.isTelegramInboxUpdateErased(row.update, row.created_at ?? null)) {
          await doState.completeTelegramInboxUpdate(row.update_id, row.lease_until ?? null);
          continue;
        }
        const inboxUpdate = {
          ...row.update,
          __inbox: {
            update_id: row.update_id,
            phase: row.phase || 'pending',
            result: row.result ?? null,
            lease_until: row.lease_until ?? null,
            created_at: row.created_at ?? null,
          },
        };
        await processUpdate(inboxUpdate);
        const completion = await doState.completeTelegramInboxUpdate(row.update_id, row.lease_until ?? null);
        // I02: Never report a fenced/already-completed drain row as a newly applied effect.
        if (completion && typeof completion === 'object' && (completion.fenced || completion.deleted === 0)) {
          continue;
        }
        drained += 1;
      } catch (err) {
        try {
          const failRes = await doState.failTelegramInboxUpdate(row.update_id, err, claimNow, row.lease_until ?? null);
          if (failRes?.status === 'requeued') {
            await Promise.resolve(doState.reconcileAlarm?.(claimNow, failRes.next_attempt_at) ?? doState.scheduleNextAlarm?.(claimNow)).catch(() => {});
          }
        } catch { /* non-fatal: lease expiry recovers inbox row if fail update errors */ }
      }
    }
    if (!progressed || batch.length > 1) break;
  }
  return drained;
}
