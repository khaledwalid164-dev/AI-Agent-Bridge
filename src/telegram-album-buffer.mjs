// DO-backed Telegram album buffer (expand-do-album, gate-off).
//
// The expand-next album aggregation buffered media_group items in
// isolate memory behind TELEGRAM_ALBUM_AGGREGATION=1 + ctx.waitUntil;
// an isolate eviction inside the window lost the buffered items, so
// it stayed default-off. This module is the durable half: with BOTH
// exact-'1' gates (TELEGRAM_ALBUM_AGGREGATION and
// TELEGRAM_ALBUM_DO_BUFFER) items are stored sanitized + bounded in
// the BridgeState SQLite DO (migration 0014) and flushed exactly
// once by the DO alarm, so eviction cannot lose an accepted album.
// Either gate absent = previous behaviour byte-for-byte (per-item
// dispatch, or isolate buffer when only aggregation is on).
//
// Bounds (team conditions 2026-12-14): payload_json hard cap
// 128KiB enforced at the DO method, at most 10 items per buffer,
// indexed (status, flush_at) alarm candidate, bounded flush
// attempts with exponential backoff, dead-letter rows RETAINED +
// audited (never silent loss). Stored messages are allowlist-
// sanitized below: no contact phone, no charge ids, no raw
// entities beyond type/offset/length/url, captions capped.
import {
  aggregateTelegramAlbum, formatTelegramAlbumContext, TELEGRAM_ALBUM_MAX_ITEMS,
} from './telegram-media.mjs';
import { clampInt, safeJsonParse } from './worker-helpers.mjs';

export const TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES = 128 * 1024;
export const TELEGRAM_ALBUM_FLUSH_MAX_ATTEMPTS = 5;
export const TELEGRAM_ALBUM_FLUSH_LEASE_MS = 60_000;
export const TELEGRAM_ALBUM_DEAD_LETTER_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

export function isTelegramAlbumAggregationEnabled(env = {}) {
  return env.TELEGRAM_ALBUM_AGGREGATION === '1';
}
export function isTelegramAlbumDoBufferEnabled(env = {}) {
  return isTelegramAlbumAggregationEnabled(env) && env.TELEGRAM_ALBUM_DO_BUFFER === '1';
}
export function telegramAlbumWindowMs(env = {}) {
  return Math.max(250, Math.min(5000, Math.trunc(Number(env.TELEGRAM_ALBUM_WINDOW_MS)) || 1200));
}

function cleanStr(v, max) {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}
function cleanId(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v
    : typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : null;
}

// Same key shape as the isolate aggregator: never merge across
// chats/threads/albums.
export function telegramAlbumKey(message) {
  const groupId = cleanStr(message?.media_group_id, 128);
  if (!groupId) return null;
  const chatId = message?.chat?.id != null ? String(message.chat.id) : '';
  const threadId = message?.message_thread_id != null ? String(message.message_thread_id) : '';
  return `${chatId}:${threadId}:${groupId}`;
}

const MEDIA_SCALAR_FIELDS = [
  'file_id', 'file_unique_id', 'file_size', 'width', 'height', 'duration',
  'mime_type', 'file_name', 'emoji', 'set_name', 'is_animated', 'is_video',
  'type', 'custom_emoji_id', 'needs_repainting', 'performer', 'title',
  'length', 'start_timestamp',
];
function sanitizeMediaObject(item) {
  if (!item || typeof item !== 'object' || !item.file_id) return null;
  const out = {};
  for (const field of MEDIA_SCALAR_FIELDS) {
    const v = item[field];
    if (typeof v === 'string') out[field] = v.slice(0, 512);
    else if (typeof v === 'number' && Number.isFinite(v)) out[field] = v;
    else if (typeof v === 'boolean') out[field] = v;
  }
  const thumb = item.thumbnail ?? item.thumb;
  if (thumb?.file_id) {
    out.thumbnail = { file_id: String(thumb.file_id).slice(0, 512) };
    if (typeof thumb.file_size === 'number') out.thumbnail.file_size = thumb.file_size;
  }
  if (Array.isArray(item.cover) && item.cover.at(-1)?.file_id) {
    out.cover = [{ file_id: String(item.cover.at(-1).file_id).slice(0, 512) }];
  }
  return out;
}
function sanitizeEntities(entities) {
  if (!Array.isArray(entities)) return null;
  const out = entities.slice(0, 32).map(e => ({
    type: cleanStr(e?.type, 32),
    offset: typeof e?.offset === 'number' ? e.offset : null,
    length: typeof e?.length === 'number' ? e.length : null,
    ...(cleanStr(e?.url, 2048) ? { url: cleanStr(e.url, 2048) } : {}),
  })).filter(e => e.type);
  return out.length ? out : null;
}

