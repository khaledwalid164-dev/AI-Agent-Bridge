// Wave 15 Slice A tests: Telegram reply recovery, zero false delivered receipts
// on 429/503, /paper upstream cache recovery (FIX-06), /remind delete recovery
// (NEW-03), mid-send crash ambiguous fencing (FIX-07 / N06), and retryAfterSec.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { drainTelegramInbox, handleIngress } from '../src/ingress.mjs';
import { withTelegramInbox } from '../src/telegram-inbox.mjs';
import {
  deliverDirectCommandReply,
  getTelegramUpdateReceipt,
  recordTelegramEffectReceipt,
} from '../src/telegram-receipts.mjs';

const workerParitySrc = fs.readFileSync(path.resolve('test/worker-parity.test.mjs'), 'utf8');
const harnessHead = workerParitySrc
  .split("\ntest('")[0]
  .replaceAll("import('../src/", `import('${pathToFileURL(path.resolve('src')).href}/`);
const { createDoHarness } = await import(
  `data:text/javascript;base64,${Buffer.from(`${harnessHead}\nexport { createDoHarness }`).toString('base64')}`
);

const BASE_NOW = Date.parse('2026-12-24T12:00:00Z');
const WEBHOOK_SECRET = 'w15a-webhook-secret';
const BOT_TOKEN = 'w15a-bot-token';
const REAL_FETCH = globalThis.fetch;
const REAL_DATE_NOW = Date.now;

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  });
}

