// Wave 8B focused tests for GL-05, GL-06, GL-07, GL-10, GL-11.
// Zero real network calls — all fetches are mocked.

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  APOD_CACHE_TTL_MS,
  PUBLIC_API_ALLOWED_HOSTS,
  clearNasaApodCache,
  fetchFxRate,
  fetchHolidays,
  fetchNasaApod,
  formatPublicApiResult,
  safePublicApiFetch,
} from '../src/public-apis-toolkit.mjs';
import {
  LIFE_RATE_LIMIT_MAX_KEYS,
  LIFE_RATE_LIMIT_MAX_REQUESTS,
  checkLifeCommandRateLimit,
  clearLifeRateLimits,
  executeTelegramLifeCommand,
  flushDueTelegramReminders,
} from '../src/telegram-life-handlers.mjs';
import { createReminder, ensureRemindersSchema } from '../src/telegram-reminders.mjs';

const FIXED_NOW = Date.parse('2026-12-23T12:00:00Z');

function makeDoSqlShim(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      return stmt.run(...params);
    },
  };
}

// ---- GL-05: FX open.er-api.com primary, frankfurter.dev fallback, strict validation, same-currency ----

test('GL-05: allowlist includes open.er-api.com and api.frankfurter.dev; USD->EGP/SAR/AED work via open.er-api.com', async () => {
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('open.er-api.com'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.frankfurter.dev'));

  const seenUrls = [];
  const mockFetch = async (url) => {
    seenUrls.push(String(url));
    return Response.json({
      result: 'success',
      base_code: 'USD',
      time_last_update_utc: 'Wed, 23 Dec 2026 00:02:31 +0000',
      rates: { USD: 1, EGP: 49.5, SAR: 3.75, AED: 3.6725 },
    });
  };

  const egp = await fetchFxRate({ amount: 100, from: 'USD', to: 'EGP' }, { fetchImpl: mockFetch });
  assert.equal(egp.ok, true);
  assert.equal(egp.source, 'open.er-api.com');
  assert.equal(egp.rate, 49.5);
  assert.equal(egp.unitRate, 49.5);
  assert.equal(egp.converted, 4950);
  assert.equal(egp.date, '2026-12-23');
  assert.ok(seenUrls[0].startsWith('https://open.er-api.com/v6/latest/USD'));

  const sar = await fetchFxRate({ amount: 10, from: 'USD', to: 'SAR' }, { fetchImpl: mockFetch });
  assert.equal(sar.ok, true);
  assert.equal(sar.converted, 37.5);

  const aed = await fetchFxRate({ amount: 20, from: 'USD', to: 'AED' }, { fetchImpl: mockFetch });
  assert.equal(aed.ok, true);
  assert.equal(aed.converted, 73.45);
});

test('GL-05: falls back to api.frankfurter.dev/v1/latest when open.er-api.com fails', async () => {
  const seen = [];
  const mockFetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.includes('open.er-api.com')) {
      return new Response('upstream error', { status: 503 });
    }
    if (u.includes('api.frankfurter.dev/v1/latest')) {
      return Response.json({ amount: 50, base: 'USD', date: '2026-12-23', rates: { EUR: 46.0 } });
    }
    return new Response('not found', { status: 404 });
  };

  const res = await fetchFxRate({ amount: 50, from: 'USD', to: 'EUR' }, { fetchImpl: mockFetch });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'api.frankfurter.dev');
  assert.equal(res.converted, 46.0);
  assert.equal(res.unitRate, 0.92);
  assert.equal(seen.length, 2);
});

