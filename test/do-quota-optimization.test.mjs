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
  applyJobStatusTransition,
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
  const counters = { rowsRead: 0, rowsWritten: 0, writesByTable: {}, jobStatusScans: 0, auditCountScans: 0, sqlLog: [] };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    counters.sqlLog.push(sql);
    if (/SELECT\s+status\s*,\s*COUNT\(\*\)\s+AS\s+count\s+FROM\s+jobs\s+GROUP\s+BY\s+status/i.test(sql)) counters.jobStatusScans += 1;
    if (/SELECT\s+status\s*,\s*n\s+AS\s+count\s+FROM\s+job_status_counts/i.test(sql)) counters.jobStatusCounterReads = (counters.jobStatusCounterReads ?? 0) + 1;
    if (/SELECT\s+COUNT\(\*\)\s+AS\s+(?:c|total)\s+FROM\s+audit_events\b/i.test(sql) && !/WHERE/i.test(sql)) counters.auditCountScans += 1;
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
    reset() { counters.rowsRead = 0; counters.rowsWritten = 0; counters.writesByTable = {}; counters.jobStatusScans = 0; counters.jobStatusCounterReads = 0; counters.auditCountScans = 0; counters.sqlLog.length = 0; },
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

test('status() rowsRead cache: 0 jobs/audit_events re-scans across job inserts, transitions, audit appends, and idle prune', async () => {
  const rig = createMeteredRig();
  try {
    await rig.drain();
    rig.state.setControlMode('RUNNING');
    rig.reset();

    // Cold status() seeds _jobsStatusCounts from durable O(1) job_status_counts (0 full jobs scans) and _auditRowCount (1 scan)
    const cold = rig.state.status();
    assert.equal(cold.jobs.queued ?? 0, 0);
    assert.equal(cold.audit_window.retained, 0);
    assert.equal(rig.counters.jobStatusScans, 0);
    assert.equal(rig.counters.jobStatusCounterReads, 1);
    assert.equal(rig.counters.auditCountScans, 0); // B01: O(1) durable audit_row_count metric avoids cold-start COUNT(*) scan
    rig.reset();

    // Pure warm status() poll issues 0 SQL queries and increments rows_read_cache_hits
    const warm = rig.state.status();
    assert.equal(rig.counters.sqlLog.length, 0, `expected 0 SQL on warm status(), got: ${rig.counters.sqlLog.join(' | ')}`);
    assert.equal(rig.counters.rowsRead, 0);
    assert.ok(warm.quota_guard.rows_read_cache_hits >= 3);

    // Seed 15 jobs while cache is already warm — zero re-scans!
    for (let i = 0; i < 15; i += 1) {
      await rig.state.dispatchEvent(`warm-${i}`, 'webhook', { task: `t-${i}` }, { mode: 'router' });
    }

    // Mutate jobs & audits: insert, claim, heartbeat, complete, fail, cloud claim, purge, idle prune
    await rig.state.dispatchEvent('job-a', 'webhook', { task: 'a' }, { mode: 'router' });
    rig.state.enqueue('job-b', { task: 'b' }, { mode: 'router' });
    const c1 = rig.state.claimNextJob();
    assert.ok(c1);
    rig.state.heartbeatJob(c1.idempotency_key, { lease_token: c1.lease_token, lease_generation: c1.lease_generation });
    rig.state.completeJob(c1.idempotency_key, { ok: true, output: 'done', provider: 'codex', lease_token: c1.lease_token, lease_generation: c1.lease_generation });
    const c2 = rig.state.claimNextJob();
    assert.ok(c2);
    rig.state.failJob(c2.idempotency_key, 'transient timeout', null, false, { lease_token: c2.lease_token, lease_generation: c2.lease_generation });
    const c3 = rig.state.claimJobForCloud('job-b', 'cloudflare-edge');
    assert.ok(c3);
    rig.state.completeJob('job-b', { ok: false, terminal: true, error: 'invalid', provider: 'cloudflare-edge', lease_token: c3.lease_token, lease_generation: c3.lease_generation });
    rig.state.recordHopTelemetry(null, 'custom_audit', { source: 'test' });
    rig.state.pruneExpired(Date.now());
    rig.state.purgeJobs({ statuses: ['succeeded'] }, 'test-admin');

    rig.reset();
    const afterOps = rig.state.status();
    assert.equal(rig.counters.jobStatusScans, 0, 'job inserts/transitions/purges must update _jobsStatusCounts in place without re-scanning jobs');
    assert.equal(rig.counters.auditCountScans, 0, 'audit inserts/prunes must update _auditRowCount in place without re-scanning audit_events');
    assert.equal(afterOps.jobs.queued, 14);
    assert.equal(afterOps.jobs.retry_wait, 1);
    assert.equal(afterOps.jobs.dead_letter, 1);
    assert.equal(afterOps.jobs.succeeded ?? 0, 0);
    assert.equal(afterOps.dead_letter, 1);
    assert.ok(afterOps.audit_window.retained > 15);
    // Cross-check exact DB truth matches in-memory cached counts
    const dbCounts = Object.fromEntries(rig.db.prepare('SELECT status, COUNT(*) AS c FROM jobs GROUP BY status').all().map(r => [r.status, r.c]));
    assert.deepEqual(afterOps.jobs, dbCounts);
    assert.equal(afterOps.audit_window.retained, rig.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get().c);

    // Unknown transition marks dirty so next status() cleanly re-seeds, and rollback restores cache
    assert.throws(() => rig.state.tx(() => {
      rig.state.trackJobStatusTransition(null, 'queued');
      throw new Error('force rollback');
    }), /force rollback/);
    assert.equal(rig.state.status().jobs.queued, 14, 'tx rollback restores _jobsStatusCounts');

    applyJobStatusTransition(rig.state._jobsStatusCounts, undefined, 'running');
    assert.equal(rig.state._jobsStatusCounts.dirty, true);
    rig.reset();
    rig.state.status();
    assert.equal(rig.counters.jobStatusScans, 0, 'dirty cache must never trigger full jobs GROUP BY scan');
    assert.equal(rig.counters.jobStatusCounterReads, 1, 'dirty cache re-seeds from O(1) job_status_counts');
  } finally {
    await rig.drain();
    rig.db.close();
  }
});