function tableCount(db, tableName, whereClause = '', params = []) {
  const exists = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(tableName);
  if (!exists?.n) return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${tableName}${whereClause ? ` WHERE ${whereClause}` : ''}`).get(...params);
  return Number(row?.n ?? 0);
}

function makeUpdate(updateId, chatId, text, nowMs) {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(nowMs / 1000),
      chat: { id: chatId, type: 'private' },
      from: { id: chatId, first_name: 'W15A', language_code: 'en' },
      text,
    },
  };
}

function makeRig(durable) {
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'w15a-shared-secret',
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOW_PUBLIC_USERS: '1',
    TELEGRAM_DURABLE_INBOX: durable,
  };
  const rig = createDoHarness(env);
  rig.doInstance.setControlMode('RUNNING');
  return { rig, env };
}

async function postWebhook(rig, baseEnv, update, chatId) {
  const env = { ...baseEnv, TELEGRAM_ALLOWED_CHAT_IDS: String(chatId), BRIDGE_STATE: { getByName: () => rig.doInstance } };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(Promise.resolve(p).catch(() => {})) };
  const req = new Request('https://bridge.w15a.test/webhooks/telegram', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': WEBHOOK_SECRET,
    },
    body: JSON.stringify(update),
  });
  const res = await handleIngress(req, env, ctx);
  await Promise.allSettled(waits);
  await rig.flushWaitUntil();
  return { status: res.status, env };
}

function makeFetchMock(state) {
  return async (input, init) => {
    const u = new URL(String(input));
    if (u.hostname === 'api.openalex.org') {
      state.openAlexCalls += 1;
      return jsonResponse({
        results: [{
          display_name: 'W15A Recovery Paper',
          doi: 'https://doi.org/10.1000/w15a',
          cited_by_count: 11,
          publication_year: 2026,
        }],
      });
    }
    if (u.hostname === 'date.nager.at') {
      state.holidayCalls += 1;
      return jsonResponse([{ date: '2026-01-07', localName: 'Coptic Christmas', name: 'Coptic Christmas' }]);
    }
    if (u.hostname === 'api.telegram.org' && u.pathname.endsWith('/sendChatAction')) {
      return jsonResponse({ ok: true, result: true });
    }
    if (u.hostname === 'api.telegram.org' && u.pathname.endsWith('/sendMessage')) {
      const payload = init?.body ? JSON.parse(String(init.body)) : {};
      state.tgAttempts += 1;
      state.sent.push({ status: state.nextStatus, text: String(payload.text ?? '') });
      if (state.nextStatus === 200) {
        state.successfulReplies += 1;
        return jsonResponse({ ok: true, result: { message_id: 2000 + state.successfulReplies } });
      }
      if (state.nextStatus === 429) {
        return jsonResponse(
          { ok: false, description: 'Too Many Requests', parameters: { retry_after: 10 } },
          429,
          { 'retry-after': '10' },
        );
      }
      return jsonResponse({ ok: false, description: 'Service Unavailable' }, state.nextStatus);
    }
    return jsonResponse({ ok: false, error: `unexpected:${u.hostname}${u.pathname}` }, 500);
  };
}

test('NEW-02: all 11 commands recover across TG0/TG1 for 200, 429, 503, and delayed 2m 503 with zero false delivered receipts', async () => {
  const commands = ['help', 'start', 'clock', 'agents', 'create', 'list', 'cancel', 'paper', 'holiday', 'memory', 'mydata'];
  const scenarios = ['200', '429', '503', '503_delayed_2m'];
  let uid = 950_000;

  try {
    for (const mode of ['TG0', 'TG1']) {
      const { rig, env } = makeRig(mode === 'TG1' ? '1' : '0');
      let alarmCalls = 0;
      const origReconcile = rig.doInstance.reconcileAlarm?.bind(rig.doInstance);
      if (origReconcile) {
        rig.doInstance.reconcileAlarm = (...args) => { alarmCalls += 1; return origReconcile(...args); };
      }
      try {
        await rig.flushWaitUntil();
        for (const cmd of commands) {
          for (const scenario of scenarios) {
            uid += 1;
            const updateId = uid;
            const chatId = uid;
            let nowMs = BASE_NOW + (uid - 950_000) * 1000;
            Date.now = () => nowMs;

            let text = '/help';
            if (cmd === 'start') text = '/start';
            else if (cmd === 'clock') text = '/time';
            else if (cmd === 'agents') text = '/agents';
            else if (cmd === 'create') text = `/remind in 2h Test-${updateId}`;
            else if (cmd === 'list') {
              rig.doInstance.createReminder({ id: `rem-l-${updateId}`, userId: String(chatId), chatId: String(chatId), text: 'Seed', dueAt: nowMs + 3_600_000, explicitCommand: true, now: nowMs });
              await rig.flushWaitUntil();
              text = '/reminders';
            } else if (cmd === 'cancel') {
              const ambId = `rem-c-${updateId}`;
              rig.doInstance.createReminder({ id: ambId, userId: String(chatId), chatId: String(chatId), text: 'Amb', dueAt: nowMs + 3_600_000, explicitCommand: true, now: nowMs });
              rig.db.prepare("UPDATE telegram_reminders SET status='ambiguous' WHERE id=?").run(ambId);
              await rig.flushWaitUntil();
              text = `/remind cancel ${ambId}`;
            } else if (cmd === 'paper') text = '/paper graphene';
            else if (cmd === 'holiday') text = '/holiday EG 2026';
            else if (cmd === 'memory') text = '/memory status';
            else if (cmd === 'mydata') text = '/mydata export';

            const mock = { nextStatus: scenario === '200' ? 200 : (scenario === '429' ? 429 : 503), tgAttempts: 0, successfulReplies: 0, openAlexCalls: 0, holidayCalls: 0, sent: [] };
            globalThis.fetch = makeFetchMock(mock);
            const alarmsBefore = alarmCalls;
            const update = makeUpdate(updateId, chatId, text, nowMs);
            const first = await postWebhook(rig, env, update, chatId);
            const r1 = rig.doInstance.getTelegramUpdateReceipt(updateId);
            const inbox1 = tableCount(rig.db, 'telegram_inbox', 'update_id = ?', [updateId]);
            const label = `${mode}/${cmd}/${scenario}`;

            if (scenario === '200') {
              assert.equal(first.status, 200, label);
              assert.equal(mock.successfulReplies, 1, label);
              assert.equal(r1?.reply_state, 'delivered', label);
              assert.equal(inbox1, 0, label);
            } else {
              assert.equal(r1?.reply_state, 'failed', `${label}: must mark failed, not ${r1?.reply_state}`);
              if (mode === 'TG0') assert.equal(first.status, 503, label);
              else {
                assert.equal(inbox1, 1, label);
                assert.ok(alarmCalls > alarmsBefore, `${label}: expected alarm reconcile/schedule on requeue`);
              }

              if (scenario === '503_delayed_2m') {
                nowMs += 60_000;
                if (mode === 'TG0') assert.equal((await postWebhook(rig, env, update, chatId)).status, 503, label);
                else {
                  await drainTelegramInbox(first.env, rig.doInstance, nowMs);
                  await rig.flushWaitUntil();
                  assert.equal(tableCount(rig.db, 'telegram_inbox', 'update_id = ?', [updateId]), 1, label);
                }
                assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'failed', label);
                nowMs += 60_000;
              } else {
                nowMs += 120_000;
              }

              mock.nextStatus = 200;
              if (mode === 'TG0') assert.equal((await postWebhook(rig, env, update, chatId)).status, 200, label);
              else {
                await drainTelegramInbox(first.env, rig.doInstance, nowMs);
                await rig.flushWaitUntil();
              }
              assert.equal(mock.successfulReplies, 1, label);
              assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'delivered', label);
              assert.equal(tableCount(rig.db, 'telegram_inbox', 'update_id = ?', [updateId]), 0, label);
            }
          }
        }
      } finally {
        rig.close();
      }
    }
  } finally {
    globalThis.fetch = REAL_FETCH;
    Date.now = REAL_DATE_NOW;
  }
});

test('FIX-06: /paper retries saved formatted text without re-calling OpenAlex in TG0 and TG1', async () => {
  try {
    for (const mode of ['TG0', 'TG1']) {
      const { rig, env } = makeRig(mode === 'TG1' ? '1' : '0');
      try {
        let nowMs = BASE_NOW + 500_000;
        Date.now = () => nowMs;
        const updateId = mode === 'TG0' ? 960_001 : 960_002;
        const mock = { nextStatus: 503, tgAttempts: 0, successfulReplies: 0, openAlexCalls: 0, holidayCalls: 0, sent: [] };
        globalThis.fetch = makeFetchMock(mock);
        const update = makeUpdate(updateId, updateId, '/paper quantum recovery', nowMs);

        const first = await postWebhook(rig, env, update, updateId);
        assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'failed', mode);
        assert.equal(mock.openAlexCalls, 1, mode);

        nowMs += 120_000;
        mock.nextStatus = 200;
        if (mode === 'TG0') assert.equal((await postWebhook(rig, env, update, updateId)).status, 200, mode);
        else {
          await drainTelegramInbox(first.env, rig.doInstance, nowMs);
          await rig.flushWaitUntil();
        }
        assert.equal(mock.openAlexCalls, 1, `${mode}: upstream OpenAlex must be called once`);
        assert.equal(mock.successfulReplies, 1, mode);
        assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'delivered', mode);
        assert.equal(tableCount(rig.db, 'telegram_inbox', 'update_id = ?', [updateId]), 0, mode);
      } finally {
        rig.close();
      }
    }
  } finally {
    globalThis.fetch = REAL_FETCH;
    Date.now = REAL_DATE_NOW;
  }
});

test('NEW-03: /remind delete survives 503 and confirms deletion once without false not-found', async () => {
  try {
    for (const mode of ['TG0', 'TG1']) {
      const { rig, env } = makeRig(mode === 'TG1' ? '1' : '0');
      try {
        let nowMs = BASE_NOW + 600_000;
        Date.now = () => nowMs;
        const updateId = mode === 'TG0' ? 970_001 : 970_002;
        const remId = `rem-del-${mode}`;
        rig.doInstance.createReminder({ id: remId, userId: String(updateId), chatId: String(updateId), text: 'Once', dueAt: nowMs + 3_600_000, explicitCommand: true, now: nowMs });
        await rig.flushWaitUntil();

        const mock = { nextStatus: 503, tgAttempts: 0, successfulReplies: 0, openAlexCalls: 0, holidayCalls: 0, sent: [] };
        globalThis.fetch = makeFetchMock(mock);
        const update = makeUpdate(updateId, updateId, `/remind delete ${remId}`, nowMs);

        const first = await postWebhook(rig, env, update, updateId);
        assert.equal(tableCount(rig.db, 'telegram_reminders', 'id = ?', [remId]), 0, mode);
        assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'failed', mode);

        nowMs += 120_000;
        mock.nextStatus = 200;
        if (mode === 'TG0') assert.equal((await postWebhook(rig, env, update, updateId)).status, 200, mode);
        else {
          await drainTelegramInbox(first.env, rig.doInstance, nowMs);
          await rig.flushWaitUntil();
        }
        assert.equal(mock.successfulReplies, 1, mode);
        const deliveredText = mock.sent.find((s) => s.status === 200)?.text ?? '';
        assert.doesNotMatch(deliveredText, /not found|غير موجود/i, mode);
        assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'delivered', mode);
      } finally {
        rig.close();
      }
    }
  } finally {
    globalThis.fetch = REAL_FETCH;
    Date.now = REAL_DATE_NOW;
  }
});

test('FIX-07 (N06): crash mid-send transitions sending receipt to ambiguous with zero duplicate confirmations', async () => {
  const { rig, env } = makeRig('1');
  try {
    let nowMs = BASE_NOW + 700_000;
    Date.now = () => nowMs;
    const updateId = 980_001;
    const chatId = updateId;
    const update = makeUpdate(updateId, chatId, '/remind in 2h CrashSafe', nowMs);
    assert.equal(rig.doInstance.storeTelegramInboxUpdate(update, nowMs).status, 'stored');
    const [claimed] = rig.doInstance.claimDueTelegramInbox(nowMs, 1);
    rig.doInstance.createReminder({ id: `rem-tg-${updateId}`, userId: String(chatId), chatId: String(chatId), text: 'CrashSafe', dueAt: nowMs + 7_200_000, explicitCommand: true, now: nowMs });
    rig.doInstance.recordTelegramEffectReceipt({ updateId, scope: `${chatId}:${chatId}`, action: 'remind_create', outcome: 'created', targetId: `rem-tg-${updateId}`, replyState: 'sending', now: nowMs });
    rig.doInstance.setTelegramInboxPhase(updateId, 'replying', { reminder_id: `rem-tg-${updateId}` }, claimed.lease_until);
    await rig.flushWaitUntil();

    const mock = { nextStatus: 200, tgAttempts: 0, successfulReplies: 0, openAlexCalls: 0, holidayCalls: 0, sent: [] };
    globalThis.fetch = makeFetchMock(mock);
    nowMs += 180_000;
    await drainTelegramInbox({ ...env, TELEGRAM_ALLOWED_CHAT_IDS: String(chatId) }, rig.doInstance, nowMs);
    await rig.flushWaitUntil();

    assert.equal(1 + mock.successfulReplies, 1);
    assert.equal(rig.doInstance.getTelegramUpdateReceipt(updateId)?.reply_state, 'ambiguous');
    assert.equal(tableCount(rig.db, 'telegram_inbox', 'update_id = ?', [updateId]), 0);

    // Direct command reply crash while 'sending'
    const directId = 980_002;
    rig.doInstance.recordTelegramEffectReceipt({ updateId: directId, scope: 'direct_command', action: 'help', outcome: 'dispatched', replyState: 'sending', now: nowMs });
    let directCalls = 0;
    const directRes = await deliverDirectCommandReply({
      env: { TELEGRAM_BOT_TOKEN: BOT_TOKEN },
      doState: rig.doInstance,
      update: { update_id: directId },
      eventId: `tg-${directId}`,
      command: 'help',
      chatId: String(chatId),
      text: 'help',
      sendReply: async () => { directCalls += 1; return { ok: true }; },
    });
    assert.equal(directCalls, 0);
    assert.equal(directRes.ambiguous, true);
    assert.equal(rig.doInstance.getTelegramUpdateReceipt(directId)?.reply_state, 'ambiguous');
  } finally {
    globalThis.fetch = REAL_FETCH;
    Date.now = REAL_DATE_NOW;
    rig.close();
  }
});

test('failTelegramInboxUpdate honors error.retryAfterSec and storeTelegramInboxUpdate allows failed retry only', () => {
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
  const sql = {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(query)) return { toArray: () => stmt.all(...params), rowsWritten: 0, changes: 0 };
      const res = stmt.run(...params);
      const changes = Number(res?.changes ?? 0);
      return { toArray: () => [], rowsWritten: changes, changes };
    },
  };
  class Base {
    constructor() { this.ctx = { storage: { sql } }; }
    tx(fn) { return fn(); }
    recordHopTelemetry() {}
  }
  const InboxDO = withTelegramInbox(Base);
  const doState = new InboxDO();

  const update = { update_id: 990_001, message: { message_id: 1, chat: { id: 1 }, from: { id: 1 }, text: '/help' } };
  assert.equal(doState.storeTelegramInboxUpdate(update, 1000).status, 'stored');
  const [claimed] = doState.claimDueTelegramInbox(1000, 1);
  const err = Object.assign(new Error('rate_limited'), { retryAfterSec: 90 });
  const failRes = doState.failTelegramInboxUpdate(990_001, err, 1000, claimed.lease_until);
  assert.equal(failRes.status, 'requeued');
  assert.equal(failRes.next_attempt_at, 91_000);

  recordTelegramEffectReceipt(sql, { updateId: 990_002, action: 'help', outcome: 'dispatched', replyState: 'failed', now: 1000 });
  assert.equal(doState.storeTelegramInboxUpdate({ ...update, update_id: 990_002 }, 2000).status, 'stored');

  recordTelegramEffectReceipt(sql, { updateId: 990_003, action: 'help', outcome: 'dispatched', replyState: 'ambiguous', now: 1000 });
  assert.equal(doState.storeTelegramInboxUpdate({ ...update, update_id: 990_003 }, 2000).status, 'duplicate');
  assert.equal(getTelegramUpdateReceipt(sql, 990_003)?.reply_state, 'ambiguous');
  db.close();
});
