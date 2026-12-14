import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

// Expand-do-album proof tests: DO-backed Telegram album buffer,
// gate-off. Synthetic data only, $0. Team conditions (gemini YES,
// antigravity/workers-ai CONDITIONAL 2026-12-14): 128KiB payload
// cap, indexed alarm candidate, no alarm loop on failed flush,
// late-item generation, claim atomicity, dead-letter retained.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { BridgeState, MIGRATION_ORDER } = await import('../src/worker.mjs');
const {
  TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES, buildAggregatedAlbumUpdate,
  isTelegramAlbumDoBufferEnabled, sanitizeTelegramAlbumMessage,
  telegramAlbumFlushBackoffMs,
} = await import('../src/telegram-album-buffer.mjs');
const ingress = await import('../src/ingress.mjs');

function createRig(env = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: /\bRETURNING\b/i.test(sql) ? rows.length : 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(Promise.resolve(promise).catch(() => {})); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT album_test');
        try {
          const result = fn();
          db.exec('RELEASE album_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO album_test');
          db.exec('RELEASE album_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, env);
  return { db, state, ctx, pending, getAlarm: () => alarmAt };
}

const photoMsg = (id, extra = {}) => ({
  message_id: id, chat: { id: 1001, type: 'private' },
  from: { id: 99, first_name: 'Owner' },
  media_group_id: 'album-do-1',
  photo: [{ file_id: `f${id}`, file_unique_id: `u${id}`, file_size: 100 * id, width: 10, height: 10 }],
  ...extra,
});

test('album DO gates: both exact-1 required; sanitize drops private fields', () => {
  assert.equal(isTelegramAlbumDoBufferEnabled({}), false);
  assert.equal(isTelegramAlbumDoBufferEnabled({ TELEGRAM_ALBUM_AGGREGATION: '1' }), false);
  assert.equal(isTelegramAlbumDoBufferEnabled({ TELEGRAM_ALBUM_DO_BUFFER: '1' }), false);
  assert.equal(isTelegramAlbumDoBufferEnabled({
    TELEGRAM_ALBUM_AGGREGATION: '1', TELEGRAM_ALBUM_DO_BUFFER: 'true',
  }), false);
  assert.equal(isTelegramAlbumDoBufferEnabled({
    TELEGRAM_ALBUM_AGGREGATION: '1', TELEGRAM_ALBUM_DO_BUFFER: '1',
  }), true);

  const clean = sanitizeTelegramAlbumMessage(photoMsg(1, {
    caption: 'x'.repeat(9000),
    contact: { phone_number: '+201000000000', first_name: 'Nope' },
    successful_payment: { telegram_payment_charge_id: 'charge-1' },
    forward_origin: { type: 'user', sender_user: { id: 7 } },
  }));
  assert.equal(clean.caption.length, 4000);
  assert.equal('contact' in clean, false);
  assert.equal('successful_payment' in clean, false);
  assert.equal('forward_origin' in clean, false);
  assert.equal(clean.photo[0].file_id, 'f1');
  assert.equal(TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES, 128 * 1024);
});

test('album DO buffer: dedupe, fixed window, 10-cap flush_ready, payload overflow', async () => {
  const { state, db } = createRig();
  const now = 1_700_000_000_000;
  const first = state.bufferTelegramAlbumItem({ updateId: 1, message: photoMsg(11), windowMs: 1200, now });
  assert.equal(first.status, 'buffered');
  assert.equal(first.flush_at, now + 1200);
  const dup = state.bufferTelegramAlbumItem({ updateId: 2, message: photoMsg(11), windowMs: 1200, now: now + 100 });
  assert.equal(dup.status, 'duplicate');
  const second = state.bufferTelegramAlbumItem({ updateId: 3, message: photoMsg(12, { caption: 'both' }), windowMs: 5000, now: now + 200 });
  assert.equal(second.count, 2);
  assert.equal(second.flush_at, now + 1200, 'first item fixes the window, later items never extend it');

  // Payload cap: entity URLs make item 2 exceed 128KiB in aggregate.
  const fat = id => photoMsg(id, {
    media_group_id: 'album-fat',
    caption_entities: Array.from({ length: 32 }, () => ({
      type: 'text_link', offset: 0, length: 1, url: `https://example.com/${'a'.repeat(2000)}`,
    })),
  });
  assert.equal(state.bufferTelegramAlbumItem({ updateId: 4, message: fat(21), now }).status, 'buffered');
  const overflow = state.bufferTelegramAlbumItem({ updateId: 5, message: fat(22), now });
  assert.equal(overflow.status, 'overflow');
  const fatRow = db.prepare("SELECT item_count, LENGTH(payload_json) AS bytes FROM telegram_album_buffer WHERE album_key LIKE '%album-fat'").get();
  assert.equal(fatRow.item_count, 1, 'overflow item not stored');
  assert.ok(fatRow.bytes <= TELEGRAM_ALBUM_PAYLOAD_MAX_BYTES);

  // 10-item cap flips flush_ready with flush_at pulled to now.
  let last = null;
  for (let i = 0; i < 10; i++) {
    last = state.bufferTelegramAlbumItem({
      updateId: 100 + i, message: photoMsg(100 + i, { media_group_id: 'album-ten' }), windowMs: 5000, now,
    });
  }
  assert.equal(last.status, 'flush_ready');
  assert.equal(last.count, 10);
  assert.equal(last.flush_at, now);
});

test('album DO claim: exactly once, lease expiry reclaim, complete deletes', () => {
  const { state, db } = createRig();
  const now = 1_700_000_100_000;
  state.bufferTelegramAlbumItem({ updateId: 1, message: photoMsg(31), windowMs: 250, now });
  assert.deepEqual(state.claimDueTelegramAlbums(now + 100), [], 'not due yet');
  const claimed = state.claimDueTelegramAlbums(now + 250);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].items.length, 1);
  assert.deepEqual(state.claimDueTelegramAlbums(now + 300), [], 'concurrent claim gets nothing');
  // Lease expiry (flusher died) makes it reclaimable, not lost.
  const reclaimed = state.claimDueTelegramAlbums(now + 250 + 60_000);
  assert.equal(reclaimed.length, 1);
  assert.equal(state.completeTelegramAlbumFlush(reclaimed[0].album_key), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telegram_album_buffer').get().c, 0);
});

test('album DO failure: backoff requeue, dead-letter retained + audited, prune only dead', () => {
  const { state, db } = createRig();
  const now = 1_700_000_200_000;
  state.bufferTelegramAlbumItem({ updateId: 1, message: photoMsg(41), windowMs: 250, now });
  let at = now + 250;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const [row] = state.claimDueTelegramAlbums(at);
    assert.ok(row, `claim attempt ${attempt}`);
    const failed = state.failTelegramAlbumFlush(row.album_key, new Error('dispatch down'), at);
    if (attempt < 5) {
      assert.equal(failed.status, 'requeued');
      assert.equal(failed.flush_at, at + telegramAlbumFlushBackoffMs(attempt));
      assert.ok(failed.flush_at > at + 1000, 'never a 1s alarm loop');
      at = failed.flush_at;
    } else {
      assert.equal(failed.status, 'dead_letter');
    }
  }
  const dead = db.prepare("SELECT status, flush_at, attempts FROM telegram_album_buffer").get();
  assert.deepEqual({ ...dead }, { status: 'dead_letter', flush_at: null, attempts: 5 });
  const audit = db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE event_type='telegram_album_dead_letter'").get();
  assert.equal(audit.c, 1);
  // Prune: dead-letter retained inside 14d, removed after; a fresh
  // buffered row is never pruned.
  state.bufferTelegramAlbumItem({ updateId: 9, message: photoMsg(42, { media_group_id: 'album-keep' }), now: at });
  state.pruneExpired(at + 1000);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telegram_album_buffer').get().c, 2);
  state.pruneExpired(at + 15 * 24 * 3600 * 1000);
  const left = db.prepare('SELECT status FROM telegram_album_buffer').all();
  assert.deepEqual(left.map(r => r.status), ['buffered']);
});

