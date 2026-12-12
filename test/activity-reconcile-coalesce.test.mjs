// dot quota follow-up: recordTelegramUserActivity must NOT run the full
// reconcileAlarm MIN() sweep on every Telegram message. Re-arm only on a
// meaningful digest eligibility transition (ineligible -> eligible), with
// a 60s-coalesced re-arm for an already-eligible overdue deadline.
// All scenarios drive the real recordTelegramUserActivity entry point and
// count reconcile signature scans (MIN() candidates), rows read (rows
// returned by SELECTs) and rows written.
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
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

function createRig() {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const counters = { minScans: 0, rowsRead: 0, rowsWritten: 0, setAlarms: 0, selects: 0 };
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    if (/\bMIN\(/i.test(sql)) counters.minScans += 1;
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      counters.selects += 1;
      counters.rowsRead += rows.length;
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    counters.rowsWritten += Number(result.changes || 0);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT activity_test');
        try {
          const result = fn();
          db.exec('RELEASE activity_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO activity_test');
          db.exec('RELEASE activity_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { counters.setAlarms += 1; alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, {});
  state.setControlMode('RUNNING');
  return {
    db, state, pending, counters,
    get alarmAt() { return alarmAt; },
    async drain() { await Promise.allSettled(pending.splice(0)); },
    reset() { Object.assign(counters, { minScans: 0, rowsRead: 0, rowsWritten: 0, setAlarms: 0, selects: 0 }); },
    async activity(over = {}) {
      const result = state.recordTelegramUserActivity({
        user_id: 'u1', chat_id: 'c1', text: 'python programming agents',
        timestamp: T0, event_id: `e-${Math.random()}`, ...over,
      });
      await this.drain();
      return result;
    },
  };
}

test('first-eligible activity re-arms the alarm to the first digest', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 6 * HOUR, 'maintenance only before any activity');
    rig.reset();
    const result = await rig.activity();
    assert.equal(result.digest_eligible_before, false);
    assert.equal(result.digest_eligible_after, true);
    assert.equal(result.digest_rearm, true);
    assert.ok(rig.counters.minScans > 0, 'transition ran reconcile');
    assert.equal(rig.alarmAt, T0 + 60_000, `first digest alarm at +${rig.alarmAt - T0}ms`);
  } finally { await rig.drain(); rig.db.close(); }
});

test('steady-state activity: zero reconcile scans, bounded rows (20 messages)', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    await rig.activity(); // becomes eligible, re-arms once
    rig.reset();
    const alarmBefore = rig.alarmAt;
    for (let i = 0; i < 20; i += 1) {
      const r = await rig.activity({ timestamp: T0 + (i + 1) * 1000 });
      assert.equal(r.digest_rearm, false, `message ${i} re-armed`);
      assert.equal(r.digest_eligible_before, true);
    }
    // Old behaviour: 20 x full reconcile (>=8 MIN scans + backoff meta
    // writes each). New: exactly zero scans / zero setAlarm.
    assert.equal(rig.counters.minScans, 0, `steady-state MIN scans=${rig.counters.minScans}`);
    assert.equal(rig.counters.setAlarms, 0);
    assert.equal(rig.alarmAt, alarmBefore);
    // Bounded per-message cost: rows read/written stay O(topics), and
    // crucially include no reconcile sweep. Report-shaped bounds:
    assert.ok(rig.counters.rowsRead <= 20 * 12, `rowsRead=${rig.counters.rowsRead} for 20 msgs`);
    assert.ok(rig.counters.rowsWritten <= 20 * 16, `rowsWritten=${rig.counters.rowsWritten} for 20 msgs`);
    console.log(`steady-state 20 msgs: minScans=${rig.counters.minScans} rowsRead=${rig.counters.rowsRead} rowsWritten=${rig.counters.rowsWritten} selects=${rig.counters.selects}`);
  } finally { await rig.drain(); rig.db.close(); }
});

