import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { generateTailoredRecommendations } from '../src/personalization.mjs';
import { createQuotaMeter } from '../src/metering.mjs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { structuredVerdictGate } from '../src/verdict.mjs';
import { sendTelegramApi, sendTelegramChatAction, sendTelegramText } from '../src/reply-delivery.mjs';
import { rotateDaemonLogIfNeeded } from '../local/daemon.mjs';

const prefs = { proactive_opt_in: 1, channel: 'telegram', user_id: 'u1' };
const interests = [
  { topic: 'python', category: 'programming', score: 9 },
  { topic: 'docker', category: 'cloud_devops', score: 8 },
  { topic: 'reactor', category: 'chemeng', score: 7 },
  { topic: 'oauth', category: 'security', score: 6 },
];

test('A1: recommendations deterministic idempotent + daily batch cap', () => {
  const a = generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: [], nowIso: '2026-12-14T01:00:00.000Z' });
  const b = generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: [], nowIso: '2026-12-14T23:59:59.999Z' });
  assert.equal(a.length, 3);
  assert.deepEqual(a.map(r => r.id), b.map(r => r.id)); // same day, different ms
  assert.match(a[0].id, /^rec-telegram-u1-python-2026-12-14$/);
  // Second call with first output as existing: nothing new.
  assert.deepEqual(generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: a, nowIso: '2026-12-14T23:59:59.999Z' }), []);
  // 2 queued today (other topics) -> at most 1 new.
  const two = [
    { id: 'x1', channel: 'telegram', user_id: 'u1', topic: 'alpha', status: 'queued', created_at: '2026-12-14T00:30:00Z' },
    { id: 'x2', channel: 'telegram', user_id: 'u1', topic: 'beta', status: 'sent', created_at: '2026-12-14T00:40:00Z' },
  ];
  // alpha/beta not in interests; cooldown does not block, cap does.
  const capped = generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: two, nowIso: '2026-12-14T02:00:00Z' });
  assert.equal(capped.length, 1);
  // Future-dated existing rec does not suppress its topic forever.
  const future = [{ id: 'f1', channel: 'telegram', user_id: 'u1', topic: 'python', status: 'dismissed', created_at: '2027-01-01T00:00:00Z' }];
  const afterFuture = generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: future, nowIso: '2026-12-14T02:00:00Z' });
  assert.ok(afterFuture.some(r => r.topic === 'python'));
  // Invalid nowIso: finite id, no NaN.
  const nan = generateTailoredRecommendations({ preferences: prefs, interests, existingRecs: [], nowIso: 'not-a-date' });
  assert.ok(nan.length > 0 && !nan[0].id.includes('NaN'));
  assert.ok(Number.isFinite(Date.parse(nan[0].created_at)));
  // preferred_channel reflected in both id and field.
  const pref = generateTailoredRecommendations({ preferences: { ...prefs, preferred_channel: 'slack' }, interests, existingRecs: [], nowIso: '2026-12-14T02:00:00Z' });
  assert.equal(pref[0].channel, 'slack');
  assert.match(pref[0].id, /^rec-slack-u1-/);
});

test('A2: metering snapshot rolls day; cursor attributes to wrap day', async () => {
  let now = Date.UTC(2026, 11, 14, 23, 59);
  const meter = createQuotaMeter({ now: () => now });
  const exec = meter.wrapExec(() => ({ rowsRead: 5, rowsWritten: 1, toArray: () => [] }));
  exec('SELECT * FROM jobs').toArray();
  let snap = meter.snapshot();
  assert.equal(snap.utc_day, '2026-12-14');
  assert.equal(snap.totals_utc_today.rows_read, 5);
  // Idle past midnight: snapshot alone rolls the day.
  now = Date.UTC(2026, 11, 15, 0, 1);
  snap = meter.snapshot();
  assert.equal(snap.utc_day, '2026-12-15');
  assert.equal(snap.totals_utc_today.rows_read, 0);
  assert.equal(snap.totals_utc_today_window, 'utc_day:2026-12-15');
  assert.equal(snap.totals_since_boot.rows_read, 5); // preserved
  assert.deepEqual(meter.snapshot().totals_utc_today, snap.totals_utc_today); // idempotent

  // Cursor wrapped day1, consumed day2: totals/scope include it,
  // day2 today-bucket does not (never rewound).
  let now2 = Date.UTC(2026, 11, 14, 23, 59, 30);
  const meter2 = createQuotaMeter({ now: () => now2 });
  const exec2 = meter2.wrapExec(() => ({ rowsRead: 7, rowsWritten: 0, toArray: () => [1] }));
  const cursor = exec2('SELECT * FROM jobs');
  now2 = Date.UTC(2026, 11, 15, 0, 0, 30);
  cursor.toArray();
  const snap2 = meter2.snapshot();
  assert.equal(snap2.utc_day, '2026-12-15');
  assert.equal(snap2.totals_since_boot.rows_read, 7);
  assert.equal(snap2.totals_utc_today.rows_read, 0);
});

