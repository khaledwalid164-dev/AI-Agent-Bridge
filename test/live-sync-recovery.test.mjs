import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withFileMutex } from '../scripts/lib/live-sync-mutex.mjs';
import { codexHookEvent, codexHookOutput } from '../scripts/lib/codex-hook-output.mjs';
import { runIdleSyncPreflight } from '../local/idle-sync-preflight.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-mutex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, 'sync.lock');
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('old live owner is never removed by age', async t => {
  const file = await fixture(t);
  const owner = JSON.stringify({ pid: process.pid, createdAt: Date.now() - 600000 });
  await writeFile(file, owner);
  await assert.rejects(withFileMutex(file, () => assert.fail('entered'), { deadlineMs: 100 }), { code: 'LIVE_SYNC_MUTEX_BUSY' });
  assert.equal(await readFile(file, 'utf8'), owner);
});
test('unreadable owner fails closed', async t => {
  const file = await fixture(t);
  await writeFile(file, '{');
  await assert.rejects(withFileMutex(file, () => assert.fail('entered'), { deadlineMs: 100 }), { code: 'LIVE_SYNC_MUTEX_BUSY' });
  assert.equal(await readFile(file, 'utf8'), '{');
});
test('dead owner reclaimed with concurrent callers serialized', async t => {
  const file = await fixture(t);
  await writeFile(file, JSON.stringify({ pid: 2147483647, createdAt: 1 }));
  let active = 0, peak = 0, completed = 0;
  await Promise.all(Array.from({ length: 8 }, () => withFileMutex(file, async () => {
    peak = Math.max(peak, ++active);
    await sleep(15);
    active--; completed++;
  }, { deadlineMs: 10000 })));
  assert.equal(completed, 8);
  assert.equal(peak, 1);
  await assert.rejects(access(file), { code: 'ENOENT' });
  await assert.rejects(access(file + '.reap'), { code: 'ENOENT' });
});
test('callback failure releases owned mutex', async t => {
  const file = await fixture(t);
  await assert.rejects(withFileMutex(file, () => { throw new Error('failure'); }), /failure/);
  assert.equal(await withFileMutex(file, () => 42), 42);
});
test('release never deletes another token', async t => {
  const file = await fixture(t);
  const replacement = { pid: process.pid, token: 'other' };
  await withFileMutex(file, () => writeFile(file, JSON.stringify(replacement)));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), replacement);
});
test('Codex hook detection requires an exact event and harness', () => {
  assert.equal(codexHookEvent('codex', 'session-start', '{"hook_event_name":"SessionStart"}'), 'SessionStart');
  assert.equal(codexHookEvent('codex', 'stop', '{"hook_event_name":"Stop"}'), 'Stop');
  assert.equal(codexHookEvent('codex', 'pre-tool', '{"hook_event_name":"PreToolUse"}'), 'PreToolUse');
  assert.equal(codexHookEvent('codex', 'stop', '{"hook_event_name":"SessionStart"}'), null);
  assert.equal(codexHookEvent('goose', 'stop', '{"hook_event_name":"Stop"}'), null);
  assert.equal(codexHookEvent('codex', 'stop', ''), null);
});
test('hook output uses valid event JSON without granting permissions', () => {
  assert.deepEqual(codexHookOutput('SessionStart', { summary: 'ok', session_context: 'context' }),
    { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'ok\ncontext' } });
  assert.deepEqual(codexHookOutput('Stop', { summary: 'ok' }), {});
  assert.deepEqual(codexHookOutput('PreToolUse', { chat_delta: ['hello'] }),
    { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: '[LIVE-CHAT-DELTA] 1 new message(s):\n- hello' } });
  assert.deepEqual(codexHookOutput('SessionStart', { summary: 'ok' }, { quiet: true }), {});
});
const succeed = (agent, task) => ({ status: 'succeeded', provider: agent, output: task.split(': ').at(-1) });
test('three named responses cover six readiness directions, zero live proof', async () => {
  const result = await runIdleSyncPreflight(succeed, () => 'nonce');
  assert.equal(result.directions.length, 6);
  assert.equal(new Set(result.directions.map(x => x.from + '>' + x.to)).size, 6);
  assert.ok(result.directions.every(x => x.status === 'READY_FOR_LIVE_TEST'));
  assert.equal(result.liveVerified, 0);
});
test('Antigravity block does not prevent independent Codex and Goose checks', async () => {
  const result = await runIdleSyncPreflight((agent, task) => agent === 'antigravity' ? { status: 'blocked' } : succeed(agent, task));
  assert.equal(result.directions.filter(x => x.status === 'READY_FOR_LIVE_TEST').length, 2);
  assert.equal(result.directions.filter(x => x.status === 'BLOCKED').length, 4);
  assert.equal(result.liveVerified, 0);
});
test('provider substitution, wrong nonce, and errors never pass', async () => {
  const result = await runIdleSyncPreflight((agent, task) => {
    if (agent === 'antigravity') return { ...succeed(agent, task), provider: 'gemini' };
    if (agent === 'goose') throw new Error('secret error details');
    return { ...succeed(agent, task), output: 'fake' };
  });
  assert.equal(result.agents.codex.reason, 'OUTPUT_MISMATCH');
  assert.equal(result.agents.antigravity.reason, 'IDENTITY_MISMATCH');
  assert.equal(result.agents.goose.reason, 'PROVIDER_ERROR');
  assert.ok(result.directions.every(x => x.status === 'BLOCKED'));
  assert.equal(result.liveVerified, 0);
});
