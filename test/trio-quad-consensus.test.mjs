// Trio/quad consensus proof: dot + ChatGPT participants, exact-'1'
// gate pairs default-off, fallback:false, no impersonation (provider
// must equal target, mesh/daemon never answer chatgpt consensus jobs),
// structured votes, majority decides with dissent shown, no majority
// escalates once then honest all-views, audit carries the roster.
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

const dc = await import('../src/dual-consensus.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const { isCloudEligible, executeOnCloud } = await import('../src/cloud-executor.mjs');

const DUAL = { DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' };
const TRIO = { ...DUAL, DOT_CONSENSUS_ENABLED: '1', DOT_ENABLED: '1' };
const QUAD = { ...TRIO, CHATGPT_CONSENSUS_ENABLED: '1', CHATGPT_ENABLED: '1' };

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
    CF_WEBHOOK_SHARED_SECRET: 'test-secret',
    TELEGRAM_WEBHOOK_SECRET: 'test-tg-secret',
    TELEGRAM_BOT_TOKEN: 'test-bot-token',
    CLOUD_CALLBACK_SECRET: 'fixture-callback-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '12345', ...envExtra,
  };
  const state = new BridgeState(ctx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  return { db, ctx, env, state };
}

const vote = (answer, confidence = 0.9) => JSON.stringify({ answer, confidence, claims: [], uncertainties: [] });
const CAIRO_A = 'The capital of Egypt is Cairo, its largest city.';
const CAIRO_B = 'Cairo is the capital and largest city of Egypt.';
const CAIRO_C = 'Egypt capital city is Cairo, the largest city in Egypt.';
const ALEX = 'Alexandria is the capital and largest city of Egypt entirely.';

test('gates: participants exact-1 pairs, default-off, no silent reduction', () => {
  assert.deepEqual(dc.consensusParticipants({}), []);
  assert.deepEqual(dc.consensusParticipants(DUAL), ['muse', 'instinct']);
  assert.deepEqual(dc.consensusParticipants(TRIO), ['muse', 'instinct', 'dot']);
  assert.deepEqual(dc.consensusParticipants(QUAD), ['muse', 'instinct', 'dot', 'chatgpt']);
  // ChatGPT can join without dot; one gate of a pair is never enough.
  assert.deepEqual(dc.consensusParticipants({ ...DUAL, CHATGPT_CONSENSUS_ENABLED: '1', CHATGPT_ENABLED: '1' }), ['muse', 'instinct', 'chatgpt']);
  assert.deepEqual(dc.consensusParticipants({ ...DUAL, DOT_CONSENSUS_ENABLED: '1' }), ['muse', 'instinct']);
  assert.deepEqual(dc.consensusParticipants({ ...QUAD, CHATGPT_ENABLED: 'true' }), ['muse', 'instinct', 'dot']);
  assert.equal(dc.isConsensusModeEnabled('trio', DUAL), false);
  assert.equal(dc.isConsensusModeEnabled('trio', TRIO), true);
  assert.equal(dc.isConsensusModeEnabled('quad', TRIO), false);
  assert.equal(dc.isConsensusModeEnabled('quad', QUAD), true);
});

test('parser + job ids: /trio /quad exact names only', () => {
  assert.deepEqual(dc.parseConsensusCommand('/trio what?'), { mode: 'trio', word: 'trio', task: 'what?' });
  assert.deepEqual(dc.parseConsensusCommand('/quad@BridgeBot what?', 'BridgeBot'), { mode: 'quad', word: 'quad', task: 'what?' });
  assert.equal(dc.parseConsensusCommand('/triox what?'), null);
  assert.equal(dc.parseConsensusCommand('say /quad what?'), null);
  assert.deepEqual(dc.parseConsensusJobId('tg-9:dual:chatgpt:r2'), { sessionId: 'tg-9', agent: 'chatgpt', round: 2 });
  assert.equal(dc.parseConsensusJobId('tg-9:dual:codex:r1'), null);
});

test('majority math: 2/3 and 3/4 decide, 2/4 never, numeric conflict excluded', () => {
  const v = a => dc.parseConsensusVote(vote(a));
  const trio = dc.evaluateMultiConsensus({ muse: v(CAIRO_A), instinct: v(CAIRO_B), dot: v(ALEX) }, ['muse', 'instinct', 'dot']);
  assert.equal(trio.agreed, true);
  assert.deepEqual(trio.majority, ['muse', 'instinct']);
  assert.deepEqual(trio.dissent, ['dot']);
  const quad22 = dc.evaluateMultiConsensus(
    { muse: v(CAIRO_A), instinct: v(CAIRO_B), dot: v(ALEX), chatgpt: { ok: false, reason: 'agent_failed' } },
    ['muse', 'instinct', 'dot', 'chatgpt']);
  assert.equal(quad22.agreed, false);
  assert.equal(quad22.reason, 'no_majority');
  const quad3 = dc.evaluateMultiConsensus(
    { muse: v(CAIRO_A), instinct: v(CAIRO_B), dot: v(CAIRO_C), chatgpt: v(ALEX) },
    ['muse', 'instinct', 'dot', 'chatgpt']);
  assert.equal(quad3.agreed, true);
  assert.deepEqual(quad3.majority, ['muse', 'instinct', 'dot']);
  const numeric = dc.evaluateMultiConsensus(
    { muse: v('Water boils at 100 degrees Celsius at sea level.'), instinct: v('At sea level water boils at 100 degrees Celsius.'), dot: v('Water boils at 90 degrees Celsius at sea level.') },
    ['muse', 'instinct', 'dot']);
  assert.deepEqual(numeric.majority, ['muse', 'instinct']);
  assert.deepEqual(numeric.dissent, ['dot']);
});

test('session trio: early majority decides, dissent shown, late vote ignored, audit roster', () => {
  const f = fixture();
  f.state.createConsensusSession({ sessionId: 'tg-t1', question: 'q', replyTarget: 'telegram:12345:1', participants: ['muse', 'instinct', 'dot'] });
  assert.equal(f.state.recordConsensusVote({ sessionId: 'tg-t1', agent: 'dot', round: 1, ok: true, output: vote(ALEX) }).action, 'wait');
  assert.equal(f.state.recordConsensusVote({ sessionId: 'tg-t1', agent: 'muse', round: 1, ok: true, output: vote(CAIRO_A) }).action, 'wait');
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-t1', agent: 'instinct', round: 1, ok: true, output: vote(CAIRO_B) });
  assert.equal(fin.action, 'final');
  assert.equal(fin.outcome, 'majority');
  assert.match(fin.text, /Muse \+ Instinct متفقين \(أغلبية 2\/3/);
  assert.match(fin.text, /رأي مخالف — dot/);
  assert.match(fin.text, /Alexandria/);
  assert.equal(f.state.recordConsensusVote({ sessionId: 'tg-t1', agent: 'dot', round: 1, ok: true, output: vote(CAIRO_C) }).action, 'ignore');
  const decided = f.db.prepare("SELECT detail FROM audit_events WHERE event_type='consensus_decided'").get();
  assert.match(decided.detail, /dot/);
});

test('session quad: no majority escalates with all answers, then honest all-views', () => {
  const f = fixture();
  const participants = ['muse', 'instinct', 'dot', 'chatgpt'];
  f.state.createConsensusSession({ sessionId: 'tg-q1', question: 'q', replyTarget: 'telegram:12345:2', participants });
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'muse', round: 1, ok: true, output: vote('Use method Alpha for this reaction entirely.') });
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'instinct', round: 1, ok: true, output: vote('Method Beta is correct, never Alpha here.') });
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'dot', round: 1, ok: true, output: vote('Gamma route wins for this reaction instead.') });
  const esc = f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'chatgpt', round: 1, ok: true, output: vote('Delta approach is the only safe route.') });
  assert.equal(esc.action, 'escalate');
  assert.deepEqual(Object.keys(esc.answers).sort(), ['chatgpt', 'dot', 'instinct', 'muse']);
  const task2 = dc.buildConsensusTask({ agent: 'chatgpt', question: 'q', round: 2, participants, ownAnswer: esc.answers.chatgpt, peerAnswers: esc.answers });
  assert.match(task2, /You are ChatGPT/);
  assert.match(task2, /dot round-1 answer/);
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'muse', round: 2, ok: true, output: vote('Still Alpha after reviewing every peer answer.') });
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'instinct', round: 2, ok: true, output: vote('Still Beta, peer reasoning remains wrong.') });
  f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'dot', round: 2, ok: true, output: vote('Gamma still, peers missed the constraint.') });
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-q1', agent: 'chatgpt', round: 2, ok: true, output: vote('Delta remains the only safe route here.') });
  assert.equal(fin.outcome, 'disagreed');
  for (const name of ['Muse', 'Instinct', 'dot', 'ChatGPT']) assert.match(fin.text, new RegExp(`رأي ${name}`));
});