test('album DO late item: new generation while flushing; duplicate in-flight deduped', () => {
  const { state, db } = createRig();
  const now = 1_700_000_300_000;
  state.bufferTelegramAlbumItem({ updateId: 1, message: photoMsg(51), windowMs: 250, now });
  const [flushing] = state.claimDueTelegramAlbums(now + 250);
  const dup = state.bufferTelegramAlbumItem({ updateId: 2, message: photoMsg(51), now: now + 300 });
  assert.equal(dup.status, 'duplicate');
  const late = state.bufferTelegramAlbumItem({ updateId: 3, message: photoMsg(52), windowMs: 250, now: now + 300 });
  assert.equal(late.status, 'buffered');
  assert.notEqual(late.key, flushing.album_key);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM telegram_album_buffer').get().c, 2);
  const built = buildAggregatedAlbumUpdate(flushing.items);
  assert.equal(built.album.item_count, 1);
  assert.equal(built.update.message.__album_aggregated, true);
});

test('album DO alarm candidate: indexed MIN, future exact, past floored not looping', async () => {
  const { state, db, getAlarm } = createRig();
  assert.ok(MIGRATION_ORDER.includes('0014-telegram-album-buffer.sql'));
  const plan = db.prepare(
    "EXPLAIN QUERY PLAN SELECT MIN(flush_at) FROM telegram_album_buffer WHERE status IN ('buffered','flushing') AND flush_at IS NOT NULL",
  ).all().map(r => r.detail).join(' ');
  assert.match(plan, /idx_telegram_album_buffer_due/);
  const now = Date.now();
  state.bufferTelegramAlbumItem({ updateId: 1, message: photoMsg(61), windowMs: 5000, now });
  await state.reconcileAlarm(now, null, { force: true });
  assert.equal(getAlarm(), now + 5000, 'future album deadline wakes exactly');
  // Past-due album: alarm floored at +250ms (flush clears it), and
  // after a failed flush the candidate moves to the backoff future.
  db.prepare("UPDATE telegram_album_buffer SET flush_at=?").run(now - 60_000);
  await state.reconcileAlarm(now, null, { force: true });
  assert.ok(getAlarm() >= now + 250 && getAlarm() <= now + 5000, `past album alarm ${getAlarm() - now}ms`);
  const [row] = state.claimDueTelegramAlbums(now);
  const failed = state.failTelegramAlbumFlush(row.album_key, new Error('down'), now);
  await state.reconcileAlarm(now, null, { force: true });
  assert.equal(getAlarm(), failed.flush_at, 'backoff candidate exact, no loop');
});

