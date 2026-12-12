// Round8 proof tests: merge-restoration of e272ad4 clobbered by 1efa719 + new classifier escapes.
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'test-secret' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, counts };
}

// Round11 proof tests: sound/no_errors/unstable escapes + redaction + SQL parity.
// Lifecycle controls reconciled on 29ad5f7: round10b superseded the
// round8b/round10 control (done/finished/complete/build_passing:false now
// invalid); degraded/partial/suspended verdicts stay valid.
test('classifier round11b: sound/unstable/counts/text invalid, lifecycle controls valid', () => {
  for (const bad of [
    '{"sound":false}','sound: false','{"is_sound":false}','{"pristine":false}','{"optimal":false}',
    '{"robust":false}','{"flawless":false}','{"unbroken":false}','{"undamaged":false}',
    '{"error_free":false}','{"fault_free":false}','{"no_errors":false}','{"no_failures":false}',
    '{"no_issues":false}','{"build_passing":false}','{"ci_passing":false}','{"checks_passing":false}',
    '{"all_tests_passed":false}','{"test_passed":false}','{"build_passed":false}','{"validated":false}',
    '{"authenticated":false}','{"is_authenticated":false}','{"authorized":false}','{"accessible":false}',
    '{"damaged":true}','damaged: true','{"impaired":true}','{"glitching":true}','{"flaky":true}',
    '{"unstable":true}','{"is_unstable":true}','{"unreliable":true}','{"saturated":true}',
    '{"exhausted":true}','{"depleted":true}','{"memory_leak":true}','{"oom":true}',
    '{"out_of_memory":true}','{"segfault":true}','{"panicked":true}','{"terminated":true}',
    '{"revoked":true}','{"locked_out":true}','{"misbehaving":true}','{"crashing":true}',
    '{"hanging":true}','{"quota_exceeded":true}','{"auth_failed":true}','{"build_failed":true}',
    '{"deploy_failed":true}','{"ci_failed":true}',
    '{"status":"unstable"}','{"status":"flaky"}','{"result":"damaged"}','{"status":"saturated"}',
    '{"status":"revoked"}','{"status":"locked_out"}','{"status":"out_of_memory"}',
    '{"status":"segfault"}','{"status":"not_authorized"}','{"status":"not_authenticated"}',
    '{"status":"access_revoked"}',
    '{"failed_requests":1}','{"dropped_requests":1}','{"rejected_requests":1}','{"http_errors":1}',
    '{"server_errors":1}','{"auth_failures":1}','{"login_failures":1}','{"validation_errors":1}',
    '{"runtime_errors":1}','{"unhandled_exceptions":1}','{"panics":1}','{"segfaults":1}',
    '{"oom_kills":1}','{"connection_errors":1}','{"network_errors":1}',
    '{"crash_reason":"boom"}','{"error_cause":"boom"}','{"fault_reason":"boom"}',
    '{"failure_cause":"boom"}','{"exception_detail":"boom"}','{"crash_log":"boom"}','{"error_log":"boom"}',
    '{"type":"crash"}','{"type":"outage"}','{"type":"incident"}','{"type":"error"}',
    '{"severity":"panic"}','{"severity":"error"}','{"level":"panic"}',
    '{"child_exit_code":1}','{"command_exit_code":2}','{"exit_value":1}','{"subprocess_returncode":1}',
    '<sound>false</sound>','<no_errors>false</no_errors>','<unstable>true</unstable>',
    '<damaged>true</damaged>','<status>unstable</status>','<status>locked_out</status>',
    '{"green":false}','{"hung":true}','{"done":false}','{"finished":false}','{"complete":false}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"sound":true}','{"no_errors":true}','{"damaged":false}','{"unstable":false}',
    '{"failed_requests":0}','{"crash_reason":""}','{"type":"result"}','{"severity":"info"}',
    '{"status":"suspended"}','{"status":"paused"}','{"status":"pending"}',
    '{"status":"degraded"}','{"status":"partial"}',
    'crash_reason: handling is documented here','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round11b: stringified form blocked, marker sound, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r11b-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"sound":false}','{"no_errors":false}','{"build_passing":false}','{"authenticated":false}',
    '{"damaged":true}','{"unstable":true}','{"oom":true}','{"quota_exceeded":true}',
    '{"auth_failed":true}','{"status":"unstable"}','{"status":"locked_out"}',
    '{"failed_requests":1}','{"auth_failures":2}','{"crash_reason":"boom"}','{"error_cause":"boom"}',
    '{"type":"crash"}','{"severity":"panic"}','{"child_exit_code":1}','{"green":false}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r11b-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r11b-job'")
    .run(JSON.stringify('{"sound":true,"damaged":false}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round11b: Cerebras/Fireworks/Voyage/Jina/Apify/E2B/Sourcegraph/Buildkite/CircleCI/Atlassian/Deno/Fly/1Password/Modal', () => {
  const a = 'a'.repeat(32);
  const toks = [['csk', '-'], ['fw', '_'], ['pa', '-'], ['jina', '_'], ['apify', '_api_'],
    ['e2b', '_'], ['sgp', '_'], ['bkua', '_'], ['CCI', 'PAT_'], ['AT', 'ATT3xFfGF0'],
    ['AT', 'CTT3xFfGN0'], ['ddp', '_'], ['fm1', '_'], ['fo1', '_'], ['ops', '_eyJ'],
    ['ak', '-'], ['as', '-']].map(([x, y]) => x + y + a);
  for (const s of toks) assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(a), s.slice(0, 10));
  assert.equal(redactSensitiveText('https://example.com/path', [], 1000), 'https://example.com/path');
});
