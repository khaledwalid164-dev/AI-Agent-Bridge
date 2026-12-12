// Round8 proof tests: 1efa719 snapshot regression restored (round7 SQL
// parity/redaction/caps overwritten by a b10517f-based snapshot push)
// + new classifier health flags and redaction token shapes.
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
const [{ BridgeState }, { detectFalseSuccessOutput }, { redactSensitiveText, timingSafeEqual }] = await Promise.all([
  import('../src/worker.mjs'), import('../src/output-classifier.mjs'), import('../src/security.mjs'),
]);

test('round8 classifier: failure_occurred/health-flag escapes invalid, controls valid', () => {
  for (const bad of [
    '{"failure_occurred":true}', '{"broken":true}', '{"is_broken":true}',
    '{"is_crashed":true}', '{"unresponsive":true}', '{"is_unresponsive":true}',
    '{"everything_ok":false}', '{"checks_passed":false}', '{"tests_ok":false}',
    '{"build_ok":false}', '{"deploy_ok":false}', '{"is_online":false}',
    '{"connected":false}', '{"is_connected":false}', '{"reachable":false}',
    '{"responding":false}', '{"operational":false}', '{"functional":false}',
    '{"working":false}', '{"is_working":false}', '<working>false</working>',
    '{"success_flag":false}', '{"down":true}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"failure_occurred":false}', '{"broken":false}', '{"everything_ok":true}',
    '{"checks_passed":true}', '{"working":true}', '{"connected":true}',
    '{"success_flag":true}', '{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('round8 redaction: restored round7 + new token shapes, controls intact', () => {
  const secret = 'abcdefghijklmnopqrstuvwx';
  for (const raw of [
    `sk_live_${secret}`, `glpat-${secret}`, `postgres://user:${secret}@host/db`,
    `redis://:${secret}@host/`, `secret_key=${secret}`, `otp=${secret}`,
    `SG.${secret}.${secret}`, `shpat_${secret}`, `sq0atp-${secret}`,
    `lin_api_${secret}`, `re_${secret}`, `sbp_${secret}`, `hvs.${secret}`,
    `dp.st.${secret}`, `AGE-SECRET-KEY-1${'Q'.repeat(40)}`,
    `EAACEdEose0cBA${secret}`,
  ]) {
    const out = redactSensitiveText(raw, [], 1000);
    assert.ok(!out.includes(secret), `${raw} -> ${out}`);
  }
  assert.equal(redactSensitiveText('status ok, working fine', [], 1000), 'status ok, working fine');
  assert.equal(timingSafeEqual('', ''), false);
});

test('round8 SQL trigger: restored round7 + round8 parity, reconstruction no DDL', async () => {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0; let triggerDdl = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) triggerDdl += 1;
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
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: '<redacted>' };
  const state = new BridgeState(ctx, env);
  state.setControlMode('RUNNING');
  await state.dispatchEvent('r8-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"success_flag":false}', '{"down":true}', '{"status":"too_many_requests"}',
    '{"grpc_status":"internal"}', '{"traceback":"x"}', '{"failure_occurred":true}',
    '{"everything_ok":false}', '{"checks_passed":false}', '{"working":false}',
    '{"connected":false}', '{"broken":true}', '{"is_crashed":true}',
  ]) {
    assert.throws(
      () => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r8-job'")
    .run(JSON.stringify('{"success_flag":true,"failure_occurred":false,"working":true}'));
  const before = triggerDdl;
  assert.ok(new BridgeState(ctx, env));
  assert.equal(triggerDdl, before);
  // scope_denied coalescing (Track-A gain) still present after restore
  assert.equal(state.recordSecurityEvent('scope_denied', 'mcp', { tool: 'x' }).recorded, true);
  assert.equal(state.recordSecurityEvent('scope_denied', 'mcp', { tool: 'x' }).coalesced, true);
});