test('ingress DO album: both gates, no waitUntil, one aggregated dispatch on flush', async () => {
  const rig = createRig();
  const dispatched = [];
  const doState = {
    bufferTelegramAlbumItem: (...a) => rig.state.bufferTelegramAlbumItem(...a),
    claimDueTelegramAlbums: (...a) => rig.state.claimDueTelegramAlbums(...a),
    completeTelegramAlbumFlush: (...a) => rig.state.completeTelegramAlbumFlush(...a),
    failTelegramAlbumFlush: (...a) => rig.state.failTelegramAlbumFlush(...a),
    async recordTelegramUserActivity() { return { activity_status: 'active' }; },
    async recordCrossChannelActivity() { return { recorded: true }; },
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async claimEvent() { return true; },
    async dispatchEvent(key, channel, payload, decision, options = {}) {
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated: false };
    },
    async fetch() { return Response.json({ ok: true }); },
  };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'album-do-secret',
    TELEGRAM_ALLOWED_CHAT_IDS: '1001',
    TELEGRAM_BOT_TOKEN: 'test-token',
    CF_WEBHOOK_SHARED_SECRET: 'test-shared',
    TELEGRAM_ALBUM_AGGREGATION: '1',
    TELEGRAM_ALBUM_DO_BUFFER: '1',
    TELEGRAM_ALBUM_WINDOW_MS: '250',
    BRIDGE_STATE: { getByName: () => doState },
    AI: { async run() { return { description: 'A labelled pump diagram.' }; } },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'photo/p.jpg', file_size: 4 } });
    if (target.includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    return Response.json({ ok: true });
  };
  try {
    const item = (updateId, messageId, caption) => new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'album-do-secret' },
      body: JSON.stringify({
        update_id: updateId,
        message: {
          message_id: messageId, chat: { id: 1001 }, from: { id: 99, first_name: 'Owner' },
          media_group_id: 'album-ingress-do', ...(caption ? { caption } : {}),
          photo: [{ file_id: `do-photo-${messageId}`, file_unique_id: `du${messageId}`, file_size: 4 }],
        },
      }),
    });
    // No ctx at all: durable buffer accepts, nothing dispatched yet.
    await ingress.handleIngress(item(7101, 71), env, null);
    await ingress.handleIngress(item(7102, 72, 'compare all'), env, null);
    await ingress.handleIngress(item(7103, 73), env, null);
    assert.equal(dispatched.length, 0, 'buffered durably during window');
    assert.equal(rig.db.prepare('SELECT item_count FROM telegram_album_buffer').get().item_count, 3);
    const flushed = await ingress.flushDueTelegramAlbums(env, doState, Date.now() + 1000);
    assert.equal(flushed, 1);
    assert.equal(dispatched.length, 1, 'one aggregated dispatch');
    assert.equal(dispatched[0].payload.album.item_count, 3);
    assert.deepEqual(dispatched[0].payload.album.message_ids, [71, 72, 73]);
    assert.match(dispatched[0].payload.task, /compare all/);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM telegram_album_buffer').get().c, 0);
    // Second flush is a no-op (exactly once).
    assert.equal(await ingress.flushDueTelegramAlbums(env, doState, Date.now() + 2000), 0);
    assert.equal(dispatched.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
