// Track-B deep re-scan round3 proof-of-fix tests (2026-12-12, on
// Track-C round3 main 2a4a1ae): classifier inverted-flag / count /
// numeric-status / phase shapes + SQL trigger parity, DROP INDEX
// cold-start DDL guard, mesh retry/timeout burn bounds.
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

const [{ BridgeState }, { detectFalseSuccessOutput }, { invokeOpenAiMeshProvider }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/llm-mesh.mjs'),
]);

function fixture() {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const writes = { metrics: 0, triggerDdl: 0, dropIndex: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes("ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)")) writes.metrics += 1;
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) writes.triggerDdl += 1;
    if (/DROP INDEX/.test(sql)) writes.dropIndex += 1;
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'trackc2-daemon-fixture', BRIDGE_MASTER_TOKEN: 'trackc2-master-fixture' };
  const state = new BridgeState(ctx, env);
  return { db, ctx, env, state, writes };
}



test('classifier track-B round3: inverted/count/status/phase escapes invalid, controls valid', () => {
  for (const bad of [
    '{"timedOut":true}', 'timed_out: true', '{"aborted":true}', '{"fatal":true}',
    '{"hasErrors":true}', '{"failure":true}', '{"fail":true}', '{"denied":true}',
    '{"blocked":true}', '{"phase":"Failed"}', 'phase: Failed',
    '{"errorCount":3}', 'error_count: 3', '{"failures":2}', '{"failedCount":1}',
    '{"errors":2}', 'errors: 2', '{"status":500}', '{"status":"503"}', 'status: 500',
    'status: 500 because upstream died',
  ]) assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  for (const good of [
    '{"timedOut":false}', '{"aborted":false}', '{"blocked":false}',
    '{"phase":"Succeeded"}', 'phase: Running', '{"errorCount":0}',
    '{"failures":0}', '{"errors":0}', '{"status":200}', '{"status":"200"}',
    'Discussion: blocked: true handling is documented and robust',
    'fail: true alarms were eliminated in the new design',
    'The phase: Failed state is handled by retries, all covered',
    'status: 500 handling is robust and covered by tests',
    '{"status":"ok","failures":0,"errors":[]}',
  ]) assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
});

test('SQL trigger track-B round3: stringified parity + reconstruction no DDL/drop-index', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('tb3-job', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
  for (const bad of ['{"timedOut":true}', '{"timed_out":true}', '{"aborted":true}',
    '{"fatal":true}', '{"hasErrors":true}', '{"failure":true}', '{"denied":true}',
    '{"blocked":true}', '{"phase":"Failed"}', '{"errorCount":3}', '{"failures":2}',
    '{"errors":2}', '{"status":500}', '{"status":"503"}']) {
    assert.throws(
      () => f.db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex' WHERE idempotency_key='tb3-job'").run(JSON.stringify(bad)),
      /FALSE_SUCCESS_REJECTED/, bad,
    );
  }
  const ddlBefore = f.writes.triggerDdl;
  const dropBefore = f.writes.dropIndex;
  const state2 = new BridgeState(f.ctx, f.env);
  assert.ok(state2);
  assert.equal(f.writes.triggerDdl, ddlBefore);
  assert.equal(f.writes.dropIndex, dropBefore);
});

test('quota: legacy jobs_blocked_notice index dropped exactly once', () => {
  const f = fixture();
  f.db.exec('CREATE INDEX jobs_blocked_notice ON jobs (status)');
  // DO-01: warm wakes skip legacy index DDL; cleanup runs on schema upgrade.
  f.db.exec("DELETE FROM bridge_meta WHERE key='schema_version'");
  const before = f.writes.dropIndex;
  new BridgeState(f.ctx, f.env);
  assert.equal(f.writes.dropIndex, before + 1);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='jobs_blocked_notice'").get(), undefined);
  new BridgeState(f.ctx, f.env);
  assert.equal(f.writes.dropIndex, before + 1);
});

test('mesh: max429Retries and timeoutMs bounded before provider fetch', async () => {
  let calls = 0;
  const signals = [];
  const fetchImpl = async (url, init) => {
    calls += 1;
    signals.push(init.signal);
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
  };
  await assert.rejects(invokeOpenAiMeshProvider('zai', {
    task: 'hi', env: { ZAI_API_KEY: 'fixture' }, fetchImpl,
    max429Retries: 1000, timeoutMs: 10_000_000, sleep: async () => {},
  }));
  // 1 initial + at most 3 retries for the first candidate model;
  // candidate list may add models, but never 1000 retries per model.
  assert.ok(calls <= 16, `calls=${calls}`);
  assert.ok(calls >= 4, `calls=${calls}`);
});
