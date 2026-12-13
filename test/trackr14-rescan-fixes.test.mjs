// Round14 proof tests: generic suffix classifier escapes + SQL parity + redaction + body caps.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { readBoundedJsonBody, redactSensitiveText }] = await Promise.all([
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


test('classifier round14: generic suffix deployment/seed/webhook/payment kin invalid, controls valid', () => {
  for (const bad of [
    '{"deployment_ok":false}','{"deployment_failed":true}','{"status":"deployment_failed"}',
    '{"deployment_errors":2}','{"deployment_error":"boom"}','deployment_ok: false',
    '{"deploymentOk":false}','{"seed_failed":true}','{"migration_errors":3}','{"ssl_ok":false}',
    '{"domain_verified":false}','{"webhook_errors":2}','{"checkout_failed":true}',
    '{"invoice_failed":true}','{"session_valid":false}','{"signup_failed":true}',
    '{"scheduler_failed":true}','{"job_errors":4}','{"upload_failed":true}','{"download_failed":true}',
    '{"upload_errors":1}','{"smtp_ok":false}','{"mail_failed":true}','{"proxy_failed":true}',
    '{"ci_ok":false}','{"lint_ok":false}','{"typecheck_failed":true}','{"ping_ok":false}',
    '{"heartbeat_failed":true}','{"rollout_healthy":false}','{"canary_failed":2}',
    '{"status":"rollout_failed"}','{"phase":"seed_error"}','{"deployment_error_message":"boom"}',
    '<deployment_ok>false</deployment_ok>','<deployment_failed>true</deployment_failed>',
    '<status>deployment_failed</status>',
    // unseen prefixes: suffix decides, not the kin list
    '{"frobnicate_ok":false}','{"frobnicate_failed":true}','{"frobnicate_errors":1}',
    '{"status":"frobnicate_failed"}','{"frobnicate_error":"boom"}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"deployment_ok":true}','{"deployment_failed":false}','{"deployment_errors":0}',
    '{"deployment_error":""}','{"deployment_error":"none"}','{"not_failed":true}',
    '{"status":"not_failed"}','{"status":"degraded"}','{"status":"partial"}',
    '{"status":"maintenance"}','{"status":"warning"}','{"ok":true}',
    'deployment failed yesterday, fixed now, all checks pass and verified',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round14: generic suffix stringified parity, marker deployment_success (round14d), reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r14-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"deployment_ok":false}','{"deployment_failed":true}','{"status":"deployment_failed"}',
    '{"deployment_errors":2}','{"deployment_error":"boom"}','{"seed_failed":true}',
    '{"webhook_errors":2}','{"frobnicate_ok":false}','{"frobnicate_failed":true}',
    '{"deployment_error_message":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r14-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r14-job'")
    .run(JSON.stringify('{"deployment_ok":true,"deployment_errors":0,"deployment_error":"none","status":"degraded"}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round14: PayPal/Together/Creem/Discord-bot shapes (split/join fixtures)', () => {
  const a = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const shapes = [
    ['E21', 'AA', a].join(''), ['tgp', '_v1_', a].join(''), ['cre', 'em_', a].join(''),
    [['MTIzNDU2Nzg5MDEyMzQ1Njc4OTA1', 'Gabcde', a + 'Q7r8'].join('.')],
  ].flat();
  for (const s of shapes) {
    const out = redactSensitiveText(`x ${s} y`, [], 10000);
    assert.ok(!out.includes(s), s);
    assert.ok(out.includes('REDACTED'), s);
  }
});

test('body-cap round14: no unbounded response.json() left in src/local/scripts surfaces', () => {
  for (const fn of [
    'local/bridge-router.mjs', 'scripts/instinct-email-forwarder.mjs',
    'scripts/outlook-instinct-forwarder.mjs', 'scripts/broadcast-milestone.mjs',
    'scripts/agent-live-sync.mjs', 'scripts/self-heal.mjs',
  ]) {
    const src = readFileSync(new URL(`../${fn}`, import.meta.url), 'utf8');
    assert.ok(!/await \w+\.json\(\)/.test(src), `${fn} still has unbounded .json()`);
    assert.ok(src.includes('readBoundedJsonBody'), fn);
  }
});

test('body-cap round14: readBoundedJsonBody rejects oversized declared/streamed bodies', async () => {
  let read = false;
  const declared = { headers: new Headers({ 'content-length': '999999' }), text: async () => { read = true; return '{}'; } };
  await assert.rejects(() => readBoundedJsonBody(declared, 1024), /Payload too large/);
  assert.equal(read, false);
  const ok = { headers: new Headers({ 'content-length': '2' }), text: async () => '{}' };
  assert.deepEqual(await readBoundedJsonBody(ok, 1024), {});
});

test('gitleaks round14: fingerprint parity holds, ops-sync root allowlist narrow, fingerprints cleaned', () => {
  const fps = fn => readFileSync(new URL(`../${fn}`, import.meta.url), 'utf8')
    .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')).sort();
  assert.deepEqual(fps('.gitleaksignore'), fps('.betterleaksignore'));
  assert.ok(!fps('.gitleaksignore').some(fp => fp.includes('ops-sync-automation')), 'ops-sync per-commit fingerprints removed (root fix)');
  const toml = readFileSync(new URL('../.gitleaks.toml', import.meta.url), 'utf8');
  assert.equal((toml.match(/\[\[allowlists\]\]/g) || []).length, 3);
  assert.ok(toml.includes("paths = ['^test/ops-sync-automation\\.test\\.mjs$']"), 'single exact path');
  assert.ok(toml.includes("regexes = ['1234567890abcdef']"), 'exact dummy value only');
  assert.equal((toml.match(/ops-sync-automation/g) || []).length, 1, 'no second ops-sync allowlist');
});

test('classifier round14d: expanded generic suffix kin invalid, lifecycle/degraded controls valid', () => {
  for (const bad of [
    '{"deployment_success":false}','{"frobnicate_successful":false}','{"frobnicate_completed":false}',
    '{"frobnicate_done":false}','{"frobnicate_alive":false}','{"frobnicate_working":false}',
    '{"frobnicate_accepted":false}','{"frobnicate_approved":false}','{"frobnicate_passing":false}',
    '{"frobnicate_stable":false}','{"frobnicate_validated":false}','{"frobnicate_nominal":false}',
    '{"frobnicate_cancelled":true}','{"frobnicate_aborted":true}','{"frobnicate_dead":true}',
    '{"frobnicate_outage":true}','{"frobnicate_failing":true}','{"frobnicate_hung":true}',
    '{"frobnicate_saturated":true}','{"frobnicate_unresponsive":true}','{"frobnicate_incomplete":true}',
    '{"frobnicate_missing":true}','{"frobnicate_stale":true}','{"frobnicate_unstable":true}',
    '{"frobnicate_overloaded":true}','{"frobnicate_throttled":true}','{"frobnicate_rate_limited":true}',
    '{"frobnicate_unauthorized":true}','{"frobnicate_not_found":true}','{"frobnicate_errored":true}',
    '{"frobnicate_exceptions":2}','{"frobnicate_crashes":1}','{"frobnicate_timeouts":3}',
    '{"frobnicate_incidents":2}','{"frobnicate_alerts":2}','{"frobnicate_failed":"2"}',
    '{"frobnicate_down":2}','{"frobnicate_errors":true}','{"frobnicate_error":["boom"]}',
    '{"frobnicate_ok":[false]}','{"frobnicate_exception":"boom"}','{"frobnicate_fault":"boom"}',
    '{"status":"deployment_cancelled"}','{"status":"frobnicate_outage"}','{"status":"frobnicate_errored"}',
    'deploymentSuccess: false','frobnicateCancelled: true','deployment-success: false',
    '<deployment_success>false</deployment_success>','<frobnicate_cancelled>true</frobnicate_cancelled>',
    '<status>deployment_cancelled</status>','<frobnicate_exceptions>2</frobnicate_exceptions>',
    '{"result":{"deployment_success":false}}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"deployment_success":true}','{"frobnicate_cancelled":false}','{"frobnicate_exceptions":0}',
    '{"status":"degraded"}','{"status":"partial"}','{"status":"maintenance"}','{"status":"warning"}',
    '{"not_cancelled":true}','{"status":"not_cancelled"}','{"frobnicate_error":"none"}',
    '{"follow_up":false}','{"go_live":false}','{"request_timeout":30}',
    'deployment cancelled yesterday, redeployed, all checks pass and verified',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round14d: expanded generic suffix parity, marker deployment_success', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r14d-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"deployment_success":false}','{"frobnicate_completed":false}','{"frobnicate_cancelled":true}',
    '{"frobnicate_exceptions":2}','{"frobnicate_failed":"2"}','{"frobnicate_down":2}',
    '{"frobnicate_errors":true}','{"frobnicate_error":["boom"]}','{"frobnicate_ok":[false]}',
    '{"status":"deployment_cancelled"}','{"frobnicate_exception":"boom"}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r14d-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r14d-job'")
    .run(JSON.stringify('{"deployment_success":true,"frobnicate_exceptions":0,"status":"degraded"}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round14d: Supabase/Cartesia/RunPod/Kaggle/AWS/PayPal/MercadoPago/Twilio/Mailchimp shapes (split/join fixtures)', () => {
  const a = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6';
  const shapes = [
    ['sb', '_publishable_', a].join(''), ['sk', '_car_', a].join(''), ['sk', '_proj_', a].join(''),
    ['rpa', '_', a].join(''), ['vck', '_', a].join(''), ['dtn', '_', a].join(''),
    ['KGAT', '_', a].join(''),
    ['ABIA', '1234567890ABCDEF'].join(''), ['AROA', '1234567890ABCDEF'].join(''),
    ['access_token$production$', '1234567890abcdef', '$', a].join(''),
    ['TEST', '-1234567890123456-', a].join(''),
    ['AC', '0123456789abcdef0123456789abcdef'].join(''),
    ['0123456789abcdef0123456789abcdef', '-us14'].join(''),
  ];
  for (const s of shapes) {
    const out = redactSensitiveText(`x ${s} y`, [], 10000);
    assert.ok(!out.includes(s), s);
    assert.ok(out.includes('REDACTED'), s);
  }
});
