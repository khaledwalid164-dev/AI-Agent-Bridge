import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { createStandaloneMcpA2aHandler } from '../src/antigravity-adapter.mjs';
import {
  CATCHUP_MAX_JSON_BYTES,
  normalizeCatchupResponse,
  paginateCatchupByUtf8Bytes,
  parseCatchupQuery,
  utf8JsonByteLength,
} from '../src/sync-catchup.mjs';
import {
  queryLiveChatCatchup,
  readLiveChatPrunedFloor,
} from '../src/worker-wave13-sync.mjs';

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

function createChatDb({ withMeta = true, autoIncrement = false } = {}) {
  const db = new DatabaseSync(':memory:');
  if (withMeta) {
    db.exec('CREATE TABLE bridge_meta (key TEXT PRIMARY KEY, value TEXT)');
  }
  const pk = autoIncrement ? 'INTEGER PRIMARY KEY AUTOINCREMENT' : 'INTEGER PRIMARY KEY';
  db.exec(`CREATE TABLE live_chat_messages (
    seq ${pk},
    id TEXT,
    harness TEXT,
    status TEXT,
    topic TEXT,
    message TEXT,
    peer_id TEXT,
    hlc_ms INTEGER,
    created_at TEXT,
    entry_hash TEXT UNIQUE
  )`);
  return db;
}

function insertRow(db, { seq, id, topic = 'sync', message = 'ok', hash = null }) {
  if (seq === undefined) {
    const stmt = db.prepare(
      'INSERT INTO live_chat_messages (id,harness,status,topic,message,peer_id,hlc_ms,created_at,entry_hash) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(entry_hash) DO NOTHING',
    );
    stmt.run(id, 'codex', 'discuss', topic, message, '', 1, '2026-12-24T00:00:00Z', hash ?? id);
    return;
  }
  const stmt = db.prepare(
    'INSERT INTO live_chat_messages (seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at,entry_hash) VALUES (?,?,?,?,?,?,?,?,?,?)',
  );
  stmt.run(seq, id, 'codex', 'discuss', topic, message, '', seq, '2026-12-24T00:00:00Z', hash ?? id);
}

function seedPeriodicHoleRows(db, count = 2100) {
  let seq = 1;
  const expectedSeqs = [];
  for (let i = 0; i < count; i += 1) {
    if (seq % 3 === 0) seq += 1; // Simulate AUTOINCREMENT hole from duplicate conflict
    insertRow(db, { seq, id: `m-${i}`, message: `row-${i}` });
    expectedSeqs.push(seq);
    seq += 1;
  }
  return expectedSeqs;
}

test('FIX-04 GAP: AUTOINCREMENT holes from 50 duplicate conflicts do not trigger false gap warnings', () => {
  const db = createChatDb({ withMeta: true, autoIncrement: true });
  const sql = makeSqlAdapter(db);

  insertRow(db, { id: 'first', message: 'msg-1', hash: 'dup-hash' });
  for (let i = 0; i < 50; i += 1) {
    insertRow(db, { id: `dup-${i}`, message: 'dup', hash: 'dup-hash' });
  }
  insertRow(db, { id: 'after-dups', message: 'msg-52', hash: 'hash-52' });

  assert.equal(readLiveChatPrunedFloor(sql), 0);
  const page = queryLiveChatCatchup(sql, { since_seq: 0, limit: 100 });
  assert.deepEqual(page.messages.map(m => m.seq), [1, 52]);
  assert.equal(page.gap_detected, undefined);
  assert.equal(page.history_truncated, undefined);
  assert.equal(page.pruned_floor_seq, undefined);

  const afterFirst = queryLiveChatCatchup(sql, { since_seq: 1, limit: 100 });
  assert.deepEqual(afterFirst.messages.map(m => m.seq), [52]);
  assert.equal(afterFirst.gap_detected, undefined);
  assert.equal(afterFirst.history_truncated, undefined);
  assert.equal(afterFirst.pruned_floor_seq, undefined);

  const q = parseCatchupQuery(new URLSearchParams('mode=catchup&since_seq=1&limit=100'));
  const norm = normalizeCatchupResponse({
    messages: [{ seq: 52, id: 'after-dups', message: 'msg-52' }],
    next_since_seq: 52,
    has_more: false,
  }, q);
  assert.equal(norm.gap_detected, undefined);
  assert.equal(norm.history_truncated, undefined);
});

