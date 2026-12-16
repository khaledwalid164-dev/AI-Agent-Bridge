// Track C Telegram remaining gaps: silent-consensus sweep, durable
// inbox ack-fast (exact-1 gate, default off), 14-19.5MiB photo
// reduced-size fallback, friend-screenshot quality regression.
// Code-only: no gate flipped in production, no deploy. Prod 014b835.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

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
const dc = await import('../src/dual-consensus.mjs');
const ingress = await import('../src/ingress.mjs');
const {
  isTelegramDurableInboxEnabled, sanitizeTelegramInboxUpdate,
  TELEGRAM_INBOX_MAX_ATTEMPTS,
} = await import('../src/telegram-inbox.mjs');
const { parseTelegramMedia } = await import('../src/telegram-media.mjs');
const { deliverReplyTarget } = await import('../src/reply-delivery.mjs');
const { isTelegramAlbumDoBufferEnabled } = await import('../src/telegram-album-buffer.mjs');
const { isGeminiFilesApiEnabled } = await import('../src/gemini-files.mjs');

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
        db.exec('SAVEPOINT tg_gaps_test');
        try {
          const result = fn();
          db.exec('RELEASE tg_gaps_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO tg_gaps_test');
          db.exec('RELEASE tg_gaps_test');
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

const vote = (answer) => JSON.stringify({ answer, confidence: 0.9, claims: [], uncertainties: [] });
const ageSession = (rig, id, msAgo = dc.CONSENSUS_DEADLINE_MS + 1000) => rig.db
  .prepare('UPDATE consensus_sessions SET updated_at=? WHERE session_id=?')
  .run(Date.now() - msAgo, id);

test('silent consensus: zero votes past deadline finalizes all_failed exactly once', () => {
  const rig = createRig();
  rig.state.createConsensusSession({ sessionId: 'tg-silent-0', question: 'q', replyTarget: 'telegram:12345:1' });
  // Not yet at deadline: sweep is a no-op.
  assert.deepEqual(rig.state.sweepExpiredConsensusSessions(Date.now()), []);
  ageSession(rig, 'tg-silent-0');
  const finals = rig.state.sweepExpiredConsensusSessions(Date.now());
  assert.equal(finals.length, 1);
  assert.equal(finals[0].outcome, 'all_failed');
  assert.equal(finals[0].swept, true);
  const row = rig.db.prepare('SELECT status, final_outcome, final_text FROM consensus_sessions WHERE session_id=?').get('tg-silent-0');
  assert.equal(row.status, 'done');
  assert.equal(row.final_outcome, 'all_failed');
  assert.ok(row.final_text.length > 10);
  // Second sweep: decision not repeated; undelivered final is
  // returned for delivery retry (swept=false), not re-decided.
  const again = rig.state.sweepExpiredConsensusSessions(Date.now());
  assert.equal(again.length, 1);
  assert.equal(again[0].swept, false);
  rig.state.markConsensusFinalDelivered('tg-silent-0');
  assert.deepEqual(rig.state.sweepExpiredConsensusSessions(Date.now()), []);
});

test('silent consensus: one vote then silence finalizes single_agent naming the missing peer', () => {
  const rig = createRig();
  rig.state.createConsensusSession({ sessionId: 'tg-silent-1', question: 'q', replyTarget: 'telegram:12345:2' });
  const waiting = rig.state.recordConsensusVote({
    sessionId: 'tg-silent-1', agent: 'muse', round: 1, ok: true,
    output: vote('The capital of Egypt is Cairo, its largest city.'),
  });
  assert.equal(waiting.action, 'wait');
  ageSession(rig, 'tg-silent-1');
  const finals = rig.state.sweepExpiredConsensusSessions(Date.now());
  assert.equal(finals.length, 1);
  assert.equal(finals[0].outcome, 'single_agent');
  assert.match(finals[0].text, /\[Muse\]/);
  assert.match(finals[0].text, /Instinct/);
});

test('silent consensus: disagreement past deadline decides without escalation round', () => {
  const rig = createRig();
  rig.state.createConsensusSession({ sessionId: 'tg-silent-2', question: 'q', replyTarget: 'telegram:12345:3' });
  // Insert disagreeing round-1 votes directly (recordConsensusVote
  // would escalate to round2 before the deadline).
  rig.db.prepare('UPDATE consensus_sessions SET votes_json=? WHERE session_id=?').run(JSON.stringify({
    muse: { ok: true, structured: true, answer: 'The price is 100 dollars exactly.', confidence: 0.9, round: 1 },
    instinct: { ok: true, structured: true, answer: 'The price is 250 dollars exactly.', confidence: 0.9, round: 1 },
  }), 'tg-silent-2');
  ageSession(rig, 'tg-silent-2');
  const finals = rig.state.sweepExpiredConsensusSessions(Date.now());
  assert.equal(finals.length, 1);
  assert.equal(finals[0].outcome, 'deadline_disagreed');
  assert.match(finals[0].text, /100/);
  assert.match(finals[0].text, /250/);
  const row = rig.db.prepare('SELECT status FROM consensus_sessions WHERE session_id=?').get('tg-silent-2');
  assert.equal(row.status, 'done', 'no round2 escalation after deadline');
});

test('swept consensus final delivers via outbox once; retry does not resend', async () => {
  const rig = createRig({ TELEGRAM_BOT_TOKEN: 'test-token' });
  rig.state.createConsensusSession({ sessionId: 'tg-silent-3', question: 'q', replyTarget: 'telegram:12345:4' });
  ageSession(rig, 'tg-silent-3');
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 7 } }), headers: { get: () => null } };
  };
  try {
    const first = await rig.state.deliverSweptConsensusFinals(Date.now());
    assert.equal(first.finals, 1);
    assert.equal(first.delivered, 1);
    assert.equal(sent.length, 1);
    const second = await rig.state.deliverSweptConsensusFinals(Date.now());
    assert.equal(second.finals, 0, 'delivered final closed');
    assert.equal(sent.length, 1, 'never resent');
  } finally { globalThis.fetch = orig; }
});

