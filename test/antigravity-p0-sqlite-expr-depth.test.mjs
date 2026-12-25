// P0 SQLite expression-depth + workerd DO RPC regression tests:
// 1. Every partitioned CREATE TRIGGER stays under Cloudflare workerd's
//    SQLITE_MAX_EXPR_DEPTH=100 (bounded OR branches <= 40 & <= 42,000 B)
//    while preserving FALSE_SUCCESS_TRIGGER_MARKER on the primary trigger.
// 2. Prototype-level wrapMethods leaves zero own-property RPC overrides
//    on BridgeState instances (preventing workerd "The RPC receiver does
//    not implement the method") and isolates per-instance quota meters.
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

const [
  { FALSE_SUCCESS_TRIGGER_COUNT, FALSE_SUCCESS_TRIGGER_MARKER, FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_STATEMENTS },
  { BridgeState },
] = await Promise.all([
  import('../src/false-success-trigger.mjs'),
  import('../src/worker.mjs'),
]);

function makeRig(existingDb = null) {
  const db = existingDb ?? new DatabaseSync(':memory:');
  let txDepth = 0;
  let alarmAt = null;
  let ddlWrites = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (/^(?:CREATE|DROP|ALTER)\s+(?:TRIGGER|INDEX|TABLE)\b/i.test(sql) && !/CREATE TABLE IF NOT EXISTS bridge_meta\b/i.test(sql)) {
      ddlWrites += 1;
    }
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++;
        db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; }
        finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  return {
    db, ctx,
    env: { CF_WEBHOOK_SHARED_SECRET: 'fixture-shared', BRIDGE_MASTER_TOKEN: 'fixture-master' },
    getDdlWrites: () => ddlWrites,
  };
}

test('P0 expr depth: every trigger partition stays well below SQLITE_MAX_EXPR_DEPTH=100 and 45KB', () => {
  const creates = FALSE_SUCCESS_TRIGGER_STATEMENTS.filter(s => s.startsWith('CREATE TRIGGER'));
  assert.equal(creates.length, FALSE_SUCCESS_TRIGGER_COUNT);
  assert.ok(creates.length >= 20, `expected depth-partitioned triggers, got ${creates.length}`);
  assert.ok(creates[0].startsWith('CREATE TRIGGER trg_no_false_success_update\n'));
  assert.ok(creates[0].includes(FALSE_SUCCESS_TRIGGER_MARKER), 'primary trigger must retain marker');

  for (const [idx, stmt] of creates.entries()) {
    const bytes = Buffer.byteLength(stmt, 'utf8');
    assert.ok(bytes <= 42_000, `trigger[${idx}] exceeded 42,000 B: ${bytes}`);
    const bodyLines = stmt.split('\n').slice(3, -3);
    const topOrs = bodyLines.filter(l => /^\s*OR\b/.test(l)).length;
    assert.ok(topOrs >= 1 && topOrs <= 35, `trigger[${idx}] top-level OR branches ${topOrs} not in 1..35`);
    const totalOrs = (stmt.match(/\bOR\b/g) || []).length;
    if (topOrs > 1) {
      assert.ok(totalOrs <= 40, `multi-clause trigger[${idx}] total ORs ${totalOrs} > 40`);
    } else {
      assert.ok(totalOrs < 85, `single-clause trigger[${idx}] total ORs ${totalOrs} >= 85`);
    }
  }
  for (const m of FALSE_SUCCESS_TRIGGER_SQL.matchAll(/\b(?:LIKE|GLOB)\s+'([^']*)'/gi)) {
    assert.ok(m[1].length <= 48, `LIKE/GLOB pattern exceeded 48B workerd limit (${m[1].length}): ${m[1]}`);
  }
});