// Keep the largest photo size AND the largest <=14MiB variant (the
// reduced-size fallback leg), regardless of array order/count:
// slice(-4) dropped the only <=14MiB variant when >4 larger sizes
// existed, silently losing the 14-19.5MiB fallback on this path.
function selectPhotoSizes(photo, max) {
  const all = (Array.isArray(photo) ? photo : []).map(sanitizeMediaObject).filter(Boolean);
  const bySize = [...all].sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0));
  const keep = [];
  const add = item => { if (item && !keep.includes(item) && keep.length < max) keep.push(item); };
  add(bySize[0]);
  add(bySize.find(s => typeof s.file_size === 'number' && s.file_size > 0 && s.file_size <= 14 * 1024 * 1024));
  for (const item of bySize) add(item);
  return keep.sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0));
}

// Allowlist-sanitize one album message for durable storage. Only
// fields the aggregated dispatch actually reads survive; everything
// else (contact phone, payment ids, forward origin, raw chat
// metadata) is dropped before it ever reaches SQLite.
export function sanitizeTelegramAlbumMessage(message = {}, { depth = 0 } = {}) {
  if (!message || typeof message !== 'object') return null;
  const out = {
    message_id: cleanId(message.message_id),
    ...(typeof message.date === 'number' ? { date: message.date } : {}),
    media_group_id: cleanStr(message.media_group_id, 128),
    ...(cleanStr(message.caption, 4000) ? { caption: cleanStr(message.caption, 4000) } : {}),
    ...(cleanStr(message.text, 4000) ? { text: cleanStr(message.text, 4000) } : {}),
    ...(message.message_thread_id != null ? { message_thread_id: cleanId(message.message_thread_id) } : {}),
    chat: {
      id: cleanId(message.chat?.id),
      ...(cleanStr(message.chat?.type, 32) ? { type: cleanStr(message.chat.type, 32) } : {}),
      ...(cleanStr(message.chat?.title, 256) ? { title: cleanStr(message.chat.title, 256) } : {}),
    },
    from: {
      id: cleanId(message.from?.id),
      ...(cleanStr(message.from?.first_name, 128) ? { first_name: cleanStr(message.from.first_name, 128) } : {}),
      ...(cleanStr(message.from?.last_name, 128) ? { last_name: cleanStr(message.from.last_name, 128) } : {}),
      ...(cleanStr(message.from?.username, 64) ? { username: cleanStr(message.from.username, 64) } : {}),
      ...(cleanStr(message.from?.language_code, 16) ? { language_code: cleanStr(message.from.language_code, 16) } : {}),
      ...(message.from?.is_bot ? { is_bot: true } : {}),
    },
  };
  if (Array.isArray(message.photo)) {
    const sizes = selectPhotoSizes(message.photo, 4);
    if (sizes.length) out.photo = sizes;
  }
  for (const field of ['animation', 'voice', 'audio', 'video', 'video_note', 'document', 'sticker']) {
    const media = sanitizeMediaObject(message[field]);
    if (media) out[field] = media;
  }
  if (message.paid_media && typeof message.paid_media === 'object') {
    const items = Array.isArray(message.paid_media.paid_media)
      ? message.paid_media.paid_media.slice(0, 10).map(item => ({
        type: cleanStr(item?.type, 32),
        ...(Array.isArray(item?.photo)
          ? { photo: selectPhotoSizes(item.photo, 2) } : {}),
        ...(sanitizeMediaObject(item?.video) ? { video: sanitizeMediaObject(item.video) } : {}),
      })) : [];
    out.paid_media = {
      paid_media: items,
      ...(typeof message.paid_media.star_count === 'number'
        ? { star_count: message.paid_media.star_count } : {}),
    };
  }
  if (message.has_media_spoiler) out.has_media_spoiler = true;
  if (message.show_caption_above_media) out.show_caption_above_media = true;
  const captionEntities = sanitizeEntities(message.caption_entities);
  if (captionEntities) out.caption_entities = captionEntities;
  const entities = sanitizeEntities(message.entities);
  if (entities) out.entities = entities;
  if (depth === 0) {
    if (message.reply_to_message) {
      const reply = sanitizeTelegramAlbumMessage(message.reply_to_message, { depth: 1 });
      if (reply) out.reply_to_message = reply;
    }
    if (message.external_reply && typeof message.external_reply === 'object') {
      const external = sanitizeTelegramAlbumMessage(message.external_reply, { depth: 1 });
      if (external) out.external_reply = external;
    }
    if (message.reply_to_story?.id != null) {
      out.reply_to_story = {
        id: cleanId(message.reply_to_story.id),
        chat: { id: cleanId(message.reply_to_story.chat?.id) },
      };
    }
    if (cleanStr(message.quote?.text, 4000)) out.quote = { text: cleanStr(message.quote.text, 4000) };
  }
  return out;
}