test('GL-05: rejects bad amounts with invalid_amount and handles same-currency with 0 fetch calls', async () => {
  let calls = 0;
  const neverFetch = async () => {
    calls += 1;
    return Response.json({});
  };

  for (const badAmount of [-100, -0.01, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '100', 'abc', null, 1e12 + 1]) {
    const res = await fetchFxRate({ amount: badAmount, from: 'USD', to: 'EUR' }, { fetchImpl: neverFetch });
    assert.equal(res.ok, false, `expected invalid_amount for ${String(badAmount)}`);
    assert.equal(res.error, 'invalid_amount');
  }

  const sameUsd = await fetchFxRate({ amount: 250, from: 'usd', to: 'USD' }, { fetchImpl: neverFetch, now: FIXED_NOW });
  assert.equal(sameUsd.ok, true);
  assert.equal(sameUsd.rate, 1);
  assert.equal(sameUsd.unitRate, 1);
  assert.equal(sameUsd.converted, 250);

  const sameEgp = await fetchFxRate({ amount: 42.5, from: 'EGP', to: 'egp' }, { fetchImpl: neverFetch, now: FIXED_NOW });
  assert.equal(sameEgp.ok, true);
  assert.equal(sameEgp.rate, 1);
  assert.equal(sameEgp.converted, 42.5);

  assert.equal(calls, 0);
});

// ---- GL-06: NASA APOD optional key + TTL cache + 429 handling ----

test('GL-06: NASA APOD caches hits within TTL, supports custom key, and handles 429 cleanly', async () => {
  clearNasaApodCache();
  let calls = 0;
  const seenUrls = [];
  const mockFetch = async (url) => {
    calls += 1;
    seenUrls.push(String(url));
    return Response.json({
      title: 'Carina Nebula',
      date: '2026-12-23',
      explanation: 'Deep field image from JWST.',
      url: 'https://apod.nasa.gov/carina.jpg',
      media_type: 'image',
    });
  };

  // Default DEMO_KEY: first call fetches, second call hits cache
  const first = await fetchNasaApod({ fetchImpl: mockFetch, now: FIXED_NOW });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.match(seenUrls[0], /api_key=DEMO_KEY/);

  const second = await fetchNasaApod({ fetchImpl: mockFetch, now: FIXED_NOW + 60_000 });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.title, 'Carina Nebula');
  assert.equal(calls, 1);

  // After TTL expires, refetches
  const third = await fetchNasaApod({ fetchImpl: mockFetch, now: FIXED_NOW + APOD_CACHE_TTL_MS + 1 });
  assert.equal(third.ok, true);
  assert.equal(third.cached, false);
  assert.equal(calls, 2);

  // Custom env.NASA_API_KEY gets its own cache slot and is used in query
  const custom1 = await fetchNasaApod({ env: { NASA_API_KEY: 'my-nasa-key-abc' }, fetchImpl: mockFetch, now: FIXED_NOW });
  assert.equal(custom1.ok, true);
  assert.equal(custom1.cached, false);
  assert.match(seenUrls[2], /api_key=my-nasa-key-abc/);

  const custom2 = await fetchNasaApod({ env: { NASA_API_KEY: 'my-nasa-key-abc' }, fetchImpl: mockFetch, now: FIXED_NOW + 1000 });
  assert.equal(custom2.ok, true);
  assert.equal(custom2.cached, true);
  assert.equal(calls, 3);

  // Custom opts.apiKey error must redact key
  const errRes = await fetchNasaApod({
    apiKey: 'secret-nasa-xyz-999',
    fetchImpl: async () => { throw new Error('network failed for secret-nasa-xyz-999'); },
    now: FIXED_NOW,
  });
  assert.equal(errRes.ok, false);
  assert.doesNotMatch(errRes.error, /secret-nasa-xyz-999/);

  // 429 handled cleanly with user-friendly message
  const rateRes = await fetchNasaApod({
    apiKey: 'rate-limited-key',
    fetchImpl: async () => new Response('Too Many Requests', { status: 429 }),
    now: FIXED_NOW,
  });
  assert.equal(rateRes.ok, false);
  assert.equal(rateRes.status, 429);
  assert.equal(rateRes.error, 'rate_limited');
  assert.match(rateRes.message, /429/);
  assert.match(formatPublicApiResult(rateRes), /429/);
});

// ---- GL-07: Multilingual formatting & localized reminder notifications ----

