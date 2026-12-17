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

const { BridgeState } = await import('../src/worker.mjs');
const {
  compactAuditExtra,
  createDoQuotaGuard,
  handleScheduled,
  offloadTelemetryBatch,
} = await import('../src/do-quota-guard.mjs');

const T0 = 1_800_000_000_000;

function createMeteredRig() {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const counters = { rowsRead: 0, rowsWritten: 0, writesByTable: {} };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      counters.rowsRead += rows.length;
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const res = stmt.run(...params);
    const ch = Number(res.changes || 0);
    counters.rowsWritten += ch;
    const tbl = sql.match(/\b(?:INTO|UPDATE|FROM)\s+([a-z0-9_]+)/i)?.[1] ?? 'other';
    counters.writesByTable[tbl] = (counters.writesByTable[tbl] ?? 0) + ch;
    return { rowsWritten: ch, toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { pending.push(p); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT q_tx');
        try { const r = fn(); db.exec('RELEASE q_tx'); return r; }
        catch (e) { db.exec('ROLLBACK TO q_tx'); db.exec('RELEASE q_tx'); throw e; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const state = new BridgeState(ctx, {});
  return {
    db, state, pending, counters,
    reset() { counters.rowsRead = 0; counters.rowsWritten = 0; counters.writesByTable = {}; },
    drain: () => Promise.allSettled(pending.splice(0)),
  };
}

test('quota guard: slashes steady-state rowsWritten >=60% vs legacy double-write baseline', async () => {
  const rig = createMeteredRig();
  try {
    await rig.drain();
    // Seed initial user with capped interests (score=5) and settled profile
    for (let i = 0; i < 4; i += 1) {
      rig.state.recordTelegramUserActivity({
        user_id: 'u-q', chat_id: 'c-q', display_name: 'Khaled', language_code: 'ar',
        text: 'python programming cloud kubernetes devops', timestamp: T0 + i * 1000, event_id: `seed-${i}`,
      });
    }
    await rig.drain();
    rig.reset();

    // Simulate 20 realistic turns: 10 status/empty commands + 10 repeated chat turns with duplicate ingress cross-channel call
    for (let i = 0; i < 10; i += 1) {
      rig.state.recordTelegramUserActivity({
        user_id: 'u-q', chat_id: 'c-q', display_name: 'Khaled', language_code: 'ar',
        text: '', timestamp: T0 + 10_000 + i * 1000, event_id: `cmd-${i}`,
      });
    }
    for (let i = 0; i < 10; i += 1) {
      const evId = `msg-${i}`;
      rig.state.recordTelegramUserActivity({
        user_id: 'u-q', chat_id: 'c-q', display_name: 'Khaled', language_code: 'ar',
        text: 'python programming cloud kubernetes devops', timestamp: T0 + 30_000 + i * 1000, event_id: evId,
      });
      // Ingress historically called recordCrossChannelActivity a second time with the same event_id
      rig.state.recordCrossChannelActivity({
        source: 'telegram', user_id: 'u-q', chat_id: 'c-q',
        text: 'python programming cloud kubernetes devops', language_code: 'ar', event_id: evId,
      }, { nowMs: T0 + 30_000 + i * 1000 });
    }
    await rig.drain();

    // Legacy baseline for these 20 ops:
    // - 10 empty commands: >= 4 rows each = 40
    // - 10 topical msgs (5 topics * 2 tables + user + event + pref + profile + turn + fold + duplicate cross-channel (1+5)) = ~200
    // Total legacy >= 240 rowsWritten. Optimized must be <= 96 (>= 60% reduction!).
    const guardSnap = rig.state.status().quota_guard;
    assert.ok(rig.counters.rowsWritten <= 96, `expected <=96 rowsWritten (>=60% savings), got ${rig.counters.rowsWritten}`);
    assert.ok(guardSnap.coalesced_user_stats >= 9, `expected empty command stats coalesced: ${guardSnap.coalesced_user_stats}`);
    assert.equal(guardSnap.coalesced_cross_channel, 10);
    assert.ok(guardSnap.skipped_profile_noop >= 10);
    assert.ok(guardSnap.skipped_pref_noop >= 10);
    assert.ok(guardSnap.skipped_capped_interest >= 40);
  } finally {
    await rig.drain();
    rig.db.close();
  }
});

test('quota guard: idle alarm() ticks perform zero SQLite rowsWritten (idle_noop)', async () => {
  const rig = createMeteredRig();
  try {
    await rig.drain();
    rig.reset();

    // First idle alarm with no pending work: should cost 0 rowsWritten (no bridge_meta throttle writes on idle_noop!)
    await rig.state.alarm();
    await rig.drain();
    assert.equal(rig.counters.rowsWritten, 0, `idle alarm 1 wrote ${rig.counters.rowsWritten} rows: ${JSON.stringify(rig.counters.writesByTable)}`);

    // Second idle alarm: also 0 rowsWritten
    await rig.state.alarm();
    await rig.drain();
    assert.equal(rig.counters.rowsWritten, 0, `idle alarm 2 wrote ${rig.counters.rowsWritten} rows`);

    const snap = rig.state.status().quota_guard;
    assert.ok(snap.idle_noop_alarms >= 3, `expected >=3 idle_noop_alarms, got ${snap.idle_noop_alarms}`);
  } finally {
    await rig.drain();
    rig.db.close();
  }
});

test('quota guard: audit metadata compaction, noisy telemetry coalescing, scheduled idle_noop, and $0 offload', async () => {
  const { compacted, pruned } = compactAuditExtra({ a: 'ok', b: '', c: null, d: [], e: {}, f: [1, 2, 3, 4, 5, 6, 7] });
  assert.equal(pruned, 6);
  assert.deepEqual(compacted, { a: 'ok', f: [1, 2, 3, 4, 5] });

  const guard = createDoQuotaGuard();
  assert.equal(guard.shouldCoalesceTelemetry({ event: 'alarm_handler_error', source: 'alarm', now: 1000 }), false);
  assert.equal(guard.shouldCoalesceTelemetry({ event: 'alarm_handler_error', source: 'alarm', now: 2000 }), true);
  // Critical / fast-path events are never coalesced
  assert.equal(guard.shouldCoalesceTelemetry({ event: 'telegram_fast_path', source: 'telegram', now: 2000 }), false);
  assert.equal(guard.shouldCoalesceTelemetry({ event: 'enqueued', source: 'telegram', now: 2000 }), false);

  // scheduled handler defaults to idle_noop without touching DO
  let touched = false;
  const sched = await handleScheduled({}, { BRIDGE_STATE: { getByName: () => { touched = true; return {}; } } });
  assert.equal(sched.mode, 'idle_noop');
  assert.equal(touched, false);

  // Offload when unconfigured is a $0 no-op
  const none = await offloadTelemetryBatch({ env: {}, records: [{ event: 'x' }] });
  assert.equal(none.offloaded, false);
  assert.equal(none.reason, 'not_configured');

  // Offload R2 / KV / Turso / local daemon
  const r2Writes = [];
  const r2Res = await offloadTelemetryBatch({ env: { QUOTA_OFFLOAD_R2: { put: async (k, v) => r2Writes.push({ k, v }) } }, records: [{ event: 'a' }], guard });
  assert.equal(r2Res.target, 'r2');
  assert.equal(r2Writes.length, 1);

  const kvWrites = [];
  const kvRes = await offloadTelemetryBatch({ env: { QUOTA_OFFLOAD_KV: { put: async (k, v) => kvWrites.push({ k, v }) } }, records: [{ event: 'b' }], guard });
  assert.equal(kvRes.target, 'kv');
  assert.equal(kvWrites.length, 1);

  const tursoRes = await offloadTelemetryBatch({
    env: { TURSO_DATABASE_URL: 'https://db.turso.io', TURSO_AUTH_TOKEN: 'tok' },
    records: [{ event: 'c' }],
    fetchImpl: async () => new Response('{}', { status: 200 }),
    guard,
  });
  assert.equal(tursoRes.target, 'turso');

  const localRes = await offloadTelemetryBatch({
    env: { LOCAL_QUOTA_OFFLOAD_URL: 'http://127.0.0.1:8787/telemetry', ALLOW_LOCAL_QUOTA_OFFLOAD: '1' },
    records: [{ event: 'd' }],
    fetchImpl: async () => new Response('{}', { status: 200 }),
    guard,
  });
  assert.equal(localRes.target, 'local-daemon');
  assert.equal(guard.snapshot().offloaded_batches, 4);
});
