import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readLiveChatMessages } from '../scripts/agent-live-sync.mjs';
import {
  normalizeCatchupResponse,
  parseCatchupQuery,
  validateCatchupPayload,
} from '../src/sync-catchup.mjs';

function makeEpochServer(epoch, count, cap = 100) {
  const rows = Array.from({ length: count }, (_, i) => ({
    seq: i + 1,
    id: `row-${i + 1}`,
    harness: 'client',
    message: `EV${epoch}_${i + 1}`,
  }));
  return async url => {
    const sp = new URL(url).searchParams;
    const since = Number(sp.get('since_seq'));
    const limit = Math.min(cap, Number(sp.get('limit')));
    const messages = rows.slice(since, since + limit);
    const last = messages.at(-1)?.seq || since;
    return Response.json({
      messages,
      has_more: last < count,
      next_since_seq: last,
      stream_epoch: epoch,
    });
  };
}

function makeSandbox(t, prefix = 'w9b-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    AI_BRIDGE_WORKSPACE: dir,
    BRIDGE_WORKSPACE_ID: 'ws-test',
    BRIDGE_URL: 'https://fixture.invalid',
    BRIDGE_MASTER_TOKEN: 'dummy-token',
    BRIDGE_AUTO_DPAPI: '0',
  };
  const cursorPath = (harness = 'goose') => path.join(dir, '.agents', `.sync-cursor-${harness}.json`);
  const readCursor = (harness = 'goose') => {
    const p = cursorPath(harness);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
  };
  const evItems = res => res.messages.map(line => line.match(/EV[A-Za-z0-9]+_\d+/)?.[0] ?? 'other');
  return { dir, env, cursorPath, readCursor, evItems };
}

test('limited read separates local and edge messages across a temporary edge outage', async t => {
  const { dir, env, readCursor } = makeSandbox(t);
  const localPath = path.join(dir, '.agents', 'LIVE_CHAT.md');
  writeFileSync(localPath, '- [2026-12-26T03:58:14.333Z] [codex] (discuss) `fixture`: local prompt\n');
  const options = { env, harness: 'codex' };
  const offline = await readLiveChatMessages(dir, 1, {
    ...options, fetchImpl: async () => { throw new Error('fixture_offline'); },
  });
  assert.equal(offline.edge_synced, false);
  assert.equal(offline.local_path, localPath);
  assert.equal(offline.raw_tail_source, 'local_file');
  assert.deepEqual(offline.message_sources, ['local_file']);
  const recovered = await readLiveChatMessages(dir, 1, {
    ...options, fetchImpl: makeEpochServer('recovered', 1),
  });
  assert.equal(recovered.edge_synced, true);
  assert.deepEqual(recovered.message_sources, ['edge']);
  assert.match(recovered.messages[0], /EVrecovered_1/);
  assert.match(recovered.recent_local_messages[0], /local prompt/);
  assert.equal(readCursor('codex').last_edge_seq, 1);
});

test('W9-B S04: seen_epochs persists per scope, caps at 32, and drops late superseded epoch responses', async t => {
  const { dir, env, readCursor, evItems } = makeSandbox(t, 'w9b-s04-seen-');

  await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('B', 2) });
  await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('C', 3) });

  const afterC = readCursor();
  assert.equal(afterC.stream_epoch, 'C');
  assert.equal(afterC.last_edge_seq, 3);
  assert.deepEqual(afterC.seen_epochs, ['B']);
  const scopeKey = `https://fixture.invalid\0ws-test`;
  assert.deepEqual(afterC.scopes[scopeKey].seen_epochs, ['B']);

  // Late response from superseded epoch B must be ignored cleanly.
  const lateB = await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('B', 4) });
  assert.equal(lateB.stale_epoch_ignored, true);
  assert.equal(lateB.edge_synced, false);
  assert.equal(lateB.error, 'stale_epoch_ignored');
  assert.ok(lateB.warning);
  assert.deepEqual(evItems(lateB), []);

  const stillC = readCursor();
  assert.equal(stillC.stream_epoch, 'C');
  assert.equal(stillC.last_edge_seq, 3);

  // Follow-up read on C must return zero duplicates.
  const againC = await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('C', 3) });
  assert.equal(againC.edge_synced, true);
  assert.deepEqual(evItems(againC), []);

  // Distinct workspace scope must NOT inherit ws-test's seen_epochs.
  const otherEnv = { ...env, BRIDGE_WORKSPACE_ID: 'ws-other' };
  const otherB = await readLiveChatMessages(dir, 10, { env: otherEnv, harness: 'goose', fetchImpl: makeEpochServer('B', 2) });
  assert.equal(otherB.edge_synced, true);
  assert.equal(otherB.stale_epoch_ignored, undefined);
  assert.deepEqual(evItems(otherB), ['EVB_1', 'EVB_2']);

  // Bound seen_epochs to max 32 across 40 epoch transitions on ws-test.
  for (let i = 1; i <= 40; i += 1) {
    await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer(`E${i}`, 1) });
  }
  const bounded = readCursor();
  assert.equal(bounded.scopes[scopeKey].stream_epoch, 'E40');
  assert.equal(bounded.scopes[scopeKey].seen_epochs.length, 32);
  assert.equal(bounded.scopes[scopeKey].seen_epochs.includes('E39'), true);
  assert.equal(bounded.scopes[scopeKey].seen_epochs.includes('B'), false);
  assert.equal(bounded.seen_epochs.length, 32);
});