test('session quad: single survivor labeled, all-fail honest, outsider vote rejected', () => {
  const f = fixture();
  const participants = ['muse', 'instinct', 'dot', 'chatgpt'];
  f.state.createConsensusSession({ sessionId: 'tg-q2', question: 'q', replyTarget: 'telegram:12345:3', participants });
  assert.equal(f.state.recordConsensusVote({ sessionId: 'tg-q2', agent: 'codex', round: 1, ok: true, output: vote(CAIRO_A) }).reason, 'bad_vote');
  f.state.recordConsensusVote({ sessionId: 'tg-q2', agent: 'muse', round: 1, ok: false, output: '' });
  f.state.recordConsensusVote({ sessionId: 'tg-q2', agent: 'instinct', round: 1, ok: false, output: '' });
  f.state.recordConsensusVote({ sessionId: 'tg-q2', agent: 'chatgpt', round: 1, ok: false, output: '' });
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-q2', agent: 'dot', round: 1, ok: true, output: vote('dot answer with full supporting detail.') });
  assert.equal(fin.outcome, 'single_agent');
  assert.match(fin.text, /رد dot بس/);
  assert.match(fin.text, /مش اتفاق جماعي/);
});

async function telegramUpdate(f, text, updateId) {
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    return Response.json({ ok: true, result: { message_id: 99 } });
  };
  try {
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-tg-secret' },
      body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, chat: { id: 12345 }, from: { id: 12345, first_name: 'Khaled' }, text } }),
    });
    const res = await handleIngress(req, f.env, { waitUntil() {} });
    return { res, sent };
  } finally { globalThis.fetch = origFetch; }
}

