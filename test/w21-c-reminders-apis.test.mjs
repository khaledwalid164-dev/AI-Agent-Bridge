import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  clearNasaApodCache,
  fetchCountryInfo,
  fetchDefinition,
  fetchNasaApod,
  fetchPapers,
  formatPublicApiResult,
  safePublicApiFetch,
} from '../src/public-apis-toolkit.mjs';
import {
  ensureTelegramReceiptsSchema,
  pruneTelegramReceipts,
  recordTelegramEffectReceipt,
} from '../src/telegram-receipts.mjs';
import { handleTelegramDbCommand } from '../src/telegram-db-commands.mjs';
import { handleTelegramPlansAndStudyCommand } from '../src/telegram-companion-planner.mjs';
import {
  createReminder,
  ensureRemindersSchema,
  listDuePendingReminders,
  parseNaturalReminderExpression,
  selectAndPaceRemindersForFlush,
} from '../src/telegram-reminders.mjs';

function makeSqlAdapter(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(?:SELECT|PRAGMA|WITH)\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0, changes: 0 };
      }
      const res = stmt.run(...params);
      const changes = Number(res?.changes ?? 0);
      return { toArray: () => [], rowsWritten: changes, changes };
    },
  };
}

test('W19-05: O(1) indexed offset pruning uses idx_tg_receipts_updated, never COUNT(*)/NOT IN, and keeps exact maxRows newest rows', () => {
  const db = new DatabaseSync(':memory:');
  const baseSql = makeSqlAdapter(db);
  const queries = [];
  const spySql = {
    exec(query, ...params) {
      queries.push(query);
      return baseSql.exec(query, ...params);
    },
  };

  ensureTelegramReceiptsSchema(spySql);
  const indexes = db.prepare("PRAGMA index_list('telegram_update_receipts')").all();
  assert.ok(indexes.some(idx => idx.name === 'idx_tg_receipts_updated'));

  const now = 1_770_000_000_000;
  // Insert 15 rows: 5 with updated_at=now+100 (tie-broken by update_id), 10 with older updated_at
  for (let i = 1; i <= 10; i += 1) {
    recordTelegramEffectReceipt(spySql, { updateId: i, action: 'cmd', outcome: 'ok', now: now + i });
  }
  for (let i = 11; i <= 15; i += 1) {
    recordTelegramEffectReceipt(spySql, { updateId: i, action: 'cmd', outcome: 'ok', now: now + 100 });
  }

  queries.length = 0;
  pruneTelegramReceipts(spySql, now + 100, 7);

  assert.equal(queries.some(q => /SELECT\s+COUNT\(\*\)/i.test(q)), false, 'must never execute SELECT COUNT(*)');
  assert.equal(queries.some(q => /\bNOT\s+IN\b/i.test(q)), false, 'must never execute NOT IN');
  assert.equal(queries.some(q => /LIMIT\s+1\s+OFFSET/i.test(q)), true, 'must execute LIMIT 1 OFFSET ?');

  const remaining = db.prepare('SELECT update_id, updated_at FROM telegram_update_receipts ORDER BY updated_at DESC, update_id DESC').all();
  assert.equal(remaining.length, 7);
  // Newest 7 are update_ids 15, 14, 13, 12, 11 (at now+100), then 10, 9 (at now+10, now+9)
  assert.deepEqual(remaining.map(r => r.update_id), [15, 14, 13, 12, 11, 10, 9]);
  db.close();
});

