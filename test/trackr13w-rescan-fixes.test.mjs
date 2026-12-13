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


test('classifier round13w: memory_ok/memory_full/database_error/count/text invalid, controls valid', () => {
  for (const bad of [
    '{"memory_ok":false}','{"cpu_ok":false}','{"disk_ok":false}','{"database_ok":false}',
    '{"network_healthy":false}','{"db_healthy":false}','{"api_healthy":false}','{"gateway_healthy":false}',
    '{"dependency_ok":false}','{"token_valid":false}','{"signature_valid":false}','{"config_ok":false}',
    '{"runtime_ok":false}','{"canary_ok":false}','{"smoke_ok":false}','{"latency_ok":false}',
    '{"quota_available":false}','{"credits_available":false}','{"all_checks_ok":false}',
    'memory_ok: false','{"memory_ok":[false]}',
    '{"memory_full":true}','{"cpu_saturated":true}','{"pool_exhausted":true}','{"file_not_found":true}',
    '{"service_unavailable":true}','{"temporarily_unavailable":true}','{"over_capacity":true}',
    '{"limit_exceeded":true}','{"high_error_rate":true}','{"database_error":true}',
    '{"database_error":"boom"}','{"network_error":"boom"}','{"gateway_error":"boom"}',
    '{"cluster_down":true}','{"database_unavailable":true}','{"critical_failure":true}',
    '{"status":"temporarily_unavailable"}','{"status":"memory_full"}','{"status":"critical_failure"}',
    '{"status":"database_error"}','{"health":"pool_exhausted"}',
    '{"database_errors":2}','{"network_failures":2}','{"connection_timeouts":2}','{"deadlocks":1}',
    '{"query_errors":2}','{"lock_timeouts":2}',
    '{"database_error_message":"boom"}','{"network_error_message":"boom"}','{"incident_explanation":"boom"}',
    '<memory_ok>false</memory_ok>','<memory_full>true</memory_full>','<status>temporarily_unavailable</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"memory_ok":true}','{"memory_full":false}','{"database_error":""}','{"database_error_message":""}',
    '{"status":"degraded"}','{"status":"partial"}','{"status":"maintenance"}','{"status":"warning"}',
    '{"status":"pending"}','{"database_errors":0}','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round13w: stringified parity, marker memory_ok, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r13w-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"memory_ok":false}','{"database_ok":false}','{"memory_full":true}','{"pool_exhausted":true}',
    '{"status":"temporarily_unavailable"}','{"database_errors":2}','{"database_error":"boom"}',
    '{"database_error_message":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r13w-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r13w-job'")
    .run(JSON.stringify('{"memory_ok":true,"database_errors":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round13w: Figma/ClickUp/Honeycomb/Pulumi/GitLab/JFrog/Vault/Brave/Terraform/Linear/NR shapes', () => {
  const a = 'a'.repeat(40);
  const shapes = [
    ['fig', 'd_', a].join(''), ['p', 'k_', a].join(''), ['hca', 'ik_', a].join(''),
    ['pu', 'l-', a].join(''), ['glso', 'at-', a].join(''), ['AK', 'Cp', a].join(''),
    ['hv', 'r.', a].join(''), ['BS', 'A', a].join(''), ['atlas', 'v1.', a].join(''),
    ['lin_', 'oauth_', a].join(''), ['nr', 'js-', a].join(''),
  ];
  for (const s of shapes) {
    const out = redactSensitiveText(`x ${s} y`, [], 10000);
    assert.ok(!out.includes(s), s);
    assert.ok(out.includes('REDACTED'), s);
  }
});

test('gitleaks round13w: narrow fingerprint parity, c4105375 attribution, no allowlist widening', () => {
  const fps = fn => readFileSync(new URL(`../${fn}`, import.meta.url), 'utf8')
    .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).sort();
  assert.deepEqual(fps('.gitleaksignore'), fps('.betterleaksignore'));
  assert.ok(!fps('.gitleaksignore').some(fp => fp.includes('ops-sync-automation')), 'ops-sync fingerprints cleaned up');
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  assert.equal((toml.match(/ops-sync-automation/g) || []).length, 1, 'ops-sync allowlist scoped to exactly one path');
  assert.ok(toml.includes("regexes = ['1234567890abcdef']"), 'exact dummy value only');
  const fixtureSrc = readFileSync(new URL('./ops-sync-automation.test.mjs', import.meta.url), 'utf8');
  assert.ok(fixtureSrc.includes("['lin', 'api',"), 'fixture stays split/join-constructed');
});

test('body-cap round13w: gateway fallback declared content-length precheck', async () => {
  let read = false;
  const src = { headers: new Headers({ 'content-length': '999999' }), text: async () => { read = true; return 'x'; } };
  await assert.rejects(() => readBoundedGatewayText(src, 1024), /exceeds size limit/);
  assert.equal(read, false);
  const ok = { headers: new Headers({ 'content-length': '2' }), text: async () => 'ok' };
  assert.equal(await readBoundedGatewayText(ok, 1024), 'ok');
});
