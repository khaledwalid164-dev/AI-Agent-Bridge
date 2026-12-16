// Track D post-638281d1 gaps: author binding on cloud/parse-mode/
// media-caption paths, inbox+album lease fencing, consensus
// undelivered wake + roster fallback, photo reduced-variant
// selection, pair round-trip challenge binding, gate-name docs.
// Code-only: no deploy, gates stay exact-'1' default-off, prod 014b835.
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

const { BridgeState } = await import('../src/worker.mjs');
const dc = await import('../src/dual-consensus.mjs');
const { deliverReplyTarget } = await import('../src/reply-delivery.mjs');
const { parseTelegramMedia } = await import('../src/telegram-media.mjs');
const { sanitizeTelegramAlbumMessage } = await import('../src/telegram-album-buffer.mjs');
const { buildMeshEnvelope, buildPairReplyEnvelope, verifyPairRoundTrip } = await import('../src/mesh-consensus.mjs');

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
        db.exec('SAVEPOINT trackd_test');
        try {
          const result = fn();
          db.exec('RELEASE trackd_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO trackd_test');
          db.exec('RELEASE trackd_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, env);
  return { db, state, pending, getAlarm: () => alarmAt };
}

async function captureTelegram(deliverArgs) {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(init.body instanceof FormData
      ? { caption: init.body.get('caption') }
      : JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), headers: { get: () => null } };
  };
  try {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 't' }, replyTarget: 'telegram:123:9',
      idempotencyKey: 'k', taskSummary: 'x', ok: true, provider: 'gemini',
      ...deliverArgs,
    });
    assert.equal(result.delivered, true);
    return sent;
  } finally { globalThis.fetch = orig; }
}

