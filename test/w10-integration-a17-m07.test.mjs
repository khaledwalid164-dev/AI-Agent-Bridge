import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createReminder, collectDueReminders } from '../src/telegram-reminders.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const workerParitySrc = fs.readFileSync(path.join(testDir, 'worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.join(repoRoot, 'src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

const MASTER_TOKEN = 'w10-integration-master-token';
const INTERNAL_DO_TOKEN = 'w10-integration-internal-do-token';

test('A17: executePruneExpired removes expired terminal reminders while keeping pending and recent terminal rows', async () => {
  const h = createDoHarness({ BRIDGE_MASTER_TOKEN: MASTER_TOKEN });
  try {
    const state = h.doInstance;
    const sql = state.ctx.storage.sql;
    const now = Date.now();
    const oldDue = now - 45 * 86_400_000;
    const recentDue = now - 10 * 86_400_000;
    const futureDue = now + 3_600_000;

    assert.equal(createReminder(sql, { id: 'r-old-fired', userId: 'u1', chatId: 'c1', text: 'old fired', now: oldDue - 1000, dueAt: oldDue }).ok, true);
    assert.equal(createReminder(sql, { id: 'r-old-cancelled', userId: 'u1', chatId: 'c1', text: 'old cancelled', now: oldDue - 1000, dueAt: oldDue }).ok, true);
    assert.equal(createReminder(sql, { id: 'r-old-failed', userId: 'u1', chatId: 'c1', text: 'old failed', now: oldDue - 1000, dueAt: oldDue }).ok, true);
    assert.equal(createReminder(sql, { id: 'r-recent-fired', userId: 'u1', chatId: 'c1', text: 'recent fired', now: recentDue - 1000, dueAt: recentDue }).ok, true);
    assert.equal(createReminder(sql, { id: 'r-pending', userId: 'u1', chatId: 'c1', text: 'active pending', now, dueAt: futureDue }).ok, true);

    collectDueReminders(sql, { now: oldDue + 1000 });
    h.db.prepare("UPDATE telegram_reminders SET status='fired', fired_at=? WHERE id='r-old-fired'").run(oldDue + 1000);
    h.db.prepare("UPDATE telegram_reminders SET status='cancelled', fired_at=? WHERE id='r-old-cancelled'").run(oldDue + 1000);
    h.db.prepare("UPDATE telegram_reminders SET status='failed', fired_at=? WHERE id='r-old-failed'").run(oldDue + 1000);
    h.db.prepare("UPDATE telegram_reminders SET status='fired', fired_at=? WHERE id='r-recent-fired'").run(recentDue + 1000);

    // Default 14-day retention call still enforces 30-day reminder retention.
    const out14 = state.pruneExpired(now, 14 * 86_400_000);
    assert.equal(out14.reminders, 3);

    const remainingIds = h.db.prepare('SELECT id, status FROM telegram_reminders ORDER BY id').all().map(r => ({ ...r }));
    assert.deepEqual(remainingIds, [
      { id: 'r-pending', status: 'pending' },
      { id: 'r-recent-fired', status: 'fired' },
    ]);

    // After 40 days past recentDue, explicit 30-day prune removes r-recent-fired too while keeping pending.
    const out40 = state.pruneExpired(recentDue + 40 * 86_400_000, 30 * 86_400_000);
    assert.equal(out40.reminders, 1);
    const finalIds = h.db.prepare('SELECT id, status FROM telegram_reminders ORDER BY id').all().map(r => ({ ...r }));
    assert.deepEqual(finalIds, [{ id: 'r-pending', status: 'pending' }]);
  } finally {
    await h.flushWaitUntil();
    h.close();
  }
});

test('M07: postLiveChat idempotently dedups identical retries and rejects conflicting payloads with 409', async () => {
  const h = createDoHarness({ BRIDGE_MASTER_TOKEN: MASTER_TOKEN, BRIDGE_INTERNAL_DO_TOKEN: INTERNAL_DO_TOKEN });
  try {
    const state = h.doInstance;
    const first = state.postLiveChat({ id: 'same-id-1', harness: 'codex', topic: 'sync', status: 'open', message: 'A' });
    assert.equal(first.message, 'A');
    assert.equal(first.id, 'same-id-1');

    const exactRetry = state.postLiveChat({ id: 'same-id-1', harness: 'codex', topic: 'sync', status: 'open', message: 'A' });
    assert.equal(exactRetry.ok, true);
    assert.equal(exactRetry.deduped, true);
    assert.equal(exactRetry.seq, first.seq);
    assert.equal(exactRetry.message, 'A');

    const conflictMsg = state.postLiveChat({ id: 'same-id-1', harness: 'codex', topic: 'sync', status: 'open', message: 'B' });
    assert.equal(conflictMsg.ok, false);
    assert.equal(conflictMsg.conflict, true);
    assert.equal(conflictMsg.error, 'live_chat_seq_conflict');
    assert.equal(conflictMsg.existing_entry, 'A');
    assert.equal(conflictMsg.seq, first.seq);

    const conflictTopic = state.postLiveChat({ id: 'same-id-1', harness: 'codex', topic: 'other', status: 'open', message: 'A' });
    assert.equal(conflictTopic.ok, false);
    assert.equal(conflictTopic.conflict, true);
    assert.equal(conflictTopic.error, 'live_chat_seq_conflict');

    // HTTP /chat/sync returns 409 on conflict and 200 on exact retry.
    const reqHeaders = { Authorization: `Bearer ${INTERNAL_DO_TOKEN}`, 'Content-Type': 'application/json' };
    const httpRetry = await state.fetch(new Request('https://bridge.test/chat/sync', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({ id: 'same-id-1', harness: 'codex', topic: 'sync', status: 'open', message: 'A' }),
    }));
    assert.equal(httpRetry.status, 200);
    const retryBody = await httpRetry.json();
    assert.equal(retryBody.deduped, true);

    const httpConflict = await state.fetch(new Request('https://bridge.test/chat/sync', {
      method: 'POST',
      headers: reqHeaders,
      body: JSON.stringify({ id: 'same-id-1', harness: 'codex', topic: 'sync', status: 'open', message: 'B' }),
    }));
    assert.equal(httpConflict.status, 409);
    const conflictBody = await httpConflict.json();
    assert.equal(conflictBody.ok, false);
    assert.equal(conflictBody.conflict, true);
    assert.equal(conflictBody.error, 'live_chat_seq_conflict');
    assert.equal(conflictBody.existing_entry, 'A');
  } finally {
    await h.flushWaitUntil();
    h.close();
  }
});
