// Round12 proof tests: pipeline_ok/disk_full escapes + redaction + body-cap fallback.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText, timingSafeEqual }, { readBoundedGatewayText }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/security.mjs'),
  import('../scripts/mcp-dynamic-gateway.mjs'),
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'test-secret' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, counts };
}


test('classifier round12: pipeline_ok/pipeline_failed/disk_full/count/text invalid, controls valid', () => {
  for (const bad of [
    '{"pipeline_ok":false}','{"release_ok":false}','{"worker_ok":false}','{"queue_ok":false}',
    '{"storage_ok":false}','{"cache_ok":false}','{"gateway_ok":false}','{"upstream_ok":false}',
    '{"dns_ok":false}','{"tls_ok":false}','{"payment_ok":false}','{"webhook_ok":false}','{"cron_ok":false}',
    '{"queue_healthy":false}','{"worker_healthy":false}','{"storage_healthy":false}','{"cache_healthy":false}',
    '{"all_services_up":false}','{"tests_succeeded":false}','{"pipeline_ready":false}','{"worker_ready":false}',
    '{"queue_ready":false}','{"service_ready":false}','{"api_ready":false}','{"db_ready":false}',
    '{"all_ready":false}','{"fully_ready":false}','{"production_ready":false}','{"release_ready":false}',
    'pipeline_ok: false','pipeline_ready: false',
    '{"pipeline_failed":true}','{"release_failed":true}','{"worker_crashed":true}','{"queue_stuck":true}',
    '{"storage_full":true}','{"disk_full":true}','{"memory_exceeded":true}','{"cpu_exceeded":true}',
    '{"rate_limit_exceeded":true}','{"quota_reached":true}','{"budget_exceeded":true}',
    '{"payment_failed":true}','{"webhook_failed":true}','{"sync_failed":true}','{"backup_failed":true}',
    '{"migration_failed":true}','{"dns_failed":true}','{"tls_expired":true}','{"cert_expired":true}',
    '{"token_expired":true}','{"queue_full":true}','{"worker_down":true}','{"gateway_down":true}',
    '{"upstream_down":true}','{"cache_down":true}','{"storage_down":true}',
    '{"status":"pipeline_failed"}','{"status":"disk_full"}','{"status":"quota_reached"}',
    '{"status":"budget_exceeded"}','{"status":"worker_crashed"}','{"status":"queue_stuck"}',
    '{"status":"payment_failed"}','{"status":"sync_failed"}','{"status":"backup_failed"}',
    '{"status":"migration_failed"}','{"status":"storage_full"}','{"status":"memory_exceeded"}',
    '{"status":"cert_expired"}','{"status":"token_expired"}','{"health":"disk_full"}',
    '{"pipeline_failures":2}','{"worker_crashes":2}','{"queue_errors":2}','{"storage_errors":2}',
    '{"payment_failures":2}','{"webhook_failures":2}','{"sync_errors":2}','{"backup_failures":2}',
    '{"dropped_messages":2}','{"lost_messages":2}','{"dead_letters":2}','{"retry_exhausted":2}',
    '{"gateway_errors":2}','{"upstream_errors":2}','{"cache_errors":2}','{"dns_errors":2}',
    '{"pipeline_error":"boom"}','{"worker_error":"boom"}','{"queue_error":"boom"}','{"storage_error":"boom"}',
    '{"payment_error":"boom"}','{"webhook_error":"boom"}','{"sync_error":"boom"}','{"backup_error":"boom"}',
    '{"migration_error":"boom"}','{"deploy_error":"boom"}','{"gateway_error":"boom"}','{"upstream_error":"boom"}',
    '{"cache_error":"boom"}','{"dns_error":"boom"}','{"tls_error":"boom"}',
    '<pipeline_ok>false</pipeline_ok>','<pipeline_ready>false</pipeline_ready>',
    '<pipeline_failed>true</pipeline_failed>','<disk_full>true</disk_full>','<status>disk_full</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"pipeline_ok":true}','{"pipeline_ready":true}','{"pipeline_failed":false}','{"disk_full":false}',
    '{"status":"degraded"}','{"status":"partial"}','{"status":"maintenance"}','{"status":"warning"}',
    '{"status":"pending"}','{"pipeline_failures":0}','{"pipeline_error":""}','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round12: stringified parity, marker pipeline_ok, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r12-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"pipeline_ok":false}','{"pipeline_ready":false}','{"pipeline_failed":true}','{"disk_full":true}',
    '{"status":"disk_full"}','{"result":"pipeline_failed"}','{"pipeline_failures":2}',
    '{"pipeline_error":"boom"}','{"deploy_error":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r12-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r12-job'")
    .run(JSON.stringify('{"pipeline_ok":true,"pipeline_failures":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round12: Cerebras/Jina/Amazon/Stripe pk/Razorpay short shapes', () => {
  const a = 'a'.repeat(40);
  const shapes = [
    ['cs', 'k-', a].join(''), ['jina', '_', a].join(''),
    ['amzn1', '.application-oa2-client.', a].join(''), ['amzn1', '.oa2-cs.v1.', a].join(''),
    ['pk', '_live_', a].join(''), ['pk', '_test_', a].join(''),
    ['rzp', '_live_', 'a'.repeat(14)].join(''), ['rzp', '_test_', 'a'.repeat(14)].join(''),
  ];
  for (const s of shapes) {
    const out = redactSensitiveText(`x ${s} y`, [], 10000);
    assert.ok(!out.includes(s), s);
    assert.ok(out.includes('REDACTED'), s);
  }
});

test('body-cap round12: fallback text() declared content-length precheck', async () => {
  const { readBoundedTextBody } = await import('../src/security.mjs');
  let read = false;
  const src = { headers: new Headers({ 'content-length': '999999' }), text: async () => { read = true; return 'x'; } };
  await assert.rejects(() => readBoundedTextBody(src, 1024), /Payload too large/);
  assert.equal(read, false);
  const ok = { headers: new Headers({ 'content-length': '2' }), text: async () => 'ok' };
  assert.equal(await readBoundedTextBody(ok, 1024), 'ok');
});
