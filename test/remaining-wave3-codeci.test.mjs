// Wave3 remaining-findings proofs on 2b71990: builder-reviewer absent
// verdict, consensus antonym veto, gateway bounds, sync cursor.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { structuredVerdictGate } from '../src/verdict.mjs';
import { evaluateConsensus, antonymConflict } from '../src/dual-consensus.mjs';
import { loadCatalog, createSerialQueue, MAX_CATALOG_BYTES } from '../scripts/mcp-dynamic-gateway.mjs';
import { readPreToolChatDelta } from '../scripts/agent-live-sync.mjs';

test('builder-reviewer absent/deleted verdict fails closed; pipeline prose stays legacy', () => {
  assert.equal(structuredVerdictGate('Implemented the fix, tests pass.', { mode: 'builder-reviewer' }), 'structured_verdict_missing');
  assert.equal(structuredVerdictGate('{}', { mode: 'builder-reviewer' }), 'structured_verdict_missing');
  assert.equal(structuredVerdictGate('{"approved":false}', { mode: 'builder-reviewer' }), 'structured_verdict_rejected');
  assert.equal(structuredVerdictGate('{"verdict":"approved"}', { mode: 'builder-reviewer' }), null);
  assert.equal(structuredVerdictGate('Done. All checks pass.', { mode: 'autonomous-pipeline' }), null);
  assert.equal(structuredVerdictGate('plain prose', { mode: 'router' }), null);
});

const vote = answer => ({ ok: true, structured: false, answer, claims: [], confidence: 0.9 });

test('consensus antonym contradiction never agrees despite high similarity', () => {
  const a = 'the pressure relief valve is safe to open during normal plant operation today';
  const b = 'the pressure relief valve is unsafe to open during normal plant operation today';
  assert.equal(antonymConflict(a, b), true);
  const r = evaluateConsensus(vote(a), vote(b));
  assert.equal(r.agreed, false);
  assert.equal(r.reason, 'antonym_conflict');
  // Discussing both sides on both sides is not a contradiction.
  assert.equal(antonymConflict('safe or unsafe depends on pressure', 'unsafe or safe depends on pressure'), false);
  const agree = evaluateConsensus(vote(a), vote(a));
  assert.equal(agree.agreed, true);
});

test('gateway catalog is size/entry bounded and queue serializes FIFO', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'gw-catalog-'));
  const big = path.join(dir, 'big.json');
  writeFileSync(big, JSON.stringify([{ name: 'x'.repeat(MAX_CATALOG_BYTES), server: 's' }]));
  const fallback = await loadCatalog(big);
  assert.equal(fallback.some(t => t.name.length > 100), false);
  const many = path.join(dir, 'many.json');
  writeFileSync(many, JSON.stringify(Array.from({ length: 900 }, (_, i) => ({ name: `t${i}`, server: 's', description: 'd' }))));
  const capped = await loadCatalog(many);
  assert.ok(capped.length <= fallback.length + 512, `capped ${capped.length}`);

  const enqueue = createSerialQueue();
  const order = [];
  await Promise.all([30, 10, 0].map((ms, i) => enqueue(async () => {
    await new Promise(r => setTimeout(r, ms));
    order.push(i);
  })));
  assert.deepEqual(order, [0, 1, 2]);
  await assert.rejects(enqueue(async () => { throw new Error('boom'); }));
  assert.equal(await enqueue(async () => 'alive'), 'alive');
});

function chatRepo(lines) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sync-cursor-'));
  mkdirSync(path.join(root, '.agents'), { recursive: true });
  writeFileSync(path.join(root, '.agents', 'LIVE_CHAT.md'), lines.join('\n') + '\n');
  return root;
}
const line = (ts, author, msg) => `- [${ts}] [${author}] ${msg}`;

test('sync delta: >3 unseen partner lines are paged, never silently dropped', async () => {
  const lines = Array.from({ length: 5 }, (_, i) =>
    line(`2026-12-14T00:0${i}:00Z`, 'instinct', `message-${i}`));
  const root = chatRepo(lines);
  // Seed cursor at start so all 5 are unseen.
  writeFileSync(path.join(root, '.agents', '.sync-cursor-muse.json'),
    JSON.stringify({ last_entry: lines[0], last_ts: '2026-12-14T00:00:00Z', entry_count: 1 }));
  const first = await readPreToolChatDelta({ activeRepo: root, harness: 'muse' });
  assert.equal(first.length, 3);
  assert.match(first[0], /message-1/);
  const second = await readPreToolChatDelta({ activeRepo: root, harness: 'muse' });
  assert.equal(second.length, 1);
  assert.match(second[0], /message-4/);
  const cursor = JSON.parse(readFileSync(path.join(root, '.agents', '.sync-cursor-muse.json'), 'utf8'));
  assert.equal(cursor.entry_count, 5);
});

test('sync delta: duplicate identical lines after cursor are not skipped', async () => {
  const dup = line('2026-12-14T01:00:00Z', 'instinct', 'same text');
  const root = chatRepo([dup, dup, dup]);
  writeFileSync(path.join(root, '.agents', '.sync-cursor-muse.json'),
    JSON.stringify({ last_entry: dup, last_ts: '2026-12-14T01:00:00Z', entry_count: 1 }));
  const delta = await readPreToolChatDelta({ activeRepo: root, harness: 'muse' });
  assert.equal(delta.length, 2);
});