test('durable inbox gate exact-1; sanitize never stores phone or charge ids', () => {
  assert.equal(isTelegramDurableInboxEnabled({}), false);
  assert.equal(isTelegramDurableInboxEnabled({ TELEGRAM_DURABLE_INBOX: 'true' }), false);
  assert.equal(isTelegramDurableInboxEnabled({ TELEGRAM_DURABLE_INBOX: '1' }), true);
  assert.ok(MIGRATION_ORDER.includes('0015-telegram-inbox.sql'));
  const clean = sanitizeTelegramInboxUpdate({
    update_id: 42,
    message: {
      message_id: 5, chat: { id: 1001 }, from: { id: 99, first_name: 'Owner' },
      text: 'hello',
      contact: { phone_number: '+201000000000', vcard: 'BEGIN:VCARD', first_name: 'A', user_id: 7 },
      successful_payment: { total_amount: 500, currency: 'EGP', telegram_payment_charge_id: 'charge-9', provider_payment_charge_id: 'p-9' },
      location: { latitude: 30.05, longitude: 31.25 },
      poll: { question: 'ok?', options: [{ text: 'yes' }, { text: 'no' }] },
    },
  });
  const raw = JSON.stringify(clean);
  assert.ok(!raw.includes('+201000000000'), raw);
  assert.ok(!raw.includes('VCARD'), raw);
  assert.ok(!raw.includes('charge-9'), raw);
  assert.equal(clean.message.text, 'hello');
  assert.equal(clean.message.location.latitude, 30.05);
  assert.equal(clean.message.poll.options.length, 2);
  assert.equal(sanitizeTelegramInboxUpdate({ update_id: 1 }), null);
  assert.equal(sanitizeTelegramInboxUpdate(null), null);
});

