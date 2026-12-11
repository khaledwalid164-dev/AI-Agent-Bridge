import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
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
  { BridgeState },
  { processClaimedJob },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../local/daemon.mjs'),
]);

function createBridgeRig(extraEnv = {}) {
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
        db.exec('SAVEPOINT bridge_test');
        try {
          const result = fn();
          db.exec('RELEASE bridge_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO bridge_test');
          db.exec('RELEASE bridge_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, {
    TELEGRAM_BOT_TOKEN: 'fixture-bot-token',
    CF_WEBHOOK_SHARED_SECRET: 'test-secret',
    ...extraEnv,
  });
  state.setControlMode('RUNNING');
  return { db, state, ctx, pending, get alarmAt() { return alarmAt; } };
}

function callUpsertScheduledTimer(state, kind, timerKey, dueMs) {
  assert.equal(typeof state.upsertScheduledTimer, 'function', 'BridgeState.upsertScheduledTimer must exist');
  const sig = state.upsertScheduledTimer.toString();
  if (/^\s*(?:async\s+)?upsertScheduledTimer\s*\(\s*\{/.test(sig)) {
    return state.upsertScheduledTimer({ kind, timer_key: timerKey, due_ms: dueMs });
  }
  return state.upsertScheduledTimer(kind, timerKey, dueMs);
}

test('1. Catch-up 500+ sparse sequences returns all rows in ascending order without skips or duplicates', async () => {
  const { db, state, pending } = createBridgeRig();
  try {
    const totalRows = 560;
    const expectedSeqs = [];
    const insertStmt = db.prepare(
      'INSERT INTO live_chat_messages(seq, id, harness, status, topic, message, peer_id, hlc_ms, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const baseMs = 1_700_000_000_000;
    for (let i = 0; i < totalRows; i += 1) {
      const seq = i * 3 + 1;
      expectedSeqs.push(seq);
      insertStmt.run(seq, `catchup-msg-${i}`, 'codex', 'open', 'fencing', `msg-${seq}`, 'edge', baseMs + i, baseMs + i);
    }

    // Paginate via state.fetch GET /chat/sync?mode=catchup
    const fetchCollected = [];
    let sinceSeq = 0;
    let fetchEpoch = null;
    let pages = 0;
    while (true) {
      pages += 1;
      assert.ok(pages <= 20, 'catchup pagination via fetch exceeded expected page count');
      const req = new Request(`https://do.test/chat/sync?mode=catchup&since_seq=${sinceSeq}&limit=100`, {
        method: 'GET',
        headers: { authorization: 'Bearer test-secret' },
      });
      const res = await state.fetch(req);
      assert.equal(res.status, 200);
      const page = await res.json();
      assert.equal(typeof page.has_more, 'boolean', 'catchup response must include boolean has_more');
      assert.equal(typeof page.stream_epoch, 'string', 'catchup response must include stream_epoch');
      assert.ok(page.stream_epoch.length > 0, 'stream_epoch must be non-empty');
      if (fetchEpoch === null) fetchEpoch = page.stream_epoch;
      else assert.equal(page.stream_epoch, fetchEpoch, 'stream_epoch must remain consistent across pages');

      const rows = page.messages ?? page.rows;
      assert.ok(Array.isArray(rows), 'catchup response must include messages/rows array');
      if (rows.length > 0) {
        assert.equal(page.next_since_seq, rows[rows.length - 1].seq, 'next_since_seq must match last row seq');
      }
      for (const row of rows) {
        if (fetchCollected.length > 0) {
          assert.ok(row.seq > fetchCollected[fetchCollected.length - 1].seq, 'rows must be in strict ascending seq order');
        }
        fetchCollected.push(row);
      }
      if (page.has_more === false) break;
      assert.ok(page.next_since_seq > sinceSeq, 'next_since_seq must advance when has_more is true');
      sinceSeq = page.next_since_seq;
    }

    assert.equal(fetchCollected.length, totalRows);
    assert.deepEqual(fetchCollected.map(r => r.seq), expectedSeqs);

    // Paginate directly via state.getLiveChat({ since_seq, limit: 100, mode: 'catchup' })
    const methodCollected = [];
    let methodSinceSeq = 0;
    let methodEpoch = null;
    let methodPages = 0;
    while (true) {
      methodPages += 1;
      assert.ok(methodPages <= 20, 'catchup pagination via getLiveChat exceeded expected page count');
      const page = state.getLiveChat({ since_seq: methodSinceSeq, limit: 100, mode: 'catchup' });
      assert.equal(typeof page.has_more, 'boolean');
      assert.equal(typeof page.stream_epoch, 'string');
      assert.ok(page.stream_epoch.length > 0);
      if (methodEpoch === null) methodEpoch = page.stream_epoch;
      else assert.equal(page.stream_epoch, methodEpoch);
      assert.equal(methodEpoch, fetchEpoch);

      const rows = page.messages ?? page.rows;
      assert.ok(Array.isArray(rows));
      if (rows.length > 0) {
        assert.equal(page.next_since_seq, rows[rows.length - 1].seq);
      }
      for (const row of rows) {
        if (methodCollected.length > 0) {
          assert.ok(row.seq > methodCollected[methodCollected.length - 1].seq);
        }
        methodCollected.push(row);
      }
      if (page.has_more === false) break;
      assert.ok(page.next_since_seq > methodSinceSeq);
      methodSinceSeq = page.next_since_seq;
    }

    assert.equal(methodCollected.length, totalRows);
    assert.deepEqual(methodCollected.map(r => r.seq), expectedSeqs);

    // Legacy GET /chat/sync without mode=catchup must still return an Array
    const legacyRes = await state.fetch(new Request('https://do.test/chat/sync?since_seq=0&limit=50', {
      method: 'GET',
      headers: { authorization: 'Bearer test-secret' },
    }));
    assert.equal(legacyRes.status, 200);
    const legacyData = await legacyRes.json();
    assert.equal(Array.isArray(legacyData), true, 'legacy GET /chat/sync must return an Array');
    assert.equal(legacyData.length, 50);
  } finally {
    await Promise.allSettled(pending);
    db.close();
  }
});

test('2a. processClaimedJob forwards lease_generation: 3 and returns stale_lease when heartbeat or complete rejects with stale_lease_generation', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'wave1-daemon-fence-'));
  try {
    // Happy path: forwards lease_generation: 3 on /jobs/heartbeat and /jobs/complete
    const calls = [];
    const okRes = await processClaimedJob({
      secret: 'test-secret',
      outputDir: tmpDir,
      heartbeatMs: 10,
      request: async (route, _secret, body) => {
        calls.push({ route, body });
        if (route === '/jobs/claim-next') {
          return {
            job: {
              idempotency_key: 'daemon-gen3-ok',
              target_agent: 'codex',
              lease_token: 41,
              lease_generation: 3,
              payload: { task: 'echo ok' },
              decision: { mode: 'ask' },
            },
          };
        }
        if (route === '/jobs/heartbeat') return { ok: true, lease_until: Date.now() + 180_000 };
        if (route === '/jobs/complete') return { updated: true, status: 'succeeded' };
        throw new Error(`Unexpected route: ${route}`);
      },
      route: async () => {
        await new Promise(resolve => setTimeout(resolve, 45));
        return { status: 'succeeded', output: 'all clear', provider: 'codex' };
      },
    });
    assert.equal(okRes.status, 'succeeded');
    const hbCalls = calls.filter(c => c.route === '/jobs/heartbeat');
    const completeCalls = calls.filter(c => c.route === '/jobs/complete');
    assert.ok(hbCalls.length >= 1, 'heartbeat should be sent while job is running');
    assert.equal(hbCalls[0].body.lease_generation, 3);
    assert.equal(completeCalls.length, 1);
    assert.equal(completeCalls[0].body.lease_generation, 3);

    // Cloud-only skip path forwards lease_generation: 3 on /jobs/complete
    const skipCalls = [];
    const skipRes = await processClaimedJob({
      secret: 'test-secret',
      outputDir: tmpDir,
      job: {
        idempotency_key: 'daemon-gen3-cloud-skip',
        target_agent: 'workers-ai',
        lease_token: 42,
        lease_generation: 3,
        payload: { task: 'cloud task' },
        decision: { mode: 'solo' },
      },
      request: async (route, _secret, body) => {
        skipCalls.push({ route, body });
        return { updated: true, status: 'dead_letter' };
      },
    });
    assert.equal(skipRes.status, 'skipped_cloud_only');
    assert.equal(skipCalls.length, 1);
    assert.equal(skipCalls[0].route, '/jobs/complete');
    assert.equal(skipCalls[0].body.lease_generation, 3);

    // Heartbeat rejection cases: JSON fenced response and HTTP 409 error
    const heartbeatRejectors = [
      async () => ({ ok: false, updated: false, fenced: true, reason: 'stale_lease_generation' }),
      async () => {
        const err = new Error('/jobs/heartbeat HTTP 409');
        err.status = 409;
        err.data = { reason: 'stale_lease_generation' };
        throw err;
      },
    ];
    for (const [idx, rejectHeartbeat] of heartbeatRejectors.entries()) {
      let completeCalled = false;
      const res = await processClaimedJob({
        secret: 'test-secret',
        outputDir: tmpDir,
        heartbeatMs: 10,
        job: {
          idempotency_key: `daemon-hb-fenced-${idx}`,
          target_agent: 'codex',
          lease_token: 50 + idx,
          lease_generation: 3,
          payload: { task: 'run' },
          decision: { mode: 'ask' },
        },
        request: async (route) => {
          if (route === '/jobs/heartbeat') return rejectHeartbeat();
          if (route === '/jobs/complete') {
            completeCalled = true;
            return { updated: true, status: 'succeeded' };
          }
          throw new Error(`Unexpected route: ${route}`);
        },
        route: async (_task, { signal }) => new Promise((resolve, reject) => {
          if (signal.aborted) return reject(new Error('aborted'));
          const fallbackTimer = setTimeout(() => resolve({ status: 'succeeded', output: 'late', provider: 'codex' }), 2000);
          signal.addEventListener('abort', () => {
            clearTimeout(fallbackTimer);
            reject(new Error('aborted by stale lease'));
          }, { once: true });
        }),
      });
      assert.deepEqual(res, { idempotency_key: `daemon-hb-fenced-${idx}`, status: 'stale_lease' });
      assert.equal(completeCalled, false, 'complete must not run after heartbeat fences the lease');
    }

    // Complete rejection cases: JSON fenced response and HTTP 409 error
    const completeRejectors = [
      async () => ({ ok: false, updated: false, fenced: true, reason: 'stale_lease_generation' }),
      async () => {
        const err = new Error('/jobs/complete HTTP 409');
        err.status = 409;
        err.data = { reason: 'stale_lease_generation' };
        throw err;
      },
    ];
    for (const [idx, rejectComplete] of completeRejectors.entries()) {
      const res = await processClaimedJob({
        secret: 'test-secret',
        outputDir: tmpDir,
        heartbeatMs: 60_000,
        job: {
          idempotency_key: `daemon-complete-fenced-${idx}`,
          target_agent: 'codex',
          lease_token: 60 + idx,
          lease_generation: 3,
          payload: { task: 'run' },
          decision: { mode: 'ask' },
        },
        request: async (route) => {
          if (route === '/jobs/complete') return rejectComplete();
          throw new Error(`Unexpected route: ${route}`);
        },
        route: async () => ({ status: 'succeeded', output: 'done', provider: 'codex' }),
      });
      assert.deepEqual(res, { idempotency_key: `daemon-complete-fenced-${idx}`, status: 'stale_lease' });
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2b. BridgeState strict fencing (legacyFenceMode: false) and legacy_fence_mode compatibility across heartbeat, markCloudDispatched, completeJob, and failJob', async () => {
  const { db, state, pending } = createBridgeRig();
  try {
    const assertFenced = (res, label) => {
      assert.equal(res?.fenced, true, `${label}: expected fenced: true`);
      assert.equal(res?.reason, 'stale_lease_generation', `${label}: expected reason: stale_lease_generation`);
      if ('updated' in res) assert.equal(res.updated, false, `${label}: expected updated: false`);
      if ('ok' in res) assert.equal(res.ok, false, `${label}: expected ok: false`);
    };

    // --- Strict mode via claimNextJob({ legacyFenceMode: false }) ---
    await state.dispatchEvent('strict-local-complete', 'test', { task: 't1' }, { mode: 'router', task: 't1', target_agent: 'codex' });
    const c1 = state.claimNextJob({ targetAgent: 'codex', legacyFenceMode: false });
    assert.ok(c1?.lease_generation >= 1);

    for (const badGen of [c1.lease_generation - 1, null, undefined]) {
      const hbBad = state.heartbeatJob('strict-local-complete', {
        lease_token: c1.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(hbBad, `strict heartbeatJob (${String(badGen)})`);

      const compBad = state.completeJob('strict-local-complete', {
        ok: true,
        output: 'should not commit',
        provider: 'codex',
        lease_token: c1.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(compBad, `strict completeJob (${String(badGen)})`);
    }
    assert.equal(state.jobStatus('strict-local-complete').status, 'running');
    assert.equal(state.jobStatus('strict-local-complete').heartbeat_at, null);

    const hbOk = state.heartbeatJob('strict-local-complete', {
      lease_token: c1.lease_token,
      lease_generation: c1.lease_generation,
    });
    assert.equal(hbOk.ok, true);
    const compOk = state.completeJob('strict-local-complete', {
      ok: true,
      output: 'strict local complete ok',
      provider: 'codex',
      lease_token: c1.lease_token,
      lease_generation: c1.lease_generation,
    });
    assert.equal(compOk.updated, true);
    assert.equal(compOk.status, 'succeeded');

    // Strict mode failJob
    await state.dispatchEvent('strict-local-fail', 'test', { task: 't2' }, { mode: 'router', task: 't2', target_agent: 'codex' });
    const c2 = state.claimNextJob({ targetAgent: 'codex', legacyFenceMode: false });
    for (const badGen of [c2.lease_generation - 1, null, undefined]) {
      const failBad = state.failJob('strict-local-fail', 'boom', null, false, {
        lease_token: c2.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(failBad, `strict failJob (${String(badGen)})`);
    }
    assert.equal(state.jobStatus('strict-local-fail').status, 'running');
    const failOk = state.failJob('strict-local-fail', 'boom', null, false, {
      lease_token: c2.lease_token,
      lease_generation: c2.lease_generation,
    });
    assert.equal(failOk.status, 'retry_wait');

    // --- Strict mode via claimJobForCloud(..., { legacyFenceMode: false }) ---
    await state.dispatchEvent('strict-cloud-1', 'test', { task: 'c1' }, { mode: 'solo', task: 'c1', target_agent: 'workers-ai' });
    const cc1 = state.claimJobForCloud('strict-cloud-1', 'cloudflare-edge', { legacyFenceMode: false });
    assert.ok(cc1?.lease_generation >= 1);

    for (const badGen of [cc1.lease_generation - 1, null, undefined]) {
      const mcdBad = state.markCloudDispatched('strict-cloud-1', {
        leaseToken: cc1.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen, leaseGeneration: badGen } : {}),
      });
      assertFenced(mcdBad, `strict markCloudDispatched (${String(badGen)})`);

      const hbBad = state.heartbeatJob('strict-cloud-1', {
        lease_token: cc1.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(hbBad, `strict cloud heartbeatJob (${String(badGen)})`);

      const compBad = state.completeJob('strict-cloud-1', {
        ok: true,
        output: 'bad',
        provider: 'github-runner',
        lease_token: cc1.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(compBad, `strict cloud completeJob (${String(badGen)})`);
    }
    assert.equal(state.jobStatus('strict-cloud-1').execution_plane, 'cloudflare-edge');

    const mcdOk = state.markCloudDispatched('strict-cloud-1', {
      leaseToken: cc1.lease_token,
      lease_generation: cc1.lease_generation,
      leaseGeneration: cc1.lease_generation,
    });
    assert.equal(mcdOk.updated, true);
    assert.equal(state.jobStatus('strict-cloud-1').execution_plane, 'github-cloud');

    const cloudCompOk = state.completeJob('strict-cloud-1', {
      ok: true,
      output: 'strict cloud complete ok',
      provider: 'github-runner',
      lease_token: cc1.lease_token,
      lease_generation: cc1.lease_generation,
    });
    assert.equal(cloudCompOk.updated, true);
    assert.equal(cloudCompOk.status, 'succeeded');

    // Strict cloud failJob
    await state.dispatchEvent('strict-cloud-fail', 'test', { task: 'c2' }, { mode: 'solo', task: 'c2', target_agent: 'workers-ai' });
    const cc2 = state.claimJobForCloud('strict-cloud-fail', 'cloudflare-edge', { legacyFenceMode: false });
    for (const badGen of [cc2.lease_generation - 1, null, undefined]) {
      const failBad = state.failJob('strict-cloud-fail', 'cloud boom', null, false, {
        lease_token: cc2.lease_token,
        ...(badGen !== undefined ? { lease_generation: badGen } : {}),
      });
      assertFenced(failBad, `strict cloud failJob (${String(badGen)})`);
    }
    const cloudFailOk = state.failJob('strict-cloud-fail', 'cloud boom', null, false, {
      lease_token: cc2.lease_token,
      lease_generation: cc2.lease_generation,
    });
    assert.equal(cloudFailOk.status, 'retry_wait');

    // --- Legacy fence mode compatibility (default claimNextJob() / claimJobForCloud()) ---
    await state.dispatchEvent('legacy-local-1', 'test', { task: 'l1' }, { mode: 'router', task: 'l1', target_agent: 'codex' });
    const leg1 = state.claimNextJob({ targetAgent: 'codex' });
    assertFenced(
      state.heartbeatJob('legacy-local-1', { lease_token: leg1.lease_token, lease_generation: leg1.lease_generation - 1 }),
      'legacy heartbeatJob stale gen',
    );
    assertFenced(
      state.completeJob('legacy-local-1', { ok: true, output: 'x', provider: 'codex', lease_token: leg1.lease_token, lease_generation: leg1.lease_generation - 1 }),
      'legacy completeJob stale gen',
    );
    assertFenced(
      state.failJob('legacy-local-1', 'err', null, false, { lease_token: leg1.lease_token, lease_generation: leg1.lease_generation - 1 }),
      'legacy failJob stale gen',
    );
    assert.equal(state.heartbeatJob('legacy-local-1', { lease_token: leg1.lease_token }).ok, true);
    const legComp = state.completeJob('legacy-local-1', { ok: true, output: 'legacy omitted gen ok', provider: 'codex', lease_token: leg1.lease_token });
    assert.equal(legComp.updated, true);
    assert.equal(legComp.status, 'succeeded');

    await state.dispatchEvent('legacy-local-fail', 'test', { task: 'l2' }, { mode: 'router', task: 'l2', target_agent: 'codex' });
    state.claimNextJob({ targetAgent: 'codex' });
    const legFail = state.failJob('legacy-local-fail', 'legacy fail ok');
    assert.equal(legFail.status, 'retry_wait');

    await state.dispatchEvent('legacy-cloud-1', 'test', { task: 'lc1' }, { mode: 'solo', task: 'lc1', target_agent: 'workers-ai' });
    const legCloud = state.claimJobForCloud('legacy-cloud-1', 'cloudflare-edge');
    assertFenced(
      state.markCloudDispatched('legacy-cloud-1', { leaseToken: legCloud.lease_token, lease_generation: legCloud.lease_generation - 1, leaseGeneration: legCloud.lease_generation - 1 }),
      'legacy markCloudDispatched stale gen',
    );
    assert.equal(state.markCloudDispatched('legacy-cloud-1', { leaseToken: legCloud.lease_token }).updated, true);
  } finally {
    await Promise.allSettled(pending);
    db.close();
  }
});

test('3. scheduled_timers moves alarm earlier on earlier-due insertion, preserves earlier alarm on later insertion, and survives alarm() exception via finally reconcileAlarm', async () => {
  // Part A: upsertScheduledTimer + reconcileAlarm ordering
  const rigA = createBridgeRig();
  try {
    await Promise.allSettled(rigA.pending);
    const now = Date.now();
    callUpsertScheduledTimer(rigA.state, 'test', 'later-120s', now + 120_000);
    await rigA.state.reconcileAlarm(now);
    const firstAlarm = await rigA.ctx.storage.getAlarm();
    assert.notEqual(firstAlarm, null);
    assert.ok(firstAlarm <= now + 120_000 && firstAlarm > now, `expected alarm <= ${now + 120_000}, got ${firstAlarm}`);

    callUpsertScheduledTimer(rigA.state, 'test', 'earlier-15s', now + 15_000);
    await rigA.state.reconcileAlarm(now);
    const earlierAlarm = await rigA.ctx.storage.getAlarm();
    assert.notEqual(earlierAlarm, null);
    assert.ok(earlierAlarm <= now + 15_000 && earlierAlarm > now, `expected alarm to move earlier <= ${now + 15_000}, got ${earlierAlarm}`);

    callUpsertScheduledTimer(rigA.state, 'test', 'even-later-300s', now + 300_000);
    await rigA.state.reconcileAlarm(now);
    const preservedAlarm = await rigA.ctx.storage.getAlarm();
    assert.equal(preservedAlarm, earlierAlarm, 'inserting a later timer must keep the earlier alarm');
  } finally {
    await Promise.allSettled(rigA.pending);
    rigA.db.close();
  }

  // Part B: alarm() survival when handler throws
  const rigB = createBridgeRig();
  try {
    await Promise.allSettled(rigB.pending);
    await rigB.ctx.storage.setAlarm(null);
    const now = Date.now();
    callUpsertScheduledTimer(rigB.state, 'test', 'survive-90s', now + 90_000);
    rigB.state.expireOfflineTelegramJobs = async () => {
      throw new Error('simulated alarm boom');
    };

    await assert.doesNotReject(async () => {
      await rigB.state.alarm();
    });

    const survivedAlarm = await rigB.ctx.storage.getAlarm();
    assert.notEqual(survivedAlarm, null, 'alarm must remain scheduled when alarm() handler throws');
    assert.ok(survivedAlarm > now && survivedAlarm <= now + 90_000, `expected alarm in (now, now + 90_000], got ${survivedAlarm}`);
  } finally {
    await Promise.allSettled(rigB.pending);
    rigB.db.close();
  }
});

test('4. SQLite false-success trigger blocks JSON object {"error":{...}} and {"error":true} variants', async () => {
  const { db, state, pending } = createBridgeRig();
  try {
    await state.dispatchEvent('err-obj-trigger-1', 'test', { task: 'check' }, { mode: 'router', task: 'check', target_agent: 'codex' });
    const variants = [
      '{"error":{"code":500,"message":"boom"}}',
      '{"error": {"msg":"fail"}}',
      '{"error":true}',
      '{"error": true}',
    ];
    const stmt = db.prepare("UPDATE jobs SET status='succeeded', provider='codex', result_json=? WHERE idempotency_key=?");
    for (const variant of variants) {
      assert.throws(
        () => stmt.run(variant, 'err-obj-trigger-1'),
        /FALSE_SUCCESS_REJECTED/,
        `raw JSON variant should trigger FALSE_SUCCESS_REJECTED: ${variant}`,
      );
      assert.throws(
        () => stmt.run(JSON.stringify(variant), 'err-obj-trigger-1'),
        /FALSE_SUCCESS_REJECTED/,
        `JSON-stringified variant should trigger FALSE_SUCCESS_REJECTED: ${variant}`,
      );
    }
  } finally {
    await Promise.allSettled(pending);
    db.close();
  }
});

test('5. getTelegramUserAnalytics aggregates interests without duplicating users, masks phone numbers, and filters cleanly by topic', async () => {
  const { db, state, pending } = createBridgeRig();
  try {
    const now = Date.now();
    const insertUser = db.prepare(`
      INSERT INTO telegram_users(
        user_id, chat_id, handle_masked, first_seen_at, last_seen_at,
        message_count, active_days_count, last_active_day, streak_days,
        activity_status, preferred_formats_json, updated_at,
        display_name, telegram_number, phone_number
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertInterest = db.prepare(`
      INSERT INTO telegram_user_interests(user_id, chat_id, topic, category, score, hit_count, last_seen_at)
      VALUES(?, ?, ?, ?, ?, ?, ?)
    `);

    const day = new Date(now).toISOString().slice(0, 10);
    insertUser.run('tg-u1', 'tg-c1', '@u***1', now - 10_000, now - 1000, 12, 4, day, 2, 'regular', '{"text":12}', now, 'User One', 'tg-u1', '+15551112222');
    insertUser.run('tg-u2', 'tg-c2', '@u***2', now - 20_000, now - 2000, 5, 2, day, 1, 'occasional', '{"text":5}', now, 'User Two', 'tg-u2', '+15553334444');
    insertUser.run('tg-u3', 'tg-c3', '@u***3', now - 30_000, now - 3000, 1, 1, day, 1, 'dormant', '{"text":1}', now, 'User Three', 'tg-u3', '+15556667777');

    insertInterest.run('tg-u1', 'tg-c1', 'rust', 'Technology', 4.5, 3, now);
    insertInterest.run('tg-u1', 'tg-c1', 'sqlite', 'Technology', 3.5, 2, now);
    insertInterest.run('tg-u2', 'tg-c2', 'rust', 'Technology', 2.5, 1, now);

    const all = state.getTelegramUserAnalytics({ limit: 50 });
    assert.equal(all.length, 3);
    assert.equal(new Set(all.map(u => u.user_id)).size, 3);

    const byId = new Map(all.map(u => [u.user_id, u]));
    for (const [id, rawPrefix] of [['tg-u1', '555111'], ['tg-u2', '555333'], ['tg-u3', '555666']]) {
      const user = byId.get(id);
      assert.ok(user, `missing user ${id}`);
      assert.equal(user.has_phone, true);
      assert.equal(typeof user.phone_number, 'string');
      assert.ok(user.phone_number.includes('*'), `phone_number must be masked for ${id}`);
      assert.equal(user.phone_number.includes(rawPrefix), false, `raw phone digits must not leak for ${id}`);
    }

    assert.equal(byId.get('tg-u1').interests.length, 2);
    assert.deepEqual(byId.get('tg-u1').interests.map(i => i.topic).sort(), ['rust', 'sqlite']);
    assert.equal(byId.get('tg-u2').interests.length, 1);
    assert.equal(byId.get('tg-u2').interests[0].topic, 'rust');
    assert.equal(byId.get('tg-u3').interests.length, 0);

    const rustFiltered = state.getTelegramUserAnalytics({ topic: 'rust' });
    assert.equal(rustFiltered.length, 2);
    assert.equal(new Set(rustFiltered.map(u => u.user_id)).size, 2);
    const rustU1 = rustFiltered.find(u => u.user_id === 'tg-u1');
    assert.ok(rustU1);
    assert.equal(rustU1.interests.length, 2, 'topic filter must preserve all interests of matching user');
    assert.deepEqual(rustU1.interests.map(i => i.topic).sort(), ['rust', 'sqlite']);
    const rustU2 = rustFiltered.find(u => u.user_id === 'tg-u2');
    assert.ok(rustU2);
    assert.equal(rustU2.interests.length, 1);

    const sqliteFiltered = state.getTelegramUserAnalytics({ topic: 'sqlite' });
    assert.equal(sqliteFiltered.length, 1);
    assert.equal(sqliteFiltered[0].user_id, 'tg-u1');
    assert.equal(sqliteFiltered[0].interests.length, 2);
  } finally {
    await Promise.allSettled(pending);
    db.close();
  }
});
