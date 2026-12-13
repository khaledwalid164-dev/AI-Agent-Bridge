import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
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

const { BridgeState, MIGRATION_ORDER } = await import('../src/worker.mjs');
const { createQuotaMeter, installQuotaMeter, sqlLabel } = await import('../src/metering.mjs');

function createRig(db = new DatabaseSync(':memory:')) {
  const pending = [];
  const sqlLog = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    sqlLog.push(sql);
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
        db.exec('SAVEPOINT execb_test');
        try {
          const result = fn();
          db.exec('RELEASE execb_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO execb_test');
          db.exec('RELEASE execb_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, {});
  return { db, state, ctx, pending, sqlLog };
}

test('metering: cursor rowsRead/rowsWritten aggregate by scope and label, ignored cursors count', async () => {
  const meter = createQuotaMeter();
  const exec = meter.wrapExec((sql) => ({
    rowsRead: 42,
    rowsWritten: 3,
    toArray: () => [{ a: 1 }],
  }));
  meter.withScope('status', () => { exec('SELECT status FROM jobs GROUP BY status').toArray(); });
  exec('INSERT INTO audit_events (event_type) VALUES (?)', 'x'); // ignored cursor
  await Promise.resolve(); // microtask finalization
  const snap = meter.snapshot();
  assert.equal(snap.totals_since_boot.queries, 2);
  assert.equal(snap.totals_since_boot.rows_read, 84);
  assert.equal(snap.totals_since_boot.rows_written, 6);
  assert.equal(snap.by_scope.status.rows_read, 42);
  assert.equal(snap.by_label['select:jobs'].queries, 1);
  assert.equal(snap.by_label['insert:audit_events'].queries, 1);
  assert.equal(sqlLabel('DELETE FROM jobs WHERE status=?'), 'delete:jobs');
});

test('metering: frozen sql object reports not-installed instead of crashing', () => {
  const ctx = { storage: { sql: Object.freeze({ exec: () => ({ toArray: () => [] }) }) } };
  const meter = installQuotaMeter(ctx);
  assert.equal(meter.snapshot().metering_installed, false);
});

test('DOT-3 reader: status carries quota_metering; snapshot itself issues zero SQL', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.state.setControlMode('RUNNING');
    rig.state.enqueue('execb-1', { task: 't' }, { mode: 'router' });
    const claimed = rig.state.claimNextJob();
    assert.equal(claimed.idempotency_key, 'execb-1');
    const status = rig.state.status();
    assert.equal(status.quota_metering.metering_installed, true);
    assert.ok(status.quota_metering.by_scope.claimNextJob.queries > 0, 'claim attributed');
    assert.ok(status.quota_metering.by_scope.enqueue.queries > 0, 'enqueue attributed');
    assert.ok(status.quota_metering.by_scope.constructor.queries > 0, 'cold-start DDL attributed');
    assert.ok(status.quota_metering.totals_since_boot.rows_written > 0);
    const before = rig.sqlLog.length;
    rig.state.quotaMeteringSnapshot();
    rig.state.quotaMeteringSnapshot();
    assert.equal(rig.sqlLog.length, before, 'DOT-3 sampling must not burn quota');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('migrations: order matches disk, stamp skips re-run, stamp loss re-runs idempotently', async () => {
  const onDisk = readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
  assert.deepEqual(MIGRATION_ORDER, onDisk, 'MIGRATION_ORDER must be every file, numeric order');

  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.state.enqueue('keep-me', { task: 't' }, { mode: 'router' });
    const stamp = rig.db.prepare("SELECT value FROM bridge_meta WHERE key='migrations_applied'").get();
    assert.equal(stamp.value, MIGRATION_ORDER.join(','));

    // Reconstruction over the same DB (DO eviction): migration files
    // must not re-run; only the stamp read + column guards remain.
    const before = rig.sqlLog.length;
    const again = new BridgeState(rig.ctx, {});
    await Promise.allSettled(rig.pending);
    const secondRunSql = rig.sqlLog.slice(before).join('\n');
    assert.ok(!secondRunSql.includes('CREATE TABLE IF NOT EXISTS tasks'), '0001 skipped');
    assert.ok(!secondRunSql.includes('CREATE VIRTUAL TABLE'), '0006 skipped');
    assert.equal(again.jobStatus('keep-me').status, 'queued', 'data survives reconstruction');

    // Stamp loss (partial first apply / legacy DB): full re-run is
    // idempotent and preserves data.
    rig.db.prepare("DELETE FROM bridge_meta WHERE key='migrations_applied'").run();
    const third = new BridgeState(rig.ctx, {});
    await Promise.allSettled(rig.pending);
    assert.equal(third.jobStatus('keep-me').status, 'queued');
    assert.ok(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='migrations_applied'").get());
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('EXPLAIN audit: claim, filtered audit count, prune floor use indexes', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const now = Date.now();
    const insertJob = rig.db.prepare(
      "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,attempts,updated_at) VALUES (?, '{}', '{}', 'queued', 0, ?)",
    );
    for (let i = 0; i < 200; i += 1) insertJob.run(`job-${i}`, now - i);
    const insertAudit = rig.db.prepare(
      "INSERT INTO audit_events (task_id,event_type,source,detail,recorded_at) VALUES (NULL,'claimed','daemon','{}',?)",
    );
    for (let i = 0; i < 200; i += 1) insertAudit.run(now);
    rig.db.exec('ANALYZE');
    const plan = (sql, ...params) => rig.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail).join(' | ');

    const branch = clause => `SELECT idempotency_key, updated_at FROM (SELECT idempotency_key, updated_at FROM jobs INDEXED BY jobs_status_updated_key WHERE ${clause} AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN ('muse')) ORDER BY updated_at, idempotency_key LIMIT 1)`;
    const claimPlan = plan(
      `SELECT idempotency_key FROM (${branch("status='queued'")} UNION ALL ${branch("status='retry_wait' AND next_run_at<=?")}) ORDER BY updated_at, idempotency_key LIMIT 1`,
      now,
    );
    assert.match(claimPlan, /SEARCH jobs USING INDEX jobs_status_updated_key/, `claim plan: ${claimPlan}`);
    assert.ok(!/(^|\| )SCAN jobs( |$|\|)/.test(claimPlan), `claim must not scan jobs: ${claimPlan}`);

    const auditCountPlan = plan('SELECT COUNT(*) AS total FROM audit_events WHERE event_type = ?', 'claimed');
    assert.match(auditCountPlan, /idx_audit_event_seq/, `audit count plan: ${auditCountPlan}`);

    const prunePlan = plan('DELETE FROM audit_events WHERE seq < (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?)', 999);
    assert.match(prunePlan, /SEARCH audit_events USING INTEGER PRIMARY KEY/, `prune delete must be PK range: ${prunePlan}`);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('prune audit window: newest 1000 survive, older deleted (floor-delete equivalence)', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    const insertAudit = rig.db.prepare(
      "INSERT INTO audit_events (task_id,event_type,source,detail,recorded_at) VALUES (NULL,'e','s','{}',?)",
    );
    for (let i = 0; i < 1005; i += 1) insertAudit.run(Date.now());
    const maxSeq = rig.db.prepare('SELECT MAX(seq) AS m FROM audit_events').get().m;
    rig.state.pruneExpired(Date.now());
    const row = rig.db.prepare('SELECT COUNT(*) AS c, MIN(seq) AS lo, MAX(seq) AS hi FROM audit_events').get();
    assert.equal(row.c, 1000);
    assert.equal(row.hi, maxSeq);
    assert.equal(row.lo, maxSeq - 999);
    // Second prune with exactly the retained window deletes nothing.
    rig.state.pruneExpired(Date.now());
    assert.equal(rig.db.prepare('SELECT COUNT(*) AS c FROM audit_events').get().c, 1000);
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('wrangler: staging env isolated, prod defaults preserved, traces off in both', () => {
  const cfg = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(cfg.name, 'ai-agent-bridge');
  assert.equal(cfg.vars.BRIDGE_ENV, 'production');
  assert.equal(cfg.vars.SLACK_CHANNEL_ID, 'C0CML04BXS6', 'prod default preserved');
  const staging = cfg.env.staging;
  assert.equal(staging.name, 'ai-agent-bridge-staging');
  assert.equal(staging.vars.BRIDGE_ENV, 'staging');
  for (const key of ['SLACK_CHANNEL_ID', 'NOTION_DB_DAILY_OPS', 'NOTION_DB_CONTENT_PIPELINE', 'NOTION_DB_AGENT_LEDGER', 'GITHUB_REPO']) {
    assert.equal(staging.vars[key], 'STAGING_NOT_CONFIGURED', `${key} must not point staging at prod`);
  }
  for (const envCfg of [cfg, staging]) {
    assert.equal(envCfg.observability.traces.enabled, false);
    assert.equal(envCfg.observability.logs.invocation_logs, false);
    assert.deepEqual(envCfg.durable_objects.bindings.map(b => b.class_name), ['BridgeState', 'OAuthState']);
    assert.deepEqual(envCfg.migrations.map(m => m.tag), ['v1', 'v2']);
  }
});

test('websocket hibernation prep: acceptWebSocket + auto-response + attachment + error rearm', async () => {
  const source = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(source, /acceptWebSocket\(server, \['daemon'\]\)/);
  assert.match(source, /setWebSocketAutoResponse/);
  assert.match(source, /serializeAttachment/);
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    let rearms = 0;
    rig.state.reconcileAlarm = async () => { rearms += 1; };
    rig.state.webSocketError();
    await Promise.allSettled(rig.pending);
    assert.equal(rearms, 1, 'webSocketError rearms like close');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('claim semantics preserved: oldest eligible across queued/retry, cloud-only skipped', async () => {
  const rig = createRig();
  try {
    await Promise.allSettled(rig.pending);
    rig.state.setControlMode('RUNNING');
    const now = Date.now();
    const ins = rig.db.prepare(
      "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,attempts,next_run_at,updated_at,target_agent) VALUES (?, '{}', '{}', ?, 0, ?, ?, ?)",
    );
    ins.run('muse-oldest', 'queued', null, now - 9000, 'muse');
    ins.run('retry-due', 'retry_wait', now - 1000, now - 8000, null);
    ins.run('queued-newer', 'queued', null, now - 7000, 'codex');
    ins.run('retry-future', 'retry_wait', now + 60000, now - 9500, null);
    assert.equal(rig.state.claimNextJob().idempotency_key, 'retry-due');
    assert.equal(rig.state.claimNextJob({ targetAgent: 'codex' }).idempotency_key, 'queued-newer');
    assert.equal(rig.state.claimNextJob(), null, 'muse + future retry are not claimable');
  } finally {
    await Promise.allSettled(rig.pending);
    rig.db.close();
  }
});

test('metering: concurrent async scopes do not misattribute (union 7.1)', async () => {
  const meter = createQuotaMeter();
  const exec = meter.wrapExec((sql) => ({
    rowsRead: sql.includes('FROM a') ? 10 : 1, rowsWritten: 0, toArray: () => [1],
  }));
  const delay = (ms) => new Promise(r => setTimeout(r, ms));
  await Promise.all([
    meter.withScope('A', async () => { await delay(1); exec('SELECT * FROM a').toArray(); }),
    meter.withScope('B', async () => { await delay(20); exec('SELECT * FROM b').toArray(); }),
  ]);
  // Nested + exception restoration + honest unscoped bucket.
  meter.withScope('outer', () => {
    assert.throws(() => meter.withScope('inner', () => { throw new Error('x'); }));
    exec('SELECT * FROM b').toArray();
  });
  exec('SELECT * FROM b').toArray();
  const byScope = meter.snapshot().by_scope;
  assert.equal(byScope.A.rows_read, 10);
  assert.equal(byScope.B.rows_read, 1);
  assert.equal(byScope.outer.rows_read, 1);
  assert.equal(byScope.unscoped.rows_read, 1);
  assert.equal(byScope.inner, undefined);
});