test('P0 workerd RPC & meter isolation: wrapMethods wraps prototypes (no own-property RPC overrides) and isolates instances', () => {
  const rigA = makeRig();
  const rigB = makeRig();
  try {
    const stateA = new BridgeState(rigA.ctx, rigA.env);
    const stateB = new BridgeState(rigB.ctx, rigB.env);

    for (const methodName of [
      'status', 'claimNextJob', 'completeJob', 'failJob', 'pruneExpired',
      'dispatchEvent', 'recordTelegramUserActivity',
      'bufferTelegramAlbumItem', 'storeTelegramInboxUpdate', 'sweepExpiredConsensusSessions',
    ]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(stateA, methodName),
        false,
        `DO instance must not shadow prototype RPC method ${methodName}`,
      );
      assert.equal(typeof stateA[methodName], 'function');
    }

    stateA.setControlMode('RUNNING');
    stateA.enqueue('iso-job-1', { task: 'hello' }, { mode: 'router' });
    stateA.status();

    const snapA = stateA.quotaMeteringSnapshot();
    const snapB = stateB.quotaMeteringSnapshot();
    assert.ok((snapA.by_scope.enqueue?.queries ?? 0) >= 1);
    assert.ok((snapA.by_scope.status?.queries ?? 0) >= 1);
    assert.equal(snapB.by_scope.enqueue?.queries ?? 0, 0, 'stateB meter must stay isolated from stateA');
    assert.equal(snapB.by_scope.status?.queries ?? 0, 0, 'stateB status meter must stay isolated from stateA');
  } finally {
    rigA.db.close();
    rigB.db.close();
  }
});

test('P0 trigger parity: all depth-partitioned triggers reject false-success shapes and accept valid completion', () => {
  const rig = makeRig();
  try {
    new BridgeState(rig.ctx, rig.env);
    rig.db.prepare("INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, updated_at) VALUES ('p0-depth-1', '{}', '{}', 'running', 1)").run();
    const succeedRaw = (result, exitCode = 0) => rig.db.prepare(
      "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=?, last_error=NULL WHERE idempotency_key='p0-depth-1'",
    ).run(JSON.stringify(result), exitCode);

    for (const bad of [
      '<status>mixedresults</status>',
      '{"approved":false}',
      '{"error":"PI_AI_ERROR: upstream 402"}',
      '{"everything_ok":false}',
      '{"deployment_success":false}',
      '{"status":"deploymentFailed"}',
      'test result: FAILED. 1 passed; 1 failed',
      'panic: boom',
      '0/5 tests passed',
      '{"status":"failed"}',
      'Compilation failed.',
      'tests: 5, assertions: 12, failures: 1',
      'tests: five, assertions: many, failures: 1', // fail-closed GLOB broadening (50B limit), not split/AND
    ]) {
      assert.throws(() => succeedRaw(bad, 0), /FALSE_SUCCESS_REJECTED/, `missed shape: ${bad}`);
    }

    succeedRaw('{"success":true,"summary":"All tests green."}', 0);
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='p0-depth-1'").get().status, 'succeeded');
    rig.db.prepare("UPDATE jobs SET status='running' WHERE idempotency_key='p0-depth-1'").run();
    succeedRaw('tests: 5 passed; note on assertions: none; failures: 0', 0);
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='p0-depth-1'").get().status, 'succeeded');
  } finally {
    rig.db.close();
  }
});

test('P0 migration: persisted ctor-schema-v16-tg-gaps DO upgrades cleanly to v17 with zero warm repeat DDL', () => {
  const rig1 = makeRig();
  try {
    new BridgeState(rig1.ctx, rig1.env);
    rig1.db.prepare("INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, result_json, provider, exit_code, updated_at) VALUES ('v16-preserved-job', '{}', '{}', 'succeeded', '\"ok\"', 'codex', 0, 1234)").run();
    for (let i = 2; i <= FALSE_SUCCESS_TRIGGER_COUNT; i++) {
      rig1.db.exec(`DROP TRIGGER IF EXISTS trg_no_false_success_update_${i}`);
    }
    rig1.db.prepare("INSERT OR REPLACE INTO bridge_meta(key, value) VALUES ('ctor_schema_stamp', 'ctor-schema-v16-tg-gaps')").run();
    rig1.db.prepare("DELETE FROM bridge_meta WHERE key='trigger_schema_stamp'").run();

    const rig2 = makeRig(rig1.db);
    new BridgeState(rig2.ctx, rig2.env);
    // Dual stamps: legacy ctor value retained for pre-#191 rollback builds
    // (they skip their ctor gate only on it and keep partitioned triggers);
    // trigger stamp proves the v17 partitioned set.
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='ctor_schema_stamp'").get()?.value, 'ctor-schema-v16-tg-gaps');
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='trigger_schema_stamp'").get()?.value, 'ctor-schema-v17-workerd-triggers');
    const triggers = rig1.db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'",
    ).all();
    assert.equal(triggers.length, FALSE_SUCCESS_TRIGGER_COUNT);
    assert.ok(triggers.find(r => r.name === 'trg_no_false_success_update')?.sql?.includes(FALSE_SUCCESS_TRIGGER_MARKER));
    const preserved = rig1.db.prepare("SELECT status, result_json FROM jobs WHERE idempotency_key='v16-preserved-job'").get();
    assert.equal(preserved?.status, 'succeeded');
    assert.equal(preserved?.result_json, '"ok"');

    const rig3 = makeRig(rig1.db);
    new BridgeState(rig3.ctx, rig3.env);
    assert.equal(rig3.getDdlWrites(), 0, 'warm v17 reconstruction must skip all schema/trigger DDL');
  } finally {
    rig1.db.close();
  }
});

