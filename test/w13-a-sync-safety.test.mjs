import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  parseRetryAfterMs,
  replayLiveSyncOutbox,
  resolveLiveSyncOutboxPath,
  verifyChatSyncAck,
} from '../scripts/agent-live-sync.mjs';
import {
  paginateCatchupByUtf8Bytes,
  utf8JsonByteLength,
} from '../src/sync-catchup.mjs';
import {
  formatPostLiveChatResult,
  queryLiveChatCatchup,
  readLiveChatPrunedFloor,
} from '../src/worker-wave13-sync.mjs';

function makeTempDir(t, prefix = 'w13-a-') {
  const base = process.platform === 'win32'
    ? (process.env.TMP || 'E:\\AI-Workspace\\tmp-w13')
    : os.tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function makeEnv(workspace = 'wsA', url = 'https://fixture-a.invalid') {
  return {
    BRIDGE_URL: url,
    BRIDGE_MASTER_TOKEN: 'tok',
    BRIDGE_AUTO_DPAPI: '0',
    BRIDGE_WORKSPACE_ID: workspace,
  };
}

function pinnedRow(payload, env) {
  const serviceUrl = env.BRIDGE_URL;
  const workspace = env.BRIDGE_WORKSPACE_ID;
  return {
    ...payload,
    _outbox_dest: {
      serviceOrigin: new URL(serviceUrl).origin,
      serviceUrl,
      workspace,
      streamId: `${serviceUrl}\0${workspace || 'project'}`,
      messageId: payload.id,
    },
  };
}

function okFetchFor(sent) {
  return async (u, o) => {
    const body = JSON.parse(o.body);
    sent.push({ host: new URL(u).hostname, msg: body.message, id: body.id });
    return Response.json({ ok: true, id: body.id, seq: sent.length });
  };
}

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
        return { toArray: () => stmt.all(...params) };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: info.changes };
    },
  };
}

test('FIX-01: unpinned legacy outbox rows stay in legacy migration file until explicit destination proof', async t => {
  const repo = makeTempDir(t, 'w13-a-fix01-');
  const env = makeEnv('wsLegacy');
  const outboxPath = resolveLiveSyncOutboxPath(repo, env);
  mkdirSync(path.dirname(outboxPath), { recursive: true });
  const legacyLine = JSON.stringify({ id: 'legacy-1', message: 'SECRET_LEGACY_BODY' });
  const pinnedLine = JSON.stringify(pinnedRow({ id: 'pinned-1', message: 'PINNED_OK' }, env));
  writeFileSync(outboxPath, `${legacyLine}\n${pinnedLine}\n`, 'utf8');

  const sent = [];
  const first = await replayLiveSyncOutbox(repo, { env, fetchImpl: okFetchFor(sent) });
  assert.equal(first.replayed, 1);
  assert.equal(first.remaining, 0);
  assert.equal(first.legacy_pending_count, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, 'pinned-1');
  assert.equal(first.partial, true);
  assert.equal(first.outbound_complete, false);
  assert.equal(JSON.stringify(first).includes('SECRET_LEGACY_BODY'), false);

  const migrationPath = `${outboxPath}.legacy-migration.jsonl`;
  assert.equal(readFileSync(migrationPath, 'utf8').trim(), legacyLine);

  // Explicit destination proof drains the legacy row once with its exact ID.
  const boundSent = [];
  const bound = await replayLiveSyncOutbox(repo, {
    env,
    fetchImpl: okFetchFor(boundSent),
    bindLegacyDest: { serviceOrigin: new URL(env.BRIDGE_URL).origin, workspace: env.BRIDGE_WORKSPACE_ID },
  });
  assert.equal(bound.replayed, 1);
  assert.equal(bound.remaining, 0);
  assert.equal(bound.legacy_pending_count, undefined);
  assert.deepEqual(boundSent.map(x => x.id), ['legacy-1']);
  assert.equal(existsSync(migrationPath), false);
});