test('idle claimNextJob, zero-lease sweep, 60s status detail cache, and warm ctor skip unnecessary DO SQLite writes/invalidations', async () => {
  const { DEFAULT_STATUS_DETAIL_TTL_MS } = await import('../src/do-quota-guard.mjs');
  assert.equal(DEFAULT_STATUS_DETAIL_TTL_MS, 60_000, '_statusDetailCache TTL should be 60s');

  const rig = createMeteredRig();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.drain();
    rig.state.status();
    assert.ok(rig.state._jobsStatusCounts && !rig.state._jobsStatusCounts.dirty);
    assert.ok(rig.state._statusDetailCache);
    const initialJobsCache = rig.state._jobsStatusCounts;
    const initialDetailCache = rig.state._statusDetailCache;

    rig.reset();
    const claimed = rig.state.claimNextJob();
    assert.equal(claimed, null, 'empty queue claimNextJob() returns null');
    assert.equal(rig.state._jobsStatusCounts, initialJobsCache, 'empty claimNextJob() must not invalidate _jobsStatusCounts');
    assert.equal(rig.state._statusDetailCache, initialDetailCache, 'empty claimNextJob() must not invalidate _statusDetailCache');

    const swept = rig.state.sweepExpiredLeases(Date.now());
    assert.deepEqual(swept, { swept: 0, museExpired: 0 });
    assert.equal(rig.state._jobsStatusCounts, initialJobsCache, 'zero-lease sweepExpiredLeases() must not invalidate _jobsStatusCounts');
    assert.equal(rig.state._statusDetailCache, initialDetailCache, 'zero-lease sweepExpiredLeases() must not invalidate _statusDetailCache');

    rig.state.status();
    assert.equal(rig.counters.jobStatusScans, 0, 'status() after empty claim/sweep must not re-scan jobs');

    // Cold-start reconstruction on existing DB must not rewrite stream_epoch in bridge_meta
    const epochBefore = rig.state.getStreamEpoch();
    rig.reset();
    const reconstructed = new BridgeState(rig.state.ctx, { TELEGRAM_BOT_TOKEN: 'test-token' });
    assert.equal(reconstructed.getStreamEpoch(), epochBefore);
    const streamEpochWrites = rig.counters.sqlLog.filter(s => /stream_epoch/i.test(s) && /INSERT/i.test(s));
    assert.equal(streamEpochWrites.length, 0, 'warm/cold-start BridgeState ctor must not write stream_epoch when already present');
  } finally {
    await rig.drain();
    rig.db.close();
  }
});