test('ingress: /quad dispatches 4 fallback:false handoffs; /trio disabled dispatches none', async () => {
  const f = fixture(QUAD);
  f.state.setControlMode('RUNNING');
  await telegramUpdate(f, '/quad What is the capital of Egypt?', 701);
  const jobs = f.db.prepare('SELECT idempotency_key,target_agent,execution_plane,reply_target,decision_json,handoff_expires_at FROM jobs ORDER BY target_agent').all();
  assert.deepEqual(jobs.map(j => j.target_agent), ['chatgpt', 'dot', 'instinct', 'muse']);
  for (const j of jobs) {
    assert.equal(j.execution_plane, `${j.target_agent}-connector`);
    assert.equal(j.reply_target, null);
    assert.equal(JSON.parse(j.decision_json).fallback, false);
    assert.ok(j.handoff_expires_at > Date.now());
  }
  const session = f.db.prepare('SELECT participants_json,status FROM consensus_sessions').get();
  assert.deepEqual(JSON.parse(session.participants_json), ['muse', 'instinct', 'dot', 'chatgpt']);

  const g = fixture(DUAL);
  const { sent } = await telegramUpdate(g, '/trio What is the capital of Egypt?', 702);
  assert.equal(g.db.prepare('SELECT COUNT(*) AS c FROM jobs').get().c, 0);
  assert.match(JSON.stringify(sent), /not silently reduced/);
});

