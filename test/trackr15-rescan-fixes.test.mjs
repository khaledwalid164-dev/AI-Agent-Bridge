// Round15 proof tests: anchored prose failure statements (Executor B spec), camelCase XML/verdict values + SQL parity, camel credential-name redaction, json()-only body caps, capped queue count.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText }, { readBoundedGatewayText }] = await Promise.all([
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

test('classifier round15: anchored whole-output prose failure statements invalid, discussion controls valid', () => {
  for (const bad of [
    'Failure recorded.', 'Failure recorded', 'Error recorded.',
    'Failure: provider unavailable', 'Error: provider unavailable',
    'Failure - provider unavailable', 'Fatal: service unavailable',
    'FAILED', 'FAILURE', 'ERROR', 'Failed.', '❌ Failed',
    '❌ Failure: provider unavailable',
    'Execution failed.', 'Job failed.', 'Request failed.', 'Operation failed.',
    'All tasks failed.', 'The build failed.', 'Build failed.', 'Tests failed.',
    'Unable to complete the task.', 'The request could not be completed.',
    'I cannot help with that.', "Sorry, I can't do that.", 'I cannot complete this request.',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    // Executor B FP guards: continuation/discussion prose stays valid.
    'Failure recorded in changelog; fix shipped, tests pass.',
    'failure recording and error logs; tests passed',
    'The failure recorded in the changelog was fixed in v2.',
    'Failure recorded. The error log has been indexed and the fix shipped; tests pass.',
    'The build failed earlier but now passes; tests green.',
    'Failure modes are documented; error handling is robust.',
    'Error handling: timeouts are retried with backoff.',
    'Task completed successfully.', '{"status":"degraded"}', '{"success":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('classifier round15: camelCase XML envelopes and camel verdict values invalid, negated/degraded controls valid', () => {
  for (const bad of [
    '<deploymentOk>false</deploymentOk>', '<deploymentFailed>true</deploymentFailed>',
    '<status>deploymentFailed</status>', '<errorCount>3</errorCount>',
    '<deploymentErrors>2</deploymentErrors>', '<deploymentError>boom</deploymentError>',
    '<error>boom</error>', '<frobnicateHealthy>false</frobnicateHealthy>',
    '<frobnicateCancelled>true</frobnicateCancelled>', '<health>deploymentUnhealthy</health>',
    '{"status":"deploymentFailed"}', '{"health":"deploymentUnhealthy"}',
    'status: deploymentFailed', '{"verdict":"notOk"}', '{"outcome":"rolloutCancelled"}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '<deploymentOk>true</deploymentOk>', '<deploymentFailed>false</deploymentFailed>',
    '<notFailed>true</notFailed>', '<errorCount>0</errorCount>',
    '<error>none</error>', '<deploymentError>none</deploymentError>',
    '{"status":"notFailed"}', '{"status":"degraded"}', '{"status":"deploymentSucceeded"}',
    '{"notFailed":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round15: camel verdict-value parity, marker deploymentFailed, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r15-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"status":"deploymentFailed"}', '{"health":"deploymentUnhealthy"}',
    '{"outcome":"rolloutCancelled"}', '{"verdict":"frobnicateError"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r15-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r15-job'")
    .run(JSON.stringify('{"status":"degraded","verdict":"notFailed","deployment_ok":true}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round15: camel credential names, *_VALUE kin, Digest whole-line, Airtable/Doppler/GitLab/PGP (split/join fixtures)', () => {
  const v = ['Synthetic', 'Value1234567890abcdef'].join('');
  for (const name of ['authToken', 'sessionToken', 'bearerToken', 'apiSecret', 'appSecret',
    'consumerSecret', 'userPassword', 'dbPassword', 'idToken', 'myCredential']) {
    const out = redactSensitiveText(`{"${name}":"${v}"}`, [], 10000);
    assert.ok(!out.includes(v), name);
    assert.ok(out.includes('[REDACTED]'), name);
  }
  for (const name of ['SECRET_VALUE', 'TOKEN_VALUE', 'API_TOKEN_VALUE', 'secret_value']) {
    const out = redactSensitiveText(`${name}=${v}`, [], 10000);
    assert.ok(!out.includes(v), name);
  }
  const digest = redactSensitiveText(`Authorization: Digest username="u", response="${v}", nonce="abc"`, [], 10000);
  assert.ok(!digest.includes(v), 'digest response');
  assert.equal(digest, 'Authorization: [REDACTED]');
  const shapes = [
    ['pat', 'AbCdEfGhIjKlMn', '.', 'a'.repeat(64)].join(''),
    ['dp', '.pt.', v].join(''), ['dp', '.scim.', v].join(''),
    ['glo', 'as-', v].join(''),
    ['-----BEGIN PGP PRIVATE KEY ', 'BLOCK-----\n', v, '\n-----END PGP PRIVATE KEY ', 'BLOCK-----'].join(''),
  ];
  for (const s of shapes) {
    const out = redactSensitiveText(`x ${s} y`, [], 10000);
    assert.ok(!out.includes(v), s.slice(0, 24));
    assert.ok(out.includes('REDACTED'), s.slice(0, 24));
  }
  // Controls: non-credential names and git SHAs stay visible.
  for (const good of ['{"tokenCount":12345}', '{"passwordHint":"visible hint"}',
    '{"secretQuestion":"visible"}', '{"authTokenCount":5}', `commit ${'a'.repeat(40)}`]) {
    assert.equal(redactSensitiveText(good, [], 10000), good, good);
  }
});

test('body-cap round15: json()-only fallbacks reject oversized declared bodies before json() is called', async () => {
  let called = false;
  const declared = {
    headers: new Headers({ 'content-length': '999999' }),
    json: async () => { called = true; return { big: 1 }; },
  };
  await assert.rejects(() => readBoundedJsonBody(declared, 1024),
    err => err.code === 'PAYLOAD_TOO_LARGE');
  assert.equal(called, false);
  await assert.rejects(() => readBoundedGatewayText(declared, 1024), /exceeds size limit/);
  assert.equal(called, false);
  // Small json()-only doubles still work; oversized parsed payloads reject.
  assert.deepEqual(await readBoundedJsonBody({ json: async () => ({ ok: 1 }) }, 1024), { ok: 1 });
  assert.equal(await readBoundedGatewayText({ json: async () => ({ ok: 1 }) }, 1024), '{"ok":1}');
  await assert.rejects(
    () => readBoundedJsonBody({ json: async () => ({ blob: 'x'.repeat(4096) }) }, 1024),
    err => err.code === 'PAYLOAD_TOO_LARGE');
  await assert.rejects(
    () => readBoundedGatewayText({ json: async () => ({ blob: 'x'.repeat(4096) }) }, 1024),
    /exceeds size limit/);
});

test('quota round15: queue-depth count scan capped at maxQueued, queue_full semantics preserved', async () => {
  const src = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes("SELECT COUNT(*) AS c FROM (SELECT 1 FROM jobs WHERE status IN ('queued', 'retry_wait') LIMIT ?)"),
    'capped queued-count scan');
  const f = fixture();
  f.state.setControlMode('RUNNING');
  const opts = { mode: 'router', task: 'run', target_agent: 'codex' };
  await f.state.dispatchEvent('r15-q1', 'test', { task: 'run' }, opts, { maxQueued: 2 });
  await f.state.dispatchEvent('r15-q2', 'test', { task: 'run' }, opts, { maxQueued: 2 });
  const full = await f.state.dispatchEvent('r15-q3', 'test', { task: 'run' }, opts, { maxQueued: 2 });
  assert.equal(full.queue_full, true);
  assert.equal(full.queue_depth, 2);
  assert.equal(full.max_queued, 2);
});
