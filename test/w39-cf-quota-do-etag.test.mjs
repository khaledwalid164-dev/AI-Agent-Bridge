import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
  { buildChatSyncEtag, matchesIfNoneMatch },
  { handleScheduled },
  { readLiveChatMessages },
  { CONSENSUS_DEADLINE_MS },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/cf-edge-shield.mjs'),
  import('../src/do-quota-guard.mjs'),
  import('../scripts/agent-live-sync.mjs'),
  import('../src/dual-consensus.mjs'),
]);

function createRig(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const sqlLog = [];
  const pending = [];
  let alarmAt = null;
  let txDepth = 0;
  const sql = {
    exec(query, ...params) {
      const q = String(query).trim();
      sqlLog.push(q);
      const hasReturning = /\bRETURNING\b/i.test(q);
      if (q.includes(';') && q.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
        db.exec(q);
        return { toArray: () => [], rowsRead: 0, rowsWritten: 0, changes: 0 };
      }
      if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(q) || hasReturning) {
        const rows = db.prepare(q).all(...params);
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: hasReturning ? rows.length : 0, changes: 0 };
      }
      const info = db.prepare(q).run(...params);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(info.changes ?? 0), changes: Number(info.changes ?? 0) };
    },
  };
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async get() { return undefined; },
      async put() {},
      async delete() {},
      async list() { return new Map(); },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
      async deleteAlarm() { alarmAt = null; },
    },
    waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); },
    setWebSocketAutoResponse() {},
    getWebSockets() { return []; },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'test-secret-0000',
    BRIDGE_FEATURE_FLAGS_JSON: JSON.stringify({ ENABLE_LLM7_KEYLESS: '1', DSH_ENABLED: '1' }),
    ...extraEnv,
  };
  const state = new BridgeState(ctx, env);
  return {
    db,
    state,
    env,
    sqlLog,
    getAlarmAt: () => alarmAt,
    setAlarmAt: v => { alarmAt = v; },
    resetLog() { sqlLog.length = 0; },
    async close() {
      await Promise.allSettled(pending.splice(0));
      db.close();
    },
  };
}

function makeSandbox(t, prefix = 'w39-sync-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    AI_BRIDGE_WORKSPACE: dir,
    BRIDGE_WORKSPACE_ID: 'ws-w39',
    BRIDGE_URL: 'https://w39.fixture.invalid',
    BRIDGE_MASTER_TOKEN: 'master-w39-fixture',
    BRIDGE_AUTO_DPAPI: '0',
  };
  const cursorPath = (harness = 'codex') => path.join(dir, '.agents', `.sync-cursor-${harness}.json`);
  const readCursor = (harness = 'codex') => {
    const p = cursorPath(harness);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  };
  return { dir, env, cursorPath, readCursor };
}

