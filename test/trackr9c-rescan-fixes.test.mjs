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



// Round9b proof tests: gitleaks synthetic-fixture fingerprints + new escapes.
test('classifier round9c: passing/failing/degraded/counts/text escapes invalid, controls valid', () => {
  for (const bad of [
    '{"passing":false}','passing: false','{"is_passing":false}','{"all_checks_passed":false}',
    '{"checks_ok":false}','{"is_green":false}','{"failing":true}','failing: true',
    '{"is_failing":true}','{"tests_failing":true}','{"erroring":true}','{"has_crash":true}',
    '{"status":"stalled"}','{"status":"stuck"}','{"result":"stalled"}','{"crash_count":1}','{"timeout_count":2}','{"rejected_count":1}',
    '{"broken_count":1}','{"cancelled_count":1}','{"dead_count":1}',
    '{"error_info":"boom"}','{"error_output":"boom"}','{"exception_text":"boom"}','{"failure_info":"boom"}',
    '<passing>false</passing>','<failing>true</failing>','<status>stalled</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"passing":true}','{"failing":false}','{"status":"green"}','{"crash_count":0}',
    '{"status":"degraded"}','{"status":"partial"}', // round6 deliberate controls
    '{"error_info":""}','error_info: handling is documented here','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round9c: stringified form blocked, marker passing, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r9c-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"passing":false}','{"is_passing":false}','{"checks_ok":false}','{"is_green":false}',
    '{"failing":true}','{"erroring":true}','{"has_crash":true}',
    '{"status":"stalled"}','{"status":"stuck"}','{"result":"stalled"}',
    '{"crash_count":1}','{"timeout_count":2}','{"error_info":"boom"}','{"failure_info":"boom"}',
    '{"all_good":false}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9c-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9c-job'")
    .run(JSON.stringify('{"passing":true,"failing":false}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round9c: DO doo/dor, PostHog phc, Brevo, Slack xoxe, Sentry DSN userinfo', () => {
  const a = 'a'.repeat(32);
  for (const s of [`doo_v1_${a}`,`dor_v1_${a}`,`dop_v1_${a}`,`phc_${a}`,`xkeysib-${a}`]) {
    assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(a), s.slice(0, 12));
  }
  assert.equal(redactSensitiveText(`xoxe.xoxp-1-${a}`, [], 1000), '[SLACK_TOKEN_REDACTED]');
  const dsn = redactSensitiveText(`https://${'abcdef0123456789'.repeat(2)}@o123.ingest.sentry.io/456`, [], 1000);
  assert.ok(!dsn.includes('abcdef0123456789') && dsn.includes('[REDACTED]@'), dsn);
  assert.equal(redactSensitiveText('https://example.com/path', [], 1000), 'https://example.com/path');
});

test('gitleaks round9c: narrow fingerprints for synthetic fixtures, no allowlist widening', () => {
  const ignore = readFileSync(new URL('../.gitleaksignore', import.meta.url), 'utf8');
  for (const fp of [
    '0fc5a2119e117d05a3d1dd67dc65abe396c2eb3c:test/trackr8b-rescan-fixes.test.mjs:stripe-access-token:116',
    '0fc5a2119e117d05a3d1dd67dc65abe396c2eb3c:test/trackr8b-rescan-fixes.test.mjs:gitlab-pat:117',
  ]) assert.ok(ignore.includes(fp), fp);
  assert.ok(ignore.includes('BINDING PROCESS'));
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  assert.ok(!toml.includes('trackr8b'), 'allowlist must not widen for fixtures');
  assert.equal((toml.match(/ops-sync-automation/g) || []).length, 1, 'ops-sync allowlist scoped to exactly one path');
  assert.ok(!ignore.includes('ops-sync-automation.test.mjs:generic-api-key'), 'ops-sync fingerprints cleaned up, allowlist is root fix');
});
