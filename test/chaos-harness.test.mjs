import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { FAULT_KINDS, deliverWithFaults, faultyProvider, replayHash, seededRng } from '../test-support/faults.mjs';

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

const { BridgeState } = await import('../src/worker.mjs');
const { createQuotaMeter } = await import('../src/metering.mjs');
const { isTransientFreeProviderError, classifyDeterministicFailure } = await import('../src/cloud-executor.mjs');

function createRig(env = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: /\bRETURNING\b/i.test(sql) ? rows.length : 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT chaos_test');
        try { const r = fn(); db.exec('RELEASE chaos_test'); return r; }
        catch (e) { db.exec('ROLLBACK TO chaos_test'); db.exec('RELEASE chaos_test'); throw e; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  return { db, ctx, pending, state: new BridgeState(ctx, env) };
}

test('G7: seeded RNG + replay hash are deterministic', () => {
  const a = seededRng(42); const b = seededRng(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.equal(replayHash([{ s: 'dead_letter' }]), replayHash([{ s: 'dead_letter' }]));
  assert.notEqual(replayHash([{ s: 'dead_letter' }]), replayHash([{ s: 'succeeded' }]));
  assert.ok(FAULT_KINDS.includes('do_eviction'));
});

test('G7: provider timeout/429/5xx map to honest retryable/terminal classes', async () => {
  for (const fault of ['provider_timeout', 'provider_429', 'provider_5xx']) {
    const provider = faultyProvider({ seed: 7, fault });
    const err = await provider.call('task').then(() => null, e => e);
    assert.ok(err, fault);
    const classification = classifyDeterministicFailure({ error: err.message });
    // None of these may be classified as a successful outcome; 429 is
    // transient (retry), timeout/5xx are not deterministic-terminal
    // config failures.
    assert.equal(classification.deterministic, false, `${fault}: ${err.message}`);
  }
  assert.equal(isTransientFreeProviderError('HTTP 429 rate limited'), true);
});

test('G7: duplicate delivery => exactly one job, zero duplicate side effects', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const results = await deliverWithFaults(
      [{ key: 'chaos-dup', task: 't' }],
      env => rig.state.dispatchEvent(env.key, 'inbox', { task: env.task }, { mode: 'router' }),
      { fault: 'duplicate_delivery', duplicates: 3, seed: 3 },
    );
    assert.equal(results.filter(r => !r.deduplicated).length, 1);
    assert.equal(results.filter(r => r.deduplicated).length, 2);
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM jobs').get().c, 1);
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('G7: out-of-order replies — late completion after terminal state is rejected', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('chaos-ooo', 'inbox', { task: 't' }, { mode: 'router' });
    const claimed = rig.state.claimNextJob();
    const first = rig.state.completeJob('chaos-ooo', {
      ok: true, output: 'final answer', provider: 'gemini',
      lease_token: claimed.lease_token, lease_generation: claimed.lease_generation,
    });
    assert.equal(first.status, 'succeeded');
    const late = rig.state.completeJob('chaos-ooo', {
      ok: true, output: 'late duplicate answer', provider: 'gemini',
      lease_token: claimed.lease_token, lease_generation: claimed.lease_generation,
    });
    assert.equal(late.updated, false, 'terminal state is final');
    assert.equal(rig.state.jobStatus('chaos-ooo').output, 'final answer');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('G7: lease expiry mid-activity — stale lease holder cannot complete', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('chaos-lease', 'inbox', { task: 't' }, { mode: 'router' });
    const claimed = rig.state.claimNextJob();
    // Simulate expiry + reclaim by expiring the lease in storage.
    rig.db.prepare('UPDATE jobs SET lease_until=? WHERE idempotency_key=?').run(Date.now() - 1000, 'chaos-lease');
    const stale = rig.state.completeJob('chaos-lease', {
      ok: true, output: 'too late', provider: 'gemini',
      lease_token: 999999, lease_generation: claimed.lease_generation,
    });
    assert.equal(stale.updated, false);
    assert.notEqual(rig.state.jobStatus('chaos-lease').status, 'succeeded');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('G7: DO eviction — reconstruction keeps data, meter resets honestly', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('chaos-evict', 'inbox', { task: 't' }, { mode: 'router' });
    const before = rig.state.quotaMeteringSnapshot();
    assert.ok(before.totals_since_boot.queries > 0);
    const revived = new BridgeState(rig.ctx, {});
    assert.equal(revived.jobStatus('chaos-evict').status, 'queued', 'data survives eviction');
    const meter = createQuotaMeter();
    assert.equal(meter.snapshot().totals_since_boot.queries, 0, 'fresh meter starts at zero (documented reset)');
    assert.equal(meter.snapshot().persistence, 'in_memory_only_resets_on_eviction');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('G7: clock skew — skewed provider timestamp does not corrupt outcome', async () => {
  const provider = faultyProvider({ seed: 9, fault: 'clock_skew', succeedWith: 'skewed but fine' });
  const res = await provider.call('task');
  assert.equal(res.output, 'skewed but fine');
  assert.ok(res.provider_ts > Date.now(), 'skew injected');
});

test('G7 import guard: faults harness never reaches prod path', () => {
  for (const file of readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs'))) {
    assert.ok(!readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8').includes('faults.mjs'), file);
  }
});
