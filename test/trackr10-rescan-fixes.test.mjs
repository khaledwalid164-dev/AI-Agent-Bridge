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

// Round10 proof tests: green/hung/red escapes + redaction + SQL parity.
test('classifier round10: green/hung/red/counts/text invalid, lifecycle controls valid', () => {
  for (const bad of [
    '{"green":false}','green: false','{"tests_green":false}','{"ci_green":false}','{"health_ok":false}',
    '{"all_clear":false}','{"nominal":false}','{"stable":false}','{"intact":false}','{"serving":false}',
    '{"live":false}','{"is_live":false}','{"in_order":false}',
    '{"hung":true}','hung: true','{"frozen":true}','{"unreachable":true}','{"disconnected":true}',
    '{"halted":true}','{"in_error":true}','{"has_fault":true}','{"faulty":true}','{"inoperative":true}',
    '{"not_ready":true}','{"not_ok":true}','{"crash_loop":true}','{"alerting":true}',
    '{"status":"hung"}','{"status":"red"}','{"result":"red"}','{"status":"crash_loop"}','{"status":"unreachable"}',
    '{"hung_count":1}','{"aborted_count":1}','{"issue_count":2}','{"incident_count":1}','{"crashes":1}','{"timeouts":3}',
    '{"error_payload":"boom"}','{"error_body":"boom"}','{"exception_info":"boom"}','{"crash_report":"boom"}','{"failure_context":"boom"}',
    '<green>false</green>','<hung>true</hung>','<status>red</status>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"green":true}','{"hung":false}','{"status":"green"}','{"hung_count":0}','{"error_payload":""}',
    '{"done":false}','{"complete":false}','{"finished":false}', // lifecycle controls (r4/r8b)
    '{"status":"suspended"}','{"status":"paused"}','{"status":"pending"}','{"status":"degraded"}',
    'error_payload: handling is documented here','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round10: stringified form blocked, marker green, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r10-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"green":false}','{"tests_green":false}','{"nominal":false}','{"live":false}',
    '{"hung":true}','{"frozen":true}','{"unreachable":true}','{"not_ok":true}',
    '{"status":"red"}','{"result":"hung"}','{"hung_count":1}','{"crashes":1}',
    '{"error_payload":"boom"}','{"crash_report":"boom"}','{"passing":false}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r10-job'")
    .run(JSON.stringify('{"green":true,"hung":false}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round10: Netlify/Axiom/NewRelic/Razorpay/Flutterwave/MercadoPago/Supabase-secret', () => {
  const a = 'a'.repeat(32);
  const toks = [['nfp_', a], ['xaat-', a], ['NRAK-', a], ['NRJS-', a],
    [['rzp', 'live'].join('_') + '_', a], [['FLWSECK', 'TEST'].join('_') + '-', a],
    [['APP', 'USR'].join('_') + '-', a], [['sb', 'secret'].join('_') + '_', a]]
    .map(([p, s]) => p + s);
  for (const s of toks) assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(a), s.slice(0, 10));
  assert.equal(redactSensitiveText('https://example.com/path', [], 1000), 'https://example.com/path');
});