test('durable inbox store/claim/complete/fail: duplicate, lease, backoff, dead-letter', () => {
  const rig = createRig();
  const now = 1_700_000_000_000;
  const update = {
    update_id: 9001,
    message: { message_id: 1, chat: { id: 1001 }, from: { id: 99 }, text: 'hi' },
  };
  assert.equal(rig.state.storeTelegramInboxUpdate(update, now).status, 'stored');
  assert.equal(rig.state.storeTelegramInboxUpdate(update, now).status, 'duplicate');
  assert.equal(rig.state.storeTelegramInboxUpdate({ message: update.message }, now).status, 'invalid');
  const claimed = rig.state.claimDueTelegramInbox(now, 10);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].update.message.text, 'hi');
  // Lease held: not reclaimable until expiry.
  assert.equal(rig.state.claimDueTelegramInbox(now + 1000, 10).length, 0);
  const failed = rig.state.failTelegramInboxUpdate(9001, new Error('boom'), now);
  assert.equal(failed.status, 'requeued');
  assert.ok(failed.next_attempt_at > now);
  assert.equal(rig.state.claimDueTelegramInbox(now + 1000, 10).length, 0, 'backoff respected');
  // Exhaust attempts -> dead_letter retained, never claimed again.
  let t = failed.next_attempt_at;
  for (let i = 1; i < TELEGRAM_INBOX_MAX_ATTEMPTS; i += 1) {
    const rows = rig.state.claimDueTelegramInbox(t, 10);
    assert.equal(rows.length, 1);
    const f = rig.state.failTelegramInboxUpdate(9001, new Error('boom'), t);
    t = f.next_attempt_at ?? t + 1;
  }
  const row = rig.db.prepare('SELECT status, attempts FROM telegram_inbox WHERE update_id=9001').get();
  assert.equal(row.status, 'dead_letter');
  assert.equal(row.attempts, TELEGRAM_INBOX_MAX_ATTEMPTS);
  assert.equal(rig.state.claimDueTelegramInbox(t + 10_000_000, 10).length, 0);
  // Complete deletes.
  rig.state.storeTelegramInboxUpdate({ ...update, update_id: 9002 }, now);
  assert.equal(rig.state.completeTelegramInboxUpdate(9002).deleted, 1);
});

