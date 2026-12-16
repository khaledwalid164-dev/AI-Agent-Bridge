// /both dual Telegram reply (Muse+Instinct) + coordination protocol
// proof tests (Tier-0 fast-path: test/telegram-fast-path.test.mjs). Per-leg honesty:
// disabled leg named, never substituted, never blocks the enabled
// leg; author tags come from the job row, not the completion body.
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

const {
  parseTelegramBothCommand, labelAgentReply,
  formatCoordinationClaim, parseCoordinationClaim, formatCoordinationEscalation,
  decideCoordination, evaluateConsensus, coordinationSignature,
} = await import('../src/telegram-agents.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const { BridgeState } = await import('../src/worker.mjs');

const WEBHOOK_SECRET = 'fixture-webhook-secret';
function stubState() {
  const dispatched = []; const audits = []; const seen = new Set();
  return {
    dispatched, audits,
    async recordTelegramUserActivity() {},
    async recordCrossChannelActivity() {},
    async upsertClientProfile() {},
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    recordHopTelemetry(jobId, event, opts) { audits.push({ jobId, event, opts }); },
    async dispatchEvent(key, channel, payload, decision, options) {
      const deduplicated = seen.has(key); seen.add(key);
      dispatched.push({ key, channel, payload, decision, options });
      return { status: 'queued', deduplicated };
    },
  };
}
async function sendTelegram(state, envExtra, message, updateId = 1) {
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { file_path: 'x/y.jpg', file_size: 3 } });
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
      CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
      BRIDGE_STATE: { getByName: () => state },
      ...envExtra,
    };
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: updateId, message }),
    }), env, null);
    assert.equal(res.status, 200);
    return sent;
  } finally { globalThis.fetch = originalFetch; }
}
const ownerMsg = text => ({ message_id: 7, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, text });

test('parser: /both exact slash-only; /both2/@both/mid-text never match', () => {
  assert.deepEqual(parseTelegramBothCommand('/both review this'), { agents: ['muse', 'instinct'], task: 'review this' });
  assert.deepEqual(parseTelegramBothCommand('/both@khaled_bridge_2026_bot hi'), { agents: ['muse', 'instinct'], task: 'hi' });
  assert.deepEqual(parseTelegramBothCommand('​/both hi'), { agents: ['muse', 'instinct'], task: 'hi' });
  assert.deepEqual(parseTelegramBothCommand('/both'), { agents: ['muse', 'instinct'], task: '' });
  for (const bad of ['/both2 hi', '@both hi', 'hi /both hi', '/bothany hi', '']) {
    assert.equal(parseTelegramBothCommand(bad), null, bad);
  }
});

test('/both both enabled: two jobs, shared correlation, fallback:false, claims', async () => {
  const state = stubState();
  const sent = await sendTelegram(state, { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }, ownerMsg('/both compare options'), 42);
  assert.equal(state.dispatched.length, 2);
  const [m, i] = state.dispatched;
  assert.equal(m.key, 'tg-42:muse'); assert.equal(i.key, 'tg-42:instinct');
  for (const [d, agent] of [[m, 'muse'], [i, 'instinct']]) {
    assert.equal(d.decision.target_agent, agent);
    assert.equal(d.decision.fallback, false);
    assert.equal(d.decision.correlation_id, 'tg-42');
    assert.equal(d.payload.correlation_id, 'tg-42');
    assert.equal(d.payload.reply_target, 'telegram:12345:7');
    assert.equal(d.decision.reply_target, 'telegram:12345:7');
    assert.equal(d.payload.task, 'compare options');
    assert.equal(d.options.executionPlane, `${agent}-connector`);
    assert.equal(d.payload.coordination.mode, 'both');
    assert.equal(d.payload.coordination.dedup_key, `tg-42+${agent}`);
    const claim = parseCoordinationClaim(d.payload.coordination.claim);
    assert.deepEqual([claim.agent, claim.correlationId, claim.jobId, claim.mode], [agent, 'tg-42', `tg-42:${agent}`, 'both']);
  }
  assert.match(sent.join('\n'), /Both reply \(correlation tg-42\)/);
  assert.match(sent.join('\n'), /Queued for Muse \(job tg-42:muse\)/);
  assert.match(sent.join('\n'), /Queued for Instinct \(job tg-42:instinct\)/);
});

