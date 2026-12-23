// Wave 8A tests: GL-01 (BridgeState reminder RPCs), GL-02 (live alarm() scheduling & flushing),
// GL-03 (per-user active reminder cap = 20, clamped 1..50), GL-04 (/mydata export includes reminders).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  MAX_ACTIVE_REMINDERS_PER_USER,
  createReminder,
  deleteReminder,
  ensureRemindersSchema,
  listReminders,
} from '../src/telegram-reminders.mjs';
import { exportClientPrivacyData as exportPrivacyStore } from '../src/client-privacy-store.mjs';
import { exportClientPrivacyData as exportPrivacyMaint } from '../src/worker-quota-maintenance.mjs';
import { executeTelegramLifeCommand } from '../src/telegram-life-handlers.mjs';
import { handleIngress } from '../src/ingress.mjs';

const workerParitySrc = fs.readFileSync(path.resolve('test/worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.resolve('src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

function makeDoSqlShim(db) {
  let writes = 0;
  return {
    get writes() { return writes; },
    exec(query, ...params) {
      const isSelect = /^\s*SELECT\b/i.test(query);
      if (!isSelect && !/^\s*PRAGMA\b/i.test(query)) writes += 1;
      const stmt = db.prepare(query);
      if (isSelect || /^\s*PRAGMA\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const info = stmt.run(...params);
      return { toArray: () => [], rowsWritten: Number(info.changes ?? 0), changes: Number(info.changes ?? 0) };
    },
  };
}

function makeTelegramReq(text, { seq, userId = 55001, chatId = 55001, secret = 'fake-only' }) {
  return new Request('https://fixture.invalid/webhooks/telegram', {
    method: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': secret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      update_id: seq,
      message: {
        message_id: seq,
        date: Math.floor(Date.now() / 1000),
        from: { id: userId, first_name: 'Guest', language_code: 'en' },
        chat: { type: 'private', id: chatId },
        text,
      },
    }),
  });
}

// ---- GL-01: BridgeState reminder RPCs ----

test('GL-01: BridgeState exposes createReminder/listReminders/deleteReminder RPCs and works via RPC-only DO stub', async () => {
  const rig = createDoHarness({ TELEGRAM_BOT_TOKEN: 'fake-tok' });
  try {
    const s = rig.doInstance;
    assert.equal(typeof s.createReminder, 'function');
    assert.equal(typeof s.listReminders, 'function');
    assert.equal(typeof s.deleteReminder, 'function');

    // Simulate production Cloudflare Worker DO stub: RPC methods only, no raw sql property.
    const rpcOnlyStub = {
      fetch: async () => new Response('ok'),
      createReminder: (payload) => s.createReminder(payload),
      listReminders: (payload) => s.listReminders(payload),
      deleteReminder: (payload) => s.deleteReminder(payload),
    };

    const now = Date.now();
    const replies = [];
    const sendReply = async (_e, _c, t) => { replies.push(t); return true; };

    // Create via executeTelegramLifeCommand over RPC-only stub
    const createRes = await executeTelegramLifeCommand({
      cmdPlane: {
        handled: true,
        command: 'remind',
        pendingAsync: true,
        parsed: {
          command: 'remind',
          action: 'create',
          text: 'check reactor',
          dueAt: now + 600_000,
          scheduleLabel: 'in 10m',
          explicitCommand: true,
        },
      },
      env: {},
      doState: rpcOnlyStub,
      userId: 'u-prod-1',
      chatId: '1001',
      isOwner: true,
      text: '/remind in 10m check reactor',
      deps: { sendReply, now },
    });
    assert.equal(createRes.ok, true);
    assert.ok(createRes.reminder?.id);

    // List via RPC-only stub
    const listRes = await executeTelegramLifeCommand({
      cmdPlane: { handled: true, command: 'reminders', pendingAsync: true, parsed: { command: 'reminders', action: 'list' } },
      env: {},
      doState: rpcOnlyStub,
      userId: 'u-prod-1',
      chatId: '1001',
      isOwner: true,
      text: '/reminders',
      deps: { sendReply, now },
    });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.reminders.length, 1);
    assert.equal(listRes.reminders[0].text, 'check reactor');

    // Delete via RPC-only stub
    const delRes = await executeTelegramLifeCommand({
      cmdPlane: {
        handled: true,
        command: 'remind',
        pendingAsync: true,
        parsed: { command: 'remind', action: 'delete', id: createRes.reminder.id },
      },
      env: {},
      doState: rpcOnlyStub,
      userId: 'u-prod-1',
      chatId: '1001',
      isOwner: true,
      text: `/remind delete ${createRes.reminder.id}`,
      deps: { sendReply, now },
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.equal(s.listReminders({ userId: 'u-prod-1', chatId: '1001' }).length, 0);

    // Never throw raw errors on malformed inputs
    assert.equal(s.createReminder(null).ok, false);
    assert.deepEqual(s.listReminders(null), []);
    assert.equal(s.deleteReminder(null).ok, false);
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- GL-02: Live alarm() scheduling & flushing ----

test('GL-02: BridgeState reconcileAlarm schedules next pending reminder and alarm() flushes due reminders once', async () => {
  const rig = createDoHarness({ TELEGRAM_BOT_TOKEN: 'fake-bot-token' });
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/sendMessage')) {
      sent.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    return Response.json({ ok: true, result: {} });
  };
  try {
    const s = rig.doInstance;
    const now = Date.now();

    // Fresh DB without telegram_reminders table: reconcileAlarm & alarm succeed cleanly with zero sends.
    await s.reconcileAlarm(now, null, { force: true });
    await s.alarm();
    assert.equal(sent.length, 0);

    // Create a reminder due soon (4s ahead, earlier than MAINTENANCE_ALARM_MS).
    const futureDue = now + 4_000;
    const created = s.createReminder({
      userId: 'u-alarm-1',
      chatId: '2002',
      text: 'ping catalyst valve',
      dueAt: futureDue,
      explicitCommand: true,
      now,
    });
    assert.equal(created.ok, true);
    await rig.flushWaitUntil();

    // Alarm must be scheduled near futureDue (well under 60s).
    const scheduledAt = await s.ctx.storage.getAlarm();
    assert.ok(scheduledAt != null, 'expected DO alarm to be scheduled');
    assert.ok(scheduledAt <= futureDue + 500, `expected alarm <= ${futureDue + 500}, got ${scheduledAt}`);

    // Before due time: alarm() sends nothing and leaves reminder pending.
    await s.alarm();
    assert.equal(sent.length, 0);
    assert.equal(s.listReminders({ userId: 'u-alarm-1', chatId: '2002' }).length, 1);

    // Make reminder due now and run alarm(): must send once and mark fired.
    rig.db.prepare('UPDATE telegram_reminders SET due_at = ? WHERE id = ?').run(Date.now() - 1000, created.reminder.id);
    await s.alarm();
    assert.equal(sent.length, 1);
    assert.equal(String(sent[0].chat_id), '2002');
    assert.match(sent[0].text, /ping catalyst valve/);
    assert.equal(s.listReminders({ userId: 'u-alarm-1', chatId: '2002' }).length, 0);

    // Re-running alarm() must not resend fired reminders.
    await s.alarm();
    assert.equal(sent.length, 1);

    // Schedule another reminder due in 10s, verify reconcileAlarm picks it up even with no token guard issues.
    const nextDue = Date.now() + 10_000;
    s.createReminder({
      userId: 'u-alarm-1',
      chatId: '2002',
      text: 'second ping',
      dueAt: nextDue,
      explicitCommand: true,
      now: Date.now(),
    });
    await s.reconcileAlarm(Date.now(), null, { force: true });
    const nextAlarm = await s.ctx.storage.getAlarm();
    assert.ok(nextAlarm != null && nextAlarm <= nextDue + 500);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('GL-02: without TELEGRAM_BOT_TOKEN, alarm() preserves pending due reminders instead of dropping them', async () => {
  const rig = createDoHarness({});
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; return Response.json({ ok: true }); };
  try {
    const s = rig.doInstance;
    const now = Date.now();
    const r = s.createReminder({
      userId: 'u-notok',
      chatId: '3003',
      text: 'keep me safe',
      dueAt: now + 5_000,
      explicitCommand: true,
      now,
    });
    assert.equal(r.ok, true);
    rig.db.prepare('UPDATE telegram_reminders SET due_at = ? WHERE id = ?').run(now - 5_000, r.reminder.id);
    await s.alarm();
    assert.equal(fetchCalls, 0);
    assert.equal(s.listReminders({ userId: 'u-notok', chatId: '3003' }).length, 1);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- GL-03: Per-user active reminder cap ----

test('GL-03: createReminder enforces MAX_ACTIVE_REMINDERS_PER_USER=20 (60 attempts -> 20 saved) and clamps maxPerUser 1..50', () => {
  assert.equal(MAX_ACTIVE_REMINDERS_PER_USER, 20);
  const db = new DatabaseSync(':memory:');
  ensureRemindersSchema(db);
  const now = Date.now();

  let created = 0;
  const errors = [];
  for (let i = 0; i < 60; i += 1) {
    const r = createReminder(db, {
      userId: 'guest-spammer-1',
      chatId: `chat-spam-${i % 3}`, // even across multiple chats!
      text: `spam reminder #${i}`,
      dueAt: now + (i + 1) * 60_000,
      isGuest: true,
      explicitCommand: true,
      now,
    });
    if (r.ok) created += 1;
    else errors.push(r);
  }
  assert.equal(created, 20);
  assert.equal(errors.length, 40);
  assert.equal(errors[0].error, 'reminder_limit_exceeded');
  assert.equal(errors[0].reason, 'reminder_limit_exceeded');
  assert.equal(errors[0].limit, 20);

  // Another user is unaffected
  const other = createReminder(db, {
    userId: 'other-user',
    chatId: 'chat-other',
    text: 'legit reminder',
    dueAt: now + 60_000,
    isGuest: true,
    explicitCommand: true,
    now,
  });
  assert.equal(other.ok, true);

  // Deleting one frees a slot for guest-spammer-1
  const firstRow = db.prepare("SELECT id, chat_id FROM telegram_reminders WHERE user_id='guest-spammer-1' LIMIT 1").get();
  assert.equal(deleteReminder(db, { userId: 'guest-spammer-1', chatId: firstRow.chat_id, id: firstRow.id }).deleted, true);
  const refill = createReminder(db, {
    userId: 'guest-spammer-1',
    chatId: 'chat-spam-0',
    text: 'refill ok',
    dueAt: now + 120_000,
    isGuest: true,
    explicitCommand: true,
    now,
  });
  assert.equal(refill.ok, true);

  // Custom maxPerUser clamping: 0 -> 1, 999 -> 50
  const dbClamp = new DatabaseSync(':memory:');
  const r1 = createReminder(dbClamp, { userId: 'c1', chatId: 'ch1', text: 'a', dueAt: now + 60_000, maxPerUser: 0, explicitCommand: true, now });
  const r2 = createReminder(dbClamp, { userId: 'c1', chatId: 'ch1', text: 'b', dueAt: now + 60_000, maxPerUser: 0, explicitCommand: true, now });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.limit, 1);

  let highCount = 0;
  for (let i = 0; i < 60; i += 1) {
    const r = createReminder(dbClamp, { userId: 'c2', chatId: 'ch2', text: `h${i}`, dueAt: now + (i + 1) * 60_000, maxPerUser: 999, explicitCommand: true, now });
    if (r.ok) highCount += 1;
    else assert.equal(r.limit, 50);
  }
  assert.equal(highCount, 50);
});

// ---- GL-04: GDPR /mydata export completeness ----

test('GL-04: exportClientPrivacyData includes telegram_reminders in both stores and keeps empty users {}', () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeDoSqlShim(db);

  // Missing tables -> {}
  assert.deepEqual(exportPrivacyStore(sql, 'u1', 'c1'), {});
  assert.deepEqual(exportPrivacyMaint(sql, 'u1', 'c1'), {});

  // Reminders table exists, user has 0 rows -> {}
  ensureRemindersSchema(sql);
  assert.deepEqual(exportPrivacyStore(sql, 'u1', 'c1'), {});
  assert.deepEqual(exportPrivacyMaint(sql, 'u1', 'c1'), {});

  const now = Date.now();
  createReminder(sql, { id: 'rem-u1', userId: 'u1', chatId: 'c1', text: 'export me', dueAt: now + 60_000, isGuest: true, explicitCommand: true, now });
  createReminder(sql, { id: 'rem-u2', userId: 'u2', chatId: 'c2', text: 'not yours', dueAt: now + 60_000, isGuest: true, explicitCommand: true, now });

  const expStore = exportPrivacyStore(sql, 'u1', 'c1');
  assert.equal(expStore.user_id, 'u1');
  assert.equal(expStore.reminders.length, 1);
  assert.equal(expStore.reminders[0].id, 'rem-u1');
  assert.equal(expStore.reminders[0].text, 'export me');

  const expMaint = exportPrivacyMaint(sql, 'u1', 'c1');
  assert.equal(expMaint.user_id, 'u1');
  assert.equal(expMaint.reminders.length, 1);
  assert.equal(expMaint.reminders[0].id, 'rem-u1');

  // Empty user still exports {}
  assert.deepEqual(exportPrivacyStore(sql, 'nobody', 'c0'), {});
  assert.deepEqual(exportPrivacyMaint(sql, 'nobody', 'c0'), {});
});

test('GL-04: /mydata export over Telegram webhook returns reminders for a guest with no profile row', async () => {
  const te = {
    TELEGRAM_WEBHOOK_SECRET: 'fake-only',
    TELEGRAM_BOT_TOKEN: 'fake-only',
    TELEGRAM_ALLOWED_CHAT_IDS: '9999',
    TELEGRAM_ALLOW_PUBLIC_USERS: '1',
  };
  const rig = createDoHarness(te);
  const doState = rig.doInstance;
  doState.setControlMode('RUNNING');
  const env = { ...te, BRIDGE_STATE: { getByName: () => doState } };

  const replies = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, opt) => {
    if (String(u).endsWith('sendMessage')) replies.push(JSON.parse(opt.body).text);
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  try {
    // Guest has 0 rows -> {}
    await handleIngress(makeTelegramReq('/mydata export', { seq: 1 }), env);
    await rig.flushWaitUntil();
    assert.match(replies.at(-1), /\{\}\s*$/);
    replies.length = 0;

    // Guest creates a reminder explicitly (no profile row)
    const r = doState.createReminder({
      userId: '55001',
      chatId: '55001',
      text: 'guest gdpr export check',
      dueAt: Date.now() + 600_000,
      isGuest: true,
      explicitCommand: true,
    });
    assert.equal(r.ok, true);

    // /mydata export must include that reminder (not wipe to {})
    await handleIngress(makeTelegramReq('/mydata export', { seq: 2 }), env);
    await rig.flushWaitUntil();
    const jsonText = replies.at(-1).split('\n').slice(1).join('\n');
    const parsed = JSON.parse(jsonText);
    assert.equal(parsed.user_id, '55001');
    assert.ok(Array.isArray(parsed.reminders));
    assert.equal(parsed.reminders.length, 1);
    assert.equal(parsed.reminders[0].text, 'guest gdpr export check');
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});