export function telegramAlbumPayloadBytes(items) {
  return new TextEncoder().encode(JSON.stringify(items)).length;
}

function albumItemChronoKey(item) {
  const msgId = Number(item?.message?.message_id);
  if (Number.isFinite(msgId)) return msgId;
  const recv = Number(item?.received_at ?? item?.message?.date);
  return Number.isFinite(recv) ? recv : 0;
}

function sortAlbumItemsChronologically(items = []) {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const diff = albumItemChronoKey(a.item) - albumItemChronoKey(b.item);
      return diff !== 0 ? diff : a.idx - b.idx;
    })
    .map(entry => entry.item);
}

function hasAlbumCaption(item) {
  const msg = item?.message ?? item;
  return Boolean(cleanStr(msg?.caption ?? msg?.text, 4000));
}

function retainAlbumItemsWithCaption(sortedItems, maxItems = TELEGRAM_ALBUM_MAX_ITEMS) {
  if (sortedItems.length <= maxItems) return sortedItems;
  const retained = [...sortedItems];
  while (retained.length > maxItems) {
    const dropIdx = retained.findIndex(it => !hasAlbumCaption(it));
    retained.splice(dropIdx >= 0 ? dropIdx : 0, 1);
  }
  return retained;
}

// Build the synthetic aggregated update both flush paths dispatch.
// update_id is the FIRST item's claimed update (already deduped by
// claimEvent at ingress); the synthetic dispatch must not re-claim.
export function buildAggregatedAlbumUpdate(items = []) {
  const validItems = (Array.isArray(items) ? items : [])
    .filter(item => item?.message && typeof item.message === 'object');
  if (!validItems.length) return null;
  const sortedItems = sortAlbumItemsChronologically(validItems);
  const allMessages = sortedItems.map(item => item.message);
  const fullAlbum = aggregateTelegramAlbum(allMessages, { maxItems: TELEGRAM_ALBUM_MAX_ITEMS });
  if (!fullAlbum) return null;
  let album = fullAlbum;
  let firstItem = sortedItems[0];
  if (sortedItems.length > TELEGRAM_ALBUM_MAX_ITEMS) {
    const retainedItems = retainAlbumItemsWithCaption(sortedItems, TELEGRAM_ALBUM_MAX_ITEMS);
    const retainedAlbum = aggregateTelegramAlbum(
      retainedItems.map(item => item.message),
      { maxItems: TELEGRAM_ALBUM_MAX_ITEMS },
    );
    if (retainedAlbum) {
      const allCaptions = [...new Set(
        allMessages.map(m => cleanStr(m?.caption ?? m?.text, 4000)).filter(Boolean),
      )];
      album = {
        ...retainedAlbum,
        item_count: fullAlbum.item_count,
        overflow_count: fullAlbum.overflow_count,
        truncated: fullAlbum.truncated,
        message_ids: fullAlbum.message_ids,
        captions: allCaptions,
        caption: allCaptions.join('\n') || null,
      };
      firstItem = retainedItems[0];
    }
  }
  const first = firstItem.message;
  return {
    album,
    update: {
      update_id: firstItem?.update_id ?? null,
      message: {
        ...first,
        caption: album.caption ?? first.caption ?? null,
        __album_aggregated: true,
        __album: {
          kind: album.kind, media_group_id: album.media_group_id,
          item_count: album.item_count, carried_count: album.carried_count,
          overflow_count: album.overflow_count, truncated: album.truncated,
          message_ids: album.message_ids, types: album.types,
          total_file_size: album.total_file_size,
          unknown_size_count: album.unknown_size_count,
          items: album.items.map(item => ({
            message_id: item.message_id, caption: item.caption,
            media_reference: item.media_reference,
          })),
        },
        __album_context: formatTelegramAlbumContext(album),
      },
    },
  };
}

