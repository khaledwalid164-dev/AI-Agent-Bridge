// Track-B deep re-scan round4 proof-of-fix tests (2026-12-12):
// classifier successful/suffixed-verdict/health/count/http_code/
// error_type shapes + zero-width key laundering, SQL trigger parity
// (stringified form, marker rotation), listAudits quota cache.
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

const [{ BridgeState }, { detectFalseSuccessOutput }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
]);

function fixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const counts = { triggerDdl: 0, auditCountScans: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) counts.triggerDdl += 1;
    if (/SELECT COUNT\(\*\) AS (?:c|total) FROM audit_events/.test(sql)) counts.auditCountScans += 1;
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture', BRIDGE_MASTER_TOKEN: 'fixture' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, counts };
}

test('classifier round4: structured escapes invalid, controls valid', () => {
  for (const bad of [
    '{"successful":false}', '{"is_successful":false}', 'successful: false',
    '{"status":"unhealthy"}', '{"status":"down"}', '{"status":"offline"}',
    '{"status":"not_ok"}', '{"outcome":"unsuccessful"}',
    '{"http_code":500}', '{"response_code":404}',
    '{"failures":["x"]}', '{"failed_tests":3}', '{"tests_failed":1}',
    '{"failure_count":2}', '{"num_failed":1}', '{"exceptions":["x"]}',
    '{"failed":["t1"]}',
    '{"task_status":"failed"}', '{"job_status":"dead_letter"}',
    '{"execution_status":"error"}', '{"result_status":"failure"}',
    'task_status: failed', '{"taskStatus":"error"}',
    '{"error_type":"TimeoutError"}', '{"error_type":"timeout"}',
    'suc\u200bcess: false', '{"suc\u200bcess":false}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"successful":true}', '{"status":"healthy"}', '{"status":"up"}',
    '{"http_code":200}', '{"response_code":201}',
    '{"failures":[]}', '{"failed":[]}', '{"tests_failed":0}',
    '{"check_result":"passed"}', '{"task_status":"running"}',
    '{"error_type":"validation"}', '{"error_type":null}',
    'error_type: TimeoutError handling is robust and covered',
    'Discussion: task_status failed earlier but the retry now succeeds',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round4: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tb4-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"successful":false}', '{"is_successful":false}',
    '{"task_status":"failed"}', '{"job_status":"dead_letter"}',
    '{"execution_status":"error"}', '{"result_status":"failure"}',
    '{"status":"unhealthy"}', '{"status":"down"}', '{"status":"not_ok"}',
    '{"http_code":500}', '{"response_code":404}',
    '{"failure_count":2}', '{"failed_tests":3}', '{"tests_failed":1}',
    '{"failures":["x"]}', '{"exceptions":["x"]}', '{"failed":["t1"]}',
    '{"error_type":"TimeoutError"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tb4-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  // Control: validation_error category must not dead-letter (JS parity).
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tb4-job'")
    .run(JSON.stringify('{"error_type":"validation_error","successful":true}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('quota: listAudits unfiltered total uses maintained cache, exact', () => {
  const f = fixture();
  for (let i = 0; i < 5; i++) f.state.recordHopTelemetry(null, 'tb4_event', { agent: 'test', status: 'ok' });
  const scansBefore = f.counts.auditCountScans;
  const first = f.state.listAudits({ limit: 2 });
  const second = f.state.listAudits({ limit: 2 });
  assert.equal(first.total, 5);
  assert.equal(second.total, 5);
  assert.equal(first.audits.length, 2);
  assert.equal(first.has_more, true);
  // Cache was warm from recordHopTelemetry: zero COUNT(*) scans.
  assert.equal(f.counts.auditCountScans - scansBefore, 0);
  // Filtered total still exact via COUNT.
  assert.equal(f.state.listAudits({ eventType: 'tb4_event' }).total, 5);
  assert.equal(f.state.listAudits({ eventType: 'nope' }).total, 0);
});
