// Round8b deep re-scan proof-of-fix tests (2026-12-12, base 284fb9e):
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

test('classifier round8: *_flag/*_success/rc/errno/signal/killed/timeout/failing/counts invalid, controls valid', () => {
  for (const bad of [
    '{"ok_flag":false}', '{"passed_flag":false}', '{"succeeded_flag":false}', '{"all_ok_flag":false}',
    '{"job_success":false}', '{"task_success":false}', '{"run_success":false}', '{"execution_success":false}',
    '{"operation_success":false}', '{"overall_success":false}', '{"build_success":false}',
    '{"state":"broken"}', '{"health":"failing"}', '{"state":"failing"}', '{"status":"failing"}',
    '{"exit_status":"failure"}', '{"rc":1}', '{"errno":2}', '{"signal":"SIGKILL"}', '{"signal":9}',
    '{"killed":true}', '{"is_killed":true}', '{"was_killed":true}', '{"oom_killed":true}', '{"timeout":true}',
    '{"error_list":["boom"]}', '{"failed_items":["a"]}',
    '{"failed_jobs":2}', '{"jobs_failed":2}', '{"tasks_failed":2}', '{"runs_failed":2}',
    '{"assertions_failed":2}', '{"failed_assertions":2}', '{"error_count_total":3}', '{"error_total_count":3}',
    'ok_flag: false', 'job_success: false', 'killed: true', '<status>failing</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"ok_flag":true}', '{"job_success":true}', '{"rc":0}', '{"errno":0}', '{"signal":null}',
    '{"killed":false}', '{"timeout":30}', '{"timeout":"30s"}', '{"error_list":[]}', '{"failed_items":[]}',
    '{"failed_jobs":0}', '{"status":"ok"}', '{"health":"healthy"}', 'timeout: 30 seconds is the configured limit',
    'signal handling is covered in this analysis', '{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round8: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r8-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"ok_flag":false}', '{"passed_flag":false}', '{"job_success":false}', '{"task_success":false}',
    '{"killed":true}', '{"is_killed":true}', '{"oom_killed":true}', '{"timeout":true}',
    '{"status":"failing"}', '{"state":"broken"}', '{"exit_status":"failure"}',
    '{"rc":1}', '{"errno":2}', '{"signal":"SIGKILL"}', '{"failed_jobs":2}', '{"jobs_failed":2}',
    '{"error_count_total":3}', '{"error_list":["boom"]}', '{"failed_items":["a"]}',
    // round7 shapes restored after sibling snapshot overwrite:
    '{"success_flag":false}', '{"down":true}', '{"status":"too_many_requests"}', '{"traceback":"x"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'")
    .run(JSON.stringify('{"ok_flag":true,"killed":false,"rc":0,"failed_jobs":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round8: supabase/sendgrid/linear/google/shopify/databricks/mailgun/twilio/meta + generic params', () => {
  const secret = 'AbCdEfGhIjKlMnOpQrStUvWx';
  for (const raw of [
    `sbp_${secret}`, `SG.${secret}.${secret}`, `lin_api_${secret}`, `GOCSPX-${secret}`,
    `ya29.${secret}`, `shpat_${secret}`, `dapi${secret}`, `key-${secret}abcdef0123456789abcdef01`,
    `SK${'a1'.repeat(16)}`, `EAAC${secret}`, `pat_${secret}`,
    `https://x.test/?sig=${secret}`, `https://x.test/?signature=${secret}`,
    `https://x.test/?auth=${secret}`, `https://x.test/?key=${secret}`,
    `session=${secret}`, `session_id=${secret}`,
    // round7 shapes restored after sibling snapshot overwrite:
    `sk_live_${secret}`, `glpat-${secret}`, `secret_key=${secret}`, `otp=${secret}`,
    `mongodb://user:${secret}@host/db`,
  ]) {
    const out = redactSensitiveText(raw, [], 1000);
    assert.ok(!out.includes(secret), `${raw} -> ${out}`);
  }
  assert.equal(redactSensitiveText('key=name auth=none session=short', [], 1000), 'key=name auth=none session=short');
  assert.equal(redactSensitiveText('status ok, no secrets here', [], 1000), 'status ok, no secrets here');
});

test('round8 merge restoration: empty-credential auth + scope_denied coalescing survive', () => {

  assert.equal(timingSafeEqual('', ''), false);
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  const f = fixture();
  const details = { required_scope: 'mcp:write', operation: 'bridge_dispatch' };
  assert.equal(f.state.recordSecurityEvent('scope_denied', 'mcp', details).recorded, true);
  assert.equal(f.state.recordSecurityEvent('scope_denied', 'mcp', details).recorded, false);
  const count = f.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE event_type='scope_denied'").get().c;
  assert.equal(count, 1);
});