test('digest-off profile: activity never re-arms', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
      VALUES ('u1','c1',0,24,NULL,?)`).run(T0);
    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 6 * HOUR);
    rig.reset();
    for (let i = 0; i < 5; i += 1) {
      const r = await rig.activity({ timestamp: T0 + i * 1000 });
      assert.equal(r.digest_eligible_after, false);
      assert.equal(r.digest_rearm, false);
    }
    assert.equal(rig.counters.minScans, 0);
    assert.equal(rig.counters.setAlarms, 0);
    assert.equal(rig.alarmAt, T0 + 6 * HOUR);
  } finally { await rig.drain(); rig.db.close(); }
});

test('topic-less first activity does not re-arm; first topic does', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    await rig.state.reconcileAlarm(T0, null, { force: true });
    rig.reset();
    const bare = await rig.activity({ text: '' });
    assert.equal(bare.digest_eligible_after, false, 'no interest yet');
    assert.equal(bare.digest_rearm, false);
    assert.equal(rig.counters.minScans, 0);
    const topical = await rig.activity({ timestamp: T0 + 1000 });
    assert.equal(topical.digest_rearm, true);
    assert.equal(rig.alarmAt, T0 + 1000 + 60_000);
  } finally { await rig.drain(); rig.db.close(); }
});

test('stale-interest revival (>90d) is a transition and re-arms', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    rig.db.prepare(`INSERT INTO telegram_users (user_id,chat_id,first_seen_at,last_seen_at,updated_at)
      VALUES ('u1','c1',?,?,?)`).run(T0, T0, T0);
    rig.db.prepare(`INSERT INTO client_profiles (user_id,chat_id,digest_enabled,digest_cadence_hours,last_digest_at,updated_at)
      VALUES ('u1','c1',1,24,NULL,?)`).run(T0);
    rig.db.prepare(`INSERT INTO telegram_user_interests (user_id,chat_id,topic,category,score,hit_count,last_seen_at)
      VALUES ('u1','c1','agents','ai',3,1,?)`).run(T0 - 91 * 24 * HOUR);
    await rig.state.reconcileAlarm(T0, null, { force: true });
    assert.equal(rig.alarmAt, T0 + 6 * HOUR, 'stale interest: ineligible, maintenance only');
    rig.reset();
    const r = await rig.activity();
    assert.equal(r.digest_eligible_before, false);
    assert.equal(r.digest_rearm, true);
    assert.equal(rig.alarmAt, T0 + 60_000);
  } finally { await rig.drain(); rig.db.close(); }
});

test('eligible + overdue deadline: coalesced to at most one reconcile per 60s', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    await rig.activity(); // eligible, last_digest_at NULL
    // Digest sent 48h ago on a 24h cadence => deadline 24h overdue, and
    // the alarm was consumed without clearing it.
    rig.db.prepare('UPDATE client_profiles SET last_digest_at=? WHERE user_id=? AND chat_id=?')
      .run(T0 - 48 * HOUR, 'u1', 'c1');
    rig.reset();
    const first = await rig.activity({ timestamp: T0 + 120_000 });
    assert.equal(first.digest_rearm, true, 'overdue eligible re-arms once');
    assert.ok(rig.counters.minScans > 0);
    const scansAfterFirst = rig.counters.minScans;
    const second = await rig.activity({ timestamp: T0 + 130_000 });
    assert.equal(second.digest_rearm, false, 'within 60s coalesce window');
    assert.equal(rig.counters.minScans, scansAfterFirst, 'no extra scans in window');
    const third = await rig.activity({ timestamp: T0 + 181_000 });
    assert.equal(third.digest_rearm, true, 're-arms again after the window');
  } finally { await rig.drain(); rig.db.close(); }
});

test('eligible with future deadline: activity never re-arms (deadline unchanged)', async () => {
  const rig = createRig();
  try {
    await rig.drain();
    await rig.activity();
    rig.db.prepare('UPDATE client_profiles SET last_digest_at=? WHERE user_id=? AND chat_id=?')
      .run(T0, 'u1', 'c1'); // deadline T0+24h
    rig.reset();
    for (let i = 0; i < 5; i += 1) {
      const r = await rig.activity({ timestamp: T0 + (i + 1) * HOUR });
      assert.equal(r.digest_deadline, T0 + 24 * HOUR);
      assert.equal(r.digest_rearm, false);
    }
    assert.equal(rig.counters.minScans, 0);
  } finally { await rig.drain(); rig.db.close(); }
});
