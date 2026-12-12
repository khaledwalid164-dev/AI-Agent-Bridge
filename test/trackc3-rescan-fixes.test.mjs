// Track-C deep re-scan round3 proof-of-fix tests (2026-12-12):
// classifier provider-envelope shapes, SQL trigger stringified-form
// parity (round2 patterns bypassed via JSON.stringify), handoff
// trigger-rejection parity, email inflight write guard, mesh
// max_tokens/temperature bounds.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { invokeOpenAiMeshProvider }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/llm-mesh.mjs'),
]);

function fixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const writes = { metrics: 0, triggerDdl: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes("ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)")) writes.metrics += 1;
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) writes.triggerDdl += 1;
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
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'trackc2-daemon-fixture', BRIDGE_MASTER_TOKEN: 'trackc2-master-fixture' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, writes };
}


test('classifier round3: provider-envelope escapes invalid, controls valid', () => {
  for (const bad of [
    '{"status_code":500}', '{"http_status":503}', '{"statusCode":500}', 'status_code: 404',
    '{"errors":["boom"]}', '{"error_message":"boom"}', '{"errorMessage":"boom"}',
    '{"cancelled":true}', '{"canceled":true}', '{"rejected":true}',
    '{"is_error":true}', '{"isError":true}', '{"has_error":true}',
    '{"exception":"ValueError"}', 'exception: ValueError',
    '{"status":"unavailable"}', '{"status":"fatal"}', '{"verdict":"reject"}',
    '{"state":"dead_letter"}', '{"type":"error"}', 'type: error',
    '{"passed":3,"failed":2}', 'failed=3',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"status_code":200}', '{"errors":[]}', '{"cancelled":false}',
    '{"is_error":false}', '{"isError":false}', '{"passed":10,"failed":0}',
    'Discussion: status_code 500 handling is robust and covered by tests.',
    'type: error handling is documented and robust here',
    'exception: ValueError handling is covered by tests',
    'errors: none found in the audit, all clear',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round3: stringified (real completeJob) form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tc3-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of ['{"completed":false}', '{"passed":false}', '{"failed":true}',
    '{"status":"timeout"}', '{"isError":true}', '{"cancelled":true}',
    '{"errors":["boom"]}', '{"error_message":"boom"}', '{"status_code":500}',
    '{"verdict":"reject"}', '{"state":"dead_letter"}', '{"type":"error"}']) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tc3-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  const ddlBefore = f.writes.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.writes.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('handoff: SQL-trigger-only shape dead-letters instead of throwing/stuck queued', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tc3-handoff', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'muse' });
  const res = f.state.completeExternalHandoff('tc3-handoff', {
    ok: true, provider: 'muse',
    output: 'Summary: **error_code:** 0 documented, all checks pass in detail.',
  });
  assert.equal(res.updated, false);
  assert.equal(res.invalid_success, true);
  assert.equal(res.reason, 'sql_trigger_rejected');
  assert.equal(f.db.prepare("SELECT status FROM jobs WHERE idempotency_key='tc3-handoff'").get().status, 'dead_letter');
});

test('quota: syncEmailInflight with no change writes zero rows', () => {
  const f = fixture();
  const before = f.db.prepare('SELECT total_changes() AS c').get().c;
  f.state.syncEmailInflight();
  f.state.syncEmailInflight();
  assert.equal(f.db.prepare('SELECT total_changes() AS c').get().c - before, 0);
});

test('mesh: max_tokens/temperature bounded before provider fetch', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push(JSON.parse(init.body));
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  await invokeOpenAiMeshProvider('zai', {
    task: 'hi', env: { ZAI_API_KEY: 'fixture' }, fetchImpl,
    maxTokens: 10_000_000, temperature: 99,
  });
  assert.equal(bodies[0].max_tokens, 8192);
  assert.equal(bodies[0].temperature, 2);
});