test('W39-1: EXPLAIN QUERY PLAN proves partial indexes are used for blocked offline notices and consensus undelivered finals (no SCAN)', async () => {
  const rig = createRig();
  try {
    const indexes = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
    assert.ok(indexes.includes('idx_jobs_blocked_offline_notice'));
    assert.ok(indexes.includes('idx_consensus_undelivered_final'));
    assert.ok(indexes.includes('idx_jobs_status_offline_notice'));

    // Populate skewed production-like tables: 500 done/delivered consensus rows and 500 notified blocked jobs.
    const insC = rig.db.prepare(
      'INSERT INTO consensus_sessions (session_id, question, status, final_text, final_delivered_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
    );
    for (let i = 0; i < 500; i += 1) insC.run(`d-${i}`, 'q', 'done', 'ok', 1000 + i, 1000, 1000 + i);
    insC.run('u-1', 'q', 'done', 'final', null, 1000, 5000);
    insC.run('r-1', 'q', 'round1', null, null, 1000, 6000);

    const insJ = rig.db.prepare(
      'INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, next_run_at, offline_deadline_at, offline_notice_sent_at, offline_notice_attempts, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    for (let i = 0; i < 500; i += 1) insJ.run(`b-${i}`, '{}', '{}', 'blocked', 1000 + i, 2000, 3000, 1, 1000 + i);
    insJ.run('bn-1', '{}', '{}', 'blocked', 5000, 2000, null, 0, 5000);
    insJ.run('bn-2', '{}', '{}', 'blocked', 8000, 2000, null, 0, 8000);

    const checkPlans = label => {
      const noticePlan = rig.db.prepare(
        "EXPLAIN QUERY PLAN SELECT MIN(next_run_at) AS next_notice FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3",
      ).all();
      const noticeFuturePlan = rig.db.prepare(
        "EXPLAIN QUERY PLAN SELECT MIN(next_run_at) AS v FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at>1000",
      ).all();
      const consensusOpenPlan = rig.db.prepare(
        "EXPLAIN QUERY PLAN SELECT MIN(updated_at) AS min_open FROM consensus_sessions WHERE status IN ('round1','round2')",
      ).all();
      const consensusUndelivPlan = rig.db.prepare(
        "EXPLAIN QUERY PLAN SELECT MIN(updated_at) AS min_undelivered FROM consensus_sessions INDEXED BY idx_consensus_undelivered_final WHERE status='done' AND final_delivered_at IS NULL AND final_text IS NOT NULL",
      ).all();

      assert.match(noticePlan[0].detail, /USING INDEX idx_jobs_blocked_offline_notice/i, `${label} notice`);
      assert.doesNotMatch(noticePlan[0].detail, /\bSCAN\b/i, `${label} notice must not SCAN`);
      assert.match(noticeFuturePlan[0].detail, /USING INDEX idx_jobs_blocked_offline_notice \(next_run_at>\?\)/i, `${label} notice future`);
      assert.match(consensusOpenPlan[0].detail, /USING COVERING INDEX consensus_sessions_status_updated \(status=\?\)/i, `${label} consensus open`);
      assert.match(consensusUndelivPlan[0].detail, /USING INDEX idx_consensus_undelivered_final/i, `${label} consensus undelivered`);
      assert.doesNotMatch(consensusUndelivPlan[0].detail, /\bSCAN\b/i, `${label} consensus undelivered must not SCAN`);
    };

    checkPlans('pre-analyze');
    rig.db.exec('ANALYZE');
    checkPlans('post-analyze');

    // Verify exact MIN values match ground truth.
    assert.equal(rig.db.prepare(
      "SELECT MIN(next_run_at) AS v FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3",
    ).get().v, 5000);
    assert.equal(rig.db.prepare(
      "SELECT MIN(next_run_at) AS v FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at>5000",
    ).get().v, 8000);
    assert.equal(rig.db.prepare(
      "SELECT MIN(updated_at) AS v FROM consensus_sessions WHERE status IN ('round1','round2')",
    ).get().v, 6000);
    assert.equal(rig.db.prepare(
      "SELECT MIN(updated_at) AS v FROM consensus_sessions INDEXED BY idx_consensus_undelivered_final WHERE status='done' AND final_delivered_at IS NULL AND final_text IS NOT NULL",
    ).get().v, 5000);

    // Upgrade existing v20-b-3 DB missing w39_indexes_v1 creates indexes once without changing schema_version.
    rig.db.exec('DROP INDEX idx_jobs_blocked_offline_notice; DROP INDEX idx_consensus_undelivered_final; DELETE FROM bridge_meta WHERE key=\'w39_indexes_v1\';');
    new BridgeState(rig.state.ctx, rig.env);
    const upgraded = rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name);
    assert.ok(upgraded.includes('idx_jobs_blocked_offline_notice'));
    assert.ok(upgraded.includes('idx_consensus_undelivered_final'));
    assert.equal(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='schema_version'").get().value, 'v20-b-3');
  } finally {
    await rig.close();
  }
});

test('W39-2: reconcileAlarm skips all 6 jobs MIN() queries when counts are 0 and wakes at exact deadlines when rows exist', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const now = 1_800_000_000_000;
    rig.resetLog();
    await rig.state.reconcileAlarm(now);
    const jobMinQueries = rig.sqlLog.filter(q => /SELECT\s+MIN\([\s\S]+?\)\s+AS\s+\w+\s+FROM\s+jobs\b/i.test(q));
    assert.equal(jobMinQueries.length, 0, `expected 0 jobs MIN() queries when counts=0, got: ${jobMinQueries.join(' | ')}`);
    assert.equal(rig.sqlLog.some(q => /FROM\s+job_status_counts/i.test(q)), true);

    // Seed stale in-memory cache with all 0 counts, then insert a running job directly in SQLite (trigger updates job_status_counts).
    rig.state._jobsStatusCounts = { data: {}, seededAt: now, at: now, dirty: false };
    const leaseDue = now + 25_000;
    rig.db.prepare(
      "INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, lease_until, updated_at) VALUES ('j-run','{}','{}','running',?,?)",
    ).run(leaseDue, now);
    rig.setAlarmAt(null);
    rig.resetLog();
    // force: true MUST bypass stale in-memory cache and read job_status_counts from SQLite!
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.equal(rig.getAlarmAt(), leaseDue + 1000);
    const runningMinQueries = rig.sqlLog.filter(q => /SELECT\s+MIN\([\s\S]+?\)\s+AS\s+\w+\s+FROM\s+jobs\b/i.test(q));
    assert.equal(runningMinQueries.length, 1, `expected only lease MIN() when only running>0, got: ${runningMinQueries.join(' | ')}`);

    // Blocked offline notice wakes at exact future deadline.
    rig.db.exec("DELETE FROM jobs WHERE idempotency_key='j-run'");
    const noticeDue = now + 18_000;
    rig.db.prepare(
      "INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, next_run_at, offline_deadline_at, offline_notice_sent_at, offline_notice_attempts, updated_at) VALUES ('j-blk','{}','{}','blocked',?,?,NULL,0,?)",
    ).run(noticeDue, now - 1000, now);
    rig.setAlarmAt(null);
    rig.resetLog();
    await rig.state.reconcileAlarm(now, null, { force: true });
    assert.equal(rig.getAlarmAt(), noticeDue);
    assert.ok(rig.sqlLog.some(q => /INDEXED BY idx_jobs_blocked_offline_notice/i.test(q)));

    // Consensus open vs undelivered final takes min(min_open + CONSENSUS_DEADLINE_MS, min_undelivered + 60_000).
    rig.db.exec("DELETE FROM jobs WHERE idempotency_key='j-blk'");
    const openAt = now + 10_000;
    const undelivAt = now + 20_000;
    rig.db.prepare(
      "INSERT INTO consensus_sessions (session_id, question, status, final_text, final_delivered_at, created_at, updated_at) VALUES ('c-open','q','round2',NULL,NULL,?,?)",
    ).run(now, openAt);
    rig.db.prepare(
      "INSERT INTO consensus_sessions (session_id, question, status, final_text, final_delivered_at, created_at, updated_at) VALUES ('c-fin','q','done','answer',NULL,?,?)",
    ).run(now, undelivAt);
    rig.setAlarmAt(null);
    await rig.state.reconcileAlarm(now, null, { force: true });
    const expectedConsensusWake = Math.min(openAt + CONSENSUS_DEADLINE_MS, undelivAt + 60_000);
    assert.equal(rig.getAlarmAt(), expectedConsensusWake);

    // Ensure worker.mjs stays well below 2,000 lines after extraction.
    const workerLines = readFileSync(new URL('../src/worker.mjs', import.meta.url), 'utf8').split(/\r?\n/).length;
    assert.ok(workerLines < 2000, `expected src/worker.mjs < 2000 lines, got ${workerLines}`);
  } finally {
    await rig.close();
  }
});

