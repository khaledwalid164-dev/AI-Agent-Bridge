// Wave 9A tests: RC-01..RC-03, X01, X02, R01-R04, R14, C03/C04, P07, P08, and /.well-known/agent.json alias.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { acquireDaemonInstanceLock } from '../local/daemon.mjs';
import {
  METRIC_FALLBACK_TTL_MS,
  getMetricFallbackTelemetry,
  readDurableMetricCount,
  resetMetricFallbackCache,
} from '../src/do-quota-guard.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { buildTelegramPrivacyReply, telegramWelcome } from '../src/telegram-identity.mjs';
import { executeTelegramLifeCommand, flushDueTelegramReminders } from '../src/telegram-life-handlers.mjs';
import {
  MAX_REMINDER_RETRIES,
  createReminder,
  deleteReminder,
  ensureRemindersSchema,
  parseTelegramReminderCommand,
  resolveTelegramReminderCommandSync,
  sweepStuckSendingReminders,
} from '../src/telegram-reminders.mjs';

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

function makeTgReq(text, { userId = 47821, seq = 1 } = {}) {
  return new Request('https://fixture.invalid/webhooks/telegram', {
    method: 'POST',
    headers: {
      'x-telegram-bot-api-secret-token': TE.TELEGRAM_WEBHOOK_SECRET,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      update_id: seq,
      message: {
        message_id: seq,
        date: Math.floor(Date.now() / 1000),
        from: { id: userId, first_name: 'Guest', language_code: 'en' },
        chat: { type: 'private', id: userId },
        text,
      },
    }),
  });
}

// ---- RC-01: albumPendingContexts hard deadline + size cap ----

