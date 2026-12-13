// Round16 TAP proof tests: TAP failure grammar (errtrigger TAP retry escape) + SQL parity.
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'test-secret' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, counts };
}


test('classifier round16: TAP failure grammar invalid (errtrigger TAP retry escape), TODO/SKIP + discussion controls valid', () => {
  for (const bad of [
    'TAP version 13\n1..1\nnot ok 1 - errtrigger',
    'TAP version 13\n1..2\nok 1 - first\nnot ok 2 - second',
    '1..1\nnot ok 1', 'not ok 1 - boom', 'not ok', 'not ok - boom',
    'NOT OK 1 - upper', '  not ok 3 - indented', '    not ok 1 - nested subtest',
    '- not ok 1 - list wrapped', '> not ok 1 - quoted line',
    'Bail out! database unavailable',
    'TAP version 14\n1..1\nnot ok 1 - x\n  ---\n  severity: fail\n  ...',
    '# tests 2\n# pass 1\n# fail 1',
    '```tap\nTAP version 13\n1..1\nnot ok 1 - boom\n```',
    'TAP version 13\n1..0',
    JSON.stringify({ result: 'TAP version 13\n1..1\nnot ok 1 - boom' }),
    '{"result":"TAP version 13\\n1..1\\nnot ok 1 - boom"}',
    'ok 1 - a\nnot ok 2 - b # comment',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    'ok 1 - a\nok 2 - b\n1..2',
    'TAP version 13\n1..2\nok 1 - a\nok 2 - b',
    // TAP directives: expected failure / skipped stay valid.
    'not ok 1 - x # TODO known issue',
    'not ok 1 - x # SKIP not ready',
    'TAP version 13\n1..2\nok 1 - a\nnot ok 2 - b # TODO flaky',
    '1..0 # SKIP no tests for this platform',
    '# fail 0\n# pass 3',
    // Discussion prose: verdict must anchor the line in TAP form.
    'The TAP format uses not ok lines to report failures; our suite passes.',
    'not okay, let us discuss the plan',
    'not ok to deploy on Friday, wait for Monday',
    'All tests pass. TAP summary: ok 3, fail 0.',
    'severity: fail is a TAP diagnostic value; documented here.',
    'Bail out is a TAP directive; we did not bail.',
    '{"status":"degraded"}', 'Task completed successfully.',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round16: TAP parity, marker not ok, TODO exempt at backstop, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r16-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    'TAP version 13\n1..1\nnot ok 1 - errtrigger',
    'not ok 1 - boom',
    'ok 1 - a\n    not ok 2 - nested',
    'Bail out! database unavailable',
    '# tests 2\n# pass 1\n# fail 1',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r16-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r16-job'")
    .run(JSON.stringify('TAP version 13\n1..2\nok 1 - a\nnot ok 2 - b # TODO flaky'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