test('webhook ack-fast only behind gate: stored before ack, drain processes, gate-off sync', async () => {
  const rig = createRig();
  let claimCalls = 0;
  const doState = new Proxy(rig.state, {
    get(target, prop) {
      if (prop === 'claimDueTelegramInbox') {
        return (...a) => { claimCalls += 1; return claimCalls === 1 ? [] : target.claimDueTelegramInbox(...a); };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const baseEnv = {
    TELEGRAM_WEBHOOK_SECRET: 'hook-secret',
    TELEGRAM_ALLOWED_CHAT_IDS: '1001',
    TELEGRAM_BOT_TOKEN: 'test-token',
    BRIDGE_STATE: { getByName: () => doState },
  };
  const request = () => new Request('https://bridge.example/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'hook-secret' },
    body: JSON.stringify({
      update_id: 9101,
      message: { message_id: 3, chat: { id: 9999 }, from: { id: 55 }, text: 'not owner' },
    }),
  });
  const waits = [];
  const ctx = { waitUntil: p => waits.push(Promise.resolve(p).catch(() => {})) };
  const res = await ingress.handleIngress(request(), { ...baseEnv, TELEGRAM_DURABLE_INBOX: '1' }, ctx);
  assert.equal(res.status, 200);
  // Acked with the update durably stored and not yet processed
  // (first drain claim was suppressed above).
  assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM telegram_inbox').get().c, 1);
  await Promise.all(waits);
  const drained = await ingress.drainTelegramInbox({ ...baseEnv, TELEGRAM_DURABLE_INBOX: '1' }, rig.state, Date.now());
  assert.equal(drained, 1);
  assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM telegram_inbox').get().c, 0);
  // Gate off: synchronous path, nothing stored.
  const res2 = await ingress.handleIngress(request(), baseEnv, ctx);
  assert.equal(res2.status, 200);
  assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM telegram_inbox').get().c, 0);
});

test('14-19.5MiB photo: parser retains reduced variant; vision falls back labelled', async () => {
  const media = parseTelegramMedia({
    photo: [
      { file_id: 'small', file_size: 100_000, width: 320, height: 240 },
      { file_id: 'mid', file_size: 10 * 1024 * 1024, width: 1600, height: 1200 },
      { file_id: 'big', file_size: 16 * 1024 * 1024, width: 4000, height: 3000 },
    ],
  });
  assert.equal(media.file_id, 'big');
  assert.equal(media.reduced_file_id, 'mid');
  assert.equal(media.reduced_file_size, 10 * 1024 * 1024);
  const noReduced = parseTelegramMedia({
    photo: [{ file_id: 'only-big', file_size: 16 * 1024 * 1024 }],
  });
  assert.equal(noReduced.reduced_file_id, undefined);

  const orig = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/getFile?')) {
      assert.match(target, /file_id=mid/);
      return Response.json({ ok: true, result: { file_path: 'photo/mid.jpg', file_size: 4 } });
    }
    if (target.includes('/file/bot')) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]));
    if (target.includes('generativelanguage.googleapis.com')) {
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Dashboard total is 12345 EGP exactly.' }] } }] });
    }
    return Response.json({ ok: true });
  };
  try {
    const big = new Uint8Array(15 * 1024 * 1024);
    big.set([0xff, 0xd8, 0xff, 0xe0]);
    const result = await ingress.processTelegramMediaBytes(
      { ...media, mime_type: 'image/jpeg' }, big,
      { GEMINI_API_KEY: 'test-key', TELEGRAM_BOT_TOKEN: 'test-token' },
    );
    assert.match(result.image_description, /^\[reduced-size copy\] Dashboard total is 12345/);
    assert.ok(!result.media_unreadable);
  } finally { globalThis.fetch = orig; }
});

test('friend screenshot: repetition + reasoning + [Bridge succeeded] + spoofed author never reach user', async () => {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), headers: { get: () => null } };
  };
  try {
    const sentence = 'الاستهلاك وصل ١٢ دولار الشهر ده.';
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'test-token' }, replyTarget: 'telegram:123:9',
      idempotencyKey: 'friend-shot', taskSummary: 'x', ok: true, provider: 'cohere',
      resultSummary: `[Bridge succeeded]\n<think>internal plan: repeat the sentence</think>\nReasoning: step one\nmore reasoning\n\n${sentence} ${sentence} ${sentence} ${sentence} ${sentence}`,
      body: { author: 'Muse' },
    });
    assert.equal(result.delivered, true);
    const text = sent.map(s => s.text).join('\n');
    assert.ok(!text.includes('[Bridge'), text);
    assert.ok(!text.includes('internal plan'), text);
    assert.ok(!text.includes('Reasoning'), text);
    assert.ok(!text.includes('[Muse]'), text);
    assert.equal(text.split('الاستهلاك').length - 1, 1, text);
  } finally { globalThis.fetch = orig; }
});

test('album + Files gates remain exact-1 default-off (no gate flipping)', () => {
  assert.equal(isTelegramAlbumDoBufferEnabled({}), false);
  assert.equal(isTelegramAlbumDoBufferEnabled({ TELEGRAM_ALBUM_AGGREGATION: '1' }), false);
  assert.equal(isGeminiFilesApiEnabled({}), false);
  assert.equal(isGeminiFilesApiEnabled({ GEMINI_FILES_API_ENABLED: 'true' }), false);
});