test('P0 migration: intact legacy v16 triggers with preserved marker are unconditionally replaced by all 72 v17 triggers', () => {
  const rig1 = makeRig();
  try {
    new BridgeState(rig1.ctx, rig1.env);
    rig1.db.prepare("INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, updated_at) VALUES ('v16-intact-job', '{}', '{}', 'running', 1234)").run();

    // Simulate intact legacy v16 triggers WITH FALSE_SUCCESS_TRIGGER_MARKER preserved AND matching trigger count
    for (let i = 1; i <= FALSE_SUCCESS_TRIGGER_COUNT; i++) {
      const name = i === 1 ? 'trg_no_false_success_update' : `trg_no_false_success_update_${i}`;
      rig1.db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      const body = i === 1
        ? `NEW.result_json LIKE '%${FALSE_SUCCESS_TRIGGER_MARKER}%'`
        : '1 = 0';
      rig1.db.exec(
        `CREATE TRIGGER ${name}\nBEFORE UPDATE OF status, result_json, last_error, provider, exit_code ON jobs\nWHEN NEW.status = 'succeeded' AND (${body})\nBEGIN\n  /* legacy-v16-intact-${i} */\n  SELECT RAISE(ABORT, 'FALSE_SUCCESS_REJECTED');\nEND;`,
      );
    }
    rig1.db.prepare("INSERT OR REPLACE INTO bridge_meta(key, value) VALUES ('ctor_schema_stamp', 'ctor-schema-v16-tg-gaps')").run();
    rig1.db.prepare("DELETE FROM bridge_meta WHERE key='trigger_schema_stamp'").run();

    // Stamp upgrade from v16 -> v17 must unconditionally drop intact legacy triggers and install all 72 v17 definitions
    const rig2 = makeRig(rig1.db);
    new BridgeState(rig2.ctx, rig2.env);
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='ctor_schema_stamp'").get()?.value, 'ctor-schema-v16-tg-gaps');
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='trigger_schema_stamp'").get()?.value, 'ctor-schema-v17-workerd-triggers');

    const installed = rig1.db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'",
    ).all();
    assert.equal(installed.length, FALSE_SUCCESS_TRIGGER_COUNT);
    const byName = new Map(installed.map(r => [r.name, r.sql]));
    const expectedCreates = FALSE_SUCCESS_TRIGGER_STATEMENTS
      .flatMap(stmt => stmt.split(/;\s*(?=(?:DROP|CREATE)\s+TRIGGER\b)/i).map(s => s.trim().replace(/;$/, '')).filter(s => s.startsWith('CREATE TRIGGER ')));
    assert.equal(expectedCreates.length, FALSE_SUCCESS_TRIGGER_COUNT);
    for (const createSql of expectedCreates) {
      const m = /^CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(createSql);
      assert.ok(m, `unexpected trigger DDL: ${createSql.slice(0, 60)}`);
      const actualSql = byName.get(m[1]);
      assert.ok(actualSql, `missing installed trigger ${m[1]}`);
      assert.ok(!actualSql.includes('legacy-v16-intact'), `legacy trigger ${m[1]} was not replaced`);
      assert.equal(actualSql.trim(), createSql.trim(), `trigger ${m[1]} SQL drifted from FALSE_SUCCESS_TRIGGER_STATEMENTS`);
    }

    // Replaced v17 partitioned triggers enforce shapes absent from the intact legacy stub
    assert.throws(
      () => rig1.db.prepare(
        "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE idempotency_key='v16-intact-job'",
      ).run(JSON.stringify('tests: 5, assertions: 12, failures: 1')),
      /FALSE_SUCCESS_REJECTED/,
    );

    // Warm 2nd construction must still do zero DDL
    const rig3 = makeRig(rig1.db);
    new BridgeState(rig3.ctx, rig3.env);
    assert.equal(rig3.getDdlWrites(), 0, 'warm v17 reconstruction after intact-trigger migration must skip all DDL');
  } finally {
    rig1.db.close();
  }
});

