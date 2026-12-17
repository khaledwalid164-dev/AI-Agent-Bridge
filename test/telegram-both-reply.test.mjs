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
  const dispatched = []; const audits = []; const seen = new Set(); const sessions = [];
  return {
    dispatched, audits, sessions,
    async createConsensusSession(s) { sessions.push(s); return { created: true, ...s }; },
    async recordConsensusVote() { return { action: 'wait' }; },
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

test('/both both enabled: two fixed dual consensus jobs, fallback:false, never expands to trio/quad', async () => {
  const state = stubState();
  const sent = await sendTelegram(state, {
    DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1',
    DOT_CONSENSUS_ENABLED: '1', DOT_ENABLED: '1',
    CHATGPT_CONSENSUS_ENABLED: '1', CHATGPT_ENABLED: '1',
  }, ownerMsg('/both compare options'), 42);
  assert.equal(state.dispatched.length, 2);
  const [m, i] = state.dispatched;
  assert.equal(m.key, 'tg-42:dual:muse:r1'); assert.equal(i.key, 'tg-42:dual:instinct:r1');
  for (const [d, agent] of [[m, 'muse'], [i, 'instinct']]) {
    assert.equal(d.decision.target_agent, agent);
    assert.equal(d.decision.fallback, false);
    assert.deepEqual(d.payload.consensus.participants, ['muse', 'instinct']);
    assert.equal(d.options.executionPlane, `${agent}-connector`);
  }
  assert.match(sent.join('\n'), /بالتوازي/);
  assert.match(sent.join('\n'), /\(2: muse\+instinct\)/);
  assert.match(sent.join('\n'), /Note: \/both fixes participants to \[muse, instinct\]/);
});

test('/both gated off or partial: refuses naming DUAL_CONSENSUS_ENABLED, zero jobs, no single-leg bypass', async () => {
  const partial = stubState();
  const sentPartial = await sendTelegram(partial, { MUSE_ENABLED: '1' }, ownerMsg('/both hello'), 43);
  assert.equal(partial.dispatched.length, 0);
  assert.match(sentPartial.join('\n'), /DUAL_CONSENSUS_ENABLED=1/);
  assert.match(sentPartial.join('\n'), /No task was dispatched/);

  const bothOnNoConsensus = stubState();
  const sentNoGate = await sendTelegram(bothOnNoConsensus, { MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }, ownerMsg('/both hello'), 48);
  assert.equal(bothOnNoConsensus.dispatched.length, 0);
  assert.match(sentNoGate.join('\n'), /DUAL_CONSENSUS_ENABLED=1/);
});

test('/both both disabled: zero jobs, DUAL_CONSENSUS_ENABLED named; empty task usage; non-owner refused', async () => {
  const off = stubState();
  const sentOff = await sendTelegram(off, {}, ownerMsg('/both hello'), 44);
  assert.equal(off.dispatched.length, 0);
  assert.match(sentOff.join('\n'), /DUAL_CONSENSUS_ENABLED=1/);
  assert.match(sentOff.join('\n'), /MUSE_ENABLED=1/);
  assert.match(sentOff.join('\n'), /INSTINCT_ENABLED=1/);

  const empty = stubState();
  const sentEmpty = await sendTelegram(empty, { DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }, ownerMsg('/both'), 45);
  assert.equal(empty.dispatched.length, 0);
  assert.match(sentEmpty.join('\n'), /Usage: \/both &lt;question&gt;/);

  const pub = stubState();
  const sentPub = await sendTelegram(pub, { DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1', TELEGRAM_ALLOW_PUBLIC_USERS: '1' },
    { message_id: 8, chat: { id: 999 }, from: { id: 777, first_name: 'Pub' }, text: '/both secret' }, 46);
  assert.equal(pub.dispatched.length, 0);
  assert.match(sentPub.join('\n'), /owner-only/);
});

test('/both replay: same update deduplicates consensus legs by key', async () => {
  const state = stubState();
  const env = { DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' };
  await sendTelegram(state, env, ownerMsg('/both again'), 47);
  await sendTelegram(state, env, ownerMsg('/both again'), 47);
  assert.deepEqual(state.dispatched.map(d => d.key), ['tg-47:dual:muse:r1', 'tg-47:dual:instinct:r1', 'tg-47:dual:muse:r1', 'tg-47:dual:instinct:r1']);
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

test('worker E2E: /both consensus legs queue; mismatch rejected; agreed reply preserves author tag', async () => {
  const f = fixture({ DUAL_CONSENSUS_ENABLED: '1' });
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
    const rows = f.db.prepare('SELECT idempotency_key,target_agent,reply_target,status FROM jobs ORDER BY idempotency_key').all();
    assert.deepEqual(rows.map(r => [r.idempotency_key, r.target_agent, r.reply_target, r.status]), [
      ['tg-60:dual:instinct:r1', 'instinct', null, 'queued'],
      ['tg-60:dual:muse:r1', 'muse', null, 'queued'],
    ]);

    const callback = body => handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-callback-secret' },
      body: JSON.stringify(body),
    }), f.env, null);

    // Instinct leg cannot be completed as muse (impersonation).
    const wrong = await callback({ idempotency_key: 'tg-60:dual:instinct:r1', ok: true, provider: 'muse', output: 'Muse pretending to be Instinct with detail.' });
    assert.equal(wrong.status, 409);
    assert.equal(f.db.prepare("SELECT status FROM jobs WHERE idempotency_key='tg-60:dual:instinct:r1'").get().status, 'queued');

    const voteJson = (answer, confidence = 0.9) => JSON.stringify({ answer, confidence, claims: [], uncertainties: [] });
    const museDone = await callback({ idempotency_key: 'tg-60:dual:muse:r1', ok: true, provider: 'muse', output: voteJson('Cairo is the capital and largest city of Egypt.') });
    assert.equal(museDone.status, 200);
    const instinctDone = await callback({ idempotency_key: 'tg-60:dual:instinct:r1', ok: true, provider: 'instinct', output: voteJson('The capital of Egypt is Cairo, its largest city.') });
    assert.equal(instinctDone.status, 200);

    assert.ok(sent.some(t => t.startsWith('[Muse] Cairo is the capital')), sent.join('\n---\n'));
    const done = f.db.prepare('SELECT idempotency_key,status,provider FROM jobs ORDER BY idempotency_key').all();
    assert.deepEqual(done.map(r => [r.idempotency_key, r.status, r.provider]), [
      ['tg-60:dual:instinct:r1', 'succeeded', 'instinct'],
      ['tg-60:dual:muse:r1', 'succeeded', 'muse'],
    ]);
  } finally { globalThis.fetch = originalFetch; }
});