// Flush retry delay: exponential, capped, jitter-free by design —
// the DO alarm is single-instance, there is no herd to jitter
// against; determinism keeps the no-loop proof test exact.
export function telegramAlbumFlushBackoffMs(attempts) {
  const n = Math.max(1, Math.trunc(attempts) || 1);
  return Math.min(60_000 * 2 ** (n - 1), 15 * 60_000);
}

// DO methods as a mixin so the worker monolith stays under its
// line cap: BridgeState extends withTelegramAlbumBuffer(OAuthState)
// and gains buffer/claim/complete/fail with identical `this`
// (ctx.storage.sql, tx, recordHopTelemetry, scheduleMaintenance).
export function withTelegramAlbumBuffer(Base) {
  return class extends Base {
  // --- DO-backed Telegram album buffer (expand-do-album) ----------
  // Gate-off by default (ingress checks both exact-'1' gates before
  // calling); these methods are also safe standalone: bounded
  // payload, dedupe, fixed flush_at, exactly-once claim lease.
  bufferTelegramAlbumItem({ updateId = null, message = null, windowMs = 1200, now = Date.now() } = {}) {
    const key = telegramAlbumKey(message);
    if (!key) return { status: 'not_album' };
    const sanitized = sanitizeTelegramAlbumMessage(message);
    const item = { update_id: updateId ?? null, received_at: now, message: sanitized };
    if (telegramAlbumPayloadBytes([item]) > TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES) {
      return { status: 'overflow', key, reason: 'payload_cap' };
    }
    const window = Math.max(250, Math.min(5000, Math.trunc(windowMs) || 1200));
    const result = this.tx(() => {
      // Existing generations for this album: a buffered row absorbs
      // the item; a flushing row means this is a late item (new
      // generation) unless it duplicates an in-flight message_id.
      const rows = this.ctx.storage.sql.exec(
        "SELECT album_key, status, flush_at, item_count, payload_json FROM telegram_album_buffer WHERE album_key=? OR album_key LIKE ? ESCAPE '\\' ORDER BY created_at ASC",
        key, `${key.replace(/[%_\\]/g, c => `\\${c}`)}#%`,
      ).toArray().filter(r => r.album_key === key || r.album_key.startsWith(`${key}#`));
      for (const row of rows) {
        const items = safeJsonParse(row.payload_json, []);
        if (items.some(i => i?.message?.message_id != null
          && String(i.message.message_id) === String(sanitized.message_id))) {
          return { status: 'duplicate', key: row.album_key, count: row.item_count, flush_at: row.flush_at };
        }
      }
      const buffered = rows.find(r => r.status === 'buffered');
      if (buffered) {
        let items = sortAlbumItemsChronologically([...safeJsonParse(buffered.payload_json, []), item]);
        if (items.length > TELEGRAM_ALBUM_MAX_ITEMS) {
          if (!hasAlbumCaption(item) || !items.some(it => !hasAlbumCaption(it))) {
            return { status: 'overflow', key: buffered.album_key, reason: 'max_items' };
          }
          items = retainAlbumItemsWithCaption(items, TELEGRAM_ALBUM_MAX_ITEMS);
        }
        if (telegramAlbumPayloadBytes(items) > TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES) {
          return { status: 'overflow', key: buffered.album_key, reason: 'payload_cap' };
        }
        const flushAt = items.length >= TELEGRAM_ALBUM_MAX_ITEMS
          ? Math.min(buffered.flush_at ?? now, now) : buffered.flush_at;
        this.ctx.storage.sql.exec(
          'UPDATE telegram_album_buffer SET payload_json=?, item_count=?, flush_at=?, updated_at=? WHERE album_key=? AND status=?',
          JSON.stringify(items), items.length, flushAt, now, buffered.album_key, 'buffered',
        );
        return {
          status: items.length >= TELEGRAM_ALBUM_MAX_ITEMS ? 'flush_ready' : 'buffered',
          key: buffered.album_key, count: items.length, flush_at: flushAt,
        };
      }
      // No buffered generation: first item (or late item after a
      // flush started/finished) opens a new fixed window. Generation
      // suffix keeps the PK unique while a flush is in flight.
      const genKey = rows.length ? `${key}#${sanitized.message_id ?? now}` : key;
      const flushAt = now + window;
      this.ctx.storage.sql.exec(
        "INSERT INTO telegram_album_buffer(album_key,status,flush_at,item_count,payload_json,attempts,created_at,updated_at) VALUES(?,'buffered',?,1,?,0,?,?)",
        genKey, flushAt, JSON.stringify([item]), now, now,
      );
      return { status: 'buffered', key: genKey, count: 1, flush_at: flushAt };
    });
    if (result.status === 'buffered' || result.status === 'flush_ready') {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, result.flush_at).catch(() => {}));
    }
    return result;
  }

  // Exactly-once claim: due buffered rows (and expired flushing
  // leases) flip to flushing with a lease expiry in flush_at inside
  // one transaction; a concurrent claim sees status='flushing' with
  // a future lease and gets nothing. Bounded batch per alarm.
  claimDueTelegramAlbums(now = Date.now(), limit = 10) {
    const safeLimit = clampInt(limit, 10, 1, 50);
    return this.tx(() => {
      const due = this.ctx.storage.sql.exec(
        "SELECT album_key, payload_json, attempts FROM telegram_album_buffer WHERE status IN ('buffered','flushing') AND flush_at IS NOT NULL AND flush_at<=? ORDER BY flush_at ASC LIMIT ?",
        now, safeLimit,
      ).toArray();
      const claimed = [];
      for (const row of due) {
        const updated = this.ctx.storage.sql.exec(
          "UPDATE telegram_album_buffer SET status='flushing', flush_at=?, updated_at=? WHERE album_key=? AND status IN ('buffered','flushing') AND flush_at<=?",
          now + TELEGRAM_ALBUM_FLUSH_LEASE_MS, now, row.album_key, now,
        );
        if (updated.rowsWritten === 1) {
          claimed.push({
            album_key: row.album_key,
            items: safeJsonParse(row.payload_json, []),
            attempts: row.attempts,
            // Lease-expiry fencing token (see telegram-inbox).
            lease_until: now + TELEGRAM_ALBUM_FLUSH_LEASE_MS,
          });
        }
      }
      return claimed;
    });
  }

  completeTelegramAlbumFlush(albumKey, leaseUntil = null) {
    return (leaseUntil == null
      ? this.ctx.storage.sql.exec(
        "DELETE FROM telegram_album_buffer WHERE album_key=? AND status='flushing'",
        String(albumKey ?? ''),
      )
      : this.ctx.storage.sql.exec(
        "DELETE FROM telegram_album_buffer WHERE album_key=? AND status='flushing' AND flush_at=?",
        String(albumKey ?? ''), leaseUntil,
      )).rowsWritten === 1;
  }

  // Failure never loses the album: requeue with exponential backoff
  // (flush_at moves future, so the alarm cannot 1s-loop), or retain
  // as dead_letter + audit after the attempt cap.
  failTelegramAlbumFlush(albumKey, error, now = Date.now(), leaseUntil = null) {
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec(
        "SELECT attempts, item_count, flush_at FROM telegram_album_buffer WHERE album_key=? AND status='flushing'",
        String(albumKey ?? ''),
      ).toArray()[0];
      if (!row) return { status: 'not_flushing' };
      if (leaseUntil != null && row.flush_at !== leaseUntil) return { status: 'fenced' };
      const attempts = row.attempts + 1;
      const message = String(error?.message ?? error ?? 'flush_failed').slice(0, 200);
      if (attempts >= TELEGRAM_ALBUM_FLUSH_MAX_ATTEMPTS) {
        this.ctx.storage.sql.exec(
          "UPDATE telegram_album_buffer SET status='dead_letter', flush_at=NULL, attempts=?, last_error=?, updated_at=? WHERE album_key=?",
          attempts, message, now, String(albumKey),
        );
        this.recordHopTelemetry(null, 'telegram_album_dead_letter', {
          agent: 'bridge', status: 'dead_letter', source: 'telegram-album',
          extra: { album_key: String(albumKey).slice(0, 200), item_count: row.item_count, attempts },
        }, now);
        return { status: 'dead_letter', attempts };
      }
      const flushAt = now + telegramAlbumFlushBackoffMs(attempts);
      this.ctx.storage.sql.exec(
        "UPDATE telegram_album_buffer SET status='buffered', flush_at=?, attempts=?, last_error=?, updated_at=? WHERE album_key=?",
        flushAt, attempts, message, now, String(albumKey),
      );
      return { status: 'requeued', attempts, flush_at: flushAt };
    });
  }

  };
}

// Claim due albums exactly once and dispatch each as ONE aggregated
// update via the caller's dispatchUpdate(update) (ingress owns
// processClaimedTelegramUpdate; this module stays cycle-free).
// Runs regardless of gate state so rows buffered before a gate flip
// still flush; on an empty table the claim is one indexed SELECT.
// Retry after partial dispatch dedupes on tg-<first update_id>.
export async function flushDueTelegramAlbums(env, doState, now, dispatchUpdate) {
  if (!doState || typeof doState.claimDueTelegramAlbums !== 'function') return 0;
  const claimed = await doState.claimDueTelegramAlbums(now, 10);
  let flushed = 0;
  for (const row of claimed ?? []) {
    try {
      const built = buildAggregatedAlbumUpdate(row.items);
      if (!built) throw new Error('album_payload_empty');
      await dispatchUpdate(built.update);
      const completed = await doState.completeTelegramAlbumFlush(row.album_key, row.lease_until ?? null);
      if (completed) flushed += 1;
    } catch (err) {
      try { await doState.failTelegramAlbumFlush(row.album_key, err, Date.now(), row.lease_until ?? null); } catch { /* non-fatal: lease expiry recovers album row if fail update errors */ }
    }
  }
  return flushed;
}