test('author: cloud agents tagged, spoofed leading tag demoted, parse_mode + caption bound', async () => {
  for (const [agent, tag] of [['gemini', '[Gemini]'], ['antigravity-cloud', '[Antigravity]'], ['workers-ai', '[Workers-AI]']]) {
    const sent = await captureTelegram({ resultSummary: '[Muse] hello', trustedAuthorAgent: agent });
    assert.ok(sent[0].text.startsWith(tag), `${agent}: ${sent[0].text}`);
  }
  const plain = await captureTelegram({
    resultSummary: 'hello', body: { parse_mode: 'MarkdownV2', author: 'Muse' }, trustedAuthorAgent: 'gemini',
  });
  assert.ok(plain[0].text.startsWith('[Gemini]'), plain[0].text);
  const media = await captureTelegram({
    resultSummary: 'x', trustedAuthorAgent: 'workers-ai',
    body: { media_reply: { kind: 'photo', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png', caption: '[Bridge succeeded] <think>plan</think>Rendered' } },
  });
  assert.ok(media[0].caption.startsWith('[Workers-AI]'), media[0].caption);
  assert.ok(!media[0].caption.includes('[Bridge'), media[0].caption);
  assert.ok(!media[0].caption.includes('plan'), media[0].caption);
  // mcp cloud-execution deliveries must pass the trusted author.
  const mcp = readFileSync(new URL('../src/mcp.mjs', import.meta.url), 'utf8');
  assert.ok((mcp.match(/trustedAuthorAgent: completeResult\.target_agent/g) ?? []).length >= 3);
});

test('inbox lease fencing: stale drain cannot delete or requeue a reclaimed row', () => {
  const rig = createRig();
  const t0 = Date.now();
  const update = { update_id: 9101, message: { message_id: 1, chat: { id: 123 }, from: { id: 7 }, text: 'hi' } };
  assert.equal(rig.state.storeTelegramInboxUpdate(update, t0).status, 'stored');
  const first = rig.state.claimDueTelegramInbox(t0, 10);
  assert.equal(first.length, 1);
  const second = rig.state.claimDueTelegramInbox(first[0].lease_until + 1, 10);
  assert.equal(second.length, 1);
  assert.notEqual(second[0].lease_until, first[0].lease_until);
  assert.deepEqual(rig.state.completeTelegramInboxUpdate(9101, first[0].lease_until), { deleted: 0, fenced: true });
  assert.equal(rig.state.failTelegramInboxUpdate(9101, new Error('stale'), Date.now(), first[0].lease_until).status, 'fenced');
  assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM telegram_inbox').get().c, 1);
  assert.equal(rig.state.completeTelegramInboxUpdate(9101, second[0].lease_until).deleted, 1);
});

test('album lease fencing + photo sizes keep largest and largest <=14MiB', () => {
  const rig = createRig();
  const t0 = Date.now();
  const MiB = 1024 * 1024;
  const photo = [18, 1, 10, 15, 16, 17].map((mb, i) => ({ file_id: `f${mb}`, file_size: mb * MiB, width: 100 + i, height: 100 }));
  const message = { message_id: 5, media_group_id: 'g1', chat: { id: 123 }, from: { id: 7 }, photo };
  const sanitized = sanitizeTelegramAlbumMessage(message);
  const sizes = sanitized.photo.map(p => p.file_size / MiB);
  assert.ok(sizes.includes(18), `largest kept: ${sizes}`);
  assert.ok(sizes.includes(10), `reduced variant kept: ${sizes}`);
  const media = parseTelegramMedia(message);
  assert.equal(media.file_id, 'f18');
  assert.equal(media.reduced_file_id, 'f10');
  const buffered = rig.state.bufferTelegramAlbumItem({ updateId: 9201, message, windowMs: 250, now: t0 });
  assert.equal(buffered.status, 'buffered');
  const first = rig.state.claimDueTelegramAlbums(t0 + 250, 10);
  assert.equal(first.length, 1);
  const second = rig.state.claimDueTelegramAlbums(first[0].lease_until + 1, 10);
  assert.equal(second.length, 1);
  assert.equal(rig.state.completeTelegramAlbumFlush(first[0].album_key, first[0].lease_until), false);
  assert.equal(rig.state.failTelegramAlbumFlush(first[0].album_key, new Error('stale'), Date.now(), first[0].lease_until).status, 'fenced');
  assert.equal(rig.state.completeTelegramAlbumFlush(second[0].album_key, second[0].lease_until), true);
});

test('consensus: all-unknown roster falls back to dual; undelivered final wakes alarm', async () => {
  const rig = createRig();
  rig.state.createConsensusSession({ sessionId: 'tg-trackd-1', question: 'q', replyTarget: 'telegram:12345:1' });
  rig.db.prepare("UPDATE consensus_sessions SET participants_json=?, updated_at=? WHERE session_id=?")
    .run(JSON.stringify(['unknown-a', 'unknown-b']), Date.now() - dc.CONSENSUS_DEADLINE_MS - 1000, 'tg-trackd-1');
  const finals = rig.state.sweepExpiredConsensusSessions(Date.now());
  assert.equal(finals.length, 1);
  assert.deepEqual(finals[0].participants, ['muse', 'instinct']);
  assert.ok(finals[0].text.includes('Muse'), finals[0].text);
  const now = Date.now();
  await rig.state.reconcileAlarm(now);
  const alarmAt = rig.getAlarm();
  assert.ok(alarmAt != null && alarmAt - now <= 61_000, `undelivered wake within 60s floor: ${alarmAt - now}`);
});

test('pair round-trip: challenge+hash binding strict mode, still never live', async () => {
  const env = {
    MESH_MUSE_SIGNING_SECRET: 'fixture-muse-a',
    MESH_DOT_SIGNING_SECRET: 'fixture-dot-b',
    MESH_INSTINCT_SIGNING_SECRET: 'fixture-instinct-c',
    MESH_CHATGPT_SIGNING_SECRET: 'fixture-chatgpt-d',
  };
  const NOW = 1_800_000_000_000;
  const challenge = 'challenge-nonce-0123456789abcdef';
  const question = await buildMeshEnvelope({
    correlationId: 'pair-trackd', kind: 'question', from: 'muse', to: 'dot',
    lamport: 3, round: 1, payload: { text: 'ping?', challenge }, nowMs: NOW, env,
  });
  const reply = await buildPairReplyEnvelope(question, { payload: { output: 'pong' }, nowMs: NOW + 1000, env });
  const proof = await verifyPairRoundTrip(question, reply, env, { nowMs: NOW + 2000, requireBinding: true });
  assert.equal(proof.ok, true);
  assert.equal(proof.binding, 'challenge+question-hash');
  assert.equal(proof.live, false);
  // Unbound reply: correlation-only proof, strict mode rejects.
  const unbound = await buildMeshEnvelope({
    correlationId: 'pair-trackd', kind: 'vote', from: 'dot', to: 'muse',
    lamport: 4, round: 1, payload: { output: 'pong' }, nowMs: NOW + 1000, env,
  });
  assert.equal((await verifyPairRoundTrip(question, unbound, env, { nowMs: NOW + 2000 })).binding, 'correlation-only');
  assert.equal((await verifyPairRoundTrip(question, unbound, env, { nowMs: NOW + 2000, requireBinding: true })).reason, 'binding_required');
  // Reply bound to a different question cannot re-pair.
  const other = await buildMeshEnvelope({
    correlationId: 'pair-trackd', kind: 'question', from: 'muse', to: 'dot',
    lamport: 3, round: 1, payload: { text: 'different?', challenge }, nowMs: NOW, env,
  });
  assert.equal((await verifyPairRoundTrip(other, reply, env, { nowMs: NOW + 2000, requireBinding: true })).ok, false);
  await assert.rejects(buildPairReplyEnvelope(unbound, { env }), /challenge/);
});

test('gate names documented in .env.example, all default-off', () => {
  const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  for (const name of ['MUSE_ENABLED', 'DOT_ENABLED', 'DUAL_CONSENSUS_ENABLED', 'DOT_CONSENSUS_ENABLED',
    'CHATGPT_ENABLED', 'CHATGPT_CONSENSUS_ENABLED', 'MESH_CONSENSUS_ENABLED',
    'AGENT_MESH_ROUTING_ENABLED', 'PUBLIC_REACH_ENABLED', 'TELEGRAM_DURABLE_INBOX']) {
    assert.match(example, new RegExp(`^${name}=$`, 'm'), name);
  }
});