test('W39-3: buildChatSyncEtag includes mode and prunedFloorSeq; since_seq > head never poisons _liveChatHeadSeq', async () => {
  const eRaw = buildChatSyncEtag({ streamEpoch: 'ep1', latestSeq: 5, topic: '', sinceSeq: 0, limit: 50, mode: '', prunedFloorSeq: 0 });
  const eCatchup = buildChatSyncEtag({ streamEpoch: 'ep1', latestSeq: 5, topic: '', sinceSeq: 0, limit: 50, mode: 'CATCHUP!@#', prunedFloorSeq: 0 });
  const ePruned = buildChatSyncEtag({ streamEpoch: 'ep1', latestSeq: 5, topic: '', sinceSeq: 0, limit: 50, mode: 'catchup', prunedFloorSeq: 3 });
  assert.notEqual(eRaw, eCatchup);
  assert.notEqual(eCatchup, ePruned);
  assert.match(eCatchup, /:catchup:0"$/);
  assert.match(ePruned, /:catchup:3"$/);
  assert.equal(matchesIfNoneMatch(eCatchup, eRaw), false);

  const rig = createRig();
  try {
    const headers = { authorization: `Bearer ${rig.env.CF_WEBHOOK_SHARED_SECRET}` };
    // Cold start never returns 304 when watermarks are unknown (null).
    const cold304 = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: { ...headers, 'if-none-match': '*' },
    }));
    assert.equal(cold304.status, 200);

    // Insert 2 messages.
    const p1 = await rig.state.fetch(new Request('https://bridge-state/chat/sync', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'm1', harness: 'codex', topic: 'general', message: 'one' }),
    }));
    const p2 = await rig.state.fetch(new Request('https://bridge-state/chat/sync', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'm2', harness: 'codex', topic: 'general', message: 'two' }),
    }));
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(rig.state._liveChatHeadSeq, 2);

    // Requesting since_seq far above DB MAX(seq) must NOT poison _liveChatHeadSeq!
    const high = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=99999', { headers }));
    assert.equal(high.status, 200);
    const highEtag = high.headers.get('etag');
    assert.equal(rig.state._liveChatHeadSeq, 2);
    assert.match(highEtag, /:2:99999:50::catchup:0"$/);

    // Different mode (raw array vs catchup) gets a distinct ETag at since_seq=0.
    const rawArrRes = await rig.state.fetch(new Request('https://bridge-state/chat/sync?limit=50&since_seq=0', { headers }));
    const catchupRes = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', { headers }));
    assert.equal(rawArrRes.status, 200);
    assert.equal(catchupRes.status, 200);
    assert.notEqual(rawArrRes.headers.get('etag'), catchupRes.headers.get('etag'));

    // Subsequent insert advances _liveChatHeadSeq from 2 -> 3, invalidating catchup ETag.
    await rig.state.fetch(new Request('https://bridge-state/chat/sync', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'm3', harness: 'codex', topic: 'general', message: 'three' }),
    }));
    assert.equal(rig.state._liveChatHeadSeq, 3);
    const afterInsert = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: { ...headers, 'if-none-match': catchupRes.headers.get('etag') },
    }));
    assert.equal(afterInsert.status, 200);
    assert.match(afterInsert.headers.get('etag'), /:3:0:50::catchup:0"$/);

    // Deduped POST of an older row must not regress _liveChatHeadSeq from null.
    rig.state._liveChatHeadSeq = null;
    await rig.state.fetch(new Request('https://bridge-state/chat/sync', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'm1', harness: 'codex', topic: 'general', message: 'one' }),
    }));
    assert.equal(rig.state._liveChatHeadSeq, null);

    // Pruning updates floor, resets both watermarks, and invalidates stale ETag.
    const oldTs = Date.now() - (30 * 86_400_000);
    rig.db.prepare("UPDATE live_chat_messages SET created_at=? WHERE id='m1'").run(oldTs);
    rig.state.pruneExpired(Date.now());
    assert.equal(rig.state._liveChatHeadSeq, null);
    assert.equal(rig.state._liveChatPrunedFloorSeq, null);
    const postPrune = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: { ...headers, 'if-none-match': afterInsert.headers.get('etag') },
    }));
    assert.equal(postPrune.status, 200);
    assert.match(postPrune.headers.get('etag'), /:3:0:50::catchup:1"$/);
  } finally {
    await rig.close();
  }
});

