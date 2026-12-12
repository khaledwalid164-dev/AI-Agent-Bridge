// Round6 deep re-scan proof-of-fix tests (2026-12-12, base 3be12e7):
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



test('classifier round6: null/health/severity/grpc/homoglyph escapes invalid, controls valid', () => {
  for (const bad of [
    '{"success":null}', '{"ok":null}', '{"completed":null}', '{"passed":null}',
    '{"is_healthy":false}', '{"healthy":false}', '{"ready":false}', '{"is_ready":false}',
    '{"available":false}', '{"is_available":false}', '{"alive":false}', '{"is_alive":false}',
    '{"online":false}', '{"isHealthy":false}',
    '{"is_dead":true}', '{"unhealthy":true}', '{"throttled":true}', '{"overloaded":true}',
    '{"quota_exhausted":true}', '{"rate_limited":true}', '{"unauthorized":true}',
    '{"forbidden":true}', '{"not_found":true}', '{"permission_denied":true}',
    '{"status":"partial_failure"}', '{"status":"partially_failed"}',
    '{"status":"service_unavailable"}', '{"status":"internal_error"}',
    '{"status":"bad_gateway"}', '{"status":"gateway_timeout"}', '{"status":"not_found"}',
    '{"status":"permission_denied"}', '{"status":"unauthenticated"}',
    '{"status":"resource_exhausted"}', '{"status":"throttled"}', '{"status":"overloaded"}',
    '{"status":"critical"}', '{"status":"exhausted"}', '{"status":"unauthorized"}',
    '{"severity":"critical"}', '{"severity":"fatal"}', '{"level":"error"}',
    '{"level":"fatal"}', '{"log_level":"error"}',
    '{"error_total":3}', '{"failure_total":2}', '{"failed_total":2}', '{"errors_total":1}',
    '{"failures_count":2}', '{"count_failed":2}', '{"failed":"2"}',
    '{"exit_status":1}', '{"process_exit_code":2}', '{"return_status":1}',
    '{"http_response_code":500}', '{"grpc_code":14}', '{"grpc_status":14}',
    '{"grpc_status":"UNAVAILABLE"}', '{"grpc_status":"RESOURCE_EXHAUSTED"}',
    '{"error_reason":"boom"}', '{"failure_detail":"boom"}', '{"failure_details":"boom"}',
    '{"faultstring":"boom"}', '{"fault":true}', '{"fault":"boom"}',
    'suc\u0441ess: false', '{"suc\u0441ess":false}', 'st\u0430tus: failed',
    '<healthy>false</healthy>', '<ready>false</ready>', '<status>critical</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"error":""}', '{"severity":"info"}', '{"level":"info"}', '{"healthy":true}',
    '{"ready":true}', '{"online":true}', '{"failed":"0"}', '{"exit_status":0}',
    '{"grpc_code":0}', '{"grpc_status":0}', '{"error_reason":""}', '{"fault":false}',
    '{"success":true,"result":null}', '{"success":true,"status":null}',
    'success: null handling is documented in this analysis at length',
    'severity: critical thinking is important in this review',
    'level: error handling is robust in this module',
    '{"status":"partial"}', '{"status":"degraded"}', '{"error_total":0}',
    '{"http_response_code":200}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round6: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r6-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"is_healthy":false}', '{"healthy":false}', '{"ready":false}', '{"online":false}',
    '{"success":null}', '{"ok":null}', '{"completed":null}',
    '{"is_dead":true}', '{"throttled":true}', '{"rate_limited":true}',
    '{"unauthorized":true}', '{"not_found":true}', '{"fault":true}',
    '{"status":"partial_failure"}', '{"status":"service_unavailable"}',
    '{"status":"internal_error"}', '{"status":"critical"}', '{"status":"throttled"}',
    '{"severity":"critical"}', '{"level":"error"}', '{"log_level":"error"}',
    '{"error_total":3}', '{"failure_total":2}', '{"failed":"2"}',
    '{"exit_status":1}', '{"process_exit_code":2}', '{"return_status":1}',
    '{"grpc_code":14}', '{"grpc_status":14}', '{"http_response_code":500}',
    '{"error_reason":"boom"}', '{"failure_detail":"boom"}', '{"faultstring":"boom"}',
    '<healthy>false</healthy>', '<status>critical</status>',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r6-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r6-job'")
    .run(JSON.stringify('{"healthy":true,"ready":true,"error_total":0,"exit_status":0,"grpc_code":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
