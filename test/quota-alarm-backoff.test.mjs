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

test('status() job counts: DO-instance cache, 60s TTL, invalidated on mutation, read-only', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const first = rig.state.status();
    assert.equal(first.jobs.queued ?? 0, 0);
    // Direct DB write bypasses invalidation: cached within TTL (agreed
    // tradeoff; every in-code jobs mutation invalidates, TTL bounds it).
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, updated_at)
       VALUES ('cache-probe', '{}', '{}', 'queued', 0, ?)`,
    ).run(Date.now());
    assert.equal(rig.state.status().jobs.queued ?? 0, 0, 'cached within 60s TTL');
    rig.state.invalidateJobsStatusCounts();
    assert.equal(rig.state.status().jobs.queued, 1, 'fresh after invalidation');
    rig.state._jobsStatusCounts.at = Date.now() - 61_000;
    rig.db.prepare("UPDATE jobs SET status='blocked' WHERE idempotency_key='cache-probe'").run();
    assert.equal(rig.state.status().jobs.blocked, 1, 'fresh after TTL expiry');
    assert.equal(rig.db.prepare("SELECT COUNT(*) c FROM bridge_meta WHERE key='jobs_status_counts'").get().c, 0);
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

test('unknown scheduled timer wakeup is served and row deleted (no permanent 60s alarm)', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.upsertScheduledTimer('mystery-kind', 'keep-me', now - 1000);
    await rig.state.alarm();
    const rows = rig.db.prepare("SELECT due_ms FROM scheduled_timers WHERE timer_key='keep-me'").all();
    assert.equal(rows.length, 0, 'unknown timer row must be deleted after wakeup');
    assert.ok(rig.alarmAt > now + 60_000, `alarm must not re-arm at 60s, got ${rig.alarmAt - now}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot checklist 2: same-class masking — overdue plan/timer must not hide
