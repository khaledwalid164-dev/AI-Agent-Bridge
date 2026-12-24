import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { extractTelegramRetryAfterSec, sendTelegramText } from '../src/reply-delivery.mjs';
import {
  DEFAULT_REMINDER_PER_CHAT_PACE_MS,
  claimReminderWithLease,
  createReminder,
  earliestReminderWakeMs,
  ensureRemindersSchema,
  listDuePendingReminders,
  markReminderFired,
  markReminderSendFailed,
  selectAndPaceRemindersForFlush,
} from '../src/telegram-reminders.mjs';

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(?:SELECT|PRAGMA)\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      const res = stmt.run(...params);
      return { rowsWritten: Number(res.changes ?? 0), changes: Number(res.changes ?? 0), toArray: () => [] };
    },
  };
}

test('extractTelegramRetryAfterSec handles 503 numeric header, HTTP-date, JSON body, 429, max, cap, and non-retryable', () => {
  const now = 1_766_560_000_000;
  assert.equal(extractTelegramRetryAfterSec({ status: 503, headers: new Headers({ 'Retry-After': '90' }) }, {}, now), 90);
  const futureDate = new Date(now + 90_000).toUTCString();
  assert.equal(extractTelegramRetryAfterSec({ status: 503, headers: new Headers({ 'Retry-After': futureDate }) }, {}, now), 90);
  assert.equal(extractTelegramRetryAfterSec({ status: 503 }, { parameters: { retry_after: 90 } }, now), 90);
  assert.equal(extractTelegramRetryAfterSec({ status: 503, headers: new Headers({ 'Retry-After': '45' }) }, { parameters: { retry_after: 90 } }, now), 90);
  assert.equal(extractTelegramRetryAfterSec({ status: 429, headers: new Headers({ 'Retry-After': '90' }) }, {}, now), 90);
  assert.equal(extractTelegramRetryAfterSec({ status: 503, headers: new Headers({ 'Retry-After': '10000' }) }, {}, now), 3600);
  const farFutureDate = new Date(now + 9_000_000).toUTCString();
  assert.equal(extractTelegramRetryAfterSec({ status: 503, headers: new Headers({ 'Retry-After': farFutureDate }) }, {}, now), 3600);
  assert.equal(extractTelegramRetryAfterSec({ status: 200, headers: new Headers({ 'Retry-After': '90' }) }, {}, now), null);
  assert.equal(extractTelegramRetryAfterSec({ status: 400, headers: new Headers({ 'Retry-After': '90' }) }, {}, now), null);
  assert.equal(extractTelegramRetryAfterSec({ status: 403, headers: new Headers({ 'Retry-After': '90' }) }, {}, now), null);
});

test('sendTelegramText propagates retryAfterSec=90 on HTTP 503 header, 503 JSON, and 429', async () => {
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: 'Service Unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'retry-after': '90' },
    });
    const rHdr = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'test-token' }, { chatId: '1', text: 'hi' });
    assert.equal(rHdr.ok, false);
    assert.equal(rHdr.status, 503);
    assert.equal(rHdr.retryAfterSec, 90);
    assert.equal(rHdr.permanent, false);

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: 'Busy', parameters: { retry_after: 90 } }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    });
    const rJson = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'test-token' }, { chatId: '1', text: 'hi' });
    assert.equal(rJson.ok, false);
    assert.equal(rJson.status, 503);
    assert.equal(rJson.retryAfterSec, 90);
    assert.equal(rJson.permanent, false);

    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 90 } }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
    const r429 = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'test-token' }, { chatId: '1', text: 'hi' });
    assert.equal(r429.ok, false);
    assert.equal(r429.status, 429);
    assert.equal(r429.retryAfterSec, 90);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('markReminderSendFailed honors retryAfterSec=90 on 503 (schedules +90000ms, not +30000ms)', () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const now = 1_766_560_000_000;
  const created = createReminder(sql, { now, id: 'rem-503', userId: 'u1', chatId: 'c1', text: 'Ping', dueAt: now, explicitCommand: true });
  assert.equal(created.ok, true);
  const claim = claimReminderWithLease(sql, { id: 'rem-503', now, expectedDueAt: now });
  assert.equal(claim.claimed, true);
  const fail = markReminderSendFailed(sql, { id: 'rem-503', now, leaseGeneration: claim.leaseGeneration, retryAfterSec: 90, permanent: false });
  assert.equal(fail.status, 'pending');
  assert.equal(fail.nextRetryAt, now + 90_000);
  const row = sql.exec("SELECT next_retry_at FROM telegram_reminders WHERE id='rem-503'").toArray()[0];
  assert.equal(Number(row.next_retry_at), now + 90_000);
});

