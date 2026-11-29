import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COOLDOWN_MS, MAX_FIX_ITERATIONS, failoverOrder, recordCooldown, runBuilderReviewer } from '../scripts/bridge-router.mjs';

test('quota failover cools only the exhausted provider for exactly 16 minutes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'bridge-router-'));
  try {
    const file = path.join(root, 'cooldowns.json');
    const now = 1_800_000_000_000;
    assert.equal(await recordCooldown(file, 'codex', now), now + COOLDOWN_MS);
    const state = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(state.codex - now, 16 * 60 * 1000);
    assert.deepEqual((await failoverOrder(file, now)).map(provider => provider.name), ['agy', 'gemini', 'ollama']);
    assert.deepEqual((await failoverOrder(file, now + COOLDOWN_MS)).map(provider => provider.name), ['codex', 'agy', 'gemini', 'ollama']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('builder-reviewer has a deterministic maximum of two fix iterations', async () => {
  assert.equal(MAX_FIX_ITERATIONS, 2);
  const calls = [];
  let reviewCount = 0;
  const result = await runBuilderReviewer('change safely', {
    root: 'repo', worktree: 'isolated-worktree',
    exec: async (...args) => calls.push(args),
    getDiff: async () => 'diff only',
    review: async diff => { assert.equal(diff, 'diff only'); reviewCount += 1; return { approved: false, feedback: `finding ${reviewCount}` }; },
  });
  assert.equal(result.iterations, 2);
  assert.equal(reviewCount, 3);
  assert.equal(calls.filter(call => call[0] === 'codex').length, 5);
  assert.equal(calls.at(-1)[1][1], 'remove');
});
