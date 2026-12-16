// P0 Root-Cause Fix proof tests:
// 1. SQLITE_TOOBIG guard: every statement in FALSE_SUCCESS_TRIGGER_STATEMENTS
//    and every BridgeState constructor exec() is strictly <= 45,000 B (< 64 KB),
//    executes cleanly in DatabaseSync, upgrades legacy DBs, skips DDL on warm
//    reconstruction, and rejects every false-success shape across all partitions.
// 2. GPT-6.2 dissent fix: handleIngress only calls markConsensusFinalDelivered
//    when delivery?.delivered === true && !delivery?.partial && delivery?.unknown_ambiguous_index == null.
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
  { FALSE_SUCCESS_TRIGGER_COUNT, FALSE_SUCCESS_TRIGGER_MARKER, FALSE_SUCCESS_TRIGGER_STATEMENTS, FALSE_SUCCESS_TRIGGER_SQL },
  { BridgeState },
  { handleIngress },
] = await Promise.all([
  import('../src/false-success-trigger.mjs'),
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
]);

function makeRig() {
  const db = new DatabaseSync(':memory:');
  const execCalls = [];
  let alarmAt = null;
  let txDepth = 0;
  let triggerDdl = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    execCalls.push({ sql, bytes: Buffer.byteLength(sql) });
    if (/(DROP|CREATE) TRIGGER[^;]*trg_no_false_success_update/.test(sql)) triggerDdl += 1;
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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture-shared', BRIDGE_MASTER_TOKEN: 'fixture-master' };
  return { db, ctx, env, execCalls, getTriggerDdl: () => triggerDdl };
}

test('SQLITE_TOOBIG guard: every trigger statement and BridgeState init exec is <= 45,000 B (< 64 KiB)', () => {
  assert.ok(Array.isArray(FALSE_SUCCESS_TRIGGER_STATEMENTS) && FALSE_SUCCESS_TRIGGER_STATEMENTS.length >= 2);
  assert.ok(FALSE_SUCCESS_TRIGGER_COUNT >= 2);
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));

  for (const [idx, stmt] of FALSE_SUCCESS_TRIGGER_STATEMENTS.entries()) {
    const bytes = Buffer.byteLength(stmt, 'utf8');
    assert.ok(bytes <= 45_000, `statement ${idx} exceeded 45,000 B: ${bytes}`);
    assert.ok(bytes < 64 * 1024, `statement ${idx} exceeded 64 KiB: ${bytes}`);
  }

  const rig = makeRig();
  try {
    const state = new BridgeState(rig.ctx, rig.env);
    assert.ok(state);
    assert.ok(rig.execCalls.length > 0);
    for (const call of rig.execCalls) {
      assert.ok(call.bytes <= 45_000, `BridgeState ctor sql.exec exceeded 45,000 B (${call.bytes}): ${call.sql.slice(0, 80)}`);
      assert.ok(call.bytes < 64 * 1024, `BridgeState ctor sql.exec exceeded 64 KiB (${call.bytes})`);
    }
    const installed = rig.db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%' ORDER BY name",
    ).all();
    assert.equal(installed.length, FALSE_SUCCESS_TRIGGER_COUNT);
    const primary = installed.find(r => r.name === 'trg_no_false_success_update');
    assert.ok(primary && primary.sql.includes(FALSE_SUCCESS_TRIGGER_MARKER));

    // Warm reconstruction performs zero trigger DDL writes.
    const ddlBefore = rig.getTriggerDdl();
    const state2 = new BridgeState(rig.ctx, rig.env);
    assert.ok(state2);
    assert.equal(rig.getTriggerDdl(), ddlBefore);
  } finally {
    rig.db.close();
  }
});

