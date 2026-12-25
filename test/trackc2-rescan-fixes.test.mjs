// Track-C deep re-scan round2 proof-of-fix tests (2026-12-12):
// classifier residual prose/verdict shapes, SQL trigger parity +
// construction-write guard, F11 telemetry write batching, failJob
// duplicate-failure guard, COHERE_MODEL allowlist wiring.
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

test('classifier round2: timeout verdicts, passed/succeeded/is_success, error_code/return_code, residual prose', () => {
  for (const bad of [
    'status: timeout', '{"status":"timeout"}', 'outcome: timed_out', 'state: aborted',
    'passed: false', '{"passed":false}', 'succeeded: false', 'is_success: false', '{"is_success":false}',
    '{"error_code":500}', '{"return_code":1}', 'return_code: 2', 'exit code: 1',
    'error - timeout', 'error - timeout after 30s', 'Error: task failed', 'task failed',
    'Task failed.', 'Task failed: provider timeout', 'error: task-failed',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    'status: running', 'passed: true', 'succeeded: true', 'is_success: true',
    '{"error_code":0}', '{"return_code":0}', 'exit code: 0',
    'The task failed earlier but now succeeds. All tests pass.',
    'We fixed the error - timeout handling is now robust.',
    'error - timeout handling is now robust',
    'Discussing task failed scenarios in docs, implementation complete.',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round2 parity + no DDL rewrite on reconstruction', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tc2-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of ['{"completed":false}', '{"passed":false}', '{"failed":true}',
    '{"status":"timeout"}', '{"error_code":500}', '{"return_code":1}']) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tc2-job'").run(bad),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  // Reconstruction on the same DB must not DROP/CREATE the trigger
  // again (rows-written per cold start) and must keep it armed.
  const ddlBefore = f.writes.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.writes.triggerDdl, ddlBefore);
  assert.throws(
    () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json='{\"completed\":false}', provider='codex' WHERE idempotency_key='tc2-job'").run(),
    /FALSE_SUCCESS_REJECTED/,
  );
  assert.ok(state2);
});

test('F11: telemetry metrics floor batched (1 write / 32 events), total_ever exact', () => {
  const f = fixture();
  for (let i = 0; i < 64; i += 1) f.state.recordHopTelemetry(null, `tc2_${i}`, { status: 'ok' });
  assert.equal(f.writes.metrics, 2);
  assert.equal(f.state.listAudits({ limit: 1 }).total_ever, 64);
  assert.equal(f.state.status().audit_window.total_ever, 64);
  assert.equal(f.db.prepare("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").get().value, 64);
  // Reconstruction reconciles exactness from MAX(seq) on schema upgrade (DO-01 skips MAX(seq) on warm wakes).
  for (let i = 0; i < 5; i += 1) f.state.recordHopTelemetry(null, `tc2x_${i}`, { status: 'ok' });
  f.db.exec("DELETE FROM bridge_meta WHERE key='schema_version'");
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(state2.listAudits({ limit: 1 }).total_ever, 69);
  assert.equal(f.db.prepare("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").get().value, 69);
});

test('failJob: duplicate failure in retry_wait does not burn another attempt', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tc2-fail', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  const claimed = f.state.claimNextJob();
  const first = f.state.failJob('tc2-fail', 'transient boom', null, false,
    { lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(first.updated, true);
  assert.equal(first.status, 'retry_wait');
  const dup = f.state.failJob('tc2-fail', 'transient boom', null, false,
    { lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
  assert.equal(dup.updated, false);
  assert.equal(dup.already_failed, true);
  assert.equal(dup.attempts, first.attempts);
  assert.equal(f.state.jobStatus('tc2-fail').attempts, first.attempts);
});

test('mesh: COHERE_MODEL override is allowlist-checked like every *_MODEL', async () => {
  const fetched = [];
  const fetchImpl = async (url, init) => {
    fetched.push(JSON.parse(init.body).model);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  await assert.rejects(
    invokeOpenAiMeshProvider('cohere', {
      task: 'hi', env: { COHERE_API_KEY: 'fixture', COHERE_MODEL: 'paid-fixture-model', MESH_ALLOW_UNKNOWN_COST_PROVIDERS: 'cohere' },
      fetchImpl,
    }),
    /allowlist/,
  );
  assert.deepEqual(fetched, []);
});
