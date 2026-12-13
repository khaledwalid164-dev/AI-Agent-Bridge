// Round17 test-report proof tests: runner summary grammar + SQL parity.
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


test('classifier round17: test-runner/compiler report summaries invalid', () => {
  for (const bad of [
    '=========================== short test summary info ============================\nFAILED test_x.py::test_a - AssertionError\n1 failed, 2 passed in 0.12s',
    '1 failed, 2 passed in 0.12s', '2 passed, 1 failed in 1.0s',
    '--- FAIL: TestFoo (0.00s)\nFAIL\tpkg/foo\t0.123s', 'FAIL',
    'test result: FAILED. 1 passed; 1 failed; 0 ignored',
    'Test Suites: 1 failed, 1 total\nTests:       1 failed, 2 passed, 3 total',
    ' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 2 passed (3)',
    '  2 passing\n  1 failing', '3 examples, 1 failure',
    'FAILURES!\nTests: 3, Assertions: 3, Failures: 1.',
    'Tests: 3, Assertions: 3, Errors: 1.',
    '[ERROR] Tests run: 3, Failures: 1, Errors: 0, Skipped: 0',
    '3 tests completed, 1 failed\n\nFAILURE: Build failed with an exception.',
    '67% tests passed, 1 tests failed out of 3',
    '//foo:bar FAILED in 0.1s', '  1 test failed',
    '<testsuite name="x" tests="3" failures="1"></testsuite>',
    '<testsuite tests="3" errors="2">',
    '<testcase name="a"><failure message="boom"/></testcase>',
    'make: *** [Makefile:10: all] Error 1',
    'CMake Error at CMakeLists.txt:5 (message):',
    "src/a.ts(1,5): error TS2304: Cannot find name 'x'.",
    'main.c:5:1: error: expected ; before } token',
    '✖ 3 problems (3 errors, 0 warnings)',
    '```\n1 failed, 2 passed in 0.12s\n```',
    JSON.stringify({ result: '1 failed, 2 passed in 0.12s' }),
    '{"result":"test result: FAILED. 1 passed; 1 failed"}',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
});

test('classifier round17: passing summaries + discussion controls valid', () => {
  for (const good of [
    '3 passed in 0.12s', 'ok  \tpkg/foo\t0.123s',
    'test result: ok. 3 passed; 0 failed',
    'Tests: 3 passed, 3 total', 'Test Files  2 passed (2)',
    '3 examples, 0 failures', 'OK (3 tests, 3 assertions)',
    'Tests run: 3, Failures: 0, Errors: 0, Skipped: 0',
    '<testsuite tests="3" failures="0" errors="0">',
    'The word FAILED appears in old logs; current run passed.',
    'Pytest prints "1 failed" when a test fails; ours all pass.',
    '3 failed attempts were retried and then succeeded.',
    '{"status":"degraded"}', 'Task completed successfully.',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger round17: test-report parity, marker test result: failed, reconstruction no DDL', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('r17-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of [
    'test result: FAILED. 1 passed; 1 failed; 0 ignored',
    '--- FAIL: TestFoo (0.00s)',
    'FAILURES!\nTests: 3, Assertions: 3, Failures: 1.',
    'Tests run: 3, Failures: 1, Errors: 0',
    '<testsuite tests="3" failures="1">',
    '1 failed, 2 passed in 0.12s',
    '3 examples, 1 failure',
    'TAP version 13\n1..1\nnot ok 1 - still caught',
  ]) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r17-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='r17-job'")
    .run(JSON.stringify('3 passed in 0.12s'));
  const ddlBefore = f.counts.triggerDdl;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.equal(f.counts.triggerDdl, ddlBefore);
  assert.ok(state2);
});