test('chatgpt leg: daemon cannot claim, mesh cannot answer, provider must be chatgpt', async () => {
  const f = fixture(QUAD);
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tg-x:dual:chatgpt:r1', 'telegram',
    { task: 'q', target_agent: 'chatgpt', execution_plane: 'chatgpt-connector', consensus: { session_id: 'tg-x', round: 1 } },
    { mode: 'router', source: 'telegram', task: 'q', target_agent: 'chatgpt', fallback: false, untrusted_source: false },
    { executionPlane: 'chatgpt-connector' });
  assert.equal(f.state.claimNextJob({}), null);
  assert.equal(f.state.claimJobForCloud('tg-x:dual:chatgpt:r1'), null);
  assert.equal(isCloudEligible({ targetAgent: 'chatgpt', daemonsConnected: 0, env: { GEMINI_API_KEY: 'x' }, fallback: false, forceCloudFallback: true, consensus: true }), false);
  await assert.rejects(
    executeOnCloud({ env: {}, job: { target_agent: 'chatgpt', fallback: false, execution_plane: 'chatgpt-connector', consensus: { session_id: 'tg-x' }, task: 'q' } }),
    /external handoff only/);
  const wrong = f.state.completeExternalHandoff('tg-x:dual:chatgpt:r1',
    { ok: true, provider: 'muse', execution_plane: 'chatgpt-connector', output: vote(CAIRO_A) });
  assert.equal(wrong.updated, false);
  assert.equal(wrong.reason, 'provider_mismatch');
  const right = f.state.completeExternalHandoff('tg-x:dual:chatgpt:r1',
    { ok: true, provider: 'chatgpt', execution_plane: 'chatgpt-connector', output: vote(CAIRO_A) });
  assert.equal(right.updated, true);
});

test('E2E quad: 3 agreeing callbacks deliver one majority reply; 4th cannot re-decide', async () => {
  const f = fixture(QUAD);
  f.state.setControlMode('RUNNING');
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(opts.body).text);
    return Response.json({ ok: true, result: { message_id: 99 } });
  };
  try {
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-tg-secret' },
      body: JSON.stringify({ update_id: 703, message: { message_id: 703, chat: { id: 12345 }, from: { id: 12345, first_name: 'Khaled' }, text: '/quad What is the capital of Egypt?' } }),
    });
    assert.equal((await handleIngress(req, f.env, { waitUntil() {} })).status, 200);
    const callback = body => handleIngress(new Request('https://bridge.example/jobs/cloud-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-callback-secret' },
      body: JSON.stringify(body),
    }), f.env, { waitUntil() {} });
    // ChatGPT leg cannot be completed by muse (impersonation).
    assert.equal((await callback({ idempotency_key: 'tg-703:dual:chatgpt:r1', ok: true, provider: 'muse', output: vote(CAIRO_A) })).status, 409);
    await callback({ idempotency_key: 'tg-703:dual:muse:r1', ok: true, provider: 'muse', output: vote(CAIRO_A) });
    await callback({ idempotency_key: 'tg-703:dual:instinct:r1', ok: true, provider: 'instinct', output: vote(CAIRO_B) });
    const third = await callback({ idempotency_key: 'tg-703:dual:dot:r1', ok: true, provider: 'dot', output: vote(CAIRO_C) });
    assert.equal((await third.json()).consensus.outcome, 'majority');
    const fourth = await callback({ idempotency_key: 'tg-703:dual:chatgpt:r1', ok: true, provider: 'chatgpt', output: vote(ALEX) });
    assert.equal((await fourth.json()).consensus.action, 'ignore');
    const finals = sent.filter(t => t.includes('متفقين'));
    assert.equal(finals.length, 1);
    assert.match(finals[0], /أغلبية 3\/4/);
    assert.match(finals[0], /ChatGPT/);
  } finally { globalThis.fetch = origFetch; }
});
