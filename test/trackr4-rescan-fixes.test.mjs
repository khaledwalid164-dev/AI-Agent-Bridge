// Trackr4 deep re-scan proof-of-fix tests (2026-12-12, base 9852a16):
// classifier is_ok/all_passed/has_failed/status_text/http_status_code/
// count/error_text shapes, punctuation + array-wrapped verdicts,
// invisible-joiner key laundering, stringified-envelope recursion,
// SQL trigger parity (stringified form, marker rotation).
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


test('classifier trackr4: structured escapes invalid, controls valid', () => {
  for (const bad of [
    '{"is_ok":false}', '{"isOk":false}', '{"all_passed":false}',
    '{"has_failed":true}', '{"is_failed":true}', '{"errored":true}',
    '{"exception_count":2}', '{"errors_count":2}', '{"total_errors":2}',
    '{"errorText":"boom"}', '{"error_detail":"boom"}',
    '{"failure_reason":"timeout"}', '{"status_text":"failed"}',
    '{"statusText":"failed"}', '{"httpStatusCode":500}',
    '{"http_status_code":500}', '{"response_status_code":503}',
    '{"status":"failed."}', '{"success":"false."}',
    '{"status":["failed"]}', '{"success":[false]}',
    '{"verdict":"not ok"}', '{"status":"not-ok"}', '{"status":"incomplete"}',
    'suc\u00adcess: false', 'suc\u2060cess: false',
    '{"result":"{\\"success\\":false}"}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"is_ok":true}', '{"has_failed":false}', '{"all_passed":true}',
    '{"exception_count":0}', '{"total_errors":0}', '{"error_text":""}',
    '{"failure_reason":"user cancelled the order"}',
    '{"status_text":"ok"}', '{"http_status_code":200}',
    '{"status":["ok"]}', '{"success":[true]}', '{"status":"complete"}',
    'error_text: handling is covered',
    'failure_reason: timeout handling is documented',
    '{"note":"the meeting starts at 10:30"}',
    '{"done":false}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger trackr4: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tr4-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"is_ok":false}', '{"isok":false}', '{"all_passed":false}',
    '{"has_failed":true}', '{"is_failed":true}', '{"errored":true}',
    '{"status_text":"failed"}', '{"status":"not-ok"}',
    '{"status":"incomplete"}', '{"http_status_code":500}',
    '{"response_status_code":503}', '{"exception_count":2}',
    '{"errors_count":2}', '{"total_errors":2}',
    '{"error_text":"boom"}', '{"error_detail":"boom"}',
    '{"status":["failed"]}', '{"success":[false]}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tr4-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tr4-job'")
    .run(JSON.stringify('{"is_ok":true,"http_status_code":200,"total_errors":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
