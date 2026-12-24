import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  describeOutboxArtifactContract,
  filterUndeliveredArtifactParts,
  MAX_PERSIST_BYTES,
} from '../src/outbox-artifact-store.mjs';
import { resolveTelegramCommandPlane } from '../src/telegram-command-plane.mjs';
import { withTelegramInbox } from '../src/telegram-inbox.mjs';
import { executeTelegramLifeCommand, flushDueTelegramReminders } from '../src/telegram-life-handlers.mjs';
import {
  deliverDirectCommandReply,
  ensureTelegramReceiptsSchema,
  getTelegramUpdateReceipt,
  markTelegramReceiptReply,
  recordTelegramEffectReceipt,
} from '../src/telegram-receipts.mjs';
import {
  REMINDER_STUCK_SENDING_MS,
  createReminder,
  earliestReminderWakeMs,
  ensureRemindersSchema,
  fairPickRemindersByChat,
  generateReminderId,
  listAmbiguousReminders,
  markReminderSendFailed,
  parseTelegramReminderCommand,
  resolveAmbiguousReminder,
} from '../src/telegram-reminders.mjs';

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const res = stmt.run(...params);
      const changes = Number(res?.changes ?? 0);
      return { toArray: () => [], rowsWritten: changes, changes };
    },
  };
}