test('GL-07: formatPublicApiResult supports multiple languages beyond binary ar/en', () => {
  const sampleFx = {
    kind: 'fx',
    ok: true,
    source: 'open.er-api.com',
    amount: 100,
    from: 'USD',
    to: 'EUR',
    unitRate: 0.92,
    converted: 92,
    date: '2026-12-23',
  };
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'ar' }), /سعر الصرف/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'en' }), /FX \(2026-12-23\)/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'fr' }), /Change \(2026-12-23\)/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'es' }), /Tipo de cambio/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'de' }), /Wechselkurs/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'ru' }), /Курс валют/);
  assert.match(formatPublicApiResult(sampleFx, { langCode: 'tr' }), /Döviz Kuru/);

  const sampleWeather = {
    kind: 'weather',
    ok: true,
    source: 'api.open-meteo.com',
    location: 'Paris, FR',
    temperatureC: 12,
    humidityPct: 70,
    windKmh: 15,
    tempMinC: 8,
    tempMaxC: 14,
  };
  assert.match(formatPublicApiResult(sampleWeather, { langCode: 'fr' }), /Météo — Paris, FR/);
  assert.match(formatPublicApiResult(sampleWeather, { langCode: 'fr' }), /Humidité/);
  assert.match(formatPublicApiResult(sampleWeather, { langCode: 'de' }), /Wetter — Paris, FR/);
  assert.match(formatPublicApiResult(sampleWeather, { langCode: 'tr' }), /Hava Durumu/);
});

test('GL-07: flushDueTelegramReminders localizes notification prefix per reminder language', async () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeDoSqlShim(db);
  ensureRemindersSchema(sql);

  createReminder(sql, { id: 'r-ar', userId: 'u1', chatId: 'c-ar', text: 'راجع الإيميل الآن', dueAt: FIXED_NOW - 1000, now: FIXED_NOW - 5000, explicitCommand: true });
  createReminder(sql, { id: 'r-fr', userId: 'u2', chatId: 'c-fr', text: 'Bonjour, vérifier le rapport pour demain', dueAt: FIXED_NOW - 1000, now: FIXED_NOW - 5000, explicitCommand: true });
  createReminder(sql, { id: 'r-en', userId: 'u3', chatId: 'c-en', text: 'Check the reactor temperature', dueAt: FIXED_NOW - 1000, now: FIXED_NOW - 5000, explicitCommand: true });

  const sent = new Map();
  const res = await flushDueTelegramReminders({
    doState: { ctx: { storage: { sql } } },
    now: FIXED_NOW,
    sendReply: async (_env, chatId, msg) => {
      sent.set(chatId, msg);
      return true;
    },
  });

  assert.equal(res.fired, 3);
  assert.equal(res.delivered, 3);
  assert.match(sent.get('c-ar'), /^تذكير: /);
  assert.match(sent.get('c-fr'), /^Rappel: /);
  assert.match(sent.get('c-en'), /^Reminder: /);
});

// ---- GL-10: Per-user sliding-window rate limiting before fetch / DO write ----