test('FIX-02: unified ACK contract accepts strict and legacy shapes, rejects partial/ambiguous ACKs', async () => {
  assert.deepEqual(
    formatPostLiveChatResult({ id: 'm1', seq: 4, ok: true }),
    { ok: true, id: 'm1', seq: 4 },
  );
  assert.deepEqual(
    formatPostLiveChatResult({ id: 'm1', seq: 4 }, { deduped: true }),
    { ok: true, id: 'm1', seq: 4, deduped: true },
  );
  assert.equal(formatPostLiveChatResult(null), null);
  const conflict = { ok: false, conflict: true, error: 'conflict' };
  assert.equal(formatPostLiveChatResult(conflict), conflict);

  const strictOk = await verifyChatSyncAck(Response.json({ ok: true, id: 'm1', seq: 4 }), 'm1');
  assert.deepEqual(strictOk, { ok: true, id: 'm1', seq: 4 });
  const legacyOk = await verifyChatSyncAck(
    Response.json({ id: 'm2', seq: 7, created_at: 1710000000, harness: 'codex' }),
    'm2',
  );
  assert.deepEqual(legacyOk, { ok: true, id: 'm2', seq: 7 });

  const rejects = [
    [{ ok: true }, 'm1'],
    [{ ok: true, id: 'm1' }, 'm1'],
    [{ ok: true, seq: 4 }, 'm1'],
    [{ ok: true, id: 'm1', seq: 1.5 }, 'm1'],
    [{ ok: true, id: 'm1', seq: 0 }, 'm1'],
    [{ ok: true, id: 'other', seq: 4 }, 'm1'],
    [{ ok: false, id: 'm1', seq: 4 }, 'm1'],
    [{ id: 'm1', seq: 4, created_at: 1710000000 }, 'm1'],
  ];
  for (const [body, expectedId] of rejects) {
    const res = await verifyChatSyncAck(Response.json(body), expectedId);
    assert.equal(res.ok, false, JSON.stringify(body));
  }
});

test('FIX-03: quarantine write failure halts only that lane FIFO and keeps later rows behind it', async t => {
  const repo = makeTempDir(t, 'w13-a-fix03-');
  const env = makeEnv('wsFifo');
  const outboxPath = resolveLiveSyncOutboxPath(repo, env);
  mkdirSync(path.dirname(outboxPath), { recursive: true });
  const laneA1 = JSON.stringify(pinnedRow({ id: 'laneA-1', message: 'FIRST' }, env));
  const laneA2 = JSON.stringify(pinnedRow({ id: 'laneA-2', message: 'SECOND' }, env));
  const laneB = JSON.stringify({ id: 'laneB-1', message: 'OTHER_LANE' });
  writeFileSync(outboxPath, `${laneA1}\n${laneA2}\n${laneB}\n`, 'utf8');
  // Block quarantine writes by making the quarantine path a directory.
  mkdirSync(`${outboxPath}.quarantine.jsonl`, { recursive: true });

  const sent = [];
  const res = await replayLiveSyncOutbox(repo, {
    env,
    bindLegacyDest: { serviceOrigin: new URL(env.BRIDGE_URL).origin, workspace: env.BRIDGE_WORKSPACE_ID },
    fetchImpl: async (u, o) => {
      const body = JSON.parse(o.body);
      sent.push(body.id);
      if (body.id === 'laneA-1') return new Response('', { status: 400 });
      return Response.json({ ok: true, id: body.id, seq: sent.length });
    },
  });
  assert.deepEqual(sent, ['laneA-1', 'laneB-1']);
  assert.equal(res.replayed, 1);
  assert.equal(res.quarantine_failed, true);
  assert.equal(res.remaining, 2);
  const kept = readFileSync(outboxPath, 'utf8');
  assert.match(kept, /laneA-1/);
  assert.match(kept, /laneA-2/);
  assert.equal(kept.includes('laneB-1'), false);
});