test('PACE-20: 20 due reminders in one chat fire at 20 distinct timestamps spaced >= 1000ms with retry_count=0', () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const t0 = 1_766_560_000_000;
  for (let i = 0; i < 20; i += 1) {
    const res = createReminder(sql, { now: t0, id: `p20-${i}`, userId: 'u1', chatId: 'one-chat', text: `Msg ${i}`, dueAt: t0 + i, explicitCommand: true });
    assert.equal(res.ok, true);
  }
  const firedAt = [];
  let clock = t0 + 50;
  for (let tick = 0; tick < 30; tick += 1) {
    const due = listDuePendingReminders(sql, { now: clock, limit: 50 });
    if (!due.length) {
      const next = earliestReminderWakeMs(sql);
      if (next === null) break;
      clock = next;
      continue;
    }
    const { picked, deferred, nextWakeMs } = selectAndPaceRemindersForFlush(sql, due, { now: clock, limit: 25, perChatPaceMs: DEFAULT_REMINDER_PER_CHAT_PACE_MS });
    assert.equal(picked.length, 1);
    const claim = claimReminderWithLease(sql, { id: picked[0].id, now: clock, expectedDueAt: picked[0].due_at });
    assert.equal(claim.claimed, true);
    assert.equal(markReminderFired(sql, { id: picked[0].id, now: clock, leaseGeneration: claim.leaseGeneration }), true);
    if (tick === 0) {
      assert.equal(deferred, 19);
      assert.equal(nextWakeMs, clock + DEFAULT_REMINDER_PER_CHAT_PACE_MS);
      assert.equal(earliestReminderWakeMs(sql), clock + DEFAULT_REMINDER_PER_CHAT_PACE_MS);
    }
    firedAt.push(clock);
    const next = earliestReminderWakeMs(sql);
    if (next === null) break;
    clock = next;
  }
  assert.equal(firedAt.length, 20);
  for (let i = 1; i < firedAt.length; i += 1) {
    assert.ok(firedAt[i] - firedAt[i - 1] >= DEFAULT_REMINDER_PER_CHAT_PACE_MS, `gap ${i}: ${firedAt[i] - firedAt[i - 1]}`);
  }
  const states = sql.exec('SELECT status, retry_count FROM telegram_reminders').toArray();
  assert.equal(states.length, 20);
  assert.ok(states.every(r => r.status === 'fired' && Number(r.retry_count) === 0));
});

test('125-chat fairness picks 25 distinct chats immediately at t=0 and handles empty/zero pace', () => {
  const rows = [];
  for (let i = 0; i < 50; i += 1) rows.push({ id: `h-${i}`, chat_id: 'heavy' });
  for (let c = 0; c < 124; c += 1) rows.push({ id: `u-${c}`, chat_id: `chat-${c}` });
  const noopSql = { exec: () => ({ rowsWritten: 1, toArray: () => [] }) };
  const { picked } = selectAndPaceRemindersForFlush(noopSql, rows, { now: 1000, limit: 25, perChatPaceMs: 1000 });
  assert.equal(picked.length, 25);
  assert.equal(new Set(picked.map(r => r.chat_id)).size, 25);
  assert.deepEqual(selectAndPaceRemindersForFlush(null, [], { limit: 5 }), { picked: [], deferred: 0, nextWakeMs: null });
  assert.equal(selectAndPaceRemindersForFlush(null, [{ id: 'a', chat_id: '1' }], { perChatPaceMs: 0 }).deferred, 0);
});