test('P0 rollback: migrated DB keeps legacy ctor stamp so pre-#191 builds skip their gate', () => {
  const rig1 = makeRig();
  try {
    new BridgeState(rig1.ctx, rig1.env);
    // Pre-#191 constructor enters its DDL gate iff ctor_schema_stamp is not
    // the legacy v16 value, then bricks recreating wide triggers. The
    // migrated DB must therefore present exactly that value, with the v17
    // proof in trigger_schema_stamp and all partitioned triggers present.
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='ctor_schema_stamp'").get()?.value, 'ctor-schema-v16-tg-gaps');
    assert.equal(rig1.db.prepare("SELECT value FROM bridge_meta WHERE key='trigger_schema_stamp'").get()?.value, 'ctor-schema-v17-workerd-triggers');
    assert.equal(rig1.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'").get().n, FALSE_SUCCESS_TRIGGER_COUNT);
    const rig2 = makeRig(rig1.db);
    new BridgeState(rig2.ctx, rig2.env);
    assert.equal(rig2.getDdlWrites(), 0, 'roll-forward warm reconstruction must skip all DDL');
  } finally { rig1.db.close(); }
});

test('P0 stamped repair: missing trigger reinstalled atomically; foreign trigger causes no loop', () => {
  const rig1 = makeRig();
  try {
    new BridgeState(rig1.ctx, rig1.env);
    rig1.db.exec('DROP TRIGGER trg_no_false_success_update_72');
    rig1.db.exec("CREATE TRIGGER trg_no_false_success_update_evil BEFORE UPDATE OF status ON jobs WHEN NEW.status='succeeded' AND 1=0 BEGIN SELECT RAISE(ABORT,'x'); END;");
    // DO-01: warm wakes skip trigger DDL; trigger repair runs on schema upgrade.
    rig1.db.exec("DELETE FROM bridge_meta WHERE key='schema_version'");
    const rig2 = makeRig(rig1.db);
    new BridgeState(rig2.ctx, rig2.env);
    const names = rig1.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'").all().map(r => r.name);
    assert.equal(names.filter(n => /^trg_no_false_success_update(_\d+)?$/.test(n)).length, FALSE_SUCCESS_TRIGGER_COUNT);
    const rig3 = makeRig(rig1.db);
    new BridgeState(rig3.ctx, rig3.env);
    assert.equal(rig3.getDdlWrites(), 0, 'foreign evil trigger must not cause reinstall loop');
  } finally { rig1.db.close(); }
});

test('P0 atomic swap: injected CREATE failure rolls back to previous trigger set', async () => {
  const { installFalseSuccessTriggers } = await import('../src/trigger-schema.mjs');
  const rig = makeRig();
  try {
    new BridgeState(rig.ctx, rig.env);
    const names = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().map(r => r.name);
    const failing = {
      transactionSync: rig.ctx.storage.transactionSync,
      sql: { exec(q, ...p) {
        if (String(q).includes('CREATE TRIGGER trg_no_false_success_update_10')) throw new Error('injected CREATE failure');
        return rig.ctx.storage.sql.exec(q, ...p);
      } },
    };
    assert.throws(() => installFalseSuccessTriggers(failing, names), /injected CREATE failure/);
    assert.equal(rig.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'").get().n, FALSE_SUCCESS_TRIGGER_COUNT);
    assert.ok(rig.db.prepare("SELECT sql FROM sqlite_master WHERE name='trg_no_false_success_update'").get()?.sql?.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  } finally { rig.db.close(); }
});