test('W9-B S04: old-inflight and intermediate-inflight responses never roll back C/3', async t => {
  for (const kind of ['old-inflight', 'intermediate-inflight']) {
    const { dir, env, readCursor, evItems } = makeSandbox(t, `w9b-s04-${kind}-`);
    await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('A', 2) });

    let started;
    let release;
    const ready = new Promise(resolve => { started = resolve; });
    const hold = new Promise(resolve => { release = resolve; });
    let calls = 0;

    const slow = readLiveChatMessages(dir, 10, {
      env,
      harness: 'goose',
      fetchImpl: async url => {
        const res = await makeEpochServer(kind === 'old-inflight' ? 'A' : 'B', 4)(url);
        if (++calls === (kind === 'old-inflight' ? 1 : 2)) {
          started();
          await hold;
        }
        return res;
      },
    });

    await ready;
    const current = await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('C', 3) });
    assert.deepEqual(evItems(current), ['EVC_1', 'EVC_2', 'EVC_3']);
    assert.equal(current.edge_synced, true);
    const before = readCursor();
    assert.equal(before.stream_epoch, 'C');
    assert.equal(before.last_edge_seq, 3);

    release();
    const late = await slow;
    assert.equal(late.stale_epoch_ignored, true, `${kind} stale_epoch_ignored`);
    assert.equal(late.edge_synced, false, `${kind} edge_synced`);
    assert.ok(late.warning, `${kind} warning`);
    assert.deepEqual(evItems(late), [], `${kind} late items must be empty`);

    const after = readCursor();
    assert.equal(after.stream_epoch, 'C', `${kind} epoch after late`);
    assert.equal(after.last_edge_seq, 3, `${kind} seq after late`);

    const again = await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('C', 3) });
    assert.equal(again.edge_synced, true);
    assert.deepEqual(evItems(again), [], `${kind} next read must not repeat C messages`);
  }
});