test('W19-06: passive reads/non-consent commands keep null consent untouched, and opted-out users get zero writes', async () => {
  let consentWrites = 0;
  let profileWrites = 0;
  const passiveDo = {
    getClientProfile: async () => ({ user_id: 'u_null', chat_id: 'c_null', memory_opt_in: null, preferred_name: 'Guest' }),
    getClientMemoryOptIn: async () => ({ opted_in: false, memory_opt_in: 0, exists: false }),
    setClientMemoryOptIn: async () => { consentWrites += 1; },
    upsertClientProfile: async () => { profileWrites += 1; },
    listClientPlans: async () => [{ id: 'p1', title: 'Review', cadence_minutes: 1440, next_run_at: Date.UTC(2026, 5, 1, 12, 0), status: 'active' }],
    updateClientPlanStatus: async () => ({ ok: true }),
    listReminders: async () => [],
  };
  const sendReply = async () => true;

  await handleTelegramDbCommand({ text: '/profile', doState: passiveDo, userId: 'u_null', chatId: 'c_null', isOwner: false, sendReply });
  await handleTelegramPlansAndStudyCommand({ text: '/plans list', doState: passiveDo, userId: 'u_null', chatId: 'c_null', isOwner: false, sendReply });
  await handleTelegramPlansAndStudyCommand({ text: '/plans pause p1', doState: passiveDo, userId: 'u_null', chatId: 'c_null', isOwner: false, sendReply });
  assert.equal(consentWrites, 0);
  assert.equal(profileWrites, 0);

  // Explicit opt-out (0 or false) strictly blocks writes on both /remember and /study
  const optedOutDo = {
    getClientProfile: async () => ({ user_id: 'u_off', chat_id: 'c_off', memory_opt_in: 0 }),
    getClientMemoryOptIn: async () => ({ opted_in: false, memory_opt_in: 0, exists: true }),
    setClientMemoryOptIn: async () => { consentWrites += 1; },
    upsertClientProfile: async () => { profileWrites += 1; },
    recordTelegramUserActivity: async () => { profileWrites += 1; },
    addClientPlan: async () => { profileWrites += 1; },
  };
  const remOff = await handleTelegramDbCommand({ text: '/remember keep short', doState: optedOutDo, userId: 'u_off', chatId: 'c_off', isOwner: false, sendReply });
  const studyOff = await handleTelegramPlansAndStudyCommand({ text: '/study Physics daily at 9am', doState: optedOutDo, userId: 'u_off', chatId: 'c_off', isOwner: false, sendReply });
  assert.equal(remOff.saved, false);
  assert.equal(remOff.optedOut, true);
  assert.equal(studyOff.saved, false);
  assert.equal(studyOff.optedOut, true);
  assert.equal(consentWrites, 0);
  assert.equal(profileWrites, 0);
});

test('HD-01: safePublicApiFetch cancels response body on 301 redirect and 500 error, and reads 200 body normally', async () => {
  let canceled301 = 0;
  const r301 = await safePublicApiFetch('https://api.frankfurter.dev/v1/latest', {
    fetchImpl: async () => ({
      status: 301,
      ok: false,
      headers: new Headers({ location: 'https://api.frankfurter.dev/v2/latest' }),
      body: { cancel: async () => { canceled301 += 1; } },
    }),
  });
  assert.equal(r301.ok, false);
  assert.equal(canceled301, 1);

  let canceled500 = 0;
  const r500 = await safePublicApiFetch('https://api.frankfurter.dev/v1/latest', {
    fetchImpl: async () => ({
      status: 500,
      ok: false,
      headers: new Headers(),
      body: { cancel: async () => { canceled500 += 1; } },
    }),
  });
  assert.equal(r500.ok, false);
  assert.equal(canceled500, 1);

  let canceled200 = 0;
  const r200 = await safePublicApiFetch('https://api.frankfurter.dev/v1/latest', {
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: { cancel: async () => { canceled200 += 1; } },
      async text() { return '{"ok":true}'; },
    }),
  });
  assert.equal(r200.ok, true);
  assert.deepEqual(r200.data, { ok: true });
  assert.equal(canceled200, 0);
});

