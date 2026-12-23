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
  computeQuotaBackoffMs,
  createDoQuotaGuard,
  isQuotaExhaustedError,
  resolveStatusCaches,
} = await import('../src/do-quota-guard.mjs');
const {
  computeWindowedHealth,
  evaluateDispatchPreflight,
  parseStrictOlderThan,
} = await import('../src/worker-quota-maintenance.mjs');

function createRig(env = {}, { connectedDaemons = 0 } = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const metrics = { fullGroupScans: 0, counterReads: 0, rowsRead: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/SELECT\s+status\s*,\s*COUNT\(\*\)\s+AS\s+count\s+FROM\s+jobs\s+GROUP\s+BY\s+status/i.test(sql)) metrics.fullGroupScans += 1;
    if (/FROM\s+job_status_counts/i.test(sql) && /^SELECT/i.test(sql)) metrics.counterReads += 1;
    if (sql.includes(';') && sql.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      metrics.rowsRead += rows.length;
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const res = stmt.run(...params);
    return { rowsWritten: Number(res.changes || 0), toArray: () => [] };
  };
  const sockets = Array.from({ length: connectedDaemons }, () => ({ readyState: 1 }));
  const ctx = {
    waitUntil(p) { pending.push(p); },
    getWebSockets: () => sockets,
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT slice_a_tx');
        try {
          const r = fn();
          db.exec('RELEASE slice_a_tx');
          return r;
        } catch (err) {
          db.exec('ROLLBACK TO slice_a_tx');
          db.exec('RELEASE slice_a_tx');
          throw err;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const state = new BridgeState(ctx, env);
  state.setControlMode('RUNNING');
  return {
    db,
    state,
    metrics,
    get alarmAt() { return alarmAt; },
    resetMetrics() { metrics.fullGroupScans = 0; metrics.counterReads = 0; metrics.rowsRead = 0; },
    flush: () => Promise.allSettled(pending.splice(0)),
    close: () => db.close(),
  };
}

test('B01: quota exhaustion detection, exponential backoff with jitter, and critical route reservation', () => {
  assert.equal(isQuotaExhaustedError(new Error('Durable Object exceeded rows read quota')), true);
  assert.equal(isQuotaExhaustedError(new Error('D1_ERROR: rowsRead daily limit reached')), true);
  assert.equal(isQuotaExhaustedError(new Error('network timeout')), false);

  const b1 = computeQuotaBackoffMs(1, { baseMs: 10_000, maxMs: 120_000, random: () => 0 });
  const b2 = computeQuotaBackoffMs(2, { baseMs: 10_000, maxMs: 120_000, random: () => 1 });
  const b5 = computeQuotaBackoffMs(5, { baseMs: 10_000, maxMs: 120_000, random: () => 1 });
  assert.equal(b1, 5_000);
  assert.equal(b2, 20_000);
  assert.equal(b5, 120_000);

  const guard = createDoQuotaGuard({ quotaBackoffBaseMs: 30_000, quotaBackoffMaxMs: 300_000, random: () => 0.5 });
  const now = 1_800_000_000_000;
  // Pressure mode reserves last 15% for critical/sync routes
  assert.equal(guard.shouldAllowRoute('status_poll', now, { rowsReadUsed: 4_300_000, rowsReadLimit: 5_000_000 }).allowed, false);
  assert.equal(guard.shouldAllowRoute('chat_sync', now, { rowsReadUsed: 4_300_000, rowsReadLimit: 5_000_000 }).allowed, true);
  assert.equal(guard.shouldAllowRoute('complete', now, { rowsReadUsed: 4_300_000, rowsReadLimit: 5_000_000 }).allowed, true);

  // Exhausted error triggers escalating backoff & blocks non-critical polls while keeping sync open
  const r1 = guard.recordQuotaError(new Error('rowsRead limit exceeded'), now);
  assert.equal(r1.quota_error, true);
  assert.ok(r1.retry_after_sec >= 20 && r1.retry_after_sec <= 30);
  assert.equal(guard.shouldAllowRoute('recommendations', now + 1000).allowed, false);
  assert.equal(guard.shouldAllowRoute('sync', now + 1000).allowed, true);

  // Recovery after backoff clears state
  guard.recordQuotaSuccess(r1.backoff_until + 1000);
  assert.equal(guard.currentQuotaState(r1.backoff_until + 1000), 'normal');
  assert.equal(guard.shouldAllowRoute('status_poll', r1.backoff_until + 1000).allowed, true);
});

test('B10: durable O(1) job_status_counts avoids full scan even at 100k jobs and survives retry/rollback/cleanup', async () => {
  const rig = createRig();
  try {
    await rig.flush();
    // Bulk insert 100k rows directly in SQLite — triggers maintain job_status_counts atomically.
    rig.db.exec(`
      WITH RECURSIVE nums(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM nums WHERE x<100000)
      INSERT INTO jobs(idempotency_key, payload_json, decision_json, status, updated_at)
      SELECT 'k'||x, '{}', '{}', CASE WHEN x%5=0 THEN 'dead_letter' ELSE 'succeeded' END, x FROM nums;
    `);
    rig.resetMetrics();
    for (let i = 0; i < 60; i += 1) {
      const slot = { ctx: rig.state.ctx, _hasJobStatusCountsTable: true };
      const res = resolveStatusCaches(slot, 1_800_000_000_000 + i * 65_000, { light: true });
      assert.equal(res.jobCounts.dead_letter, 20_000);
      assert.equal(res.jobCounts.succeeded, 80_000);
    }
    assert.equal(rig.metrics.fullGroupScans, 0, 'periodic status must never run GROUP BY on jobs');
    assert.ok(rig.metrics.rowsRead <= 60 * 2, `expected O(1) <=120 rows read over 60 cold polls at 100k jobs, got ${rig.metrics.rowsRead}`);

    // Rollback consistency check
    assert.throws(() => rig.state.tx(() => {
      rig.db.prepare("UPDATE jobs SET status='blocked' WHERE idempotency_key='k1'").run();
      throw new Error('crash');
    }), /crash/);
    const afterRollback = rig.state.reconcileJobStatusCounts();
    assert.equal(Object.fromEntries(afterRollback.map(r => [r.status, r.count])).blocked ?? 0, 0);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B11: windowed 1h/24h/7d health separates old dead_letter, test traffic, and empty samples', async () => {
  const rig = createRig({}, { connectedDaemons: 1 });
  try {
    await rig.flush();
    const now = 1_800_000_000_000;
    const ins = rig.db.prepare('INSERT INTO jobs(idempotency_key, payload_json, decision_json, status, reply_target, created_at, updated_at) VALUES (?,?,?,?,?,?,?)');
    // Old dead_letter (5 days ago) — must NOT keep live 24h health permanently degraded!
    ins.run('old-dl', '{"source":"telegram"}', '{}', 'dead_letter', 'telegram:1', now - 5 * 86_400_000, now - 5 * 86_400_000);
    // Test traffic dead_letter (10 min ago) — separated from user traffic!
    ins.run('test-dl', '{"source":"test","is_test":true}', '{}', 'dead_letter', 'telegram:1', now - 600_000, now - 600_000);
    // Real user succeeded (10 min ago)
    ins.run('user-ok', '{"source":"telegram"}', '{}', 'succeeded', 'telegram:1', now - 600_000, now - 600_000);

    const h = computeWindowedHealth(rig.db.prepare.bind(rig.db) ? rig.state.ctx.storage.sql : null, {
      now,
      controlMode: 'RUNNING',
      daemonsConnected: 1,
      totalJobs: { dead_letter: 2, succeeded: 1 },
    });
    assert.equal(h.state, 'ok', 'old dead_letter and test dead_letter must not degrade live user health');
    assert.equal(h.historical_dead_letter_count, 1);
    assert.equal(h.unresolved_incidents_alert, true);
    assert.equal(h.windows['1h'].user.success_ratio, 1);
    assert.equal(h.windows['1h'].test.dead_letter, 1);
    // Channel with no samples must report no_data and null ratio (never 1.0)
    const empty = computeWindowedHealth(rig.state.ctx.storage.sql, {
      now: now + 30 * 86_400_000,
      controlMode: 'RUNNING',
      daemonsConnected: 1,
      totalJobs: {},
    });
    assert.equal(empty.windows['1h'].user.sample_status, 'no_data');
    assert.equal(empty.windows['1h'].user.success_ratio, null);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B12: missing SAMBANOVA_API_KEY with fallback=false marks waiting -> blocked with name only, then explicit resume works', async () => {
  const env = { SAMBANOVA_API_KEY: '' };
  const rig = createRig(env, { connectedDaemons: 1 });
  try {
    await rig.flush();
    const check = evaluateDispatchPreflight({ targetAgent: 'sambanova', fallback: false, env });
    assert.equal(check.eligible, false);
    assert.equal(check.missing_condition, 'SAMBANOVA_API_KEY');

    const disp = await rig.state.dispatchEvent(
      'samba-1',
      'other',
      { task: 'Single provider' },
      { mode: 'router', target_agent: 'sambanova', task: 'Single provider', fallback: false },
      { executionPlane: 'local-daemon', preflightDeadlineMs: 1_000 },
    );
    assert.equal(disp.missing_condition, 'SAMBANOVA_API_KEY');
    // Connected daemon must not claim unrunnable missing-key job
    assert.equal(rig.state.claimNextJob(), null);

    // Expire deadline while daemon is connected -> transitions to blocked with missing condition NAME
    const future = Date.now() + 5_000;
    await rig.state.expireOfflineTelegramJobs(future);
    const job = rig.db.prepare('SELECT status, last_error FROM jobs WHERE idempotency_key=?').get('samba-1');
    assert.equal(job.status, 'blocked');
    assert.match(job.last_error, /SAMBANOVA_API_KEY/);

    // Resume fails while key is still missing
    const denied = rig.state.resumeBlockedJob('samba-1');
    assert.equal(denied.resumed, false);
    assert.equal(denied.missing_condition, 'SAMBANOVA_API_KEY');

    // Configure key -> explicit resume succeeds (no secret ever logged)
    rig.state.env.SAMBANOVA_API_KEY = 'fixture-key';
    const resumed = rig.state.resumeBlockedJob('samba-1');
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.status, 'queued');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B08 & B15: invalid/negative olderThan deletes 0 rows; preview binds cutoff; SQL pushdown reaches row #2001+ and tied timestamps', async () => {
  const rig = createRig();
  try {
    await rig.flush();
    const ins = rig.db.prepare("INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,updated_at) VALUES (?,'{}','{}',?,?)");
    ins.run('early-1', 'dead_letter', 100);
    ins.run('run-1', 'running', 100);

    for (const bad of ['not-a-date', '-5d', '-100', 'garbage']) {
      assert.equal(parseStrictOlderThan({ olderThan: bad }).ok, false, bad);
      const res = rig.state.purgeJobs({ prefix: 'early-', status: 'dead_letter', olderThan: bad });
      assert.equal(res.ok, false, bad);
      assert.equal(res.purged, 0, bad);
    }
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM jobs WHERE idempotency_key='early-1'").get().n, 1);

    // Running jobs excluded by default on confirmAll
    const preview = rig.state.purgeJobs({ confirmAll: true, preview: true });
    assert.equal(preview.preview, true);
    assert.equal(preview.exclude_running, true);
    assert.equal(preview.purged, 0);
    const mismatch = rig.state.purgeJobs({ confirmAll: true, expectedCutoffTs: 99999 });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error, 'preview_cutoff_mismatch');

    // B15: 2000 non-matching rows + 1 matching row at #2001 + tied timestamps across cursor pages
    const batch = rig.db.prepare("INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,updated_at) VALUES (?,'{}','{}',?,?)");
    for (let i = 0; i < 2000; i += 1) batch.run(`blk-${i}`, 'blocked', i);
    batch.run('match-2001', 'dead_letter', 2001);
    const firstPurge = rig.state.purgeJobs({ status: 'dead_letter', prefix: 'match-' });
    assert.equal(firstPurge.purged, 1, 'SQL pushdown must find match at position #2001 on first call');
    assert.equal(firstPurge.has_more, false);

    // Tied timestamps with small page size must never drop rows
    for (let i = 0; i < 5; i += 1) batch.run(`tie-${i}`, 'dead_letter', 5000);
    let totalPurged = 0;
    let cursor = null;
    for (let step = 0; step < 5; step += 1) {
      const p = rig.state.purgeJobs({ status: 'dead_letter', prefix: 'tie-', limit: 2, cursor });
      totalPurged += p.purged;
      if (!p.has_more) break;
      cursor = p.next_cursor;
    }
    assert.equal(totalPurged, 5);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B16: pruneExpired cleans expired completed outbox and live_chat_messages while retaining dedup tombstones longer', async () => {
  const rig = createRig();
  try {
    await rig.flush();
    const t0 = 1_800_000_000_000;
    rig.db.prepare("INSERT INTO inbound_events(transport,event_id,received_at) VALUES ('telegram','ev-1',?)").run(t0);
    rig.db.prepare("INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,updated_at) VALUES ('old-job','{}','{}','succeeded',?)").run(t0);
    rig.db.prepare("INSERT INTO delivery_outbox(id,job_key,channel,status,content_fingerprint,created_at,updated_at,sent_at) VALUES ('o-sent','old-job','telegram','sent','fp1',?,?,?)").run(t0, t0, t0);
    rig.db.prepare("INSERT INTO delivery_outbox(id,job_key,channel,status,content_fingerprint,created_at,updated_at,sent_at) VALUES ('o-pend','old-job','telegram','pending','fp2',?,?,NULL)").run(t0, t0);
    rig.db.prepare("INSERT INTO live_chat_messages(id,harness,status,topic,message,peer_id,hlc_ms,created_at) VALUES ('c1','codex','open','sync','hi','edge',?,?)").run(t0, t0);

    const out = rig.state.pruneExpired(t0 + 15 * 86_400_000);
    assert.equal(out.jobs, 1);
    assert.equal(out.outboxSent, 1);
    assert.equal(out.liveChat, 1);
    // Pending outbox protected; inbound_events tombstone retained (30d > 14d content TTL)
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM delivery_outbox WHERE id='o-pend'").get().n, 1);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM inbound_events WHERE event_id='ev-1'").get().n, 1);
    assert.ok(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='pruned_sync_floor_seq'").get()?.value);

    // At 31 days, expired dedup tombstone is finally cleaned
    rig.state.pruneExpired(t0 + 31 * 86_400_000);
    assert.equal(rig.db.prepare("SELECT COUNT(*) n FROM inbound_events WHERE event_id='ev-1'").get().n, 0);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('B35: 1000 orphan outbox intents ahead of 25 ready jobs do NOT block drainPendingDeliveries (3x10 cycles send all 25)', async () => {
  const rig = createRig({ TELEGRAM_BOT_TOKEN: 'mock' });
  const origFetch = globalThis.fetch;
  try {
    await rig.flush();
    const t = Date.now() - 300_000;
    const insOrphan = rig.db.prepare(
      "INSERT INTO delivery_outbox(id,job_key,channel,part,reply_target,content_fingerprint,status,attempts,created_at,updated_at) VALUES (?,?,?,0,?,'fp','pending',0,?,?)",
    );
    for (let i = 0; i < 1000; i += 1) {
      insOrphan.run(`orphan-${i}`, `consensus-orphan-${i}`, 'telegram', 'telegram:123:1', t - 10_000 + i, t - 10_000 + i);
    }
    const insJob = rig.db.prepare(
      "INSERT INTO jobs(idempotency_key,payload_json,decision_json,status,provider,target_agent,reply_target,result_json,created_at,updated_at) VALUES (?,?,?,'succeeded','codex','codex',?,?,?,?)",
    );
    for (let i = 0; i < 25; i += 1) {
      const ch = i % 2 === 0 ? 'telegram:123:1' : 'telegram:456:2';
      const k = `ready-${i}`;
      insJob.run(k, '{"task":"ok"}', '{}', ch, '"done"', t + i, t + i);
      insOrphan.run(`ready-out-${i}`, k, 'telegram', ch, t + 5000 + i, t + 5000 + i);
    }

    let sentCalls = 0;
    globalThis.fetch = async () => {
      sentCalls += 1;
      return Response.json({ ok: true, result: { message_id: sentCalls } });
    };

    const c1 = await rig.state.drainPendingDeliveries(Date.now(), 10);
    const c2 = await rig.state.drainPendingDeliveries(Date.now(), 10);
    const c3 = await rig.state.drainPendingDeliveries(Date.now(), 10);
    assert.deepEqual([c1.sent, c2.sent, c3.sent], [10, 10, 5], 'must deliver all 25 ready jobs across 3x10 cycles behind 1000 orphans');
    assert.equal(sentCalls, 25);

    // Every single orphan row is preserved untouched (0 attempts consumed)
    const orphanStats = rig.db.prepare("SELECT COUNT(*) n, SUM(attempts) a FROM delivery_outbox WHERE id LIKE 'orphan-%'").get();
    assert.equal(orphanStats.n, 1000);
    assert.equal(orphanStats.a, 0);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flush();
    rig.close();
  }
});