test('FIX-04 WARN1: 40 duplicate holes across 41 actual rows produce 0 false warnings', () => {
  const db = createChatDb({ withMeta: true, autoIncrement: true });
  const sql = makeSqlAdapter(db);

  for (let i = 0; i < 41; i += 1) {
    const hash = `row-hash-${i}`;
    insertRow(db, { id: `real-${i}`, message: `message-${i}`, hash });
    if (i < 40) {
      insertRow(db, { id: `dup-${i}`, message: `dup-${i}`, hash });
    }
  }

  let sinceSeq = 0;
  let warnings = 0;
  const collected = [];
  while (true) {
    const page = queryLiveChatCatchup(sql, { since_seq: sinceSeq, limit: 10 });
    if (page.gap_detected || page.history_truncated) warnings += 1;
    collected.push(...page.messages);
    if (!page.has_more) break;
    assert.ok(page.next_since_seq > sinceSeq);
    sinceSeq = page.next_since_seq;
  }

  assert.equal(warnings, 0);
  assert.equal(collected.length, 41);
  assert.equal(collected[collected.length - 1].seq, 81);
});

test('FIX-04 READ7 & READ73: paginating 2,100 rows with periodic seq holes emits zero false gap warnings', () => {
  const db = createChatDb({ withMeta: true });
  const expectedSeqs = seedPeriodicHoleRows(db, 2100);
  const sql = makeSqlAdapter(db);

  for (const limit of [7, 73]) {
    let sinceSeq = 0;
    let pagesWithGap = 0;
    const seenSeqs = [];
    while (true) {
      const page = queryLiveChatCatchup(sql, { since_seq: sinceSeq, limit });
      if (page.gap_detected || page.history_truncated) pagesWithGap += 1;
      for (const msg of page.messages) seenSeqs.push(msg.seq);
      if (!page.has_more) break;
      assert.ok(page.next_since_seq > sinceSeq, `cursor must advance for limit=${limit}`);
      sinceSeq = page.next_since_seq;
    }

    assert.equal(pagesWithGap, 0, `expected 0 gap pages for limit=${limit}`);
    assert.equal(seenSeqs.length, 2100, `expected all 2100 rows for limit=${limit}`);
    for (let i = 1; i < seenSeqs.length; i += 1) {
      assert.ok(seenSeqs[i] > seenSeqs[i - 1], `strictly ascending seq broken at index ${i}`);
    }
    assert.deepEqual(seenSeqs, expectedSeqs);
  }
});

test('FIX-04 FLOOR-empty: explicit pruned_sync_floor_seq > since_seq reports truncation on empty table', () => {
  const db = createChatDb({ withMeta: true });
  db.exec("INSERT INTO bridge_meta(key, value) VALUES ('pruned_sync_floor_seq', '50')");
  const sql = makeSqlAdapter(db);

  assert.equal(readLiveChatPrunedFloor(sql), 50);
  const page = queryLiveChatCatchup(sql, { since_seq: 10, limit: 50 });
  assert.deepEqual(page.messages, []);
  assert.equal(page.next_since_seq, 10);
  assert.equal(page.gap_detected, true);
  assert.equal(page.history_truncated, true);
  assert.equal(page.pruned_floor_seq, 50);

  const q = parseCatchupQuery(new URLSearchParams('mode=catchup&since_seq=10&limit=50'));
  const norm = normalizeCatchupResponse({
    messages: [],
    next_since_seq: 10,
    has_more: false,
    pruned_floor_seq: 50,
  }, q);
  assert.equal(norm.gap_detected, true);
  assert.equal(norm.history_truncated, true);
  assert.equal(norm.pruned_floor_seq, 50);

  const serverFlagged = normalizeCatchupResponse({
    messages: [{ seq: 60, id: 'm60', message: 'kept' }],
    next_since_seq: 60,
    has_more: false,
    history_truncated: true,
    gap_detected: true,
  }, q);
  assert.equal(serverFlagged.gap_detected, true);
  assert.equal(serverFlagged.history_truncated, true);
});

