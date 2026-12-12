// Round7 deep re-scan proof-of-fix tests (2026-12-12, base b10517f):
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText }] = await Promise.all([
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



test('classifier round7: success_flag/down/http-reason/grpc-all/traceback escapes invalid, controls valid', () => {
  for (const bad of [
    '{"success_flag":false}', '{"has_passed":false}', '{"all_succeeded":false}',
    '{"job_failed":true}', '{"task_failed":true}', '{"error_flag":true}',
    '{"has_failure":true}', '{"failure_flag":true}', '{"is_failure":true}', '{"was_failed":true}',
    '{"dead":true}', '{"down":true}', '{"offline":true}', '{"unavailable":true}',
    '{"is_down":true}', '{"is_offline":true}', '{"is_unavailable":true}', '{"service_down":true}',
    '{"has_crashed":true}', '{"was_cancelled":true}', '{"is_rejected":true}', '{"is_aborted":true}',
    '{"is_timed_out":true}', '{"has_timed_out":true}', '{"is_expired":true}', '{"expired":true}',
    '{"invalid":true}', '{"is_invalid":true}', '{"contains_error":true}', '{"error_present":true}',
    'success: off', 'failed: on',
    '{"status":"invalid"}', '{"status":"expired"}', '{"status":"refused"}', '{"status":"gone"}',
    '{"status":"conflict"}', '{"status":"too_many_requests"}', '{"status":"payment_required"}',
    '{"status":"unprocessable_entity"}', '{"status":"bad_request"}', '{"status":"method_not_allowed"}',
    '{"status":"request_timeout"}', '{"status":"precondition_failed"}', '{"status":"payload_too_large"}',
    '{"status":"unsupported_media_type"}', '{"status":"locked"}', '{"status":"failed_dependency"}',
    '{"status":"insufficient_storage"}', '{"status":"not_implemented"}', '{"status":"http_500"}',
    '{"traceback":"x"}', '{"stack_trace":"x"}', '{"panic":"boom"}',
    '{"fatal_error":"boom"}', '{"critical_error":"boom"}', '{"failure":{"message":"x"}}',
    '{"num_failed_tests":2}', '{"failed_test_count":2}', '{"test_failures":2}',
    '{"failures_total":2}', '{"total_failure_count":2}', '{"error_events":2}', '{"exception_total":2}',
    '{"http_error_code":500}', '{"response_http_code":500}', '{"server_status_code":500}',
    '{"api_status_code":500}', '{"error_status_code":500}',
    '{"grpc_status":"UNKNOWN"}', '{"grpc_status":"INVALID_ARGUMENT"}',
    '{"grpc_status":"DEADLINE_EXCEEDED"}', '{"grpc_status":"ALREADY_EXISTS"}',
    '{"grpc_status":"FAILED_PRECONDITION"}', '{"grpc_status":"OUT_OF_RANGE"}',
    '{"grpc_status":"UNIMPLEMENTED"}', '{"grpc_status":"INTERNAL"}', '{"grpc_status":"DATA_LOSS"}',
    '{"severity":"emergency"}', '{"severity":"alert"}', '{"severity":"crit"}',
    '{"level":"severe"}', '{"log_level":"err"}', '{"priority":"critical"}',
    '<success_flag>false</success_flag>', '<status>too_many_requests</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"success_flag":true}', '{"job_failed":false}', '{"down":false}', '{"offline":false}',
    '{"expired":false}', '{"invalid":false}', '{"status":"ok"}', '{"grpc_status":"OK"}',
    '{"severity":"info"}', '{"severity":"warning"}', '{"priority":"high"}',
    '{"http_error_code":200}', '{"test_failures":0}', '{"traceback":""}',
    '{"failure":null}', '{"failure":{}}', 'success: on', 'failed: off',
    'priority: critical thinking matters in this review',
    'traceback: handling is covered in this analysis',
    '{"valid":true}', '{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round7: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r7-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"success_flag":false}', '{"has_passed":false}', '{"all_succeeded":false}',
    '{"job_failed":true}', '{"task_failed":true}', '{"error_flag":true}',
    '{"has_failure":true}', '{"is_failure":true}', '{"dead":true}', '{"down":true}',
    '{"offline":true}', '{"unavailable":true}', '{"is_down":true}', '{"service_down":true}',
    '{"has_crashed":true}', '{"was_cancelled":true}', '{"is_timed_out":true}',
    '{"expired":true}', '{"invalid":true}', '{"contains_error":true}', '{"error_present":true}',
    '{"status":"invalid"}', '{"status":"too_many_requests"}', '{"status":"bad_request"}',
    '{"status":"request_timeout"}', '{"status":"payload_too_large"}', '{"status":"not_implemented"}',
    '{"status":"http_500"}', '{"grpc_status":"unknown"}', '{"grpc_status":"deadline_exceeded"}',
    '{"grpc_status":"internal"}', '{"severity":"emergency"}', '{"severity":"alert"}',
    '{"priority":"critical"}', '{"test_failures":2}', '{"failures_total":2}',
    '{"http_error_code":500}', '{"error_status_code":503}',
    '{"traceback":"x"}', '{"stack_trace":"x"}', '{"fatal_error":"boom"}', '{"failure":{"message":"x"}}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r7-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r7-job'")
    .run(JSON.stringify('{"success_flag":true,"down":false,"test_failures":0,"http_error_code":200}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round7: stripe/gitlab/pypi/npm/DO tokens, URL credentials, key names', () => {
  const secret = 'abcdefghijklmnopqrst';
  for (const raw of [
    `sk_live_${secret}`, `rk_live_${secret}`, `whsec_${secret}`, `glpat-${secret}`,
    `pypi-${secret}`, `npm_${secret}`, `dop_v1_${secret}`,
    `mongodb://user:${secret}@host/db`, `postgres://user:${secret}@host/db`,
    `https://user:${secret}@example.com/`, `redis://:${secret}@host/`,
    `secret_key=${secret}`, `access_key=${secret}`, `signing_key=${secret}`,
    `encryption_key=${secret}`, `master_key=${secret}`, `aws_secret_access_key=${secret}`,
    `credential=${secret}`, `credentials=${secret}`, `pwd=${secret}`,
    `otp=${secret}`, `totp=${secret}`, `mfa_code=${secret}`,
    `verification_code=${secret}`, `recovery_code=${secret}`,
  ]) {
    const out = redactSensitiveText(raw, [], 1000);
    assert.ok(!out.includes(secret), `${raw} -> ${out}`);
  }
  assert.equal(redactSensitiveText('status ok, no secrets here', [], 1000), 'status ok, no secrets here');
});

test('capped JSON round7: oversized upstream body rejected while streaming, small/json-only pass', async () => {
  let pulls = 0;
  const chunk = new TextEncoder().encode('x'.repeat(1024));
  const big = new Response(new ReadableStream({
    pull(controller) { pulls += 1; if (pulls > 64) controller.close(); else controller.enqueue(chunk); },
  }));
  await assert.rejects(() => readBoundedJsonBody(big, 4096), /Payload too large/);
  assert.ok(pulls <= 8, `pulled ${pulls} chunks`);
  assert.deepEqual(await readBoundedJsonBody(new Response('{"ok":true}')), { ok: true });
  assert.deepEqual(await readBoundedJsonBody({ json: async () => ({ ok: true }) }), { ok: true });
});