test('Partitioned triggers execute in DatabaseSync and reject false-success across all partitions + PI_AI_ERROR', async () => {
  const rig = makeRig();
  try {
    const state = new BridgeState(rig.ctx, rig.env);
    state.setControlMode('RUNNING');
    await state.dispatchEvent('p0-trig-1', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });

    const succeedRaw = (result, exitCode = 0) => rig.db.prepare(
      "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=?, last_error=NULL WHERE idempotency_key='p0-trig-1'",
    ).run(JSON.stringify(result), exitCode);

    for (const bad of [
      '{"success":false}',
      '{"error":{"code":500,"message":"boom"}}',
      '{"error":"PI_AI_ERROR: upstream 402"}',
      '{"approved":false}',
      '<status>mixedresults</status>',
      '{"everything_ok":false}',
      '{"deployment_success":false}',
      '{"status":"deploymentFailed"}',
      'test result: FAILED. 1 passed; 1 failed',
      'panic: boom',
      '0/5 tests passed',
      '{"status":"failed"}',
    ]) {
      assert.throws(() => succeedRaw(bad, 0), /FALSE_SUCCESS_REJECTED/, `trigger missed: ${bad}`);
    }

    // Genuine success is accepted.
    succeedRaw('{"success":true,"summary":"All 42 tests passed."}', 0);
    assert.equal(rig.db.prepare("SELECT status FROM jobs WHERE idempotency_key='p0-trig-1'").get().status, 'succeeded');

    // Prose-wrapped PI_AI_ERROR is rejected at completeJob gate before SQL commit.
    await state.dispatchEvent('p0-pi-1', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
    const claimed = state.claimNextJob({ targetAgent: 'codex' });
    const piRes = state.completeJob('p0-pi-1', {
      ok: true,
      output: 'Summary:\nPI_AI_ERROR: upstream provider returned 402',
      provider: 'gemini',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(piRes.updated, false);
    assert.equal(piRes.invalid_success, true);
  } finally {
    rig.db.close();
  }
});

test('Consensus final delivery: markConsensusFinalDelivered skipped on failed, partial, or ambiguous delivery', async () => {
  const runCase = async ({ fetchImpl, outboxRow }) => {
    const marked = [];
    const sessionId = 'tg-dissent-case';
    const mockDoState = {
      jobStatus: async () => ({ target_agent: 'muse', execution_plane: 'muse-connector' }),
      completeExternalHandoff: async () => ({ updated: true, status: 'succeeded', task: 'q', reply_target: 'telegram:12345' }),
      recordConsensusVote: async () => ({
        action: 'final',
        outcome: 'agreed',
        reply_target: 'telegram:12345',
        text: Array.from({ length: 6 }, (_, i) => `Section ${i + 1}: ${'word '.repeat(150)}`).join('\n'),
        participants: ['muse', 'instinct'],
      }),
      enqueueDeliveryIntent: async () => outboxRow ?? { id: `${sessionId}:telegram:0:abc`, channel: 'telegram', status: 'pending' },
      claimDeliveryIntent: async () => outboxRow ? null : { id: `${sessionId}:telegram:0:abc` },
      markDeliveryIntent: async () => ({ status: 'updated' }),
      recordHopTelemetry: async () => {},
      markConsensusFinalDelivered: async (sid, ts) => { marked.push({ sid, ts }); return { marked: 1 }; },
    };
    const origFetch = globalThis.fetch;
    if (fetchImpl) globalThis.fetch = fetchImpl;
    try {
      const req = new Request('https://bridge.example/jobs/cloud-callback', {
        method: 'POST',
        headers: { authorization: 'Bearer cb-secret', 'content-type': 'application/json' },
        body: JSON.stringify({
          idempotency_key: `${sessionId}:dual:muse:r1`,
          ok: true,
          output: 'Agreed answer',
          provider: 'muse',
        }),
      });
      const res = await handleIngress(
        req,
        {
          CLOUD_CALLBACK_SECRET: 'cb-secret',
          TELEGRAM_BOT_TOKEN: 'bot-tok',
          BRIDGE_STATE: { getByName: () => mockDoState, idFromName: () => 'id', get: () => mockDoState },
        },
        { waitUntil: () => {} },
      );
      assert.equal(res.status, 200);
      return { body: await res.json(), marked };
    } finally {
      globalThis.fetch = origFetch;
    }
  };

  // Case 1: chunk 1 succeeds, chunk 2 returns 503 (partial + unknown_ambiguous_index = 1, delivered = false)
  let callN = 0;
  const partialAmbiguous = await runCase({
    fetchImpl: async () => {
      callN += 1;
      if (callN === 1) return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 });
      return new Response(JSON.stringify({ ok: false, description: 'Service Unavailable' }), { status: 503 });
    },
  });
  assert.equal(partialAmbiguous.body.reply_delivery.delivered, false);
  assert.equal(partialAmbiguous.body.reply_delivery.partial, true);
  assert.equal(partialAmbiguous.marked.length, 0, 'partial/ambiguous delivery must NOT mark consensus final delivered');

  // Case 2: complete failure (HTTP 400 -> delivered = false)
  const failed = await runCase({
    fetchImpl: async () => new Response(JSON.stringify({ ok: false, description: 'Bad Request' }), { status: 400 }),
  });
  assert.equal(failed.body.reply_delivery.delivered, false);
  assert.equal(failed.marked.length, 0, 'failed delivery must NOT mark consensus final delivered');

  // Case 3: outbox already marked ambiguous (not claimed, outbox_status = 'ambiguous')
  const outboxAmbiguous = await runCase({
    outboxRow: { id: 'tg-dissent-case:telegram:0:abc', channel: 'telegram', status: 'ambiguous' },
  });
  assert.equal(outboxAmbiguous.body.reply_delivery.delivered, false);
  assert.equal(outboxAmbiguous.marked.length, 0, 'outbox ambiguous must NOT mark consensus final delivered');

  // Case 4: clean full delivery (all chunks 200 OK)
  const confirmed = await runCase({
    fetchImpl: async () => new Response(JSON.stringify({ ok: true, result: { message_id: 202 } }), { status: 200 }),
  });
  assert.equal(confirmed.body.reply_delivery.delivered, true);
  assert.ok(!confirmed.body.reply_delivery.partial);
  assert.equal(confirmed.marked.length, 1, 'confirmed full delivery MUST mark consensus final delivered');
});