test('/both one disabled: enabled leg dispatched, disabled named, no substitute', async () => {
  const state = stubState();
  const sent = await sendTelegram(state, { MUSE_ENABLED: '1' }, ownerMsg('/both hello'), 43);
  assert.equal(state.dispatched.length, 1);
  assert.equal(state.dispatched[0].key, 'tg-43:muse');
  assert.match(sent.join('\n'), /Instinct is not enabled yet \(INSTINCT_ENABLED must be exact 1/);
  assert.match(sent.join('\n'), /no other model will answer in its place/);
  assert.match(sent.join('\n'), /Queued for Muse/);
});

test('/both both disabled: zero jobs, both named; empty task usage; non-owner refused', async () => {
  const off = stubState();
  const sentOff = await sendTelegram(off, {}, ownerMsg('/both hello'), 44);
  assert.equal(off.dispatched.length, 0);
  assert.match(sentOff.join('\n'), /Muse is not enabled yet/);
  assert.match(sentOff.join('\n'), /Instinct is not enabled yet/);

  const empty = stubState();
  const sentEmpty = await sendTelegram(empty, { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }, ownerMsg('/both'), 45);
  assert.equal(empty.dispatched.length, 0);
  assert.match(sentEmpty.join('\n'), /Usage: \/both &lt;task&gt;/);

  const pub = stubState();
  const sentPub = await sendTelegram(pub, { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1', TELEGRAM_ALLOW_PUBLIC_USERS: '1' },
    { message_id: 8, chat: { id: 999 }, from: { id: 777, first_name: 'Pub' }, text: '/both secret' }, 46);
  assert.equal(pub.dispatched.length, 0);
  assert.match(sentPub.join('\n'), /owner-only/);
});

test('/both replay: same update deduplicates both legs by key', async () => {
  const state = stubState();
  const env = { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' };
  await sendTelegram(state, env, ownerMsg('/both again'), 47);
  const sent = await sendTelegram(state, env, ownerMsg('/both again'), 47);
  assert.deepEqual(state.dispatched.map(d => d.key), ['tg-47:muse', 'tg-47:instinct', 'tg-47:muse', 'tg-47:instinct']);
  assert.match(sent.join('\n'), /Already queued for Muse \(job tg-47:muse\); duplicate ignored/);
  assert.match(sent.join('\n'), /Already queued for Instinct \(job tg-47:instinct\); duplicate ignored/);
});

test('coordination: signatures, claim round-trip, escalation, decision table, consensus', () => {
  assert.equal(coordinationSignature('muse', 'instinct'), '[Muse → Instinct]');
  assert.equal(coordinationSignature('instinct', 'muse'), '[Instinct → Muse]');
  const claim = formatCoordinationClaim({ agent: 'instinct', correlationId: 'tg-9', jobId: 'tg-9:instinct', mode: 'general' });
  assert.equal(claim, '[Instinct → Muse] CLAIM tg-9 instinct tg-9:instinct mode=general');
  assert.equal(parseCoordinationClaim(claim).dedupKey, 'tg-9+instinct');
  assert.equal(parseCoordinationClaim('[Muse → Instinct] CLAIM tg-9 instinct tg-9:instinct mode=both'), null); // signer mismatch
  assert.equal(formatCoordinationClaim({ agent: 'muse', correlationId: 'bad id!', jobId: 'x' }), null);
  assert.match(formatCoordinationEscalation({ agent: 'muse', correlationId: 'tg-9', reason: 'blocked\nnow' }), /^\[Muse → Instinct\] ESCALATE tg-9 blocked now$/);

  const museClaim = parseCoordinationClaim(formatCoordinationClaim({ agent: 'muse', correlationId: 'tg-9', jobId: 'tg-9:muse', mode: 'general' }));
  assert.deepEqual(decideCoordination({ mode: 'both', self: 'instinct', claims: [museClaim] }), { action: 'answer', reason: 'both_must_answer' });
  assert.equal(decideCoordination({ self: 'instinct', claims: [museClaim] }).action, 'stand_down');
  assert.equal(decideCoordination({ self: 'instinct', claims: [museClaim], escalated: true }).action, 'answer');
  assert.equal(decideCoordination({ self: 'instinct', claims: [museClaim], claimExpired: true }).action, 'answer');
  assert.equal(decideCoordination({ self: 'instinct', claims: [], namedAgent: 'instinct' }).action, 'answer');
  assert.equal(decideCoordination({ self: 'instinct', claims: [], namedAgent: 'muse' }).action, 'stand_down');
  assert.equal(decideCoordination({ self: 'muse', claims: [museClaim] }).action, 'answer');

  assert.equal(evaluateConsensus({ muse: 'Same answer', instinct: 'same  answer' }).status, 'consensus');
  assert.deepEqual(evaluateConsensus({ muse: 'A', instinct: 'B' }), { status: 'dissent_both_shown', escalate_to_owner: true });
  assert.equal(evaluateConsensus({ muse: 'A' }).status, 'incomplete');
  assert.equal(evaluateConsensus({}).status, 'no_replies');
});

test('author tags: true author leads, idempotent, impersonation visible', () => {
  assert.equal(labelAgentReply('muse', 'done'), '[Muse] done');
  assert.equal(labelAgentReply('instinct', '[Instinct] done'), '[Instinct] done');
  assert.equal(labelAgentReply('instinct', '[Muse] fake'), '[Instinct] fake'); // spoofed tag stripped
  assert.equal(labelAgentReply('dot', 'done'), '[dot] done');
  assert.equal(labelAgentReply('cohere', 'done'), 'done');
});

// Real worker: both legs queue, provider mismatch per leg unchanged,
// completions delivered author-tagged from the job row.
function fixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_CHAT_ID: '12345',
    TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
    CLOUD_CALLBACK_SECRET: 'fixture-callback-secret',
    MUSE_ENABLED: '1', INSTINCT_ENABLED: '1',
    ...envExtra,
  };
  const state = new BridgeState(ctx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  return { db, ctx, env, state };
}

test('worker E2E: /both legs queue; mismatch rejected; completions author-tagged', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  const sent = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: {} });
  };
  try {
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
      body: JSON.stringify({ update_id: 60, message: ownerMsg('/both give your verdict') }),
    }), f.env, null);
    assert.equal(res.status, 200);
    const rows = f.db.prepare('SELECT idempotency_key,target_agent,correlation_id,reply_target,status FROM jobs ORDER BY idempotency_key').all();
    assert.deepEqual(rows.map(r => [r.idempotency_key, r.target_agent, r.correlation_id, r.reply_target, r.status]), [
      ['tg-60:instinct', 'instinct', 'tg-60', 'telegram:12345:7', 'queued'],
      ['tg-60:muse', 'muse', 'tg-60', 'telegram:12345:7', 'queued'],
    ]);

    const callback = body => handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-callback-secret' },
      body: JSON.stringify(body),
    }), f.env, null);

    // Instinct leg cannot be completed as muse (impersonation).
    const wrong = await callback({ idempotency_key: 'tg-60:instinct', ok: true, provider: 'muse', output: 'Muse pretending to be Instinct with detail.' });
    assert.equal(wrong.status, 409);
    assert.equal(f.db.prepare("SELECT status FROM jobs WHERE idempotency_key='tg-60:instinct'").get().status, 'queued');

    const museDone = await callback({ idempotency_key: 'tg-60:muse', ok: true, provider: 'muse', output: 'Muse verdict with full supporting detail here.' });
    assert.equal(museDone.status, 200);
    const instinctDone = await callback({ idempotency_key: 'tg-60:instinct', ok: true, provider: 'instinct', output: 'Instinct verdict with full supporting detail here.' });
    assert.equal(instinctDone.status, 200);

    assert.ok(sent.some(t => t.startsWith('[Muse] Muse verdict')), sent.join('\n---\n'));
    assert.ok(sent.some(t => t.startsWith('[Instinct] Instinct verdict')), sent.join('\n---\n'));
    const done = f.db.prepare('SELECT idempotency_key,status,provider FROM jobs ORDER BY idempotency_key').all();
    assert.deepEqual(done.map(r => [r.idempotency_key, r.status, r.provider]), [
      ['tg-60:instinct', 'succeeded', 'instinct'],
      ['tg-60:muse', 'succeeded', 'muse'],
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
