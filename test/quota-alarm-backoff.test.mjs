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

function createRig() {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT quota_test');
        try {
          const result = fn();
          db.exec('RELEASE quota_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO quota_test');
          db.exec('RELEASE quota_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, {});
  state.setControlMode('RUNNING');
  return { db, state, ctx, pending, get alarmAt() { return alarmAt; } };
}

// Regression for the 2026-12-12 Durable Objects rows-read quota outage:
// a past candidate the alarm handler cannot clear rescheduled the alarm
// 1s later forever, burning the daily free-tier allowance in ~20 min.
test('past backoff candidate never reschedules alarm 1s later; backoff escalates', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    // Blocked telegram job whose offline notice is long past due: the
    // earliestNotice candidate stays in the past until delivery succeeds.
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, next_run_at, updated_at, offline_deadline_at, offline_notice_attempts)
       VALUES ('stuck-notice', '{}', '{}', 'blocked', 0, ?, ?, ?, 0)`,
    ).run(now - 3_600_000, now - 3_600_000, now - 3_600_000);

    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.ok(rig.alarmAt >= now + 60_000, `expected >=60s backoff, got alarm in ${rig.alarmAt - now}ms`);

    // Reconciling again before the backoff expires must not move it earlier.
    const first = rig.alarmAt;
    await rig.state.reconcileAlarm(now + 1000, null, { force: true });
    assert.equal(rig.alarmAt, first);

    // After expiry with the candidate still past, backoff doubles.
    const later = first + 1000;
    await rig.state.reconcileAlarm(later, null, { force: true });
    assert.ok(rig.alarmAt >= later + 120_000, `expected >=120s escalated backoff, got ${rig.alarmAt - later}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('future scheduled timer keeps exact alarm timing', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.upsertScheduledTimer('test', 'exact-15s', now + 15_000);
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.ok(rig.alarmAt <= now + 15_000 && rig.alarmAt > now, `expected alarm <=15s, got ${rig.alarmAt - now}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('heavy alarm sections are throttled across alarm() runs', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    let prunes = 0;
    const original = rig.state.pruneExpired.bind(rig.state);
    rig.state.pruneExpired = (...args) => { prunes += 1; return original(...args); };
    await rig.state.alarm();
    await rig.state.alarm();
    assert.equal(prunes, 1, 'pruneExpired must run at most once per interval');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// Instinct sandbox spec 2026-12-12: past-due timer must back off, not 1s.
test('past-due scheduled timer backs off 60s and escalates after window', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.upsertScheduledTimer('test', 'past-due', now - 60_000);
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.ok(rig.alarmAt >= now + 60_000, `expected >=60s, got ${rig.alarmAt - now}ms`);
    const first = rig.alarmAt;
    await rig.state.reconcileAlarm(now + 1000, null, { force: true });
    assert.equal(rig.alarmAt, first, 'immediate second reconcile must not move alarm earlier');
    await rig.state.reconcileAlarm(now + 61_000, null, { force: true });
    assert.ok(rig.alarmAt >= now + 61_000 + 120_000, `expected escalated >=120s, got ${rig.alarmAt - (now + 61_000)}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('status() job counts are cached for 60s (documented staleness)', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const first = rig.state.status();
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, updated_at)
       VALUES ('cache-probe', '{}', '{}', 'queued', 0, ?)`,
    ).run(Date.now());
    const second = rig.state.status();
    assert.deepEqual(second.jobs, first.jobs, 'inside TTL counts come from cache');
    rig.db.prepare("UPDATE bridge_meta SET value=? WHERE key='jobs_status_counts'")
      .run(JSON.stringify({ at: Date.now() - 61_000, rows: [] }));
    const third = rig.state.status();
    assert.equal(third.jobs.queued, 1, 'after TTL counts refresh');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// DOT-1 acceptance: paused expired offline row must not hide future work.
test('paused expired offline row does not drive alarm; future timer still exact', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, next_run_at, updated_at, offline_deadline_at, offline_notice_attempts)
       VALUES ('paused-notice', '{}', '{}', 'blocked', 0, ?, ?, ?, 0)`,
    ).run(now - 3_600_000, now - 3_600_000, now - 3_600_000);
    rig.state.setControlMode('PAUSED');
    rig.state.upsertScheduledTimer('test', 'future-30s', now + 30_000);
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.ok(rig.alarmAt <= now + 30_000 && rig.alarmAt > now, `future deadline hidden: alarm in ${rig.alarmAt - now}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// Instinct review of 806cd88: no onScheduledTimer handler exists for any
// kind (client_plan is handled via client_plans/processClientAlarms), so
// retaining+deferring a due timer re-armed the alarm every 60s forever
// (1,440 runs/day). Due handler-less timers are deleted with an audit
// event; the alarm must fall back to the maintenance cadence.
test('unknown scheduled timer is deleted with audit, alarm not re-armed at 60s', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.upsertScheduledTimer('mystery-kind', 'drop-me', now - 1000);
    rig.state.upsertScheduledTimer('client_plan', 'plan-1', now - 1000);
    await rig.state.alarm();
    const rows = rig.db.prepare('SELECT kind, timer_key FROM scheduled_timers').all();
    assert.equal(rows.length, 0, 'handler-less due timers must be deleted, not deferred');
    assert.ok(rig.alarmAt > now + 60_000, `alarm must not re-arm at 60s, got ${rig.alarmAt - now}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});
