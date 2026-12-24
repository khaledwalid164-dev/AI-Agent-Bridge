// Wave 10-E tests: deep07 F22 (full 2026 DST sweep: 8 IANA zones x 2,190 = 17,520 checks),
// A09, A11, A13, A14, A15, I02, I03, I10, I11, I12, I13, plus Windows-safe K01-K04 & J01-J05.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  clearLifeRateLimits,
  executeTelegramLifeCommand,
  flushDueTelegramReminders,
  isLifeRateLimitExempt,
} from '../src/telegram-life-handlers.mjs';
import {
  REMINDER_RETRY_BASE_MS,
  countReminders,
  createReminder,
  ensureRemindersSchema,
  listReminders,
  parseNaturalReminderExpression,
  parseTelegramReminderCommand,
} from '../src/telegram-reminders.mjs';
import {
  fetchHolidays,
  formatPublicApiResult,
} from '../src/public-apis-toolkit.mjs';
import {
  TELEGRAM_INBOX_LEASE_MS,
  drainTelegramInboxRows,
} from '../src/telegram-inbox.mjs';
import { drainTelegramInbox, handleIngress } from '../src/ingress.mjs';

const workerParitySrc = fs.readFileSync(path.resolve('test/worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.resolve('src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

const TE = {
  TELEGRAM_WEBHOOK_SECRET: 'fake-only',
  TELEGRAM_BOT_TOKEN: 'fake-only',
  TELEGRAM_ALLOWED_CHAT_IDS: '9999',
  TELEGRAM_ALLOW_PUBLIC_USERS: '1',
};

function makeTgUpdate(id, text, { userId = 47821, chatId = 47821, dateSec = Math.floor(Date.now() / 1000), threadId = null, chatType = 'private' } = {}) {
  return {
    update_id: id,
    message: {
      message_id: id,
      from: { id: userId, first_name: 'Synthetic', language_code: 'en' },
      chat: { type: chatType, id: chatId, ...(chatType === 'supergroup' && threadId != null ? { is_forum: true } : {}) },
      date: dateSec,
      ...(threadId != null ? { is_topic_message: true, message_thread_id: threadId } : {}),
      text,
    },
  };
}

function makeTgReq(update) {
  return new Request('https://fixture.invalid/webhooks/telegram', {
    method: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': TE.TELEGRAM_WEBHOOK_SECRET,
      'content-type': 'application/json',
    },
    body: JSON.stringify(update),
  });
}

// ---- F22: Full 2026 DST sweep (8 IANA zones x 2,190 timestamps = 17,520 checks) ----

test('F22: 2026 DST sweep across 8 IANA zones (17,520 checks) resolves valid times exactly, rejects nonexistent gap times with no dueAt, and picks the earlier fold deterministically', () => {
  const zones = [
    'Africa/Cairo',
    'Europe/Berlin',
    'America/New_York',
    'Asia/Kolkata',
    'Australia/Sydney',
    'Pacific/Auckland',
    'Australia/Lord_Howe',
    'Asia/Kathmandu',
  ];
  const hours = ['00:30', '01:30', '02:15', '03:30', '09:00', '23:45'];
  let totalChecked = 0;
  let totalGaps = 0;
  let totalAmbiguous = 0;

  for (const zone of zones) {
    const f = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    const wall = (ts) => {
      const p = Object.fromEntries(f.formatToParts(ts).map(x => [x.type, x.value]));
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
    };

    for (let j = 0; j < 365; j += 1) {
      const t = Date.UTC(2026, 0, 1, 8, 0) + j * 86_400_000;
      const ymd = new Date(Date.parse(`${wall(t).slice(0, 10)}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      for (const hh of hours) {
        const wanted = `${ymd} ${hh}`;
        const parsed = parseNaturalReminderExpression(`tomorrow ${hh} TEST`, { timeZone: zone, now: t });
        totalChecked += 1;

        const approx = Date.parse(`${ymd}T${hh}:00Z`);
        const matches = [];
        for (let m = -14 * 60; m <= 14 * 60; m += 15) {
          const cand = approx + m * 60_000;
          if (wall(cand) === wanted) matches.push(cand);
        }

        if (matches.length === 0) {
          totalGaps += 1;
          assert.equal(parsed?.error, 'dst_nonexistent_time', `Expected gap rejection for ${zone} ${wanted}`);
          assert.equal(parsed?.dueAt, undefined, `Gap time must not return dueAt for ${zone} ${wanted}`);
          assert.equal(Object.hasOwn(parsed ?? {}, 'dueAt'), false, `Gap time must omit dueAt entirely for ${zone} ${wanted}`);
        } else {
          assert.ok(Number.isFinite(parsed?.dueAt), `Expected finite dueAt for ${zone} ${wanted}, got ${JSON.stringify(parsed)}`);
          assert.equal(wall(parsed.dueAt), wanted, `Wall clock mismatch for ${zone} ${wanted}`);
          if (matches.length > 1) {
            totalAmbiguous += 1;
            assert.equal(parsed.dueAt, matches[0], `Expected earlier fold occurrence for ${zone} ${wanted}`);
            assert.equal(parsed.dstAmbiguous, true, `Expected dstAmbiguous flag for ${zone} ${wanted}`);
          }
        }
      }
    }
  }

  assert.equal(totalChecked, 8 * 365 * 6);
  assert.equal(totalGaps, 6);
  assert.ok(totalAmbiguous >= 4, `Expected multiple fall-back ambiguous times, got ${totalAmbiguous}`);
});

// ---- P06 (semantic): holiday truncation shows both visible count and total count ----

test('P06 (semantic): holidays report shown count and total count in the localized truncation note', async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({
    name: `Holiday ${i + 1}`,
    date: `2026-01-${String(i + 1).padStart(2, '0')}`,
  }));
  const result = await fetchHolidays({ countryCode: 'EG', year: 2026 }, {
    fetchImpl: async () => Response.json(twelve),
  });
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 8);
  assert.equal(result.totalCount, 12);
  assert.equal(result.truncated, true);
  const formatted = formatPublicApiResult(result);
  assert.match(formatted, /Showing 8 of 12 holidays/);
  const spokenNumbers = formatted.match(/\b(8|12)\b/g) ?? [];
  assert.ok(spokenNumbers.includes('8') && spokenNumbers.includes('12'), 'Expected both shown and total counts');
});

// ---- X02 (semantic): default 30s retry backoff under a fake clock ----

test('X02 (semantic): failed reminder retries after the default 30s backoff on a fake clock and succeeds once due', async () => {
  const db = new DatabaseSync(':memory:');
  const realNow = Date.now;
  let clock = 2_000_000;
  Date.now = () => clock;
  try {
    assert.ok(createReminder(db, {
      userId: 'x02',
      chatId: 'c02',
      text: 'RETRY_30S',
      dueAt: clock + 1_000,
      explicitCommand: true,
      now: clock,
    }).ok);
    assert.equal(REMINDER_RETRY_BASE_MS, 30_000);
    clock += 2_000;
    const first = await flushDueTelegramReminders({
      doState: db,
      sendReply: async () => false,
    });
    assert.equal(first.retried, 1);
    const retryRow = db.prepare('SELECT status, retry_count, next_retry_at FROM telegram_reminders').get();
    assert.equal(retryRow.status, 'pending');
    assert.equal(retryRow.retry_count, 1);
    assert.equal(retryRow.next_retry_at, clock + 30_000);

    let attempts = 0;
    clock += 29_999;
    const tooEarly = await flushDueTelegramReminders({
      doState: db,
      sendReply: async () => { attempts += 1; return true; },
    });
    assert.equal(attempts, 0);
    assert.equal(tooEarly.fired, 0);

    clock += 1;
    const retried = await flushDueTelegramReminders({
      doState: db,
      sendReply: async () => { attempts += 1; return true; },
    });
    assert.equal(attempts, 1);
    assert.equal(retried.fired, 1);
    assert.equal(retried.delivered, 1);
    assert.equal(db.prepare('SELECT status FROM telegram_reminders').get().status, 'fired');
  } finally {
    Date.now = realNow;
  }
});

// ---- A09: Alarm schedule failure surfaced & reconciled on next wake ----

test('A09: setAlarm() failure warns alarm_schedule_failed instead of claiming saved and reconciles on the next listReminders call', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) sent.push(JSON.parse(o.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  try {
    rig.resetAlarm();
    const origSetAlarm = s.ctx.storage.setAlarm;
    let faults = 0;
    s.ctx.storage.setAlarm = async () => { faults += 1; throw new Error('mock storage busy'); };

    const res = await handleIngress(makeTgReq(makeTgUpdate(101, '/remind in 1m RED')), env);
    assert.equal(res.status, 200);
    await rig.flushWaitUntil();

    assert.ok(faults > 0);
    assert.equal(await rig.getAlarm(), null);
    assert.match(sent[0], /alarm_schedule_failed/i);
    assert.doesNotMatch(sent[0], /saved/i);

    // Restore setAlarm; next listReminders reconciles the dirty alarm automatically.
    s.ctx.storage.setAlarm = origSetAlarm;
    s.listReminders({ userId: '47821', chatId: '47821' });
    await rig.flushWaitUntil();
    assert.ok(await rig.getAlarm() != null, 'Expected dirty reminder alarm to reconcile on next wake/request');
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- A11 + I13: Preserve Telegram forum message_thread_id ----

test('A11 & I13: forum message_thread_id is preserved at creation and passed on delivery (including legacy table migration)', async () => {
  // Verify additive migration on a legacy table missing thread_id.
  const legacyDb = new DatabaseSync(':memory:');
  legacyDb.exec(`
    CREATE TABLE telegram_reminders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, chat_id TEXT NOT NULL, text TEXT NOT NULL,
      due_at INTEGER NOT NULL, created_at INTEGER NOT NULL, is_guest INTEGER NOT NULL DEFAULT 0,
      explicit_command INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'pending', fired_at INTEGER
    );
  `);
  ensureRemindersSchema(legacyDb);
  const cols = new Set(legacyDb.prepare('PRAGMA table_info(telegram_reminders)').all().map(c => c.name));
  assert.ok(cols.has('thread_id'));

  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s }, TELEGRAM_ALLOWED_CHAT_IDS: '-10044600' };
  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) calls.push(JSON.parse(o.body));
    return Response.json({ ok: true, result: { message_id: calls.length } });
  };
  try {
    const upd = makeTgUpdate(816, '/remind in 1m TOPICTEST', {
      userId: 9999,
      chatId: -10044600,
      threadId: 77,
      chatType: 'supergroup',
    });
    const res = await handleIngress(makeTgReq(upd), env);
    assert.equal(res.status, 200);
    await rig.flushWaitUntil();

    assert.equal(calls[0].message_thread_id, 77);
    const due = rig.db.prepare('SELECT due_at, thread_id FROM telegram_reminders').get();
    assert.equal(due.thread_id, 77);

    const realNow = Date.now;
    Date.now = () => due.due_at + 1000;
    try {
      rig.resetAlarm();
      await s.alarm();
      await rig.flushWaitUntil();
    } finally {
      Date.now = realNow;
    }
    const delivered = calls.slice(1).find(c => c.text?.includes('TOPICTEST'));
    assert.ok(delivered, 'Expected reminder delivery');
    assert.equal(delivered.message_thread_id, 77);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- A13: /reminders pagination & total count ----

test('A13: /reminders reports total count and paginates beyond 20 reminders', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) sent.push(JSON.parse(o.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  try {
    const future = Date.now() + 60_000;
    for (let i = 0; i < 26; i += 1) {
      assert.equal(createReminder(s.ctx.storage.sql, {
        userId: 47821,
        chatId: 47821,
        text: `OLD${i}`,
        dueAt: future + i,
        maxPerUser: 50,
        explicitCommand: true,
      }).ok, true);
    }
    assert.equal(countReminders(s.ctx.storage.sql, { userId: 47821, chatId: 47821 }), 26);
    assert.equal(listReminders(s.ctx.storage.sql, { userId: 47821, chatId: 47821, limit: 20, offset: 20 }).length, 6);

    await handleIngress(makeTgReq(makeTgUpdate(201, '/reminders')), env);
    await rig.flushWaitUntil();
    const head1 = sent[0].split('\n')[0];
    assert.match(head1, /Showing 1–20 of 26/i);
    assert.match(head1, /\/reminders page 2/i);

    await handleIngress(makeTgReq(makeTgUpdate(202, '/reminders page 2')), env);
    await rig.flushWaitUntil();
    const head2 = sent[1].split('\n')[0];
    assert.match(head2, /Showing 21–26 of 26/i);
    assert.match(sent[1], /OLD25/);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- A14 & A15: Honest DB error reporting (never "not found" or "no active reminders") ----

test('A14 & A15: SQLite delete/read failures return honest retry errors', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) sent.push(JSON.parse(o.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  try {
    await handleIngress(makeTgReq(makeTgUpdate(301, '/remind in 10m SINGLE')), env);
    await rig.flushWaitUntil();
    const id = rig.db.prepare('SELECT id FROM telegram_reminders').get().id;

    // A14: trigger aborts delete.
    rig.db.exec("CREATE TRIGGER nodelete BEFORE DELETE ON telegram_reminders BEGIN SELECT RAISE(ABORT,'retry later'); END");
    await handleIngress(makeTgReq(makeTgUpdate(302, `/remind delete ${id}`)), env);
    await rig.flushWaitUntil();
    assert.match(sent[1], /unable|retry|later/i);
    assert.doesNotMatch(sent[1], /not found/i);
    rig.db.exec('DROP TRIGGER nodelete');

    // A15: read throws error.
    const sql = s.ctx.storage.sql;
    const origExec = sql.exec.bind(sql);
    sql.exec = (q, ...p) => {
      if (/FROM telegram_reminders/i.test(q) && /ORDER BY due_at/i.test(q)) {
        throw new Error('temporary read failed');
      }
      return origExec(q, ...p);
    };
    try {
      await handleIngress(makeTgReq(makeTgUpdate(303, '/reminders')), env);
      await rig.flushWaitUntil();
    } finally {
      sql.exec = origExec;
    }
    assert.match(sent[2], /unable|retry|later/i);
    assert.doesNotMatch(sent[2], /no active reminders/i);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- I02: Durable inbox idempotency (fenced stale drain not double-counted) ----

test('I02: re-draining a fenced/already-completed inbox update counts at most one total effect across both drains (earlier + second = 1)', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  try {
    const t = Date.now();
    s.storeTelegramInboxUpdate(makeTgUpdate(1, 'HELLO'), t);
    let release;
    const paused = new Promise(r => { release = r; });
    let started;
    const ready = new Promise(r => { started = r; });
    const first = drainTelegramInboxRows(s, t, async () => { started(); await paused; });
    await ready;
    const second = await drainTelegramInboxRows(s, t + TELEGRAM_INBOX_LEASE_MS + 1, async () => {});
    release();
    const earlier = await first;
    assert.equal(earlier + second, 1);
    assert.equal(rig.db.prepare('SELECT COUNT(*) n FROM telegram_inbox').get().n, 0);
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- I03: /mydata delete purges queued inbox reminders & fences erasure watermark ----

function countTable(db, table) {
  return db.prepare('SELECT COUNT(*) n FROM sqlite_master WHERE type=\'table\' AND name=?').get(table).n
    ? db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n
    : 0;
}

test('I03: /mydata delete purges queued durable-inbox reminder commands and blocks post-delete execution', async () => {
  clearLifeRateLimits();
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, result: { message_id: 1 } });
  try {
    const t = Date.now();
    s.storeTelegramInboxUpdate(makeTgUpdate(401, '/remind in 2h QUEUED_BEFORE_ERASE'), t - 100);
    await handleIngress(makeTgReq(makeTgUpdate(402, '/mydata delete')), env);
    await rig.flushWaitUntil();
    assert.equal(countTable(rig.db, 'telegram_inbox'), 0);

    await drainTelegramInbox(env, s, t + 5000);
    await rig.flushWaitUntil();
    assert.equal(countTable(rig.db, 'telegram_reminders'), 0);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- I10: Cancel/delete & privacy commands exempt from life rate limit ----

test('I10: cancel/delete and privacy commands are exempt from life-command rate limits', async () => {
  clearLifeRateLimits();
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'remind', parsed: { action: 'delete' } }), true);
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'reminders', parsed: { action: 'delete' } }), true);
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'mydata', action: 'delete' }), true);
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'mydata', action: 'export' }), true);
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'memory', action: 'off' }), true);
  assert.equal(isLifeRateLimitExempt({ handled: true, command: 'reminders', parsed: { action: 'list' } }), false);
  assert.equal(parseTelegramReminderCommand('/reminders cancel abc-123')?.action, 'delete');

  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) sent.push(JSON.parse(o.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  try {
    await handleIngress(makeTgReq(makeTgUpdate(501, '/remind in 10m TO_CANCEL')), env);
    await rig.flushWaitUntil();
    const id = rig.db.prepare('SELECT id FROM telegram_reminders').get().id;
    for (let j = 0; j < 11; j += 1) {
      await handleIngress(makeTgReq(makeTgUpdate(502 + j, '/reminders')), env);
    }
    await handleIngress(makeTgReq(makeTgUpdate(520, `/remind delete ${id}`)), env);
    await rig.flushWaitUntil();
    assert.match(sent.at(-1), /Deleted reminder/i);
    assert.equal(rig.db.prepare('SELECT COUNT(*) n FROM telegram_reminders').get().n, 0);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- I11: Durable inbox recovery after claimEvent crash ----

test('I11: durable inbox recovers reminder when claimEvent succeeded before crash', async () => {
  clearLifeRateLimits();
  const rig = createDoHarness({ ...TE, TELEGRAM_DURABLE_INBOX: '1' });
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) sent.push(JSON.parse(o.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  try {
    const t = Date.now();
    s.storeTelegramInboxUpdate(makeTgUpdate(771, '/remind in 10m KEPT'), t);
    s.claimDueTelegramInbox(t, 1);
    assert.equal(s.claimEvent('tg-update:771', 'telegram-update'), true);

    const n = await drainTelegramInbox({ ...TE, TELEGRAM_DURABLE_INBOX: '1' }, s, t + TELEGRAM_INBOX_LEASE_MS + 1);
    await rig.flushWaitUntil();
    assert.equal(n, 1);
    assert.equal(rig.db.prepare('SELECT COUNT(*) n FROM telegram_reminders').get().n, 1);
    assert.equal(rig.db.prepare('SELECT COUNT(*) n FROM telegram_inbox').get().n, 0);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- I12: Relative reminder delay anchored to message.date ----

test('I12: delayed inbox drain anchors relative reminder delay to Telegram message.date', async () => {
  const rig = createDoHarness({ ...TE, TELEGRAM_DURABLE_INBOX: '1' });
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: true, result: { message_id: 1 } });
  const realNow = Date.now;
  try {
    const t = Math.floor(realNow() / 1000) * 1000;
    const cmd = makeTgUpdate(782, '/remind in 1h HELLO', { dateSec: Math.floor(t / 1000) });
    s.storeTelegramInboxUpdate(cmd, t);
    Date.now = () => t + 30 * 60_000;
    await drainTelegramInbox({ ...TE, TELEGRAM_DURABLE_INBOX: '1' }, s, t + 30 * 60_000);
    await rig.flushWaitUntil();
    const dueAt = rig.db.prepare('SELECT due_at FROM telegram_reminders').get()?.due_at;
    assert.ok(dueAt != null);
    assert.ok(Math.abs(dueAt - (t + 3_600_000)) < 5_000, `Expected ~60m from message.date, got ${(dueAt - t) / 60_000}m`);
  } finally {
    Date.now = realNow;
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- K01-K04 & J01-J05: Windows-safe subprocess crash recovery ----

const SUBPROC_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const [kind, stage, folder, point] = process.argv.slice(2);
const href = (p) => pathToFileURL(path.resolve(p)).href;
const file = path.join(folder, 'disk.sqlite');
const head = fs.readFileSync('test/worker-parity.test.mjs', 'utf8')
  .split("\\ntest('")[0]
  .replaceAll("import('../src/", "import('" + href('src') + "/")
  .replace("new DatabaseSync(':memory:')", "new DatabaseSync(" + JSON.stringify(file) + ")");
assert.ok(head.includes(JSON.stringify(file)));
const { createDoHarness } = await import('data:text/javascript;base64,' + Buffer.from(head + '\\nexport { createDoHarness }').toString('base64'));

if (kind === 'cold') {
  const t = Date.parse('2026-12-21T00:00:00Z');
  Date.now = () => stage === 'seed' ? t : (stage === 'first' ? t + 50000 : t + 600000);
  const r = createDoHarness({ TELEGRAM_BOT_TOKEN: 'only-fixture' });
  const s = r.doInstance;
  s.setControlMode('RUNNING');
  await r.flushWaitUntil();
  if (stage === 'seed') {
    for (let i = 1; i <= 31; i += 1) {
      assert.ok(s.createReminder({ userId: 5000 + i, chatId: 5000 + i, text: 'TEST' + i, now: t, dueAt: t + 40000 + i }).ok);
    }
    await r.flushWaitUntil();
  } else {
    let ix = 0;
    globalThis.fetch = async (u, o) => {
      if (String(u).endsWith('/sendMessage')) {
        ix += 1;
        if (stage === 'first' && ix === Number(point)) process.exit(76);
        fs.appendFileSync(path.join(folder, 'receipt'), JSON.parse(o.body).text + '\\n');
      }
      return Response.json({ ok: true, result: { message_id: ix } });
    };
    const total = stage === 'first' ? 1 : 4;
    for (let i = 0; i < total; i += 1) { r.resetAlarm(); await s.alarm(); await r.flushWaitUntil(); }
    if (stage === 'restore') {
      console.log(JSON.stringify(r.db.prepare('SELECT status, count(*) n FROM telegram_reminders GROUP BY status').all()));
    }
  }
  r.close();
} else if (kind === 'reboot') {
  const t = Date.parse('2026-12-21T04:00:00Z');
  const receipts = path.join(folder, 'accepted');
  Date.now = () => stage === 'setup' ? t : t + 180000;
  globalThis.fetch = async (u, o) => {
    if (String(u).endsWith('sendMessage')) {
      fs.appendFileSync(receipts, JSON.stringify({ text: JSON.parse(o.body).text.slice(0, 14) }) + '\\n');
      if (stage === 'setup' && point === 'replied') process.exit(78);
    }
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  const { drainTelegramInbox } = await import(href('src/ingress.mjs'));
  const env = { TELEGRAM_BOT_TOKEN: 'fake-only', TELEGRAM_ALLOWED_CHAT_IDS: '9999', TELEGRAM_DURABLE_INBOX: '1', TELEGRAM_ALLOW_PUBLIC_USERS: '1' };
  const r = createDoHarness(env);
  const s = r.doInstance;
  s.setControlMode('RUNNING');
  await r.flushWaitUntil();
  const update = { update_id: 810, message: { message_id: 810, from: { id: 47821, first_name: 'Test' }, date: t / 1000, chat: { type: 'private', id: 47821 }, text: '/remind in 2h REOPEN' } };
  if (stage === 'setup') {
    assert.equal(s.storeTelegramInboxUpdate(update, t).status, 'stored');
    if (point === 'stored') process.exit(78);
    if (point === 'leased') { assert.equal(s.claimDueTelegramInbox(t, 1).length, 1); process.exit(78); }
    if (point === 'claimed') {
      const f = s.claimEvent.bind(s);
      s.claimEvent = (...a) => { const ok = f(...a); assert.ok(ok); process.exit(78); };
    }
    if (point === 'inserted') {
      const f = s.createReminder.bind(s);
      s.createReminder = (...a) => { const row = f(...a); assert.ok(row.ok); process.exit(78); };
    }
    await drainTelegramInbox(env, s, t);
    throw new Error('checkpoint not reached');
  }
  const n = await drainTelegramInbox(env, s, Date.now());
  await r.flushWaitUntil();
  const cnt = (tbl) => r.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name=?").get(tbl).n
    ? r.db.prepare("SELECT count(*) n FROM " + tbl).get().n : 0;
  console.log(JSON.stringify({
    drained: n,
    rows: cnt('telegram_reminders'),
    claims: cnt('inbound_events'),
    inbox: cnt('telegram_inbox'),
    replies: fs.existsSync(receipts) ? fs.readFileSync(receipts, 'utf8').trim().split('\\n').length : 0,
  }));
  r.close();
}
`;

test('K01-K04: cold SQLite restart delivers 31 reminders once with no crash; mid-batch crashes deliver 30 unique messages plus 1 explicit ambiguous row (no duplicates)', () => {
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10e-sub-'));
  const helperPath = path.join(helperDir, 'runner.mjs');
  fs.writeFileSync(helperPath, SUBPROC_SCRIPT);
  try {
    for (const [id, point] of [['K01', 0], ['K02', 1], ['K03', 7], ['K04', 25]]) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w10e-cold-'));
      try {
        const run = (stage, expected) => {
          const x = spawnSync(process.execPath, [helperPath, 'cold', stage, d, String(point)], { encoding: 'utf8', timeout: 20_000 });
          assert.equal(x.status, expected, `${id}/${stage}: ${x.stderr}`);
          return x.stdout.trim();
        };
        run('seed', 0);
        run('first', point ? 76 : 0);
        const summaryRaw = run('restore', 0);
        const summary = JSON.parse(summaryRaw);
        const ambiguousCount = summary.find(x => x.status === 'ambiguous')?.n ?? 0;
        const received = fs.existsSync(path.join(d, 'receipt'))
          ? fs.readFileSync(path.join(d, 'receipt'), 'utf8').trim().split('\n').filter(Boolean)
          : [];
        if (point === 0) {
          assert.equal(received.length, 31, `${id}: expected 31 deliveries, got ${received.length}`);
          assert.equal(ambiguousCount, 0, `${id}: expected 0 ambiguous rows`);
        } else {
          // FND-04/N26: in-flight reminder at crash moves to explicit 'ambiguous' to prevent duplicate send
          assert.equal(received.length, 30, `${id}: expected 30 non-ambiguous deliveries, got ${received.length}`);
          assert.equal(ambiguousCount, 1, `${id}: expected 1 ambiguous row preventing duplicate send`);
        }
        assert.equal(new Set(received).size, received.length, `${id}: expected unique deliveries`);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});

test('J01-J05: durable inbox survives process exit at stored/leased/claimed/inserted/replied with rows=1, inbox=0, and replies=1 (2 when the replied checkpoint crashes)', () => {
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10e-sub-'));
  const helperPath = path.join(helperDir, 'runner.mjs');
  fs.writeFileSync(helperPath, SUBPROC_SCRIPT);
  try {
    for (const [id, point] of [['J01', 'stored'], ['J02', 'leased'], ['J03', 'claimed'], ['J04', 'inserted'], ['J05', 'replied']]) {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w10e-reboot-'));
      try {
        const setup = spawnSync(process.execPath, [helperPath, 'reboot', 'setup', d, point], { encoding: 'utf8', timeout: 20_000 });
        assert.equal(setup.status, 78, `${id}/setup: ${setup.stderr}`);
        const resume = spawnSync(process.execPath, [helperPath, 'reboot', 'resume', d, point], { encoding: 'utf8', timeout: 20_000 });
        assert.equal(resume.status, 0, `${id}/resume: ${resume.stderr}`);
        const after = JSON.parse(resume.stdout.trim());
        assert.equal(after.rows, 1, `${id}: expected 1 reminder row, got ${JSON.stringify(after)}`);
        // FND-11/N05: crash while 'replying' (before 'replied' persisted) delivers confirmation on resume
        assert.equal(after.replies, point === 'replied' ? 2 : 1, `${id}: expected ${point === 'replied' ? 2 : 1} reply attempt(s), got ${JSON.stringify(after)}`);
        assert.equal(after.inbox, 0, `${id}: expected 0 inbox rows, got ${JSON.stringify(after)}`);
      } finally {
        fs.rmSync(d, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});
