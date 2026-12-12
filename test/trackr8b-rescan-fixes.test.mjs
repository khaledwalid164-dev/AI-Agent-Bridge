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




test('classifier round8b: valid/accepted/resolved/any_failed/degraded escapes invalid, controls valid', () => {
  for (const bad of [
    '{"valid":false}','{"is_valid":false}','{"accepted":false}','{"is_accepted":false}',
    '{"resolved":false}','{"operational":false}','{"functional":false}',
    '{"working":false}','{"up":false}','{"is_up":false}','{"reachable":false}',
    '{"responsive":false}','{"verified":false}','{"confirmed":false}',
    '{"any_failed":true}','{"some_failed":true}','{"degraded":true}','{"is_degraded":true}',
    '{"partial":true}','{"incomplete":true}','{"truncated":true}','{"timeout":true}',
    '{"has_timeout":true}','{"missing":true}','{"broken":true}','{"corrupted":true}','{"stale":true}',
    '{"all_ok":true,"any_failed":true}','<is_valid>false</is_valid>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"valid":true}','{"accepted":true}',
    '{"resolved":true}','{"operational":true}','{"working":true}','{"up":true}',
    '{"reachable":true}','{"verified":true}','{"any_failed":false}','{"degraded":false}',
    '{"partial":false}','{"incomplete":false}','{"truncated":false}','{"timeout":30}',
    '{"timeout":false}','{"missing":false}','{"stale":false}','{"ok":true}','{"done":false}','{"complete":false}','{"finished":false}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round8b: stringified form blocked + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r8-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"is_valid":false}','{"valid":false}','{"accepted":false}',
    '{"resolved":false}','{"operational":false}','{"reachable":false}',
    '{"any_failed":true}','{"degraded":true}','{"partial":true}','{"incomplete":true}',
    '{"truncated":true}','{"timeout":true}','{"broken":true}',
    '{"success_flag":false}','{"down":true}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'")
    .run(JSON.stringify('{"is_valid":true,"any_failed":false,"degraded":false}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('merge restoration: e272 redaction + 1efa timingSafeEqual empty both present', () => {
  assert.ok(!redactSensitiveText(['sk','live','abcdefghijklmnopqrst'].join('_')).includes('abcdefghijklmnopqrst'));
  assert.ok(!redactSensitiveText(['glpat','abcdefghijklmnopqrst'].join('-')).includes('abcdefghijklmnopqrst'));
  assert.equal(timingSafeEqual('', ''), false);
  assert.equal(timingSafeEqual('abc', 'abc'), true);
  assert.equal(timingSafeEqual('abc', 'abd'), false);
});