test('FIX-04 missing bridge_meta: null floor never triggers false gap alarms on seq jumps', () => {
  const db = createChatDb({ withMeta: false });
  insertRow(db, { seq: 1, id: 'm1', message: 'first' });
  insertRow(db, { seq: 52, id: 'm52', message: 'later' });
  const sql = makeSqlAdapter(db);

  assert.equal(readLiveChatPrunedFloor(sql), null);
  const page = queryLiveChatCatchup(sql, { since_seq: 0, limit: 50 });
  assert.deepEqual(page.messages.map(m => m.seq), [1, 52]);
  assert.equal(page.gap_detected, undefined);
  assert.equal(page.history_truncated, undefined);
  assert.equal(page.pruned_floor_seq, undefined);

  const direct = paginateCatchupByUtf8Bytes(
    [{ seq: 52, id: 'm52', message: 'later' }],
    { safeSince: 1, safeLimit: 50, prunedFloorSeq: null, hasMoreFromDb: false },
  );
  assert.equal(direct.gap_detected, undefined);
  assert.equal(direct.history_truncated, undefined);
  assert.equal(direct.pruned_floor_seq, undefined);
});

test('CAP1/CAP2: UTF-8 byte-cap envelope integrity is preserved across multi-row and oversized rows', () => {
  const multiRows = Array.from({ length: 40 }, (_, i) => ({
    seq: i * 2 + 1,
    id: `cap1-${i}`,
    message: 'a'.repeat(80),
  }));
  const cap1Limit = 1024;
  let sinceSeq = 0;
  const seen = [];
  while (true) {
    const remaining = multiRows.filter(r => r.seq > sinceSeq);
    const page = paginateCatchupByUtf8Bytes(remaining, {
      safeSince: sinceSeq,
      safeLimit: 50,
      maxJsonBytes: cap1Limit,
      prunedFloorSeq: 0,
    });
    assert.ok(utf8JsonByteLength(page) <= cap1Limit);
    assert.equal(page.gap_detected, undefined);
    assert.equal(page.history_truncated, undefined);
    seen.push(...page.messages.map(m => m.seq));
    if (!page.has_more) break;
    assert.ok(page.next_since_seq > sinceSeq);
    sinceSeq = page.next_since_seq;
  }
  assert.deepEqual(seen, multiRows.map(r => r.seq));

  const bigMessage = '🧪'.repeat(500);
  const bigRow = { seq: 99, id: 'cap2-big', message: bigMessage };
  const cap2Limit = 768;
  const single = paginateCatchupByUtf8Bytes([bigRow], {
    safeSince: 10,
    safeLimit: 10,
    maxJsonBytes: cap2Limit,
    hasMoreFromDb: false,
    prunedFloorSeq: 0,
  });
  assert.ok(utf8JsonByteLength(single) <= cap2Limit);
  assert.equal(single.messages.length, 1);
  assert.equal(single.messages[0].truncated, true);
  assert.equal(single.messages[0].original_bytes, Buffer.byteLength(bigMessage, 'utf8'));
  assert.equal(single.gap_detected, undefined);
  assert.equal(single.history_truncated, undefined);

  const defaultCapPage = paginateCatchupByUtf8Bytes(
    [{ seq: 1, id: 'cap2-default', message: 'z'.repeat(CATCHUP_MAX_JSON_BYTES + 1024) }],
    { safeSince: 0, safeLimit: 10, hasMoreFromDb: false, prunedFloorSeq: 0 },
  );
  assert.ok(utf8JsonByteLength(defaultCapPage) <= CATCHUP_MAX_JSON_BYTES);
  assert.equal(defaultCapPage.messages[0].truncated, true);
});

test('NEW-05 PROTO-standalone-discovery: both well-known agent card routes match Worker securityRequirements contract', async () => {
  const canary = 'w15c-standalone-secret-canary-do-not-leak';
  const handler = createStandaloneMcpA2aHandler({ ANTIGRAVITY_STANDALONE_TOKEN: canary });

  const cardRes = await handler(new Request('https://bridge.example/.well-known/agent-card.json'));
  const aliasRes = await handler(new Request('https://bridge.example/.well-known/agent.json'));
  assert.equal(cardRes.status, 200);
  assert.equal(aliasRes.status, 200);

  const card = await cardRes.json();
  const alias = await aliasRes.json();
  assert.deepEqual(alias, card);

  for (const doc of [card, alias]) {
    assert.equal(doc.securitySchemes?.bearerAuth?.type, 'http');
    assert.equal(doc.securitySchemes?.bearerAuth?.scheme, 'bearer');
    assert.deepEqual(doc.securityRequirements, [{ bearerAuth: [] }]);
    assert.deepEqual(doc.security, [{ bearerAuth: [] }]);
    assert.deepEqual(doc.authentication, { schemes: ['bearer'] });
    assert.equal(JSON.stringify(doc).includes(canary), false);
  }
});
