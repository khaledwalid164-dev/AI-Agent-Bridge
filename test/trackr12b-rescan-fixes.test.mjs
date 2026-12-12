// Round12 proof tests: system_ok/system_failed classifier escapes,
// SQL parity (marker system_ok), redaction shapes, capped provider bodies.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { redactSensitiveText }, { runGeminiApi }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/security.mjs'),
  import('../scripts/bridge-router.mjs'),
]);

function fixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const counts = { triggerDdl: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) counts.triggerDdl += 1;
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

test('classifier round12: system_ok/system_failed/outage/count/text invalid, controls valid', () => {
  for (const bad of [
    '{"system_ok":false}','{"platform_ok":false}','{"app_ok":false}','{"site_ok":false}',
    '{"network_ok":false}','{"storage_ok":false}','{"queue_ok":false}','{"gateway_ok":false}',
    '{"cache_ok":false}','{"dns_ok":false}','{"email_ok":false}','{"payment_ok":false}',
    '{"login_ok":false}','{"all_systems_ok":false}','{"services_ok":false}','{"endpoints_ok":false}',
    '{"hosts_ok":false}','{"nodes_ok":false}','{"pods_ok":false}','{"suite_passed":false}',
    '{"ci_passed":false}','{"pipeline_passed":false}','{"task_succeeded":false}','{"run_succeeded":false}',
    '{"sync_succeeded":false}','{"backup_succeeded":false}','{"migration_succeeded":false}',
    '{"release_ok":false}','{"rollout_ok":false}','{"e2e_passed":false}','{"lint_passed":false}',
    '{"security_ok":false}','{"sla_ok":false}','{"quota_ok":false}','{"circuit_closed":false}',
    '{"connection_ok":false}','{"upstream_ok":false}','{"services_healthy":false}',
    '{"endpoints_healthy":false}','{"fully_healthy":false}','{"everything_healthy":false}',
    '{"serving_traffic":false}','{"accepting_requests":false}','{"replication_ok":false}',
    '{"integrity_ok":false}','{"checksum_ok":false}','system_ok: false',
    '{"system_failed":true}','{"platform_down":true}','{"app_down":true}','{"site_down":true}',
    '{"gateway_down":true}','{"cache_down":true}','{"queue_down":true}','{"dns_failure":true}',
    '{"cert_expired":true}','{"certificate_expired":true}','{"token_expired":true}',
    '{"session_expired":true}','{"license_expired":true}','{"quota_hit":true}',
    '{"rate_limit_hit":true}','{"compromised":true}','{"breached":true}','{"data_loss":true}',
    '{"integrity_failed":true}','{"checksum_mismatch":true}','{"auth_error":true}',
    '{"payment_failed":true}','{"transaction_failed":true}','{"delivery_failed":true}',
    '{"webhook_failed":true}','{"sync_failed":true}','{"backup_failed":true}',
    '{"migration_failed":true}','{"rollback_required":true}','{"deploy_error":true}',
    '{"runtime_error":true}','{"disk_full":true}','{"out_of_memory":true}',
    '{"connection_error":true}','{"connection_refused":true}','{"upstream_down":true}',
    '{"dependency_down":true}','{"service_unhealthy":true}','{"api_down":true}','{"db_down":true}',
    '{"partial_outage":true}','{"total_outage":true}','{"active_incident":true}',
    '{"critical_alert":true}','{"intervention_required":true}','{"escalated":true}',
    '{"restart_required":true}','{"credentials_expired":true}',
    '{"status":"partial_outage"}','{"status":"total_outage"}','{"status":"service_unhealthy"}',
    '{"status":"system_failed"}','{"status":"platform_down"}','{"status":"app_down"}',
    '{"status":"gateway_down"}','{"status":"upstream_down"}','{"status":"dependency_down"}',
    '{"status":"data_loss"}','{"status":"disk_full"}','{"status":"out_of_memory"}',
    '{"status":"connection_refused"}','{"status":"auth_error"}','{"status":"payment_failed"}',
    '{"status":"sync_failed"}','{"status":"backup_failed"}','{"status":"migration_failed"}',
    '{"status":"runtime_error"}','{"status":"certificate_expired"}','{"status":"token_expired"}',
    '{"status":"quota_hit"}','{"status":"compromised"}','{"status":"breached"}',
    '{"status":"escalated"}','{"status":"intervention_required"}','{"status":"out_of_service"}',
    '{"status":"service_outage"}','{"status":"system_outage"}','{"status":"not_healthy"}',
    '{"health":"total_outage"}',
    '{"failed_services":1}','{"failed_hosts":1}','{"failed_nodes":1}','{"failed_pods":1}',
    '{"failed_containers":1}','{"failed_logins":1}','{"login_failures":1}','{"auth_errors":1}',
    '{"payment_failures":1}','{"delivery_failures":1}','{"webhook_failures":1}',
    '{"sync_failures":1}','{"backup_failures":1}','{"migration_failures":1}',
    '{"deploy_failures":1}','{"pipeline_failures":1}','{"api_errors":1}','{"db_errors":1}',
    '{"network_errors":1}','{"connection_errors":1}','{"server_errors":1}','{"http_errors":1}',
    '{"dropped_requests":1}','{"dead_letters":1}','{"stuck_jobs":1}','{"crashed_workers":1}',
    '{"oom_kills":1}','{"disk_errors":1}','{"io_errors":1}','{"security_incidents":1}',
    '{"breaches":1}','{"critical_vulnerabilities":1}',
    '{"outage_message":"boom"}','{"incident_message":"boom"}','{"alert_message":"boom"}',
    '{"failure_explanation":"boom"}','{"incident_cause":"boom"}','{"outage_cause":"boom"}',
    '{"crash_cause":"boom"}','{"incident_reason":"boom"}','{"alert_reason":"boom"}',
    '{"unhealthy_reason":"boom"}','{"down_reason":"boom"}','{"offline_reason":"boom"}',
    '{"unavailable_reason":"boom"}','{"rejection_reason":"boom"}','{"cancellation_reason":"boom"}',
    '{"termination_reason":"boom"}','{"timeout_reason":"boom"}',
    '<system_ok>false</system_ok>','<services_healthy>false</services_healthy>',
    '<system_failed>true</system_failed>','<status>total_outage</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"system_ok":true}','{"system_failed":false}','{"circuit_closed":true}',
    '{"status":"degraded"}','{"status":"partial"}','{"status":"maintenance"}',
    '{"status":"warning"}','{"status":"pending"}','{"status":"amber"}','{"status":"yellow"}',
    '{"failed_services":0}','{"outage_message":""}','{"ok":true}','{"in_progress":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round12: stringified parity, marker system_ok, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r12-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"system_ok":false}','{"services_healthy":false}','{"circuit_closed":false}',
    '{"system_failed":true}','{"api_down":true}','{"data_loss":true}',
    '{"status":"total_outage"}','{"result":"partial_outage"}','{"failed_services":1}',
    '{"oom_kills":1}','{"outage_message":"boom"}','{"incident_cause":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r12-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r12-job'")
    .run(JSON.stringify('{"system_ok":true,"failed_services":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction + body-cap round12: Cerebras/Fireworks/Fly/Grafana/Amazon/Modal/sk_ shapes; oversized provider body rejected', async () => {
  const a = 'a'.repeat(40);
  const shapes = [
    ['cs', 'k-', a].join(''), ['f', 'w_', a].join(''), ['fo', '1_', a].join(''),
    ['gl', 'c_', a].join(''), ['amzn', '.mws.', a].join(''),
    ['amzn1', '.application-oa2-client.', a].join(''),
    ['a', 'k-', a].join(''), ['a', 's-', a].join(''), ['s', 'k_', a].join(''),
  ];
  for (const s of shapes) {
    assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(s), s.slice(0, 12));
  }
  const big = new Response('x'.repeat(1_100_000), { status: 200 });
  await assert.rejects(
    runGeminiApi('task', { apiKey: 'test-key', fetch: async () => big }),
    /Payload too large/,
  );
});
