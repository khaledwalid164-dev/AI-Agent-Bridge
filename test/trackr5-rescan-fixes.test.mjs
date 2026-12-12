// Round5 deep re-scan proof-of-fix tests (2026-12-12, base fc40572):
// classifier is_passed/all_ok/did_fail/error_occurred/health/conclusion/
// decision/count/statuscode/error_description shapes, dead-letter/timed
// out verdicts, status:false, hash-rocket + XML envelopes, combining-
// mark key laundering, SQL trigger parity (marker rotation).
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



test('classifier round5: structured escapes invalid, controls valid', () => {
  for (const bad of [
    '{"is_passed":false}', '{"all_ok":false}', '{"was_successful":false}',
    '{"is_completed":false}', '{"tests_passed":false}',
    '{"did_fail":true}', '{"error_occurred":true}', '{"is_blocked":true}',
    '{"was_rejected":true}', '{"crashed":true}', '{"has_errored":true}',
    '{"status":"dead-letter"}', '{"status":"timed out"}',
    '{"status":"rate_limited"}', '{"status":"quota_exceeded"}',
    '{"health":"unhealthy"}', '{"health":"down"}',
    '{"conclusion":"failure"}', '{"decision":"denied"}',
    '{"overall":"failed"}', '{"disposition":"rejected"}',
    '{"num_errors":2}', '{"total_failed":1}', '{"failed_checks":3}',
    '{"checks_failed":1}', '{"num_exceptions":1}',
    '{"statuscode":500}', '{"httpcode":503}',
    '{"http_status":"500 Internal Server Error"}',
    '{"error_description":"bad grant"}', '{"error_msg":"boom"}',
    '{"exception_message":"boom"}', '{"exception_type":"ValueError"}',
    '{"failure_message":"boom"}',
    '{"status":false}', '{"result":false}', '{"outcome":false}',
    '{"success"=>false}', 'success=>false',
    '<success>false</success>', '<status>failed</status>',
    '{"suc\u0301cess":false}', '{"suc\ufe0fcess":false}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"is_passed":true}', '{"health":"healthy"}', '{"conclusion":"success"}',
    '{"decision":"approved"}', '{"status":true}', '{"num_errors":0}',
    '{"statuscode":200}', '{"error_description":""}', '{"did_fail":false}',
    '{"crashed":false}', '{"tests_passed":42}',
    '<success>true</success>', '<status>ok</status>',
    'The health check design: health: unhealthy handling is documented here in detail.',
    'conclusion: failure modes are analysed in this report at length here.',
    'error_description: handling is covered in the docs',
    '{"done":false}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round5: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r5-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"is_passed":false}', '{"all_ok":false}', '{"was_successful":false}',
    '{"is_completed":false}', '{"did_fail":true}', '{"error_occurred":true}',
    '{"crashed":true}', '{"status":"dead-letter"}', '{"status":"timed out"}',
    '{"status":"rate_limited"}', '{"health":"unhealthy"}', '{"health":"down"}',
    '{"conclusion":"failure"}', '{"decision":"denied"}', '{"status":false}',
    '{"result":false}', '{"num_errors":2}', '{"total_failed":1}',
    '{"statuscode":500}', '{"httpcode":503}', '{"error_description":"boom"}',
    '<success>false</success>', '<status>failed</status>',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r5-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r5-job'")
    .run(JSON.stringify('{"is_passed":true,"statuscode":200,"num_errors":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