test('W39-3b: agent-live-sync returns edge_synced=true on 304, persists scoped etag_map (<=16 LRU), sends If-None-Match on page 0, and clears on epoch reset', async t => {
  const { dir, env, readCursor } = makeSandbox(t);
  const seenHeaders = [];
  const scopeKey = `https://w39.fixture.invalid\0ws-w39`;

  // 1) Initial 200 response with ETag and 1 message advances cursor to seq=1.
  const first = await readLiveChatMessages(dir, 10, {
    env,
    harness: 'codex',
    fetchImpl: async (_url, opts) => {
      seenHeaders.push(opts.headers);
      return new Response(JSON.stringify({
        messages: [{ seq: 1, id: 'm1', harness: 'dsh', message: 'hello' }],
        next_since_seq: 1,
        has_more: false,
        stream_epoch: 'ep-1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: 'W/"cs:ep-1:1:0:10::catchup:0"' },
      });
    },
  });
  assert.equal(first.edge_synced, true);
  assert.equal(seenHeaders[0]['If-None-Match'], undefined);
  assert.equal(readCursor('codex').scopes[scopeKey].etag_map['catchup|0|10|ep-1'], 'W/"cs:ep-1:1:0:10::catchup:0"');

  // 2) Different since_seq=1 must NOT receive since_seq=0's ETag!
  const second = await readLiveChatMessages(dir, 10, {
    env,
    harness: 'codex',
    fetchImpl: async (_url, opts) => {
      seenHeaders.push(opts.headers);
      return new Response(JSON.stringify({
        messages: [],
        next_since_seq: 1,
        has_more: false,
        stream_epoch: 'ep-1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: 'W/"cs:ep-1:1:1:10::catchup:0"' },
      });
    },
  });
  assert.equal(second.edge_synced, true);
  assert.equal(seenHeaders[1]['If-None-Match'], undefined);
  assert.equal(readCursor('codex').scopes[scopeKey].etag_map['catchup|1|10|ep-1'], 'W/"cs:ep-1:1:1:10::catchup:0"');

  // 3) Matching (mode, since_seq=1, limit=10, epoch=ep-1) sends If-None-Match and treats 304 as edge_synced=true!
  const third = await readLiveChatMessages(dir, 10, {
    env,
    harness: 'codex',
    fetchImpl: async (_url, opts) => {
      seenHeaders.push(opts.headers);
      return new Response(null, { status: 304, headers: { ETag: 'W/"cs:ep-1:1:1:10::catchup:0"' } });
    },
  });
  assert.equal(seenHeaders[2]['If-None-Match'], 'W/"cs:ep-1:1:1:10::catchup:0"');
  assert.equal(third.edge_synced, true);
  assert.equal(third.inbound_synced, true);

  // 4) Different limit=20 must NOT send limit=10's ETag.
  await readLiveChatMessages(dir, 20, {
    env,
    harness: 'codex',
    fetchImpl: async (_url, opts) => {
      seenHeaders.push(opts.headers);
      return new Response(JSON.stringify({
        messages: [],
        next_since_seq: 1,
        has_more: false,
        stream_epoch: 'ep-1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: 'W/"cs:ep-1:1:1:20::catchup:0"' },
      });
    },
  });
  assert.equal(seenHeaders[3]['If-None-Match'], undefined);

  // 5) Cap etag_map at <= 16 entries across distinct limits.
  for (let lim = 1; lim <= 18; lim += 1) {
    await readLiveChatMessages(dir, lim, {
      env,
      harness: 'codex',
      fetchImpl: async () => new Response(JSON.stringify({
        messages: [],
        next_since_seq: 1,
        has_more: false,
        stream_epoch: 'ep-1',
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', ETag: `W/"cs:ep-1:1:1:${lim}::catchup:0"` },
      }),
    });
  }
  const cappedKeys = Object.keys(readCursor('codex').scopes[scopeKey].etag_map);
  assert.equal(cappedKeys.length, 16);
  assert.equal(cappedKeys.includes('catchup|0|10|ep-1'), false);
  assert.equal(cappedKeys.includes('catchup|1|18|ep-1'), true);

  // 6) Epoch reset clears etag_map cleanly!
  let resetStep = 0;
  const resetRes = await readLiveChatMessages(dir, 10, {
    env,
    harness: 'codex',
    fetchImpl: async () => {
      resetStep += 1;
      if (resetStep === 1) {
        return new Response(JSON.stringify({
          messages: [{ seq: 1, id: 'r1', harness: 'dsh', message: 'reset' }],
          next_since_seq: 1,
          has_more: false,
          stream_epoch: 'ep-2',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        messages: [],
        next_since_seq: 0,
        has_more: false,
        stream_epoch: 'ep-2',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(resetRes.edge_synced, true);
  assert.equal(readCursor('codex').scopes[scopeKey].stream_epoch, 'ep-2');
  assert.equal(readCursor('codex').scopes[scopeKey].etag_map, undefined);
});

test('W39-4: handleScheduled is idle_noop when off, uses project DO by default, and respects custom workspace DO name', async () => {
  const names = [];
  const ns = {
    getByName(name) {
      names.push(name);
      return { alarm: async () => {} };
    },
  };

  const off = await handleScheduled({}, { BRIDGE_STATE: ns });
  assert.equal(off.mode, 'idle_noop');
  assert.deepEqual(names, []);

  const def = await handleScheduled({}, { BRIDGE_SCHEDULED_ALARM_PING: '1', BRIDGE_STATE: ns });
  assert.equal(def.mode, 'alarm_pinged');
  assert.deepEqual(names, ['project']);

  const customWs = await handleScheduled({}, { BRIDGE_SCHEDULED_ALARM_PING: '1', BRIDGE_WORKSPACE_ID: 'team-alpha', BRIDGE_STATE: ns });
  assert.equal(customWs.mode, 'alarm_pinged');
  assert.deepEqual(names, ['project', 'team-alpha']);

  const customDo = await handleScheduled({}, { BRIDGE_SCHEDULED_ALARM_PING: '1', BRIDGE_DO_NAME: 'custom-do-1', BRIDGE_STATE: ns });
  assert.equal(customDo.mode, 'alarm_pinged');
  assert.deepEqual(names, ['project', 'team-alpha', 'custom-do-1']);
});