test('HD-02..05: NASA APOD, OpenAlex, Dictionary, and Countries validate types, enforce https URLs, and strip bidi controls', async () => {
  clearNasaApodCache();
  const bidi = '\u202E\u2066\u200F\u061C';

  // NASA APOD: rejects http:// / javascript: / loopback mediaUrl, strips bidi
  const nasaHttp = await fetchNasaApod({
    bypassCache: true,
    fetchImpl: async () => Response.json({
      title: `${bidi}Nebula\u202C`,
      date: 20260308,
      explanation: `Bright ${bidi}clouds\u2069`,
      url: 'http://apod.nasa.gov/image.jpg',
      media_type: { bad: true },
    }),
  });
  assert.equal(nasaHttp.ok, true);
  assert.equal(nasaHttp.title, 'Nebula');
  assert.equal(nasaHttp.explanation, 'Bright clouds');
  assert.equal(nasaHttp.date, null);
  assert.equal(nasaHttp.mediaUrl, null);
  assert.equal(nasaHttp.mediaType, 'image');
  assert.equal(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(formatPublicApiResult(nasaHttp)), false);

  const nasaJs = await fetchNasaApod({
    bypassCache: true,
    fetchImpl: async () => Response.json({
      title: 'Solar Flare',
      explanation: 'Coronal mass ejection.',
      url: 'javascript:alert(1)',
    }),
  });
  assert.equal(nasaJs.mediaUrl, null);

  const nasaPrivate = await fetchNasaApod({
    bypassCache: true,
    fetchImpl: async () => Response.json({
      title: 'Loopback',
      explanation: 'Test.',
      url: 'https://127.0.0.1/secret.jpg',
    }),
  });
  assert.equal(nasaPrivate.mediaUrl, null);

  // OpenAlex: non-string display_name, NaN citations/year, http/js DOI rejected, bidi stripped
  const papers = await fetchPapers({ query: `${bidi}catalysis` }, {
    fetchImpl: async () => Response.json({
      results: [
        { display_name: `${bidi}Zeolite Study\u202C`, doi: 'http://doi.org/10.1000/a', cited_by_count: Number.NaN, publication_year: '2025' },
        { display_name: { nested: 1 }, doi: 'javascript:void(0)', cited_by_count: -3, publication_year: 2024 },
        { display_name: 'Valid HTTPS Paper', doi: 'https://doi.org/10.1000/ok', cited_by_count: 12, publication_year: 2025 },
      ],
    }),
  });
  assert.equal(papers.ok, true);
  assert.equal(papers.query, 'catalysis');
  assert.equal(papers.items[0].title, 'Zeolite Study');
  assert.equal(papers.items[0].doi, null);
  assert.equal(papers.items[0].citations, 0);
  assert.equal(papers.items[0].year, null);
  assert.equal(papers.items[1].title, 'Untitled');
  assert.equal(papers.items[1].doi, null);
  assert.equal(papers.items[1].citations, 0);
  assert.equal(papers.items[2].doi, 'https://doi.org/10.1000/ok');
  const paperText = formatPublicApiResult(papers);
  assert.equal(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(paperText), false);
  assert.equal(paperText.includes('[object Object]'), false);

  // Dictionary: non-string fields and bidi controls handled safely
  const def = await fetchDefinition({ word: 'entropy' }, {
    fetchImpl: async () => Response.json([{
      word: `${bidi}entropy\u202C`,
      phonetic: 42,
      meanings: [{
        partOfSpeech: `${bidi}noun`,
        definitions: [{ definition: `${bidi}Disorder measure\u2069`, example: { bad: 1 } }],
      }],
    }]),
  });
  assert.equal(def.ok, true);
  assert.equal(def.word, 'entropy');
  assert.equal(def.phonetic, null);
  assert.equal(def.meanings[0].partOfSpeech, 'noun');
  assert.equal(def.meanings[0].definition, 'Disorder measure');
  assert.equal(def.meanings[0].example, null);
  const defText = formatPublicApiResult(def);
  assert.equal(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(defText), false);
  assert.equal(defText.includes('[object Object]'), false);

  // Countries: non-string/non-finite fields and bidi controls handled safely
  const country = await fetchCountryInfo({ query: 'Egypt' }, {
    fetchImpl: async () => Response.json([{
      name: { common: `${bidi}Egypt\u202C` },
      cca2: `${bidi}EG`,
      capital: [`${bidi}Cairo\u2069`],
      region: 123,
      population: '110000000',
      currencies: { [`${bidi}EGP`]: { name: `${bidi}Egyptian pound\u202C` } },
    }]),
  });
  assert.equal(country.ok, true);
  assert.equal(country.name, 'Egypt');
  assert.equal(country.code, 'EG');
  assert.equal(country.capital, 'Cairo');
  assert.equal(country.region, 'N/A');
  assert.equal(country.population, null);
  assert.deepEqual(country.currencies, ['EGP (Egyptian pound)']);
  const countryText = formatPublicApiResult(country);
  assert.equal(/[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/.test(countryText), false);
});

test('HD-06..07: invalid timezone falls back to UTC, DST spring-forward shifts same day, flush overflow sets nextWakeMs, and listDuePendingReminders round-robins chats', () => {
  // 1. Invalid timezone falls back to UTC cleanly
  const nowUtc = Date.UTC(2026, 5, 1, 10, 0, 0);
  const invalidTzParsed = parseNaturalReminderExpression('at 14:00 check logs', {
    now: nowUtc,
    timeZone: 'Invalid/Timezone_Name',
  });
  assert.ok(invalidTzParsed);
  assert.equal(invalidTzParsed.dueAt, Date.UTC(2026, 5, 1, 14, 0, 0));

  // 2. DST spring-forward gap: America/New_York 2026-03-08 02:30 -> 03:00 EDT same day (07:00 UTC)
  // Case A: same-day "at 2:30 ..." at 01:00 EST (06:00 UTC) on 2026-03-08
  const nySpringSameDayNow = Date.UTC(2026, 2, 8, 6, 0, 0);
  const enGapSameDay = parseNaturalReminderExpression('at 2:30 take medicine', {
    now: nySpringSameDayNow,
    timeZone: 'America/New_York',
  });
  assert.ok(enGapSameDay);
  assert.equal(enGapSameDay.dueAt, Date.UTC(2026, 2, 8, 7, 0, 0));

  const arGapSameDay = parseNaturalReminderExpression('الساعة 2:30 تناول الدواء', {
    now: nySpringSameDayNow,
    timeZone: 'America/New_York',
  });
  assert.ok(arGapSameDay);
  assert.equal(arGapSameDay.dueAt, Date.UTC(2026, 2, 8, 7, 0, 0));

  // Case B: enClock/arClock "tomorrow at 2:30am ..." / "بكرة الساعة 2 الصبح ..." from 2026-03-07 15:00 EST (20:00 UTC) -> 2026-03-08 03:00 EDT (07:00 UTC)
  const nyDayBeforeNow = Date.UTC(2026, 2, 7, 20, 0, 0);
  const enGapTomorrow = parseNaturalReminderExpression('tomorrow at 2:30am take medicine', {
    now: nyDayBeforeNow,
    timeZone: 'America/New_York',
  });
  assert.ok(enGapTomorrow);
  assert.equal(enGapTomorrow.dueAt, Date.UTC(2026, 2, 8, 7, 0, 0));

  const arGapTomorrow = parseNaturalReminderExpression('بكرة الساعة 2 الصبح تناول الدواء', {
    now: nyDayBeforeNow,
    timeZone: 'America/New_York',
  });
  assert.ok(arGapTomorrow);
  assert.equal(arGapTomorrow.dueAt, Date.UTC(2026, 2, 8, 7, 0, 0));

  // 3. Flush overflow (candidateDue.length > limit across distinct chats) returns nextWakeMs
  const overflowRows = [
    { id: 'r1', chat_id: 'c1' },
    { id: 'r2', chat_id: 'c2' },
    { id: 'r3', chat_id: 'c3' },
  ];
  const overflowPace = selectAndPaceRemindersForFlush(null, overflowRows, { now: 5000, limit: 2, perChatPaceMs: 1000 });
  assert.equal(overflowPace.picked.length, 2);
  assert.equal(overflowPace.nextWakeMs, 6000);

  const overflowZeroPace = selectAndPaceRemindersForFlush(null, overflowRows, { now: 5000, limit: 2, perChatPaceMs: 0 });
  assert.equal(overflowZeroPace.picked.length, 2);
  assert.equal(overflowZeroPace.nextWakeMs, 6000);

  // 4. listDuePendingReminders round-robins across chats so noisy chat cannot starve other chats
  const db = new DatabaseSync(':memory:');
  const sql = makeSqlAdapter(db);
  ensureRemindersSchema(sql);
  const t0 = 1_770_000_000_000;
  for (let i = 0; i < 10; i += 1) {
    createReminder(sql, { id: `noisy-${i}`, userId: 'u_noisy', chatId: 'chat_noisy', text: `Noisy ${i}`, dueAt: t0 + i, explicitCommand: true, now: t0 - 1000 });
  }
  createReminder(sql, { id: 'quiet-1', userId: 'u_quiet1', chatId: 'chat_quiet1', text: 'Quiet 1', dueAt: t0 + 50, explicitCommand: true, now: t0 - 1000 });
  createReminder(sql, { id: 'quiet-2', userId: 'u_quiet2', chatId: 'chat_quiet2', text: 'Quiet 2', dueAt: t0 + 60, explicitCommand: true, now: t0 - 1000 });

  const due = listDuePendingReminders(sql, { now: t0 + 100, limit: 4 });
  assert.equal(due.length, 4);
  const pickedChats = due.map(r => r.chat_id);
  assert.ok(pickedChats.includes('chat_noisy'));
  assert.ok(pickedChats.includes('chat_quiet1'));
  assert.ok(pickedChats.includes('chat_quiet2'));
  db.close();
});