test('GL-10: executeTelegramLifeCommand rate-limits bursts before fetch and DO writes', async () => {
  clearLifeRateLimits();
  let fetchCalls = 0;
  let doWrites = 0;
  const replies = [];

  const fxCmdPlane = {
    handled: true,
    command: 'fx',
    pendingAsync: true,
    parsed: { kind: 'fx', command: 'fx', amount: 100, from: 'USD', to: 'EGP' },
  };
  const remindCmdPlane = {
    handled: true,
    command: 'remind',
    pendingAsync: true,
    parsed: { command: 'remind', action: 'create', text: 'test', dueAt: FIXED_NOW + 60_000, scheduleLabel: 'in 1m' },
  };

  const deps = {
    now: FIXED_NOW,
    fetchImpl: async () => {
      fetchCalls += 1;
      return Response.json({ result: 'success', base_code: 'USD', rates: { EGP: 49.5 } });
    },
    sendReply: async (_env, _chat, msg) => {
      replies.push(msg);
      return true;
    },
  };
  const doState = {
    createReminder: async () => {
      doWrites += 1;
      return { ok: true, reminder: { id: 'rem-1', text: 'test', due_at: FIXED_NOW + 60_000 } };
    },
  };

  // Consume all 12 allowed requests for user-burst
  for (let i = 0; i < LIFE_RATE_LIMIT_MAX_REQUESTS; i += 1) {
    const res = await executeTelegramLifeCommand({
      cmdPlane: fxCmdPlane,
      userId: 'user-burst',
      chatId: 'chat-burst',
      text: 'Bonjour /fx 100 USD to EGP',
      langMeta: { code: 'fr' },
      deps,
    });
    assert.equal(res.rateLimited, undefined);
  }
  assert.equal(fetchCalls, LIFE_RATE_LIMIT_MAX_REQUESTS);

  // 13th request (public API) must be blocked BEFORE fetch
  const blockedFx = await executeTelegramLifeCommand({
    cmdPlane: fxCmdPlane,
    userId: 'user-burst',
    chatId: 'chat-burst',
    text: 'Bonjour /fx 100 USD to EGP',
    langMeta: { code: 'fr' },
    deps,
  });
  assert.equal(blockedFx.rateLimited, true);
  assert.equal(blockedFx.kind, 'rate_limit');
  assert.ok(blockedFx.retryAfterSec >= 1);
  assert.match(blockedFx.text, /Limite de requêtes atteinte/i);
  assert.equal(fetchCalls, LIFE_RATE_LIMIT_MAX_REQUESTS);

  // 14th request (reminder write) must be blocked BEFORE DO write
  const blockedRem = await executeTelegramLifeCommand({
    cmdPlane: remindCmdPlane,
    doState,
    userId: 'user-burst',
    chatId: 'chat-burst',
    isOwner: true,
    langMeta: { code: 'ar' },
    deps,
  });
  assert.equal(blockedRem.rateLimited, true);
  assert.match(blockedRem.text, /الحد المؤقت/);
  assert.equal(doWrites, 0);

  // Different user is unaffected
  const otherUser = await executeTelegramLifeCommand({
    cmdPlane: fxCmdPlane,
    userId: 'user-other',
    chatId: 'chat-other',
    langMeta: { code: 'en' },
    deps,
  });
  assert.equal(otherUser.rateLimited, undefined);
  assert.equal(fetchCalls, LIFE_RATE_LIMIT_MAX_REQUESTS + 1);

  // Sliding window allows requests again after 60s
  const afterWindow = await executeTelegramLifeCommand({
    cmdPlane: fxCmdPlane,
    userId: 'user-burst',
    chatId: 'chat-burst',
    langMeta: { code: 'en' },
    deps: { ...deps, now: FIXED_NOW + 61_000 },
  });
  assert.equal(afterWindow.rateLimited, undefined);

  // Auto-eviction keeps memory bounded
  for (let i = 0; i < LIFE_RATE_LIMIT_MAX_KEYS + 50; i += 1) {
    checkLifeCommandRateLimit({ userId: `evict-${i}`, chatId: 'c', now: FIXED_NOW + 120_000 });
  }
  clearLifeRateLimits();
});

// ---- GL-11: fetchHolidays year bounds & streaming maxBytes ----

test('GL-11: fetchHolidays rejects invalid years before fetch and safePublicApiFetch caps streaming body', async () => {
  let called = 0;
  const neverFetch = async () => {
    called += 1;
    return Response.json([]);
  };

  for (const badYear of [999999, -5, 0, 1899, 2101, Number.NaN, 2026.5, 'abc', null, '']) {
    const res = await fetchHolidays({ countryCode: 'EG', year: badYear }, { fetchImpl: neverFetch });
    assert.equal(res.ok, false, `expected invalid_year for ${String(badYear)}`);
    assert.equal(res.error, 'invalid_year');
  }
  assert.equal(called, 0);

  // Streaming body > maxBytes without Content-Length is rejected
  const chunk = new Uint8Array(64 * 1024).fill(65);
  const stream = new ReadableStream({
    start(ctrl) {
      for (let i = 0; i < 6; i += 1) ctrl.enqueue(chunk);
      ctrl.close();
    },
  });
  const bigRes = await safePublicApiFetch('https://api.open-meteo.com/v1/forecast?latitude=30&longitude=31', {
    maxBytes: 262_144,
    fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  assert.equal(bigRes.ok, false);
});
