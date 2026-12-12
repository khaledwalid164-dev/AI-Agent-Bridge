// Round11 proof tests: union-restore f7a0647 clobbered by 29ad5f7 + new escapes.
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

// Round10 proof tests: classifier/redaction/body-cap/SQL parity + gitleaks fixtures.

test('classifier round11: union-restore + all_healthy/system_down/major_outage/count/text invalid, controls valid', () => {
  for (const bad of [
    '{"pass":false}','{"build_passed":false}','{"tests_success":false}','{"overall_ok":false}','{"service_healthy":false}',
    '{"errors_present":true}','{"exception_occurred":true}','{"problems_found":1}','{"done":false}',
    '{"all_healthy":false}','{"system_healthy":false}','{"service_ok":false}','{"api_ok":false}','{"db_ok":false}',
    '{"endpoint_ok":false}','{"all_operational":false}','{"everything_passed":false}','{"build_succeeded":false}',
    '{"deploy_succeeded":false}','{"job_succeeded":false}','{"checks_green":false}','{"fully_operational":false}',
    '{"healthcheck_passed":false}','{"probe_ok":false}','{"cluster_healthy":false}','{"database_healthy":false}',
    '{"auth_ok":false}','{"sync_ok":false}','{"backup_ok":false}','{"migration_ok":false}','{"all_done":false}',
    'all_healthy: false','service_ok: false',
    '{"system_down":true}','{"service_failed":true}','{"api_failed":true}','{"endpoint_down":true}',
    '{"has_outage":true}','{"database_down":true}','{"connection_lost":true}','{"network_down":true}',
    '{"server_down":true}','{"errors_detected":true}','{"fault_detected":true}','{"anomaly_detected":true}',
    '{"incident_open":true}','{"alert_firing":true}','{"alarm_active":true}','{"capacity_exceeded":true}',
    '{"deadline_exceeded":true}','{"sla_breached":true}','{"circuit_open":true}',
    '{"status":"system_down"}','{"status":"service_down"}','{"status":"major_outage"}',
    '{"status":"not_operational"}','{"status":"database_down"}','{"status":"connection_lost"}',
    '{"status":"network_error"}','{"status":"server_error"}','{"status":"upstream_error"}',
    '{"status":"dependency_failure"}','{"status":"circuit_open"}','{"status":"sla_breached"}',
    '{"status":"deadline_exceeded"}','{"status":"capacity_exceeded"}','{"status":"action_required"}',
    '{"status":"needs_attention"}','{"health":"major_outage"}',
    '{"failed_endpoints":2}','{"down_count":1}','{"outage_events":1}','{"failed_probes":2}',
    '{"probe_failures":1}','{"unhealthy_count":1}','{"offline_count":1}','{"hosts_down":1}',
    '{"services_down":1}','{"alerts_firing":1}','{"active_alerts":1}','{"open_incidents":1}',
    '{"anomaly_count":1}','{"issues_detected":1}','{"sla_breaches":1}',
    '{"outage_reason":"boom"}','{"downtime_reason":"boom"}','{"error_summary":"boom"}',
    '{"failure_summary":"boom"}','{"incident_summary":"boom"}','{"root_cause":"boom"}',
    '{"outage_details":"boom"}','{"incident_details":"boom"}','{"alert_details":"boom"}',
    '{"incident_report":"boom"}',
    '<all_healthy>false</all_healthy>','<service_ok>false</service_ok>','<system_down>true</system_down>',
    '<status>major_outage</status>','<pass>false</pass>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"all_healthy":true}','{"service_ok":true}','{"system_down":false}','{"done":true}',
    '{"status":"degraded"}','{"status":"partial"}','{"status":"maintenance"}','{"status":"warning"}',
    '{"status":"pending"}','{"status":"ready"}','{"failed_endpoints":0}','{"outage_reason":""}',
    '{"ok":true}','{"in_progress":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round11: stringified parity, marker all_healthy, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r11-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"pass":false}','{"build_passed":false}','{"errors_present":true}','{"problems_found":1}',
    '{"all_healthy":false}','{"service_ok":false}','{"system_down":true}','{"circuit_open":true}',
    '{"status":"major_outage"}','{"result":"system_down"}','{"failed_endpoints":2}',
    '{"outage_reason":"boom"}','{"root_cause":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r11-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r11-job'")
    .run(JSON.stringify('{"all_healthy":true,"failed_endpoints":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round11: E2B/Langfuse/Sonar/Buildkite/Polar/Paddle/Woo/Stytch/Helicone shapes', () => {
  const a = 'a'.repeat(40);
  const shapes = [
    ['e2', 'b_', a].join(''), ['pk', '-lf-', a].join(''), ['sk', '-lf-', a].join(''),
    ['sq', 'u_', a].join(''), ['sq', 'a_', a].join(''), ['bk', 'ua_', a].join(''),
    ['polar', '_oat_', a].join(''), ['pdl', '_live_', a].join(''),
    ['ck', '_', 'abcdef0123456789'.repeat(3)].join(''),
    ['cs', '_', 'abcdef0123456789'.repeat(3)].join(''),
    ['secret', '-test-', a].join(''), ['sk', '-helicone-', a].join(''),
  ];
  for (const s of shapes) {
    assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(s), s.slice(0, 12));
  }
});
