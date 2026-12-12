// dot de0e7ae follow-ups: N141 digest eligibility alignment,
// PAUSED due-plan preserve policy, jobs_status_counts instance cache.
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

function createRig(env = {}) {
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
        db.exec('SAVEPOINT dot_test');
        try {
          const result = fn();
          db.exec('RELEASE dot_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO dot_test');
          db.exec('RELEASE dot_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, env);
  state.setControlMode('RUNNING');
  return { db, state, pending, get alarmAt() { return alarmAt; } };
}

const T0 = 1_800_000_000_000;

test('N141 ineligible digest profiles never drive the alarm (fake-clock idle)', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
      VALUES ('u1','c1',1,24,NULL,?)`).run(T0);
    rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
      VALUES ('u2','c2',1,24,?,?)`).run(T0 - 48 * 3_600_000, T0);
    rig.db.prepare(`INSERT INTO telegram_users (user_id,chat_id,first_seen_at,last_seen_at,updated_at)
      VALUES ('u2','c2',?,?,?)`).run(T0, T0, T0);
    rig.db.prepare(`INSERT INTO telegram_user_interests (user_id,chat_id,topic,category,score,hit_count,last_seen_at)
      VALUES ('u2','c2','agents','ai',3,1,?)`).run(T0 - 91 * 24 * 3_600_000);

    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 6 * 3_600_000, `ineligible digest drove alarm to +${rig.alarmAt - T0}ms`);
    assert.equal(rig.db.prepare("SELECT COUNT(*) c FROM bridge_meta WHERE key LIKE 'alarm_backoff%'").get().c, 0);

    await rig.state.reconcileAlarm(T0 + 60_000, null, { force: true });
    assert.ok(rig.alarmAt >= T0 + 6 * 3_600_000 - 60_000);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('N141 first eligible digest is scheduled; eligibility change re-evaluates', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
      VALUES ('u1','c1',1,24,NULL,?)`).run(T0);
    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 6 * 3_600_000, 'ineligible: maintenance only');

    rig.db.prepare(`INSERT INTO telegram_users (user_id,chat_id,first_seen_at,last_seen_at,updated_at)
      VALUES ('u1','c1',?,?,?)`).run(T0, T0, T0);
    rig.db.prepare(`INSERT INTO telegram_user_interests (user_id,chat_id,topic,category,score,hit_count,last_seen_at)
      VALUES ('u1','c1','agents','ai',3,1,?)`).run(T0);
    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 60_000, `eligible first digest at +${rig.alarmAt - T0}ms`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('PAUSED due plan is preserved (not missed/completed); resume drains exactly once', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    rig.state.addClientPlan({ id: 'paused-once', user_id: 'u1', chat_id: '111', title: 'once', task_prompt: 'do once', cadence_minutes: 0, next_run_at: now - 1000 });
    rig.state.setControlMode('PAUSED');

    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.ok(rig.alarmAt > now + 60_000, `paused plan drove alarm to +${rig.alarmAt - now}ms`);

    const res = await rig.state.processClientAlarms(now);
    assert.equal(res.plans, 0);
    assert.equal(res.plans_missed, 0, 'no recorded miss while PAUSED');
    let plan = rig.db.prepare("SELECT status,last_run_at FROM client_plans WHERE id='paused-once'").get();
    assert.equal(plan.status, 'active', 'one-shot preserved, not completed');
    assert.equal(plan.last_run_at, null);

    rig.state.setControlMode('RUNNING');
    const res2 = await rig.state.processClientAlarms(now + 1000);
    assert.equal(res2.plans, 1);
    assert.equal(res2.plans_missed, 0);
    plan = rig.db.prepare("SELECT status,last_run_at FROM client_plans WHERE id='paused-once'").get();
    assert.equal(plan.status, 'completed');
    assert.equal(plan.last_run_at, now + 1000);

    const res3 = await rig.state.processClientAlarms(now + 2000);
    assert.equal(res3.plans, 0, 'exactly once');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('jobs_status_counts: mutation invalidation makes status() fresh within TTL', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    assert.equal(rig.state.status().jobs.queued ?? 0, 0);
    await rig.state.dispatchEvent('counts-1', 'test', { task: 'x' }, { mode: 'router', task: 'x' });
    assert.equal(rig.state.status().jobs.queued, 1, 'dispatch invalidated the cache');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});