// a future deadline in the same class.
test('same-class future deadline wakes exactly despite overdue sibling', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.db.prepare(`INSERT INTO client_plans (id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at)
      VALUES ('plan-overdue','u','c','t','p',60,?,'active',?,?),('plan-future','u','c','t','p',60,?,'active',?,?)`)
      .run(now - 3_600_000, now, now, now + 20_000, now, now);
    rig.state.upsertScheduledTimer('test', 'timer-overdue', now - 3_600_000);
    rig.state.upsertScheduledTimer('test', 'timer-future', now + 25_000);
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.equal(rig.alarmAt, now + 20_000, 'exact 20s future deadline, not an early wake');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot checklist 1: PAUSED retains expired offline rows; resume drains once.
test('paused expired offline row preserved; resume drains exactly once', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, updated_at, offline_deadline_at, offline_notice_attempts)
       VALUES ('offline-drain', '{}', '{}', 'queued', 0, ?, ?, 0)`,
    ).run(now - 3_600_000, now - 3_600_000);
    rig.state.setControlMode('PAUSED');
    const paused = await rig.state.expireOfflineTelegramJobs(now);
    assert.deepEqual(paused, { blocked: 0, notified: 0 });
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='offline-drain'").get().status, 'queued', 'row preserved while paused');
    rig.state.setControlMode('RUNNING');
    await Promise.allSettled(rig.pending); // resume reconcile/drain
    const first = await rig.state.expireOfflineTelegramJobs(now);
    assert.ok(first.blocked <= 1);
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='offline-drain'").get().status, 'blocked', 'resume drained the backlog');
    const second = await rig.state.expireOfflineTelegramJobs(now);
    assert.equal(second.blocked, 0, 'drain happens once, no duplicate transition');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot checklist 3: throwing timer retained ~15m, healthy timer clears once;
// unsupported kind audited as discarded_unsupported, never wakeup_served.
test('throwing timer defers, healthy timer clears, unsupported audited honestly', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.upsertScheduledTimer('boom', 'bad', now - 1000);
    rig.state.upsertScheduledTimer('fine', 'good', now - 1000);
    rig.state.onScheduledTimer = async timer => { if (timer.kind === 'boom') throw new Error('kaboom'); };
    await rig.state.alarm();
    const bad = rig.db.prepare("SELECT due_ms FROM scheduled_timers WHERE timer_key='bad'").get();
    assert.ok(bad && bad.due_ms >= now + 14 * 60_000, 'failed timer retained with ~15m defer');
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS n FROM scheduled_timers WHERE timer_key='good'").get().n, 0, 'healthy timer cleared');
    delete rig.state.onScheduledTimer;
    rig.state.upsertScheduledTimer('mystery-kind', 'discard-me', Date.now() - 1000);
    await rig.state.alarm();
    const audit = rig.db.prepare("SELECT detail FROM audit_events WHERE event_type='scheduled_timer_unknown' ORDER BY seq DESC LIMIT 1").get();
    assert.ok(audit && audit.detail.includes('discarded_unsupported'), `honest audit status, got ${audit?.detail}`);
    assert.ok(!audit.detail.includes('wakeup_served'));
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot sign-off gap 1: real webSocketClose callback — rearm failure is
// audited, not swallowed; successful disconnect re-arms and alarm()
// drains the offline notice exactly once (stubbed transport).
test('webSocketClose surfaces rearm failure; disconnect drain dedupes notice', async () => {
  const rig = createRig();
  const originalFetch = globalThis.fetch;
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, next_run_at, updated_at, reply_target, offline_deadline_at, offline_notice_attempts)
       VALUES ('ws-notice', '{}', '{}', 'blocked', 0, ?, ?, 'telegram:12345', ?, 0)`,
    ).run(now - 1000, now - 1000, now - 1000);
    // Connected daemon fixture, then it disconnects.
    let sockets = [{ close() {} }];
    rig.ctx.getWebSockets = () => sockets;
    rig.state.env = { TELEGRAM_BOT_TOKEN: 'test-token' };
    let sends = 0;
    globalThis.fetch = async () => { sends += 1; return Response.json({ ok: true, result: { message_id: sends } }); };

    // Rejected setAlarm: failure must land in audit telemetry.
    const realSetAlarm = rig.ctx.storage.setAlarm;
    rig.ctx.storage.setAlarm = async () => { throw new Error('setAlarm rejected'); };
    sockets = [];
    rig.state.webSocketClose();
    await Promise.allSettled(rig.pending);
    const audit = rig.db.prepare("SELECT source, detail FROM audit_events WHERE event_type='alarm_rearm_error' ORDER BY seq DESC LIMIT 1").get();
    assert.ok(audit && audit.source === 'webSocketClose' && audit.detail.includes('setAlarm rejected'), `rearm failure audited, got ${audit?.source} ${audit?.detail}`);

    // Successful path: disconnect re-arms, alarm drains notice once.
    rig.ctx.storage.setAlarm = realSetAlarm;
    rig.state.webSocketClose();
    await Promise.allSettled(rig.pending);
    assert.ok(rig.alarmAt > now, 'disconnect re-armed the alarm');
    await rig.state.alarm();
    assert.equal(sends, 1, 'notice delivered once through alarm()');
    await rig.state.alarm();
    assert.equal(sends, 1, 'notice deduped on second alarm');
    const row = rig.db.prepare("SELECT offline_notice_attempts, offline_notice_sent_at FROM jobs WHERE idempotency_key='ws-notice'").get();
    assert.equal(row.offline_notice_attempts, 1);
    assert.ok(row.offline_notice_sent_at != null);
  } finally {
    globalThis.fetch = originalFetch;
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot sign-off gap 2: overdue unclaimed-local row must not mask a newer
// eligible failover deadline (updated_at + 20s) in the same selector.
test('unclaimed-local overdue row does not mask newer failover deadline', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.env = { AI: { run: async () => ({ response: 'ok' }) } };
    const insert = rig.db.prepare(
      `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, attempts, updated_at, execution_plane, target_agent)
       VALUES (?, '{}', '{"fallback":true}', 'queued', 0, ?, 'local-daemon', 'codex')`,
    );
    insert.run('unclaimed-overdue', now - 3_600_000);
    insert.run('unclaimed-newer', now - 5_000); // failover due exactly now+15s
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.equal(rig.alarmAt, now + 15_000, 'newer failover deadline wakes exactly');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot sign-off gap 3: throttled client-plan service bound — a due plan
// skipped by the 60s client-alarms throttle is processed on the next
// unthrottled alarm; stated bound = throttle 60s + backoff 60s = 120s.
test('throttled due client plan is served within stated 120s bound', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.db.prepare(`INSERT INTO client_plans (id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at)
      VALUES ('plan-throttled','u','c','t','',60,?,'active',?,?)`).run(now - 1000, now, now);
    // Client alarms ran 1s ago: this alarm must skip processing.
    rig.db.prepare("INSERT INTO bridge_meta(key,value) VALUES('last_client_alarms_at',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(String(now - 1000));
    await rig.state.alarm();
    let plan = rig.db.prepare("SELECT last_run_at FROM client_plans WHERE id='plan-throttled'").get();
    assert.equal(plan.last_run_at, null, 'throttle skips due plan this alarm');
    // Next alarm after the 60s throttle window serves it (bound 120s
    // including the 60s past-candidate backoff rearm).
    rig.db.prepare("UPDATE bridge_meta SET value=? WHERE key='last_client_alarms_at'").run(String(Date.now() - 61_000));
    await rig.state.alarm();
    plan = rig.db.prepare("SELECT last_run_at, next_run_at FROM client_plans WHERE id='plan-throttled'").get();
    assert.ok(plan.last_run_at != null && plan.next_run_at > plan.last_run_at, 'due plan eventually processed');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

// dot DOT-1 remaining gap (e548730 review): the 120s client-plan bound
// must hold even when a due plan skipped by its own 60s throttle inherits
// an unrelated global alarm_backoff_until (+15min) or an elevated streak.
// Pin exactly that: existing +15min backoff, due plan, last_client_alarms_at
// at T0, no unrelated earlier wake; drive the next alarm from the scheduled
// timestamp on a fake clock and assert service by T0+120s.
test('client-plan 120s bound holds against inherited unrelated backoff', async () => {
  const realNow = Date.now;
  try {
    for (const backoffUntilOffset of [15 * 60_000, -1000]) {
      const rig = createRig();
      try {
        await Promise.allSettled(rig.pending);
        const t0 = 1_800_000_000_000;
        let fakeNow = t0;
        Date.now = () => fakeNow;
        // Due plan, client alarms ran at T0 (throttle skips it until T0+60s).
        rig.db.prepare(`INSERT INTO client_plans (id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at)
          VALUES ('plan-bound','u','c','t','',60,?,'active',?,?)`).run(t0 - 1000, t0, t0);
        // Unrelated past candidate that earned the global backoff: an
        // eligible overdue digest profile (telegram user + recent
        // interest; ineligible profiles no longer schedule — dot de0e7ae).
        rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
          VALUES ('u','c',1,24,?,?)`).run(t0 - 48 * 3_600_000, t0);
        rig.db.prepare(`INSERT INTO telegram_users (user_id,chat_id,first_seen_at,last_seen_at,updated_at)
          VALUES ('u','c',?,?,?)`).run(t0, t0, t0);
        rig.db.prepare(`INSERT INTO telegram_user_interests (user_id,chat_id,topic,category,score,hit_count,last_seen_at)
          VALUES ('u','c','agents','ai',3,1,?)`).run(t0);
        const meta = rig.db.prepare("INSERT INTO bridge_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
        meta.run('last_client_alarms_at', String(t0));
        meta.run('alarm_backoff_streak', '10');
        meta.run('alarm_backoff_until', String(t0 + backoffUntilOffset));

        await rig.state.reconcileAlarm(t0, null, { force: true });
        assert.equal(rig.alarmAt, t0 + 60_000,
          `next eligible client-plan service time must compete with unrelated backoff (until offset ${backoffUntilOffset}), got alarm in ${rig.alarmAt - t0}ms`);
        assert.ok(rig.alarmAt <= t0 + 120_000, 'scheduled wake inside the 120s bound');

        // Drive the next alarm from the scheduled timestamp (fake clock).
        fakeNow = rig.alarmAt;
        await rig.state.alarm();
        const plan = rig.db.prepare("SELECT last_run_at, next_run_at FROM client_plans WHERE id='plan-bound'").get();
        assert.equal(plan.last_run_at, t0 + 60_000, 'due plan serviced at the scheduled wake');
        assert.ok(plan.last_run_at <= t0 + 120_000, 'plan service by T0+120s');
        assert.ok(plan.next_run_at > plan.last_run_at);
        // Unrelated class keeps a backoff: no 1s/60s idle loop reopened.
        // (Eligible digest is served at the same wake and, with no
        // Telegram token in the rig, earns its own 1h digest backoff.)
        assert.ok(rig.alarmAt >= t0 + 15 * 60_000,
          `unrelated backoff preserved after plan service, got alarm in ${rig.alarmAt - t0}ms`);
      } finally {
        Date.now = realNow;
        await Promise.allSettled(rig.pending);
        rig.db.close();
      }
    }
  } finally {
    Date.now = realNow;
  }
});