test('W9-B S06: page-2 HTTP 503 and network throws report edge_synced=false, partial=true, and recover cleanly', async t => {
  for (const mode of ['503', 'throw', 'bad-shape']) {
    const { dir, env, readCursor, evItems } = makeSandbox(t, `w9b-s06-${mode}-`);
    let step = 0;
    const first = await readLiveChatMessages(dir, 10, {
      env,
      harness: 'goose',
      fetchImpl: async url => {
        if (++step === 2) {
          if (mode === '503') return new Response('', { status: 503 });
          if (mode === 'throw') throw new Error('connection lost');
          return Response.json({ ok: false });
        }
        return makeEpochServer('A', 8, 3)(url);
      },
    });

    assert.deepEqual(evItems(first), ['EVA_1', 'EVA_2', 'EVA_3'], `${mode} keeps valid page 1`);
    assert.equal(first.edge_synced, false, `${mode} must not report edge_synced=true`);
    assert.equal(first.partial, true, `${mode} must report partial=true`);
    assert.ok(first.warning, `${mode} must include warning`);
    assert.ok(first.error, `${mode} must include error`);
    if (mode === '503') assert.equal(first.error, 'http_503');
    if (mode === 'bad-shape') assert.equal(first.error, 'invalid_catchup_payload');

    const pos = readCursor();
    assert.equal(pos.stream_epoch, 'A');
    assert.equal(pos.last_edge_seq, 3);

    const next = await readLiveChatMessages(dir, 10, { env, harness: 'goose', fetchImpl: makeEpochServer('A', 8, 3) });
    assert.equal(next.edge_synced, true);
    assert.equal(next.partial, undefined);
    assert.equal(next.warning, undefined);
    assert.deepEqual(evItems(next), ['EVA_4', 'EVA_5', 'EVA_6', 'EVA_7', 'EVA_8']);
    assert.equal(new Set([...evItems(first), ...evItems(next)]).size, 8);
    assert.equal(readCursor().last_edge_seq, 8);
  }

  // Page 1 network error leaves cursor untouched and reports non-partial failure.
  const { dir, env, readCursor } = makeSandbox(t, 'w9b-s06-p1-throw-');
  const res = await readLiveChatMessages(dir, 10, {
    env,
    harness: 'goose',
    fetchImpl: async () => { throw new Error('dns failure'); },
  });
  assert.equal(res.edge_synced, false);
  assert.equal(res.partial, undefined);
  assert.equal(res.error, 'dns failure');
  assert.ok(res.warning);
  assert.equal(readCursor(), null);

  // Truncated JSON even at limit=1 fails loudly instead of returning silent success.
  const truncated = await readLiveChatMessages(dir, 1, {
    env,
    harness: 'goose',
    fetchImpl: async () => new Response('{'),
  });
  assert.equal(truncated.edge_synced, false);
  assert.equal(truncated.error, 'invalid_json_body');
  assert.ok(truncated.warning);
  assert.equal(readCursor(), null);
});

test('W9-B S07: HTTP 200 ok=false or invalid catchup shapes fail with invalid_catchup_payload', async t => {
  const invalidPayloads = [
    { ok: false },
    { ok: false, error: 'temporarily unavailable' },
    {},
    { ok: true },
    { messages: 'not-an-array' },
    { messages: null },
    { messages: [], next_since_seq: -1 },
    { messages: [], stream_epoch: 123 },
    { messages: [], has_more: 'yes' },
    [],
  ];

  for (const payload of invalidPayloads) {
    const { dir, env, readCursor } = makeSandbox(t, 'w9b-s07-');
    const res = await readLiveChatMessages(dir, 10, {
      env,
      harness: 'goose',
      fetchImpl: async () => Response.json(payload),
    });
    assert.equal(res.edge_synced, false, `payload=${JSON.stringify(payload)}`);
    assert.equal(res.error, 'invalid_catchup_payload', `payload=${JSON.stringify(payload)}`);
    assert.ok(res.warning, `payload=${JSON.stringify(payload)}`);
    assert.equal(readCursor(), null, `cursor must not be written for ${JSON.stringify(payload)}`);
  }

  // Shared src/sync-catchup.mjs contract checks
  assert.equal(validateCatchupPayload({ ok: false }).ok, false);
  assert.equal(validateCatchupPayload({ ok: false }).error, 'invalid_catchup_payload');
  assert.equal(validateCatchupPayload({}).ok, false);
  assert.equal(validateCatchupPayload({ messages: [] }).ok, true);
  assert.equal(validateCatchupPayload({ ok: true, messages: [], next_since_seq: 0, stream_epoch: 'A', has_more: false }).ok, true);

  const q = parseCatchupQuery(new URLSearchParams('mode=catchup&since_seq=5&limit=10'));
  assert.deepEqual(normalizeCatchupResponse({ ok: false }, q), { ok: false, error: 'invalid_catchup_payload' });
  assert.deepEqual(normalizeCatchupResponse({ ok: true }, q), { ok: false, error: 'invalid_catchup_payload' });
  assert.deepEqual(normalizeCatchupResponse({ messages: [], next_since_seq: 5, stream_epoch: 'A' }, q), {
    messages: [],
    next_since_seq: 5,
    has_more: false,
    stream_epoch: 'A',
  });
  // Legacy array normalization remains supported for DO RPC compatibility.
  const normLegacy = normalizeCatchupResponse([{ seq: 6, message: 'ok' }], q, { streamEpoch: 'A' });
  assert.equal(normLegacy.messages.length, 1);
  assert.equal(normLegacy.next_since_seq, 6);
});
