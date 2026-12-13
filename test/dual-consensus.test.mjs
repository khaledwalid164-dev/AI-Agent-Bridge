// Dual Muse+Instinct consensus proof: gates fail-closed, independent
// parallel votes, deterministic agreement, numeric-conflict escalation,
// honest disagreement/single-agent, exactly-one final reply, audit.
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
    CF_WEBHOOK_SHARED_SECRET: 'test-shared-secret', CLOUD_CALLBACK_SECRET: 'test-callback-secret',
    TELEGRAM_BOT_TOKEN: 'test-bot-token', TELEGRAM_WEBHOOK_SECRET: 'test-tg-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '12345', ...envExtra,
  };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

const vote = (answer, confidence = 0.9) => JSON.stringify({ answer, confidence, claims: [], uncertainties: [] });

test('gates: exact 1 for all three, default-off', () => {
  assert.equal(dc.isDualConsensusEnabled({}), false);
  assert.equal(dc.isDualConsensusEnabled({ DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1' }), false);
  assert.equal(dc.isDualConsensusEnabled({ DUAL_CONSENSUS_ENABLED: 'true', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }), false);
  assert.equal(dc.isDualConsensusEnabled({ DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' }), true);
});

test('parser + job ids exact', () => {
  assert.deepEqual(dc.parseDualConsensusCommand('/both what is 2+2?'), { task: 'what is 2+2?' });
  assert.equal(dc.parseDualConsensusCommand('/bothx hi'), null);
  assert.deepEqual(dc.parseConsensusJobId('tg-9:dual:instinct:r2'), { sessionId: 'tg-9', agent: 'instinct', round: 2 });
  assert.deepEqual(dc.parseConsensusJobId('tg-9:dual:dot:r1'), { sessionId: 'tg-9', agent: 'dot', round: 1 });
});

test('agreement: similar structured answers agree; numeric conflict never does', () => {
  const a = dc.parseConsensusVote(vote('Water boils at 100 degrees Celsius at sea level pressure.'));
  const b = dc.parseConsensusVote(vote('At sea level pressure, water boils at 100 degrees Celsius.'));
  assert.equal(dc.evaluateConsensus(a, b).agreed, true);
  const c = dc.parseConsensusVote(vote('Water boils at 90 degrees Celsius at sea level pressure.'));
  const ev = dc.evaluateConsensus(a, c);
  assert.equal(ev.agreed, false);
  assert.equal(ev.reason, 'numeric_conflict');
  const low = dc.parseConsensusVote(vote('Water boils at 100 degrees Celsius at sea level pressure.', 0.2));
  assert.equal(dc.evaluateConsensus(a, low).reason, 'low_confidence');
});

test('session: agree round1 -> one final, duplicate vote ignored, audit written', () => {
  const f = fixture();
  f.state.createConsensusSession({ sessionId: 'tg-1', question: 'q', replyTarget: 'telegram:12345:1' });
  const w = f.state.recordConsensusVote({ sessionId: 'tg-1', agent: 'muse', round: 1, ok: true, output: vote('The capital of Egypt is Cairo, its largest city.') });
  assert.equal(w.action, 'wait');
  const dup = f.state.recordConsensusVote({ sessionId: 'tg-1', agent: 'muse', round: 1, ok: true, output: vote('changed') });
  assert.equal(dup.action, 'ignore');
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-1', agent: 'instinct', round: 1, ok: true, output: vote('Cairo is the capital and largest city of Egypt.') });
  assert.equal(fin.action, 'final');
  assert.equal(fin.outcome, 'agreed');
  assert.match(fin.text, /متفقين/);
  const again = f.state.recordConsensusVote({ sessionId: 'tg-1', agent: 'instinct', round: 1, ok: true, output: vote('x') });
  assert.equal(again.action, 'ignore');
  const audits = f.db.prepare("SELECT event_type FROM audit_events WHERE event_type LIKE 'consensus_%' ORDER BY seq").all().map(r => r.event_type);
  assert.deepEqual(audits, ['consensus_started', 'consensus_vote', 'consensus_vote', 'consensus_decided']);
});

test('session: disagreement escalates once, then honest both-views', () => {
  const f = fixture();
  f.state.createConsensusSession({ sessionId: 'tg-2', question: 'q', replyTarget: 'telegram:12345:2' });
  f.state.recordConsensusVote({ sessionId: 'tg-2', agent: 'muse', round: 1, ok: true, output: vote('Use method Alpha for this reaction entirely.') });
  const esc = f.state.recordConsensusVote({ sessionId: 'tg-2', agent: 'instinct', round: 1, ok: true, output: vote('Method Beta is correct, never Alpha here.') });
  assert.equal(esc.action, 'escalate');
  assert.match(esc.muse_answer, /Alpha/);
  f.state.recordConsensusVote({ sessionId: 'tg-2', agent: 'muse', round: 2, ok: true, output: vote('Still Alpha after reviewing the peer answer carefully.') });
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-2', agent: 'instinct', round: 2, ok: true, output: vote('Still Beta, the peer reasoning remains wrong.') });
  assert.equal(fin.outcome, 'disagreed');
  assert.match(fin.text, /اختلفوا/);
  assert.match(fin.text, /Alpha/);
  assert.match(fin.text, /Beta/);
});

test('session: one failure -> labeled single-agent, never consensus', () => {
  const f = fixture();
  f.state.createConsensusSession({ sessionId: 'tg-3', question: 'q', replyTarget: 'telegram:12345:3' });
  f.state.recordConsensusVote({ sessionId: 'tg-3', agent: 'muse', round: 1, ok: false, output: '' });
  const fin = f.state.recordConsensusVote({ sessionId: 'tg-3', agent: 'instinct', round: 1, ok: true, output: vote('Instinct answer with full detail here.') });
  assert.equal(fin.outcome, 'single_agent');
  assert.match(fin.text, /مش اتفاق ثنائي/);
});

async function telegramUpdate(f, text, updateId) {
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    sent.push({ url: String(url), body: opts?.body ? JSON.parse(opts.body) : null });
    return Response.json({ ok: true, result: { message_id: 99 } });
  };
  try {
    const env = { ...f.env, BRIDGE_STATE: { getByName: () => f.state } };
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-tg-secret' },
      body: JSON.stringify({ update_id: updateId, message: { message_id: updateId, chat: { id: 12345 }, from: { id: 12345, first_name: 'Khaled' }, text } }),
    });
    const res = await handleIngress(req, env, { waitUntil() {} });
    return { res, sent };
  } finally { globalThis.fetch = origFetch; }
}

test('ingress: /both disabled replies honestly, dispatches nothing', async () => {
  const f = fixture();
  const { sent } = await telegramUpdate(f, '/both what is the capital of Egypt?', 501);
  const jobs = f.db.prepare('SELECT COUNT(*) AS c FROM jobs').get().c;
  assert.equal(jobs, 0);
  assert.match(JSON.stringify(sent), /not enabled yet/);
});

test('ingress: ordinary owner question dispatches BOTH agents in parallel when enabled', async () => {
  const f = fixture({ DUAL_CONSENSUS_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1' });
  const { sent } = await telegramUpdate(f, 'What is the capital of Egypt?', 502);
  const jobs = f.db.prepare('SELECT idempotency_key, target_agent, reply_target, decision_json FROM jobs ORDER BY target_agent').all();
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs.map(j => j.target_agent), ['instinct', 'muse']);
  for (const j of jobs) {
    assert.equal(j.reply_target, null); // no individual reply; consensus decides
    assert.equal(JSON.parse(j.decision_json).fallback, false);
  }
  assert.match(JSON.stringify(sent), /بالتوازي/);
  const sessions = f.db.prepare('SELECT status FROM consensus_sessions').all();
  assert.deepEqual(sessions.map(s => s.status), ['round1']);
});
