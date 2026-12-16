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
      return this.tx(() => {
        const due = this.ctx.storage.sql.exec(
          `SELECT update_id, payload_json, attempts FROM telegram_inbox
           WHERE status IN ('pending','processing') AND next_attempt_at<=?
           ORDER BY next_attempt_at ASC, update_id ASC LIMIT ?`,
          now, safeLimit,
        ).toArray();
        const claimed = [];
        for (const row of due) {
          const changed = this.ctx.storage.sql.exec(
            `UPDATE telegram_inbox SET status='processing', next_attempt_at=?, updated_at=?
             WHERE update_id=? AND status IN ('pending','processing') AND next_attempt_at<=?`,
            now + TELEGRAM_INBOX_LEASE_MS, now, row.update_id, now,
          );
          if (changed.rowsWritten) {
            claimed.push({
              update_id: row.update_id,
              attempts: row.attempts,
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

    completeTelegramInboxUpdate(updateId, leaseUntil = null) {
      const result = leaseUntil == null
        ? this.ctx.storage.sql.exec('DELETE FROM telegram_inbox WHERE update_id=?', updateId)
        : this.ctx.storage.sql.exec(
          "DELETE FROM telegram_inbox WHERE update_id=? AND status='processing' AND next_attempt_at=?",
          updateId, leaseUntil,
        );
      return { deleted: result.rowsWritten ?? 0, fenced: leaseUntil != null && !result.rowsWritten };
    }

    failTelegramInboxUpdate(updateId, error, now = Date.now(), leaseUntil = null) {
      return this.tx(() => {
        const row = this.ctx.storage.sql.exec(
          'SELECT attempts, status, next_attempt_at FROM telegram_inbox WHERE update_id=?', updateId,
        ).toArray()[0];
        if (!row) return { status: 'missing' };
        if (leaseUntil != null && (row.status !== 'processing' || row.next_attempt_at !== leaseUntil)) {
          return { status: 'fenced' };
        }
        const attempts = (row.attempts ?? 0) + 1;
        const message = String(error?.message ?? error ?? 'inbox_process_failed').slice(0, 200);
        if (attempts >= TELEGRAM_INBOX_MAX_ATTEMPTS) {
          this.ctx.storage.sql.exec(
            "UPDATE telegram_inbox SET status='dead_letter', attempts=?, last_error=?, updated_at=? WHERE update_id=?",
            attempts, message, now, updateId,
          );
          this.recordHopTelemetry(`tg-update:${updateId}`, 'telegram_inbox_dead_letter', {
            agent: 'telegram', status: 'dead_letter', source: 'telegram-inbox',
            extra: { attempts },
          }, now);
          return { status: 'dead_letter', attempts };
        }
        const nextAttemptAt = now + telegramInboxBackoffMs(attempts);
        this.ctx.storage.sql.exec(
          "UPDATE telegram_inbox SET status='pending', attempts=?, last_error=?, next_attempt_at=?, updated_at=? WHERE update_id=?",
          attempts, message, nextAttemptAt, now, updateId,
        );
        return { status: 'requeued', attempts, next_attempt_at: nextAttemptAt };
      });
    }
  };
}

// Drain due inbox rows via the caller's processUpdate(update)
// (ingress owns processTelegramUpdate; this module stays
// cycle-free). Runs regardless of gate state.
export async function drainTelegramInboxRows(doState, now, processUpdate, limit = 10) {
  if (!doState || typeof doState.claimDueTelegramInbox !== 'function') return 0;
  const claimed = await doState.claimDueTelegramInbox(now, limit);
  let drained = 0;
  for (const row of claimed ?? []) {
    try {
      if (!row.update) throw new Error('inbox_payload_invalid');
      await processUpdate(row.update);
      await doState.completeTelegramInboxUpdate(row.update_id, row.lease_until ?? null);
      drained += 1;
    } catch (err) {
      try { await doState.failTelegramInboxUpdate(row.update_id, err, Date.now(), row.lease_until ?? null); } catch {}
    }
  }
  return drained;
}
