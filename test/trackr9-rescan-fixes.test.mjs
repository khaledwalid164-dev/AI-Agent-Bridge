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


// Round9 proof tests: round8-extra gaps left unpushed + stale SQL marker.
test('classifier round9: all_good/has_issues/outage/counts/text escapes invalid, controls valid', () => {
  for (const bad of [
    '{"all_good":false}','all_good: false','{"healthy_flag":false}','{"pass_flag":false}','{"okay":false}','{"is_okay":false}','{"went_down":true}','{"not_working":true}','{"nonfunctional":true}','<okay>false</okay>','<not_working>true</not_working>','{"service_up":false}','{"in_service":false}',
    '{"has_issues":true}','has_issues: true','{"issues_found":true}','{"issues_found":2}',
    '{"has_problem":true}','{"outage":true}','{"malfunction":true}',
    '{"status":"unresponsive"}','{"status":"not_running"}','{"status":"crash"}',
    '{"total_error_count":2}','{"fail_count":1}','{"errored_count":1}','{"exceptions_count":1}',
    '{"stacktrace":"boom"}','{"backtrace":"boom"}','{"error_message_text":"boom"}','{"failure_text":"boom"}',
    '<all_good>false</all_good>','<has_issues>true</has_issues>','<failure_occurred>true</failure_occurred>',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"all_good":true}','{"okay":true}','{"healthy_flag":true}','{"went_down":false}','{"not_working":false}','{"service_up":true}','{"has_issues":false}','{"outage":false}',
    '{"status":"stopped"}','{"status":"suspended"}','{"total_error_count":0}','{"stacktrace":""}','{"ok":true}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round9: stringified form blocked, marker all_good, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r9-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    '{"all_good":false}','{"healthy_flag":false}','{"pass_flag":false}','{"okay":false}','{"went_down":true}','{"not_working":true}','{"nonfunctional":true}','{"service_up":false}','{"has_issues":true}','{"issues_found":true}',
    '{"outage":true}','{"malfunction":true}','{"status":"unresponsive"}','{"status":"not_running"}',
    '{"total_error_count":2}','{"fail_count":1}','{"stacktrace":"boom"}','{"ok_flag":false}',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r9-job'")
    .run(JSON.stringify('{"all_good":true,"has_issues":false}'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});

test('redaction round9: Sentry/Grafana/Pinecone/Tavily/LangSmith/Heroku/AccountKey/connection_string', () => {
  const a = 'a'.repeat(32);
  for (const s of [`sntrys_eyJ${a}`,`glsa_${a}`,`pcsk_${a}`,`tvly-${a}`,`fc-${'a'.repeat(32)}`,
    `lsv2_pt_${a}`,`lsv2_sk_${a}`,`HRKU-${a}`,`pscale_tkn_${a}`,`phx_${a}`,`rnd_${a}`,
    `dckr_pat_${a}`,`CFPAT-${a}`,`gldt-${a}`]) {
    assert.ok(!redactSensitiveText(`x ${s} y`, [], 1000).includes(a), s.slice(0, 12));
  }
  assert.ok(!redactSensitiveText(`AccountKey=${'A'.repeat(40)}==`, [], 1000).includes('A'.repeat(40)));
  const cs = redactSensitiveText('connection_string=Server=x;Password=hunter2secret end', [], 1000);
  assert.ok(!cs.includes('hunter2secret') && !cs.includes('Server=x'), cs);
  assert.ok(!redactSensitiveText('dsn=postgres://u:p@h/db', [], 1000).includes('postgres://'));
});