function makeInboxHarness() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE telegram_inbox (
      update_id INTEGER PRIMARY KEY,
      status TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      phase TEXT,
      result_json TEXT
    );
  `);
  const sql = makeSqlAdapter(db);
  class Base {
    constructor() {
      this.ctx = { storage: { sql } };
    }
    tx(fn) {
      return fn();
    }
  }
  const InboxDO = withTelegramInbox(Base);
  return { db, sql, doState: new InboxDO() };
}

test('NEW-01: privacy-safe receipt survives inbox deletion and blocks late replay', () => {
  const { sql, doState } = makeInboxHarness();
  const update = { update_id: 9001, message: { message_id: 1, chat: { id: 42 }, from: { id: 7 }, text: 'secret body' } };
  assert.equal(doState.storeTelegramInboxUpdate(update, 1000).status, 'stored');
  const claimed = doState.claimDueTelegramInbox(1000, 5);
  assert.equal(claimed.length, 1);
  const done = doState.completeTelegramInboxUpdate(9001, claimed[0].lease_until, {
    action: 'remind_delete',
    outcome: 'deleted',
    targetId: 'rem-123',
    replyState: 'delivered',
  });
  assert.equal(done.deleted, 1);
  const receipt = getTelegramUpdateReceipt(sql, 9001);
  assert.equal(receipt.action, 'remind_delete');
  assert.equal(receipt.outcome, 'deleted');
  assert.equal(JSON.stringify(receipt).includes('secret body'), false);
  // Late replay must be dropped as duplicate even though inbox row was deleted.
  assert.equal(doState.storeTelegramInboxUpdate(update, 2000).status, 'duplicate');
});

test('NEW-02: deliverDirectCommandReply skips delivered duplicates, refuses ambiguous, throws transient', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureTelegramReceiptsSchema(sql);
  const doState = {
    getTelegramUpdateReceipt: (id) => getTelegramUpdateReceipt(sql, id),
    recordTelegramEffectReceipt: (m) => recordTelegramEffectReceipt(sql, m),
    markTelegramReceiptReply: (m) => markTelegramReceiptReply(sql, m),
  };
  let calls = 0;
  const r1 = await deliverDirectCommandReply({
    env: { TELEGRAM_BOT_TOKEN: 'tok' },
    doState,
    update: { update_id: 101 },
    eventId: 'tg-101',
    command: 'help',
    chatId: '42',
    text: 'hello',
    sendReply: async () => { calls += 1; return { ok: true }; },
  });
  assert.equal(r1.delivered, true);
  assert.equal(calls, 1);
  const r2 = await deliverDirectCommandReply({
    env: { TELEGRAM_BOT_TOKEN: 'tok' },
    doState,
    update: { update_id: 101 },
    eventId: 'tg-101',
    command: 'help',
    chatId: '42',
    text: 'hello',
    sendReply: async () => { calls += 1; return { ok: true }; },
  });
  assert.equal(r2.skippedDuplicate, true);
  assert.equal(calls, 1);

  recordTelegramEffectReceipt(sql, { updateId: 102, action: 'direct_cmd', outcome: 'pending', replyState: 'ambiguous' });
  const r3 = await deliverDirectCommandReply({
    env: { TELEGRAM_BOT_TOKEN: 'tok' },
    doState,
    update: { update_id: 102 },
    eventId: 'tg-102',
    command: 'status',
    chatId: '42',
    text: 'status',
    sendReply: async () => { calls += 1; return { ok: true }; },
  });
  assert.equal(r3.ambiguous, true);
  assert.equal(calls, 1);

  await assert.rejects(() => deliverDirectCommandReply({
    env: { TELEGRAM_BOT_TOKEN: 'tok' },
    doState,
    update: { update_id: 103 },
    eventId: 'tg-103',
    command: 'time',
    chatId: '42',
    text: 'time',
    sendReply: async () => ({ ok: false, status: 503, permanent: false }),
  }));
});

test('NEW-03 & FIX-07: delete receipt avoids false not-found on reply retry', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  ensureTelegramReceiptsSchema(sql);
  const now = 1_766_560_000_000;
  const created = createReminder(sql, { now, id: 'rem-del-1', userId: 'u1', chatId: 'c1', text: 'Call', dueAt: now + 60_000, explicitCommand: true });
  assert.equal(created.ok, true);

  let replies = [];
  let shouldDeliver = false;
  const doState = {
    ctx: { storage: { sql } },
    getTelegramUpdateReceipt: (id) => getTelegramUpdateReceipt(sql, id),
    recordTelegramEffectReceipt: (m) => recordTelegramEffectReceipt(sql, m),
    markTelegramReceiptReply: (m) => markTelegramReceiptReply(sql, m),
  };
  const cmdPlane = { handled: true, command: 'remind', pendingAsync: true, parsed: parseTelegramReminderCommand('/remind delete rem-del-1', { now }), rawText: '/remind delete rem-del-1' };
  const first = await executeTelegramLifeCommand({
    cmdPlane, doState, userId: 'u1', chatId: 'c1', text: '/remind delete rem-del-1',
    update: { update_id: 500 },
    deps: { now, sendReply: async (_e, _c, t) => { replies.push(t); return shouldDeliver; } },
  });
  assert.equal(first.deleted, true);
  assert.equal(first.delivered, false);

  shouldDeliver = true;
  const retry = await executeTelegramLifeCommand({
    cmdPlane, doState, userId: 'u1', chatId: 'c1', text: '/remind delete rem-del-1',
    update: { update_id: 500 },
    deps: { now: now + 1000, sendReply: async (_e, _c, t) => { replies.push(t); return shouldDeliver; } },
  });
  assert.equal(retry.deleted, true);
  assert.equal(retry.delivered, true);
  assert.equal(retry.recovered, true);
  assert.doesNotMatch(replies[1], /not found|غير موجود/i);
});

test('NEW-07 & FIX-14: 1,000 same-timestamp auto-ID creates have 0 collisions; explicit ID conflict detected', () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const now = 1_766_560_000_000;
  const ids = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const r = createReminder(sql, { now, userId: `u${i}`, chatId: `c${i}`, text: `Task ${i}`, dueAt: now + 60_000, explicitCommand: true });
    assert.equal(r.ok, true);
    assert.match(r.reminder.id, /^rem-[0-9a-z]+-[0-9a-f]{12}$/);
    ids.add(r.reminder.id);
  }
  assert.equal(ids.size, 1000);
  assert.notEqual(generateReminderId(now), generateReminderId(now));

  const c1 = createReminder(sql, { now, id: 'rem-exp-1', userId: 'uA', chatId: 'cA', text: 'Buy milk', dueAt: now + 120_000, explicitCommand: true });
  assert.equal(c1.ok, true);
  const dup = createReminder(sql, { now, id: 'rem-exp-1', userId: 'uA', chatId: 'cA', text: 'Buy   milk', dueAt: now + 125_000, explicitCommand: true });
  assert.equal(dup.ok, true);
  assert.equal(dup.deduplicated, true);
  const conflict = createReminder(sql, { now, id: 'rem-exp-1', userId: 'uA', chatId: 'cA', text: 'Buy coffee', dueAt: now + 120_000, explicitCommand: true });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.reason, 'reminder_id_conflict');
});

test('FIX-08: ambiguous reminders listed in /reminders and resolved via retry/cancel', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const now = 1_766_560_000_000;
  createReminder(sql, { now, id: 'rem-amb-1', userId: 'u1', chatId: 'c1', text: 'Take meds', dueAt: now + 60_000, explicitCommand: true });
  sql.exec("UPDATE telegram_reminders SET status='ambiguous' WHERE id='rem-amb-1'");
  assert.equal(listAmbiguousReminders(sql, { userId: 'u1', chatId: 'c1' }).length, 1);

  const retryCmd = parseTelegramReminderCommand('/remind retry rem-amb-1');
  assert.equal(retryCmd.action, 'resolve');
  assert.equal(retryCmd.resolution, 'retry');
  const cancelCmd = parseTelegramReminderCommand('/remind cancel rem-amb-1');
  assert.equal(cancelCmd.action, 'resolve');
  assert.equal(cancelCmd.resolution, 'cancel');

  let out = '';
  const listRes = await executeTelegramLifeCommand({
    cmdPlane: { handled: true, command: 'reminders', pendingAsync: true, parsed: parseTelegramReminderCommand('/reminders', { now }), rawText: '/reminders' },
    doState: { ctx: { storage: { sql } } },
    userId: 'u1', chatId: 'c1', text: '/reminders',
    deps: { now, sendReply: async (_e, _c, t) => { out = t; return true; } },
  });
  assert.equal(listRes.ok, true);
  assert.match(out, /Needs your review/);
  assert.match(out, /rem-amb-1/);

  const retried = resolveAmbiguousReminder(sql, { userId: 'u1', chatId: 'c1', id: 'rem-amb-1', resolution: 'retry', now: now + 5000 });
  assert.equal(retried.ok, true);
  assert.equal(retried.status, 'pending');
});

test('FIX-09 & FIX-10: earliestReminderWakeMs includes sending expiry; retry_after 90s and 125-chat fairness honored', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const now = 1_766_560_000_000;
  createReminder(sql, { now, id: 'rem-send-1', userId: 'u1', chatId: 'c1', text: 'Stuck', dueAt: now + 1_000, explicitCommand: true });
  sql.exec("UPDATE telegram_reminders SET status='sending', updated_at=? WHERE id='rem-send-1'", now);
  assert.equal(earliestReminderWakeMs(sql), now + REMINDER_STUCK_SENDING_MS);

  // 429 retry_after 90s
  createReminder(sql, { now, id: 'rem-429', userId: 'u2', chatId: 'c2', text: 'Rate limited', dueAt: now - 1000, explicitCommand: true });
  const flushed = await flushDueTelegramReminders({
    doState: { ctx: { storage: { sql } } },
    now,
    limit: 5,
    sendReply: async (_e, cid) => cid === 'c2' ? { ok: false, status: 429, retryAfterSec: 90 } : { ok: true },
  });
  assert.equal(flushed.retried, 1);
  const row = sql.exec("SELECT next_retry_at FROM telegram_reminders WHERE id='rem-429'").toArray()[0];
  assert.equal(Number(row.next_retry_at), now + 90_000);

  // 125-chat round-robin fairness: heavy user with 50 rows must not starve other chats.
  const rows = [];
  for (let i = 0; i < 50; i += 1) rows.push({ id: `heavy-${i}`, chat_id: 'heavy' });
  for (let c = 0; c < 124; c += 1) rows.push({ id: `u-${c}`, chat_id: `chat-${c}` });
  const picked = fairPickRemindersByChat(rows, 25);
  assert.equal(picked.length, 25);
  assert.equal(new Set(picked.map((r) => r.chat_id)).size, 25);
});

test('FIX-11: outbox artifact contract exposes 512 KiB cap and skips delivered parts', () => {
  assert.equal(MAX_PERSIST_BYTES, 524288);
  const over = describeOutboxArtifactContract({ part: 2, filename: 'big.bin', byteLength: 524289, persisted: false, sha256: 'abc' });
  assert.equal(over.status, 'oversized_requires_resubmit');
  assert.equal(over.max_persist_bytes, 524288);

  const filtered = filterUndeliveredArtifactParts([
    { part: 1, filename: 'ok.txt', byteLength: 100, persisted: true, status: 'pending', sha256: 's1' },
    { part: 2, filename: 'big.bin', byteLength: 524289, persisted: false, status: 'pending', sha256: 's2' },
    { part: 3, filename: 'todo.txt', byteLength: 200, persisted: true, status: 'pending', sha256: 's3' },
  ], ['s1']);
  assert.equal(filtered.skipped.length, 1);
  assert.equal(filtered.oversized.length, 1);
  assert.equal(filtered.remaining.length, 1);
  assert.equal(filtered.remaining[0].part, 3);
});

test('Telegram /demo works publicly in EN and AR without LLM or account', () => {
  const en = resolveTelegramCommandPlane('/demo', { isOwner: false, arabic: false });
  assert.equal(en.handled, true);
  assert.equal(en.command, 'demo');
  assert.match(en.text, /demo\.mjs/);
  const ar = resolveTelegramCommandPlane('/demo', { isOwner: false, arabic: true });
  assert.equal(ar.handled, true);
  assert.equal(ar.command, 'demo');
  assert.match(ar.text, /جولة سريعة/);
});
