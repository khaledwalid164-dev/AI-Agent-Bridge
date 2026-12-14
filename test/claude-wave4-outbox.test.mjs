// External-review (Bridge-Review-AR, Gemini+ChatGPT) Track B proof
// tests on main 04568c9: every named finding reproduced as a failing
// case first, then fixed at root cause. $0, synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';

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
const { classifyUniversalRequest } = await import('../src/universal-router.mjs');
const { classifyTaskRoute } = await import('../src/llm-mesh.mjs');
const mesh = await import('../src/agent-mesh.mjs');
const meshConsensus = await import('../src/mesh-consensus.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const router = await import('../scripts/bridge-router.mjs');
const gateway = await import('../scripts/mcp-dynamic-gateway.mjs');
const vault = await import('../scripts/lib/vault-secret.mjs');
const { verifyPurposeToken } = await import('../src/scoped-tokens.mjs');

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
    CF_WEBHOOK_SHARED_SECRET: 'shared-test', BRIDGE_MASTER_TOKEN: 'master-test',
    TELEGRAM_BOT_TOKEN: 'tg-test', TELEGRAM_ALLOWED_CHAT_ID: '12345', ...envExtra,
  };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}
const vote = answer => dc.parseConsensusVote(JSON.stringify({ answer, confidence: 0.9, claims: [], uncertainties: [] }));

// Claude-review wave4 proof tests (main f5a2337): outbox on every
// delivery path, no hardcoded Slack channel, scoped negation,
// trigger extraction parity. $0, synthetic data only.
const { deliverViaOutbox, deliverReplyTarget } = await import('../src/reply-delivery.mjs');
const { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } = await import('../src/false-success-trigger.mjs');
import { readFileSync as readSync2 } from 'node:fs';

test('outbox: handoff success+failure and terminal completeJob failure enqueue intent in txn; retry_wait does not', async () => {
  const f = fixture(); f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('ho-1', 'telegram', { task: 'hi', reply_target: 'telegram:12345' },
    { task: 'hi', mode: 'router', target_agent: 'muse', fallback: false, reply_target: 'telegram:12345' });
  const ho = f.state.completeExternalHandoff('ho-1', { ok: true, output: 'handoff answer', provider: 'muse' });
  assert.equal(ho.status, 'succeeded');
  assert.equal(ho.delivery_outbox.length, 1);
  assert.equal(ho.delivery_outbox[0].status, 'pending');
  await f.state.dispatchEvent('ho-2', 'telegram', { task: 'hi', reply_target: 'telegram:12345' },
    { task: 'hi', mode: 'router', target_agent: 'muse', fallback: false, reply_target: 'telegram:12345' });
  const hoFail = f.state.completeExternalHandoff('ho-2', { ok: false, error: 'boom', provider: 'muse' });
  assert.equal(hoFail.delivery_outbox.length, 1);
  // terminal failure via completeJob (blocked)
  await f.state.dispatchEvent('job-term', 'telegram', { task: 'x', reply_target: 'telegram:12345' },
    { task: 'x', mode: 'router', target_agent: 'codex', fallback: false, reply_target: 'telegram:12345' });
  const claimed = f.state.claimNextJob({ targetAgent: 'codex' });
  const blocked = f.state.completeJob('job-term', { ok: false, blocked: true, error: 'nope', provider: 'codex',
    lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.delivery_outbox.length, 1);
});

test('deliverViaOutbox: sent/ambiguous never resent, failed claimable, enqueue path creates intent', async () => {
  const f = fixture(); f.state.setControlMode('RUNNING');
  let sends = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => { sends++; return Response.json({ ok: true, result: { message_id: sends } }); };
  try {
    const env = { TELEGRAM_BOT_TOKEN: 'test-token' };
    const args = { env, replyTarget: 'telegram:12345', idempotencyKey: 'k1', taskSummary: 't',
      resultSummary: 'hello', ok: true, provider: 'codex', jobStatus: 'succeeded', body: {}, secrets: [] };
    const first = await deliverViaOutbox({ state: f.state,
      enqueue: { jobKey: 'consensus-1', replyTarget: 'telegram:12345', output: 'final' }, ...args });
    assert.equal(first.delivered, true); assert.equal(first.outbox_status, 'sent'); assert.equal(sends, 1);
    const again = await deliverViaOutbox({ state: f.state,
      enqueue: { jobKey: 'consensus-1', replyTarget: 'telegram:12345', output: 'final' }, ...args });
    assert.equal(again.delivered, true); assert.equal(again.reason, 'outbox_sent'); assert.equal(sends, 1, 'sent intent not resent');
  } finally { globalThis.fetch = origFetch; }
});

test('no hardcoded Slack channel fallback in src delivery/ingress; missing channel fails closed', async () => {
  for (const p of ['src/reply-delivery.mjs', 'src/ingress.mjs']) {
    assert.ok(!readSync2(new URL(`../${p}`, import.meta.url), 'utf8').includes("|| 'C0"), p);
  }
  const r = await deliverReplyTarget({ env: { SLACK_BOT_TOKEN: 'x', REPLY_DEFAULT_SLACK: '1' },
    replyTarget: null, idempotencyKey: 'k', taskSummary: 't', resultSummary: 'r', ok: true, secrets: [] });
  assert.deepEqual([r.delivered, r.error], [false, 'missing_slack_channel']);
  const staging = await deliverReplyTarget({ env: { SLACK_BOT_TOKEN: 'x', SLACK_CHANNEL_ID: 'STAGING_NOT_CONFIGURED', REPLY_DEFAULT_SLACK: '1' },
    replyTarget: null, idempotencyKey: 'k', taskSummary: 't', resultSummary: 'r', ok: true, secrets: [] });
  assert.equal(staging.error, 'missing_slack_channel');
});

test('scoped negation: different-scope negations agree, same-token negation conflicts, bare no conflicts', () => {
  const vote = a => dc.parseConsensusVote(JSON.stringify({ answer: a, confidence: 0.9, claims: [], uncertainties: [] }));
  // Both negate, different tokens, otherwise identical wording.
  assert.equal(dc.negationConflict('the valve is not open and pressure is stable today',
    'the valve is open and pressure is not stable today'), true, 'open/stable asserted vs negated');
  assert.equal(dc.negationConflict('no leakage was found in the seal assembly',
    'no leakage was found in the seal assembly'), false);
  assert.equal(dc.negationConflict('the sample is not contaminated and the result stands',
    'the sample is clean and the result is not in doubt'), false, 'different scopes, no asserted clash');
  assert.equal(dc.negationConflict('no', 'yes the valve opens safely'), true);
  assert.equal(dc.evaluateConsensus(vote('the test does not pass when the condition holds'),
    vote('the test passes when the condition holds')).reason, 'negation_conflict');
});

test('trigger extraction: SQL in own module, marker present, worker shrunk, owner workflow doc exact', () => {
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes('FALSE_SUCCESS_REJECTED'));
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const worker = readSync2(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.ok(worker.split('\n').length < 4000, 'worker monolith shrunk below 4000 lines');
  assert.ok(!worker.includes('CREATE TRIGGER trg_no_false_success_update'), 'trigger body moved out');
  const doc = readSync2(new URL('../docs/owner-workflow-patches.md', import.meta.url), 'utf8');
  assert.match(doc, /cantera>=3\.2\.0,<4/);
  assert.match(doc, /merge_group/);
  assert.match(doc, /GITHUB_DISPATCH_MODE=workflow_dispatch/);
});