test('RC-01: ingress bounds albumPendingContexts with hard deadline and max size 200', () => {
  const src = fs.readFileSync(path.resolve('src/ingress.mjs'), 'utf8');
  assert.match(src, /MAX_ALBUM_PENDING_CONTEXTS\s*=\s*200/);
  assert.match(src, /ALBUM_PENDING_GRACE_MS\s*=\s*5000/);
  assert.match(src, /Date\.now\(\)\s*>=\s*deadline/);
  assert.match(src, /pruneAlbumPendingContexts\(/);
});

// ---- RC-02: daemon releaseSync() on exit ----

test('RC-02: acquireDaemonInstanceLock exposes synchronous releaseSync() and exit handler uses it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9a-lock-'));
  const lockPath = path.join(tmpDir, 'daemon.lock');
  try {
    const lock = await acquireDaemonInstanceLock({ lockPath, pid: 99991 });
    assert.equal(typeof lock.releaseSync, 'function');
    assert.equal(fs.existsSync(lockPath), true);

    // If another PID owns the lock, releaseSync must NOT delete it.
    fs.writeFileSync(lockPath, '12345\n');
    lock.releaseSync();
    assert.equal(fs.existsSync(lockPath), true);

    // Fresh lock owned by us IS removed synchronously by releaseSync().
    const lock2 = await acquireDaemonInstanceLock({ lockPath: path.join(tmpDir, 'daemon2.lock'), pid: 99992 });
    assert.equal(fs.existsSync(lock2.lockPath), true);
    lock2.releaseSync();
    assert.equal(fs.existsSync(lock2.lockPath), false);

    // Source check: exit hook calls releaseSync() instead of async release().
    const daemonSrc = fs.readFileSync(path.resolve('local/daemon.mjs'), 'utf8');
    assert.match(daemonSrc, /process\.once\('exit',\s*\(\)\s*=>\s*\{\s*instanceLock\?\.releaseSync\(\);\s*\}\);/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---- RC-03: readDurableMetricCount telemetry + 60s fallback cache ----

test('RC-03: readDurableMetricCount logs telemetry and caches fallback for 60s without re-scanning SQLite', () => {
  let countScans = 0;
  let metricsReadable = false;
  const degradedEvents = [];
  const sql = {
    exec(query) {
      if (query.startsWith('SELECT value FROM bridge_metrics')) {
        if (!metricsReadable) throw new Error('metrics_read_busy');
        return { toArray: () => [{ value: 99 }] };
      }
      if (query.startsWith('SELECT COUNT(*)')) {
        countScans += 1;
        return { toArray: () => [{ c: 42 }] };
      }
      if (query.startsWith('INSERT INTO bridge_metrics')) {
        throw new Error('metrics_write_readonly');
      }
      throw new Error(`unexpected query: ${query}`);
    },
  };
  resetMetricFallbackCache(sql);
  const t0 = 1_000_000;
  const onDegraded = (e) => degradedEvents.push(e);

  assert.equal(readDurableMetricCount(sql, 'audit_row_count', 'audit_events', { now: t0, onDegraded }), 42);
  assert.equal(countScans, 1);
  assert.equal(degradedEvents.length, 2); // read + write

  // Repeated calls within 60s TTL hit cache and do NOT re-scan COUNT(*).
  for (let i = 1; i <= 5; i += 1) {
    assert.equal(readDurableMetricCount(sql, 'audit_row_count', 'audit_events', { now: t0 + i * 5_000, onDegraded }), 42);
  }
  assert.equal(countScans, 1);
  const tel = getMetricFallbackTelemetry();
  assert.equal(tel.readErrors, 1);
  assert.equal(tel.writeErrors, 1);
  assert.equal(tel.fallbackCacheHits, 5);
  assert.equal(tel.lastError?.stage, 'write');

  // After TTL expires, it refreshes once.
  assert.equal(readDurableMetricCount(sql, 'audit_row_count', 'audit_events', { now: t0 + METRIC_FALLBACK_TTL_MS + 1, onDegraded }), 42);
  assert.equal(countScans, 2);

  // When bridge_metrics recovers, cache is bypassed and cleared.
  metricsReadable = true;
  assert.equal(readDurableMetricCount(sql, 'audit_row_count', 'audit_events', { now: t0 + METRIC_FALLBACK_TTL_MS + 2, onDegraded }), 99);
  assert.equal(countScans, 2);
});

// ---- X01: deleted reminder skipped + concurrent consumers deliver each once ----

test('X01: deleted reminder in prefetched batch is skipped atomically before send', async () => {
  const db = new DatabaseSync(':memory:');
  const now = Date.now();
  const r0 = createReminder(db, { userId: 'u1', chatId: 'c1', text: 'N0', dueAt: now + 1000, explicitCommand: true, now });
  const r1 = createReminder(db, { userId: 'u1', chatId: 'c1', text: 'N1', dueAt: now + 1001, explicitCommand: true, now });
  assert.ok(r0.ok && r1.ok);

  const sent = [];
  let releaseFirst;
  let firstStarted;
  const started = new Promise((res) => { firstStarted = res; });
  const gate = new Promise((res) => { releaseFirst = res; });

  const flushing = flushDueTelegramReminders({
    doState: db,
    now: now + 5000,
    perChatPaceMs: 0,
    sendReply: async (_env, _chat, text) => {
      if (sent.length === 0) {
        firstStarted();
        await gate;
      }
      sent.push(text);
      return true;
    },
  });

  await started;
  const del = deleteReminder(db, { userId: 'u1', chatId: 'c1', id: r1.reminder.id });
  assert.equal(del.deleted, true);
  releaseFirst();

  const res = await flushing;
  assert.deepEqual(sent, ['Reminder: N0']);
  assert.equal(res.fired, 1);
  assert.equal(res.delivered, 1);
  assert.equal(res.skipped, 1);
});

test('X01: two concurrent flushDueTelegramReminders consumers send each reminder exactly once', async () => {
  const db = new DatabaseSync(':memory:');
  const now = Date.now();
  for (let i = 0; i < 20; i += 1) {
    const r = createReminder(db, { userId: 'u1', chatId: 'c1', text: `M${i}`, dueAt: now + 1000 + i, explicitCommand: true, now });
    assert.ok(r.ok);
  }
  const sent = [];
  const sender = async (_env, _chat, text) => {
    await Promise.resolve();
    sent.push(text);
    return true;
  };
  const [a, b] = await Promise.all([
    flushDueTelegramReminders({ doState: db, now: now + 5000, perChatPaceMs: 0, sendReply: sender }),
    flushDueTelegramReminders({ doState: db, now: now + 5000, perChatPaceMs: 0, sendReply: sender }),
  ]);
  assert.equal(sent.length, 20);
  assert.equal(new Set(sent).size, 20);
  assert.equal(a.delivered + b.delivered, 20);
});

// ---- X02: failed sends stay pending with backoff, transition to failed, stuck recovery ----

test('X02: sync throw and false returns keep reminders pending with backoff until success or maxRetries->failed', async () => {
  const db = new DatabaseSync(':memory:');
  const t0 = 2_000_000;
  for (let i = 0; i < 20; i += 1) {
    assert.ok(createReminder(db, { userId: 'u2', chatId: 'c2', text: `S${i}`, dueAt: t0 + 1000 + i, explicitCommand: true, now: t0 }).ok);
  }

  // Synchronous throw must NOT reject flush or mark rows fired.
  const firstThrow = await flushDueTelegramReminders({
    doState: db,
    now: t0 + 5000,
    baseBackoffMs: 10_000,
    perChatPaceMs: 0,
    sendReply: () => { throw new Error('sync boom'); },
  });
  assert.equal(firstThrow.fired, 0);
  assert.equal(firstThrow.delivered, 0);
  assert.equal(firstThrow.retried, 20);
  assert.deepEqual(
    db.prepare('SELECT status, retry_count, COUNT(*) AS n FROM telegram_reminders GROUP BY status, retry_count').all().map(r => ({ ...r })),
    [{ status: 'pending', retry_count: 1, n: 20 }],
  );

  // Immediately retrying inside backoff window does nothing.
  let attempts = 0;
  const duringBackoff = await flushDueTelegramReminders({
    doState: db,
    now: t0 + 5001,
    baseBackoffMs: 10_000,
    perChatPaceMs: 0,
    sendReply: async () => { attempts += 1; return true; },
  });
  assert.equal(attempts, 0);
  assert.equal(duringBackoff.fired, 0);

  // After backoff expires, recovery sends all 20 and marks fired.
  const recovered = await flushDueTelegramReminders({
    doState: db,
    now: t0 + 20_000,
    baseBackoffMs: 10_000,
    perChatPaceMs: 0,
    sendReply: async () => true,
  });
  assert.equal(recovered.fired, 20);
  assert.equal(recovered.delivered, 20);
  assert.deepEqual(
    db.prepare('SELECT status, COUNT(*) AS n FROM telegram_reminders GROUP BY status').all().map(r => ({ ...r })),
    [{ status: 'fired', n: 20 }],
  );

  // Exhausting maxRetries transitions a failing reminder to status='failed'.
  const perm = createReminder(db, { userId: 'u3', chatId: 'c3', text: 'PERM', dueAt: t0 + 1000, explicitCommand: true, now: t0 });
  assert.ok(perm.ok);
  let clock = t0 + 2000;
  for (let attempt = 1; attempt <= MAX_REMINDER_RETRIES; attempt += 1) {
    const out = await flushDueTelegramReminders({
      doState: db,
      now: clock,
      baseBackoffMs: 1_000,
      maxRetries: MAX_REMINDER_RETRIES,
      sendReply: async () => false,
    });
    if (attempt < MAX_REMINDER_RETRIES) {
      assert.equal(out.retried, 1);
      clock += 1_000 * (2 ** (attempt - 1)) + 10;
    } else {
      assert.equal(out.failed, 1);
    }
  }
  const permRow = db.prepare('SELECT status, retry_count FROM telegram_reminders WHERE id = ?').get(perm.reminder.id);
  assert.equal(permRow.status, 'failed');
  assert.equal(permRow.retry_count, MAX_REMINDER_RETRIES);

  // Stuck 'sending' rows from crashed workers move to 'ambiguous' (fail-closed, no blind resend).
  const stuck = createReminder(db, { userId: 'u4', chatId: 'c4', text: 'STUCK', dueAt: t0 + 1000, explicitCommand: true, now: t0 });
  db.prepare("UPDATE telegram_reminders SET status = 'sending', updated_at = ? WHERE id = ?").run(t0, stuck.reminder.id);
  const swept = sweepStuckSendingReminders(db, { now: t0 + 600_000, staleMs: 60_000 });
  assert.equal(swept.ambiguous, 1);
  assert.equal(db.prepare('SELECT status FROM telegram_reminders WHERE id = ?').get(stuck.reminder.id).status, 'ambiguous');

  // Legacy unmigrated table migrates idempotently on ensureRemindersSchema.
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
  assert.ok(cols.has('updated_at') && cols.has('retry_count') && cols.has('next_retry_at'));
});

// ---- R01-R04 & R14: Arabic-Indic digits, surrogate-safe slice, DST gaps ----

test('R01-R04 & R14: Arabic-Indic digits, surrogate-safe truncation, and DST spring-forward gap rejection', () => {
  const fixed = Date.parse('2026-12-23T07:00:00Z');
  const arRel = parseTelegramReminderCommand('/remind بعد ٣ ساعات موعد', { now: fixed });
  assert.equal(arRel.action, 'create');
  assert.equal((arRel.dueAt - fixed) / 60_000, 180);

  const arTom = parseTelegramReminderCommand('/remind بكرة ٠٩:٣٠ موعد', { now: fixed });
  assert.equal(arTom.action, 'create');
  assert.equal(arTom.lang, 'ar');

  const emoji = parseTelegramReminderCommand(`/remind in 5m ${'a'.repeat(299)}📖end`, { now: fixed });
  assert.equal(emoji.action, 'create');
  assert.equal(emoji.text.isWellFormed(), true);
  assert.ok(emoji.text.length <= 300);

  // DST spring-forward gaps: Cairo 2026-04-24 00:30 and Berlin 2026-03-29 02:30.
  const cairoGap = parseTelegramReminderCommand('/remind tomorrow 00:30 TEST', {
    timeZone: 'Africa/Cairo',
    now: Date.parse('2026-04-23T12:00:00Z'),
  });
  assert.equal(cairoGap.action, 'invalid');
  assert.equal(cairoGap.error, 'dst_nonexistent_time');
  assert.equal(cairoGap.dueAt, undefined);

  const berlinGap = parseTelegramReminderCommand('/remind tomorrow 02:30 TEST', {
    timeZone: 'Europe/Berlin',
    now: Date.parse('2026-03-28T12:00:00Z'),
  });
  assert.equal(berlinGap.action, 'invalid');
  assert.equal(berlinGap.error, 'dst_nonexistent_time');

  const syncEn = resolveTelegramReminderCommandSync('/remind tomorrow 00:30 TEST', {
    timeZone: 'Africa/Cairo',
    now: Date.parse('2026-04-23T12:00:00Z'),
  });
  assert.equal(syncEn.error, 'dst_nonexistent_time');
  assert.match(syncEn.text, /daylight saving/i);

  const syncAr = resolveTelegramReminderCommandSync('/remind tomorrow 00:30 TEST', {
    arabic: true,
    timeZone: 'Africa/Cairo',
    now: Date.parse('2026-04-23T12:00:00Z'),
  });
  assert.equal(syncAr.error, 'dst_nonexistent_time');
  assert.match(syncAr.text, /التوقيت الصيفي/);

  // Non-gap dates keep exact wall-clock hour.
  const ny = parseTelegramReminderCommand('/remind tomorrow 09:00 TEST', {
    timeZone: 'America/New_York',
    now: Date.parse('2026-03-07T12:00:00Z'),
  });
  assert.equal(ny.action, 'create');
  const nyActual = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(ny.dueAt);
  assert.equal(nyActual, '09:00');
});

// ---- C03/C04 & /.well-known/agent.json ----

test('C03/C04 & A2A alias: guest /help and /time dispatch 0 LLM jobs; /.well-known/agent.json aliases agent-card.json', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    if (String(u).endsWith('/sendMessage')) {
      sent.push(JSON.parse(init.body).text);
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    return Response.json({ ok: true, result: {} });
  };
  try {
    const rHelp = await handleIngress(makeTgReq('/help', { seq: 1 }), env);
    assert.equal(rHelp.status, 200);
    assert.match(sent.at(-1), /What you can do here/);
    assert.doesNotMatch(sent.at(-1), /\/file|\/agents|\/enable|\/muse/);

    const rTime = await handleIngress(makeTgReq('/time', { seq: 2 }), env);
    assert.equal(rTime.status, 200);
    assert.match(sent.at(-1), /Current time/);

    assert.equal(rig.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);

    const card1 = await handleIngress(new Request('https://fixture.invalid/.well-known/agent-card.json'), env);
    const card2 = await handleIngress(new Request('https://fixture.invalid/.well-known/agent.json'), env);
    assert.equal(card1.status, 200);
    assert.equal(card2.status, 200);
    assert.deepEqual(await card2.json(), await card1.json());
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

// ---- P07: Honest privacy disclosure ----

test('P07: privacy notice and welcome disclose optional public-API destinations (EN & AR)', () => {
  const expectedApis = ['Open-Meteo', 'open.er-api.com', 'NASA', 'OpenAlex', 'DictionaryAPI', 'Nager.Date', 'RestCountries'];
  const privEn = buildTelegramPrivacyReply({ action: 'status', arabic: false });
  const privAr = buildTelegramPrivacyReply({ action: 'status', arabic: true });
  const welEn = telegramWelcome({ language_code: 'en' }, 'Guest');
  const welAr = telegramWelcome({ language_code: 'ar' }, 'ضيف');
  for (const text of [privEn, privAr, welEn, welAr]) {
    for (const api of expectedApis) {
      assert.ok(text.includes(api), `expected ${api} in disclosure: ${text}`);
    }
  }
});

// ---- P08: Telegram 400 reply rejection surfaced & logged ----

test('P08: executeTelegramLifeCommand surfaces deliveryError and logs warning on rejected reply', async () => {
  const warns = [];
  const origWarn = console.warn;
  console.warn = (msg) => warns.push(String(msg));
  try {
    const db = new DatabaseSync(':memory:');
    const now = Date.now();
    const res = await executeTelegramLifeCommand({
      cmdPlane: {
        handled: true,
        command: 'remind',
        pendingAsync: true,
        parsed: {
          command: 'remind',
          action: 'create',
          text: 'test p08',
          dueAt: now + 60_000,
          scheduleLabel: 'in 1m',
          explicitCommand: true,
        },
      },
      env: {},
      doState: db,
      userId: 'u-p08',
      chatId: 'c-p08',
      isOwner: false,
      text: '/remind in 1m test p08',
      deps: { sendReply: async () => false, now },
    });
    assert.equal(res.delivered, false);
    assert.equal(res.ok, false);
    assert.equal(res.deliveryError, 'telegram_reply_rejected');
    assert.ok(warns.some(w => w.includes('telegram_life_reply_failed')));
  } finally {
    console.warn = origWarn;
  }
});

// ---- L03 bonus: live webhook /weather Paris forwards language_code hint ----

test('L03: live webhook /weather Paris forwards message.from.language_code for 21-language headers', async () => {
  const rig = createDoHarness(TE);
  const s = rig.doInstance;
  s.setControlMode('RUNNING');
  const env = { ...TE, BRIDGE_STATE: { getByName: () => s } };
  const sent = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (u, init) => {
    const url = String(u);
    if (url.includes('geocoding')) return Response.json({ results: [{ name: 'Paris', latitude: 48.85, longitude: 2.35, country_code: 'FR' }] });
    if (url.includes('open-meteo')) return Response.json({ current: { temperature_2m: 18, relative_humidity_2m: 60, wind_speed_10m: 12 } });
    if (url.endsWith('/sendMessage')) {
      sent.push(JSON.parse(init.body).text);
      return Response.json({ ok: true, result: { message_id: sent.length } });
    }
    return Response.json({ ok: true, result: {} });
  };
  try {
    const makeLangReq = (lang, seq) => new Request('https://fixture.invalid/webhooks/telegram', {
      method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': TE.TELEGRAM_WEBHOOK_SECRET, 'content-type': 'application/json' },
      body: JSON.stringify({
        update_id: seq,
        message: {
          message_id: seq,
          date: Math.floor(Date.now() / 1000),
          from: { id: 47821, first_name: 'Guest', language_code: lang },
          chat: { type: 'private', id: 47821 },
          text: '/weather Paris',
        },
      }),
    });
    const rFr = await handleIngress(makeLangReq('fr', 501), env);
    assert.equal(rFr.status, 200);
    assert.match(sent.at(-1), /Météo/i);

    const rJa = await handleIngress(makeLangReq('ja', 502), env);
    assert.equal(rJa.status, 200);
    assert.match(sent.at(-1), /天気/);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});