test('FIX-04: pruned floor, FLOOR-empty, and topic filtering avoid false gap alarms', () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: `m${i + 1}`,
    seq: (i + 1) * 2,
    message: 'dup-skip',
  }));
  const noFalseGap = paginateCatchupByUtf8Bytes(rows, {
    safeSince: 0,
    safeLimit: 100,
    prunedFloorSeq: 0,
    hasMoreFromDb: false,
  });
  assert.equal(noFalseGap.messages.length, 40);
  assert.equal(noFalseGap.gap_detected, undefined);
  assert.equal(noFalseGap.history_truncated, undefined);

  const floorEmpty = paginateCatchupByUtf8Bytes([], {
    safeSince: 3,
    safeLimit: 50,
    prunedFloorSeq: 10,
    hasMoreFromDb: false,
  });
  assert.equal(floorEmpty.history_truncated, true);
  assert.equal(floorEmpty.gap_detected, true);
  assert.equal(floorEmpty.pruned_floor_seq, 10);

  const topicFiltered = paginateCatchupByUtf8Bytes(
    [{ id: 't1', seq: 9, topic: 'alpha', message: 'A' }],
    { safeSince: 1, safeLimit: 50, topic: 'alpha', prunedFloorSeq: null, hasMoreFromDb: false },
  );
  assert.equal(topicFiltered.messages.length, 1);
  assert.equal(topicFiltered.gap_detected, undefined);
  assert.equal(topicFiltered.history_truncated, undefined);
});

test('FIX-05: persistent Retry-After backoff blocks lane across 12 calls and restart, then sends once at +60s', async t => {
  const repo = makeTempDir(t, 'w13-a-fix05-');
  const env = makeEnv('wsBackoff');
  const outboxPath = resolveLiveSyncOutboxPath(repo, env);
  mkdirSync(path.dirname(outboxPath), { recursive: true });
  const laneA = JSON.stringify(pinnedRow({ id: 'laneA-429', message: 'RETRY_LATER' }, env));
  const laneB = JSON.stringify({ id: 'laneB-ok', message: 'IMMEDIATE' });
  writeFileSync(outboxPath, `${laneA}\n${laneB}\n`, 'utf8');
  const bindLegacyDest = { serviceOrigin: new URL(env.BRIDGE_URL).origin, workspace: env.BRIDGE_WORKSPACE_ID };
  const t0 = 2_000_000_000_000;

  assert.equal(parseRetryAfterMs('60', t0), 60_000);
  assert.equal(parseRetryAfterMs(new Date(t0 + 30_000).toUTCString(), t0), 30_000);
  assert.equal(parseRetryAfterMs('0', t0), 1_000);
  assert.equal(parseRetryAfterMs('99999', t0), 3_600_000);

  const sent = [];
  const first = await replayLiveSyncOutbox(repo, {
    env,
    nowMs: t0,
    bindLegacyDest,
    fetchImpl: async (_u, o) => {
      const body = JSON.parse(o.body);
      sent.push(body.id);
      if (body.id === 'laneA-429') {
        return new Response('', { status: 429, headers: { 'retry-after': '60' } });
      }
      return Response.json({ ok: true, id: body.id, seq: 1 });
    },
  });
  assert.deepEqual(sent, ['laneA-429', 'laneB-ok']);
  assert.equal(first.replayed, 1);
  assert.equal(first.remaining, 1);
  assert.equal(existsSync(`${outboxPath}.backoff.json`), true);

  let observations = 0;
  let restartedModule = null;
  for (let i = 0; i < 12; i += 1) {
    if (i === 6) {
      // Simulated restart: fresh module instance with empty in-memory streak map.
      restartedModule = await import(`../scripts/agent-live-sync.mjs?restart=${Date.now()}`);
    }
    const replay = restartedModule ? restartedModule.replayLiveSyncOutbox : replayLiveSyncOutbox;
    const res = await replay(repo, {
      env,
      nowMs: t0 + 1_000 + i * 1_000,
      bindLegacyDest,
      fetchImpl: async () => {
        observations += 1;
        return Response.json({ ok: true, id: 'unexpected', seq: 1 });
      },
    });
    assert.equal(res.remaining, 1);
  }
  assert.equal(observations, 0);
  assert.equal(sent.length, 2);

  const finalSent = [];
  const finalRes = await replayLiveSyncOutbox(repo, {
    env,
    nowMs: t0 + 60_000,
    bindLegacyDest,
    fetchImpl: async (_u, o) => {
      const body = JSON.parse(o.body);
      finalSent.push(body.id);
      return Response.json({ ok: true, id: body.id, seq: 5 });
    },
  });
  assert.deepEqual(finalSent, ['laneA-429']);
  assert.equal(finalRes.replayed, 1);
  assert.equal(finalRes.remaining, 0);
  assert.equal(existsSync(`${outboxPath}.backoff.json`), false);
});

