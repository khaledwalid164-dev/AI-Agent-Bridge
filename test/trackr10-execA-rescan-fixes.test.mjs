// Round10 deep re-scan proof-of-fix tests (2026-12-12, base d2c623a):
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText, timingSafeEqual }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/security.mjs'),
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

test('classifier round10: done/finished/complete/live/green/build_passing false invalid, controls valid', () => {
  for (const bad of [
    '{"done":false}', '{"finished":false}', '{"complete":false}', '{"live":false}',
    '{"green":false}', '{"build_passing":false}', '{"is_done":false}', '{"tests_green":false}',
    '{"disconnected":true}', '{"unreachable":true}', '{"crashing":true}', '{"hanging":true}',
    '{"quota_exceeded":true}', '{"auth_failed":true}', '{"build_failed":true}',
    '{"test_failed":true}', '{"deploy_failed":true}', '{"connection_failed":true}',
    '{"access_denied":true}', '{"is_crashing":true}',
    '{"status":"not_ready"}', '{"status":"unreachable"}', '{"status":"disconnected"}',
    '{"status":"access_denied"}', '{"status":"crashing"}', '{"state":"hanging"}',
    '{"result":"auth_failed"}', '{"status":"build_failed"}', '{"status":"quota_exceeded"}',
    '{"failed_requests":3}', '{"timeouts":2}', '{"crashes":1}', '{"failed_operations":4}',
    '{"request_failures":2}', '{"auth_failures":1}',
    '{"crash_reason":"segfault in worker"}', '{"error_cause":"disk full"}',
    '{"failure_cause":"oom"}', '{"crash_message":"panic"}', '{"disconnect_reason":"reset"}',
    'done: false', 'build_passing: false', 'disconnected: true', 'failed_requests: 3',
    '<done>false</done>', '<green>false</green>', '<status>not_ready</status>',
    '<disconnected>true</disconnected>', '<status>access_denied</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"done":true}', '{"finished":true}', '{"complete":true}', '{"live":true}',
    '{"green":true}', '{"build_passing":true}', '{"disconnected":false}',
    '{"unreachable":false}', '{"quota_exceeded":false}', '{"auth_failed":false}',
    '{"status":"ready"}', '{"status":"degraded"}', '{"status":"partial"}',
    '{"failed_requests":0}', '{"timeouts":0}', '{"crashes":0}', '{"crash_reason":""}',
    '{"error_cause":""}', '{"status":"complete"}', 'All steps finished successfully.',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round10: stringified parity + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r10-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"done":false}', '{"finished":false}', '{"complete":false}', '{"live":false}',
    '{"green":false}', '{"build_passing":false}', '{"disconnected":true}',
    '{"unreachable":true}', '{"crashing":true}', '{"hanging":true}',
    '{"quota_exceeded":true}', '{"auth_failed":true}', '{"build_failed":true}',
    '{"status":"not_ready"}', '{"status":"access_denied"}', '{"status":"disconnected"}',
    '{"failed_requests":3}', '{"timeouts":2}', '{"crashes":1}',
    '{"crash_reason":"segfault"}', '{"error_cause":"disk full"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'")
    .run(JSON.stringify('{"done":true,"green":true,"disconnected":false,"failed_requests":0,"status":"degraded"}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