test('A3: prose gate execution-only + absent counter + legacy scan', () => {
  const prose = 'Task complete, all checks passed.';
  // Gate on + execution mode: prose rejected.
  assert.equal(structuredVerdictGate(prose, { mode: 'router', requireStructured: true }), 'structured_verdict_required');
  assert.equal(detectFalseSuccessOutput(prose, { mode: 'code', requireStructured: true }).invalid, true);
  // Gate on + discussion mode: prose stays valid.
  assert.equal(structuredVerdictGate(prose, { mode: 'solo', requireStructured: true }), null);
  assert.equal(detectFalseSuccessOutput('We discussed why the task failed earlier and the fix.', { mode: 'council', requireStructured: true }).invalid, false);
  // Failure shapes rejected in execution mode with gate on.
  assert.equal(detectFalseSuccessOutput('Done.\n```json\n{"success":false}\n```', { mode: 'router', requireStructured: true }).invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success":false}', { mode: 'router', requireStructured: true }).invalid, true);
  // Absent counter readable, shape unchanged.
  const r = detectFalseSuccessOutput(prose);
  assert.equal(r.structured_verdict_absent, 1);
  assert.deepEqual(r, { invalid: false });
  const verdict = JSON.stringify({ verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'test', ref: 'suite 1/1' }] });
  const rv = detectFalseSuccessOutput(verdict, { mode: 'router', requireStructured: true });
  assert.equal(rv.invalid, false);
  assert.equal(rv.structured_verdict_absent, 0);
  // Gate never approves: valid verdict + embedded error still invalid.
  assert.equal(detectFalseSuccessOutput(`${verdict}\nCRITICAL_FAILURE: boom`, { mode: 'router', requireStructured: true }).invalid, true);
});

function fakeFetch(t, replies, payloads, urls = []) {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    payloads.push(JSON.parse(init.body));
    const next = replies.shift();
    return { ok: next.status === 200, status: next.status, headers: { get: () => null }, json: async () => next.body, text: async () => JSON.stringify(next.body) };
  };
}

test('C: shared sender HTML default, keyboard final chunk, reply first chunk', async t => {
  const payloads = [];
  const long = `**bold** ${'x'.repeat(8000)}`;
  fakeFetch(t, [
    { status: 200, body: { ok: true, result: { message_id: 1 } } },
    { status: 200, body: { ok: true, result: { message_id: 2 } } },
    { status: 200, body: { ok: true, result: { message_id: 3 } } },
  ], payloads);
  const out = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'fixture' }, {
    chatId: 42, text: long, threadId: 7, replyToMessageId: 5,
    replyMarkup: { inline_keyboard: [[{ text: 'ok', callback_data: 'ok' }]] },
  });
  assert.equal(out.ok, true);
  assert.ok(payloads.length >= 2);
  assert.equal(payloads[0].parse_mode, 'HTML');
  assert.match(payloads[0].text, /<b>bold<\/b>/);
  assert.equal(payloads[0].reply_to_message_id, 5);
  assert.equal(payloads[1].reply_to_message_id, undefined);
  assert.equal(payloads[0].reply_markup, undefined);
  assert.ok(payloads[payloads.length - 1].reply_markup);
});

test('C: shared sender 429 retry once, specific-400 ladder, no strip on 403', async t => {
  const payloads = [];
  fakeFetch(t, [
    { status: 429, body: { ok: false, parameters: { retry_after: 0 } } },
    { status: 400, body: { ok: false, description: "Bad Request: can't parse entities" } },
    { status: 200, body: { ok: true, result: { message_id: 9 } } },
  ], payloads);
  const out = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'fixture' }, { chatId: 42, text: '**hi**' });
  assert.equal(out.ok, true);
  assert.equal(payloads.length, 3);
  assert.equal(payloads[2].parse_mode, undefined);
  assert.doesNotMatch(payloads[2].text, /<b>/);

  const payloads2 = [];
  fakeFetch(t, [{ status: 403, body: { ok: false, description: 'Forbidden' } }], payloads2);
  const out2 = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'fixture' }, { chatId: 42, text: 'hi', threadId: 7 });
  assert.equal(out2.ok, false);
  assert.equal(payloads2.length, 1); // never strips thread on 403
  assert.equal(payloads2[0].message_thread_id, 7);
});

test('C: sendTelegramApi allowlist + chat action validation preserved', async t => {
  const payloads = []; const urls = [];
  fakeFetch(t, [{ status: 200, body: { ok: true } }], payloads, urls);
  assert.equal(await sendTelegramChatAction({ TELEGRAM_BOT_TOKEN: 'fixture' }, '42', 'typing', 7), true);
  assert.match(urls[0], /sendChatAction$/);
  assert.equal(payloads[0].message_thread_id, 7);
  assert.equal(await sendTelegramChatAction({ TELEGRAM_BOT_TOKEN: 'fixture' }, 'not-a-chat', 'typing'), false);
  assert.equal(await sendTelegramChatAction({ TELEGRAM_BOT_TOKEN: 'fixture' }, '42', 'delete_everything'), false);
  assert.equal(await sendTelegramApi({ TELEGRAM_BOT_TOKEN: 'fixture' }, 'deleteMessage', {}), false);
  assert.equal(payloads.length, 1);
});

test('C: daemon log rotation ported (5MiB/3 backups semantics)', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'daemon-log-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, 'local-daemon.log');
  await writeFile(logPath, 'x'.repeat(2048));
  assert.equal(await rotateDaemonLogIfNeeded(logPath, { maxBytes: 1024 }), true);
  assert.equal((await readFile(`${logPath}.1`, 'utf8')).length, 2048);
  await writeFile(logPath, 'small');
  assert.equal(await rotateDaemonLogIfNeeded(logPath, { maxBytes: 1024 }), false);
});