test('FIX-12: exact UTF-8 byteCap boundary never exceeds cap when has_more flips to false', () => {
  const row = { id: 'm1', seq: 1, message: 'x'.repeat(600) };
  const envelopeWithTrue = utf8JsonByteLength({
    messages: [row],
    next_since_seq: 1,
    has_more: true,
  });
  const byteCap = envelopeWithTrue; // has_more:false is one byte longer than true.
  assert.ok(byteCap > 512);
  assert.equal(utf8JsonByteLength({
    messages: [row],
    next_since_seq: 1,
    has_more: false,
  }), byteCap + 1);

  const res = paginateCatchupByUtf8Bytes([row], {
    safeSince: 0,
    safeLimit: 10,
    maxJsonBytes: byteCap,
    hasMoreFromDb: false,
  });
  assert.ok(utf8JsonByteLength(res) <= byteCap);
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].truncated, true);
});

test('FIX-13: queryLiveChatCatchup filters by topic and readLiveChatPrunedFloor prefers pruned_sync_floor_seq', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT)');
  db.exec('CREATE TABLE live_chat_messages (seq INTEGER PRIMARY KEY, id TEXT, harness TEXT, status TEXT, topic TEXT, message TEXT, peer_id TEXT, hlc_ms INTEGER, created_at TEXT)');
  db.exec("INSERT INTO bridge_meta(key, value) VALUES ('pruned_sync_floor_seq', '5'), ('live_chat_pruned_floor_seq', '2')");
  const insert = db.prepare('INSERT INTO live_chat_messages(seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run(1, 'a1', 'codex', 'discuss', 'alpha', 'A1', '', 1, '2026-01-01T00:00:00Z');
  insert.run(2, 'b1', 'codex', 'discuss', 'beta', 'B1', '', 2, '2026-01-01T00:00:01Z');
  insert.run(7, 'a2', 'codex', 'discuss', 'alpha', 'A2', '', 7, '2026-01-01T00:00:02Z');
  const sql = makeSqlAdapter(db);

  assert.equal(readLiveChatPrunedFloor(sql), 5);
  db.exec("DELETE FROM bridge_meta WHERE key = 'pruned_sync_floor_seq'");
  assert.equal(readLiveChatPrunedFloor(sql), 2);
  assert.equal(readLiveChatPrunedFloor({ exec() { throw new Error('no table'); } }), null);

  const page = queryLiveChatCatchup(sql, { since_seq: 0, limit: 50, topic: 'alpha' });
  assert.deepEqual(page.messages.map(m => m.id), ['a1', 'a2']);
  assert.equal(page.pruned_floor_seq, 2);
  assert.equal(page.history_truncated, true);
  assert.equal(page.gap_detected, true);

  db.exec("INSERT INTO bridge_meta(key, value) VALUES ('pruned_sync_floor_seq', '0') ON CONFLICT(key) DO UPDATE SET value='0'");
  const filteredNoGap = queryLiveChatCatchup(sql, { since_seq: 0, limit: 50, topic: 'alpha' });
  assert.deepEqual(filteredNoGap.messages.map(m => m.id), ['a1', 'a2']);
  assert.equal(filteredNoGap.gap_detected, undefined);
  assert.equal(filteredNoGap.history_truncated, undefined);
});
