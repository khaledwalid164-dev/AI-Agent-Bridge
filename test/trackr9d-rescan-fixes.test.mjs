// Round9 deep re-scan proof-of-fix tests (2026-12-12, base c582bc6):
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


test('classifier round9: success_bool/not_ok/unsuccessful/retcode/counts/errno/SIG/HTTP invalid, controls valid', () => {
  for (const bad of [
    '{"success_bool":false}',
    '{"not_ok":true}', '{"unsuccessful":true}',
    '{"not_successful":true}', '{"retcode":2}', '{"errors_found":3}', '{"steps_failed":1}',
    '{"step_failures":1}', '{"exit_code":"SIGTERM"}', '{"returncode":"SIGKILL"}',
    '{"code":"ECONNREFUSED"}', '{"error_code":"EACCES"}', '{"error_code":"ETIMEDOUT"}',
    'success_bool: false', 'not_ok: true', 'retcode: 2', 'errors_found: 3',
    'HTTP/1.1 500 Internal Server Error', 'HTTP/2 404 Not Found', 'exit code 1', 'exit code: 137',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"success_bool":true}', '{"not_ok":false}',
    '{"unsuccessful":false}', '{"retcode":0}', '{"errors_found":0}', '{"steps_failed":0}',
    '{"exit_code":0}', '{"code":"OK"}', '{"error_code":0}', '{"error_code":""}',
    'HTTP/1.1 200 OK', 'exit code 0', 'The done flag is documented in this analysis.',
    '{"success":true}', '{"done":false}', '{"finished":false}', 'All steps finished successfully.',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round9: stringified parity + reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r9-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"success_bool":false}', '{"not_ok":true}',
    '{"unsuccessful":true}', '{"retcode":2}', '{"errors_found":3}', '{"steps_failed":1}',
    '{"exit_code":"SIGTERM"}', '{"code":"ECONNREFUSED"}', '{"error_code":"EACCES"}',
    '{"ok_flag":false}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9-job'")
    .run(JSON.stringify('{"success_bool":true,"not_ok":false,"retcode":0,"errors_found":0}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round9: webhook URLs/Azure/CSRF/header keys/sshpass/curl/Auth-Token', () => {
  const secret = 'AbCdEfGhIjKlMnOpQrStUvWx';
  for (const raw of [
    `https://hooks.slack.com/services/T000/B000/${secret}`,
    `https://discord.com/api/webhooks/123456/${secret}`,
    `DefaultEndpointsProtocol=https;AccountName=x;AccountKey=${secret}==;EndpointSuffix=core.windows.net`,
    `csrftoken=${secret}`, `csrf_token: ${secret}`, `x-api-key: ${secret}`, `X-Auth-Token: ${secret}`,
    `Authorization: Token ${secret}`, `sshpass -p ${secret} ssh host`,
    `curl -u admin:${secret} https://example.test`,
  ]) {
    const out = redactSensitiveText(raw, [], 1000);
    assert.ok(!out.includes(secret), `${raw} -> ${out}`);
  }
  assert.equal(redactSensitiveText('status ok, webhook delivered, csrf check passed', [], 1000),
    'status ok, webhook delivered, csrf check passed');
});
