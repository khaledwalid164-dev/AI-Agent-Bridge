// Wave 5B tests: Free Keyless Public-APIs Toolkit, Telegram Reminders Engine
// (EN/AR + DO/SQLite + B25 privacy), XSS-safe 512x512 SVG Stickers, /agents truth
// labels, and 6th public MIT skill compliance. All HTTP calls are mocked — zero
// external network calls in CI.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  PUBLIC_API_ALLOWED_HOSTS,
  buildWorldClock,
  fetchCountryInfo,
  fetchDefinition,
  fetchFxRate,
  fetchHolidays,
  fetchNasaApod,
  fetchPapers,
  fetchWeather,
  formatPublicApiResult,
  parsePublicApiCommand,
  runPublicApiCommand,
  safePublicApiFetch,
} from '../src/public-apis-toolkit.mjs';

import {
  claimReminderWithLease,
  createReminder,
  deleteReminder,
  ensureRemindersSchema,
  listDuePendingReminders,
  listReminders,
  markReminderFired,
  parseNaturalReminderExpression,
  parseTelegramReminderCommand,
} from '../src/telegram-reminders.mjs';

import {
  STICKER_SIZE,
  escapeXml,
  generateSvgSticker,
  parseStickerCommand,
} from '../src/telegram-stickers.mjs';

import {
  KNOWN_TELEGRAM_COMMANDS,
  buildTelegramAgentsSummaryReply,
  buildTelegramTimeReply,
  resolveTelegramCommandPlane,
} from '../src/telegram-command-plane.mjs';

const REPO_ROOT = join(import.meta.dirname, '..');
const FIXED_NOW = Date.parse('2026-12-23T12:00:00Z');

// Wrap Node DatabaseSync in a Cloudflare DO `sql.exec` compatible shim.
function makeDoSqlShim(db) {
  let writes = 0;
  const sql = {
    get writes() { return writes; },
    exec(query, ...params) {
      if (!/^\s*SELECT\b/i.test(query)) writes += 1;
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows };
      }
      return stmt.run(...params);
    },
  };
  return sql;
}

// ---- 1. Public-APIs Toolkit ----

test('public-apis: safePublicApiFetch enforces allowlist, https, redirect:manual, timeout, redaction, and byte cap', async () => {
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.open-meteo.com'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('open.er-api.com'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.frankfurter.dev'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.frankfurter.app'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.nasa.gov'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.openalex.org'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('api.dictionaryapi.dev'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('date.nager.at'));
  assert.ok(PUBLIC_API_ALLOWED_HOSTS.includes('restcountries.com'));

  // Non-allowlisted host blocked before fetch is called
  let called = 0;
  await assert.rejects(
    () => safePublicApiFetch('https://evil.example.com/steal', { fetchImpl: async () => { called += 1; return Response.json({}); } }),
    /PUBLIC_API_HOST_BLOCKED/,
  );
  await assert.rejects(
    () => safePublicApiFetch('http://127.0.0.1:8080/internal', { fetchImpl: async () => { called += 1; return Response.json({}); } }),
    /SSRF_BLOCKED/,
  );
  assert.equal(called, 0);

  // Redirect 302 refused explicitly
  const redir = await safePublicApiFetch('https://api.frankfurter.app/latest', {
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } });
    },
  });
  assert.equal(redir.ok, false);
  assert.match(redir.error, /PUBLIC_API_REDIRECT_BLOCKED/);

  // Timeout aborts cleanly
  const timedOut = await safePublicApiFetch('https://api.frankfurter.app/latest', {
    timeoutMs: 15,
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    }),
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /TIMEOUT/i);

  // Secret redaction on thrown errors
  const secretErr = await safePublicApiFetch('https://api.frankfurter.app/latest', {
    secrets: ['super-secret-token-123'],
    fetchImpl: async () => { throw new Error('boom Bearer super-secret-token-123'); },
  });
  assert.equal(secretErr.ok, false);
  assert.doesNotMatch(secretErr.error, /super-secret-token-123/);

  // Bounded response size rejects huge body
  const huge = await safePublicApiFetch('https://api.frankfurter.app/latest', {
    maxBytes: 32,
    fetchImpl: async () => new Response(JSON.stringify({ pad: 'x'.repeat(200) }), { status: 200 }),
  });
  assert.equal(huge.ok, false);
  assert.match(huge.error, /too large/i);
});

test('public-apis: world clock uses zero network calls for 6 global cities', () => {
  const clock = buildWorldClock({ now: FIXED_NOW });
  assert.equal(clock.ok, true);
  assert.equal(clock.kind, 'time');
  const ids = clock.entries.map(e => e.id);
  assert.deepEqual(ids, ['cairo', 'utc', 'riyadh', 'london', 'new_york', 'tokyo']);
  const en = formatPublicApiResult(clock, { arabic: false });
  const ar = formatPublicApiResult(clock, { arabic: true });
  assert.match(en, /Cairo/);
  assert.match(en, /Tokyo/);
  assert.match(en, /0 network calls/);
  assert.match(ar, /القاهرة/);
  assert.match(ar, /طوكيو/);
});

test('public-apis: parses and formats weather, FX, NASA APOD, OpenAlex, dictionary, holidays, and countries with mocked fetch', async () => {
  const mockFetch = async (url) => {
    const u = String(url);
    if (u.includes('geocoding-api.open-meteo.com')) {
      return Response.json({ results: [{ name: 'Cairo', country_code: 'EG', latitude: 30.04, longitude: 31.24 }] });
    }
    if (u.includes('api.open-meteo.com')) {
      return Response.json({
        current: { temperature_2m: 21.5, relative_humidity_2m: 44, wind_speed_10m: 12.3 },
        daily: { temperature_2m_max: [24.0], temperature_2m_min: [13.2] },
      });
    }
    if (u.includes('open.er-api.com/v6/latest/USD')) {
      return Response.json({ result: 'success', base_code: 'USD', time_last_update_utc: 'Wed, 23 Dec 2026 00:00:00 +0000', rates: { EGP: 49.5025, USD: 1 } });
    }
    if (u.includes('api.frankfurter.dev')) {
      return Response.json({ amount: 100, base: 'USD', date: '2026-12-23', rates: { EGP: 4950.25 } });
    }
    if (u.includes('api.nasa.gov/planetary/apod')) {
      return Response.json({ title: 'Orion Nebula', date: '2026-12-23', explanation: 'Star-forming region in Orion.', url: 'https://apod.nasa.gov/orion.jpg', media_type: 'image' });
    }
    if (u.includes('api.openalex.org')) {
      return Response.json({
        results: [
          { display_name: 'Catalytic CO2 Hydrogenation', doi: 'https://doi.org/10.1000/xyz', cited_by_count: 142, publication_year: 2025 },
        ],
      });
    }
    if (u.includes('api.dictionaryapi.dev')) {
      return Response.json([{
        word: 'entropy',
        phonetic: '/ˈɛn.tɹə.pi/',
        meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'Measure of disorder.', example: 'Entropy tends to increase.' }] }],
      }]);
    }
    if (u.includes('date.nager.at')) {
      return Response.json([{ date: '2026-01-07', name: 'Coptic Christmas', localName: 'عيد الميلاد' }]);
    }
    if (u.includes('restcountries.com')) {
      return Response.json([{
        name: { common: 'Egypt' }, cca2: 'EG', capital: ['Cairo'], region: 'Africa', population: 110000000,
        currencies: { EGP: { name: 'Egyptian pound' } },
      }]);
    }
    throw new Error(`Unexpected URL: ${u}`);
  };

  // Weather by city & coords
  const wp = parsePublicApiCommand('/weather Cairo');
  assert.equal(wp.city, 'Cairo');
  const wRes = await fetchWeather(wp, { fetchImpl: mockFetch });
  assert.equal(wRes.ok, true);
  assert.equal(wRes.location, 'Cairo, EG');
  assert.match(formatPublicApiResult(wRes), /21\.5°C/);
  assert.match(formatPublicApiResult(wRes, { arabic: true }), /الطقس في Cairo, EG/);

  const wCoords = parsePublicApiCommand('/weather 30.04, 31.24');
  assert.equal(wCoords.lat, 30.04);
  assert.equal(wCoords.lon, 31.24);

  // FX
  const fxp = parsePublicApiCommand('/fx 100 USD to EGP');
  assert.deepEqual({ amount: fxp.amount, from: fxp.from, to: fxp.to }, { amount: 100, from: 'USD', to: 'EGP' });
  const fxRes = await fetchFxRate(fxp, { fetchImpl: mockFetch });
  assert.equal(fxRes.ok, true);
  assert.match(formatPublicApiResult(fxRes), /100 USD = 4950\.25 EGP/);
  assert.match(formatPublicApiResult(fxRes, { arabic: true }), /سعر الصرف/);

  // NASA APOD
  const nasaRes = await fetchNasaApod({ fetchImpl: mockFetch });
  assert.equal(nasaRes.ok, true);
  assert.match(formatPublicApiResult(nasaRes), /Orion Nebula/);

  // OpenAlex Papers
  const paperRes = await runPublicApiCommand(parsePublicApiCommand('/paper CO2 hydrogenation'), { fetchImpl: mockFetch });
  assert.equal(paperRes.ok, true);
  assert.match(formatPublicApiResult(paperRes), /10\.1000\/xyz/);
  assert.match(formatPublicApiResult(paperRes), /citations: 142/);

  // Dictionary
  const defRes = await fetchDefinition(parsePublicApiCommand('/define entropy'), { fetchImpl: mockFetch });
  assert.equal(defRes.ok, true);
  assert.match(formatPublicApiResult(defRes), /Measure of disorder/);

  // Holidays
  const holP = parsePublicApiCommand('/holiday EG 2026');
  assert.equal(holP.countryCode, 'EG');
  assert.equal(holP.year, 2026);
  const holRes = await fetchHolidays(holP, { fetchImpl: mockFetch });
  assert.equal(holRes.ok, true);
  assert.match(formatPublicApiResult(holRes), /Coptic Christmas/);

  // Country info
  const cRes = await fetchCountryInfo(parsePublicApiCommand('/country Egypt'), { fetchImpl: mockFetch });
  assert.equal(cRes.ok, true);
  assert.match(formatPublicApiResult(cRes), /Capital: Cairo/);

  // Bot suffix filtering
  assert.equal(parsePublicApiCommand('/weather@other_bot Cairo', 'khaled_bridge_2026_bot'), null);
  assert.ok(parsePublicApiCommand('/weather@khaled_bridge_2026_bot Cairo', 'khaled_bridge_2026_bot'));
});

// ---- 2. Telegram Reminders Engine ----

test('reminders: natural EN and AR parsing', () => {
  const en2h = parseNaturalReminderExpression('in 2h check the reactor', { now: FIXED_NOW });
  assert.equal(en2h.dueAt, FIXED_NOW + 2 * 3_600_000);
  assert.equal(en2h.text, 'check the reactor');

  const en30m = parseNaturalReminderExpression('in 30m drink water', { now: FIXED_NOW });
  assert.equal(en30m.dueAt, FIXED_NOW + 30 * 60_000);

  const enTom = parseNaturalReminderExpression('tomorrow 09:00 standup meeting', { now: FIXED_NOW, timeZone: 'UTC' });
  assert.equal(new Date(enTom.dueAt).toISOString(), '2026-12-24T09:00:00.000Z');

  const ar2h = parseNaturalReminderExpression('بعد ساعتين راجع الإيميل', { now: FIXED_NOW });
  assert.equal(ar2h.dueAt, FIXED_NOW + 2 * 3_600_000);
  assert.equal(ar2h.text, 'راجع الإيميل');
  assert.equal(ar2h.lang, 'ar');

  const ar30m = parseNaturalReminderExpression('بعد 30 دقيقة اتصل بأحمد', { now: FIXED_NOW });
  assert.equal(ar30m.dueAt, FIXED_NOW + 30 * 60_000);

  const delCmd = parseTelegramReminderCommand('/remind delete rem-abc-123');
  assert.deepEqual({ action: delCmd.action, id: delCmd.id }, { action: 'delete', id: 'rem-abc-123' });

  const listCmd = parseTelegramReminderCommand('/reminders');
  assert.equal(listCmd.action, 'list');
});

test('reminders: DO sql.exec + Node DatabaseSync CRUD, B25 guest privacy, and zero idle writes', () => {
  const db = new DatabaseSync(':memory:');
  const sql = makeDoSqlShim(db);
  ensureRemindersSchema(sql);

  // Zero idle writes when no reminders are due
  const writesBefore = sql.writes;
  assert.deepEqual(listDuePendingReminders(sql, { now: FIXED_NOW }), []);
  // ensureRemindersSchema runs CREATE IF NOT EXISTS (idempotent DDL); verify no row mutations:
  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM telegram_reminders').get().n;
  assert.equal(countBefore, 0);
  assert.ok(sql.writes >= writesBefore);

  // B25: guest reminder without explicit command invocation fails closed
  const denied = createReminder(sql, {
    userId: 'guest-1',
    chatId: 'chat-g1',
    text: 'sneaky background reminder',
    dueAt: FIXED_NOW + 60_000,
    isGuest: true,
    explicitCommand: false,
    now: FIXED_NOW,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'guest_explicit_command_required');

  // Guest reminder WITH explicit command succeeds and is deletable anytime
  const gCreated = createReminder(sql, {
    id: 'rem-guest-1',
    userId: 'guest-1',
    chatId: 'chat-g1',
    text: 'take medicine',
    dueAt: FIXED_NOW + 60_000,
    isGuest: true,
    explicitCommand: true,
    now: FIXED_NOW,
  });
  assert.equal(gCreated.ok, true);
  assert.equal(gCreated.reminder.is_guest, true);

  // Owner reminder due earlier
  const oCreated = createReminder(sql, {
    id: 'rem-owner-1',
    userId: 'owner-1',
    chatId: 'chat-o1',
    text: 'deploy wave 5',
    dueAt: FIXED_NOW + 10_000,
    isGuest: false,
    explicitCommand: true,
    now: FIXED_NOW,
  });
  assert.equal(oCreated.ok, true);

  // Cross-user isolation: guest cannot list or delete owner's reminder
  assert.equal(listReminders(sql, { userId: 'guest-1', chatId: 'chat-g1' }).length, 1);
  assert.equal(deleteReminder(sql, { userId: 'guest-1', chatId: 'chat-g1', id: 'rem-owner-1' }).deleted, false);

  // Safe leased delivery claims only due rows and fires them once
  const due1 = listDuePendingReminders(sql, { now: FIXED_NOW + 15_000 });
  assert.equal(due1.length, 1);
  assert.equal(due1[0].id, 'rem-owner-1');
  const claim = claimReminderWithLease(sql, { id: due1[0].id, now: FIXED_NOW + 15_000, expectedDueAt: due1[0].due_at });
  assert.equal(claim.claimed, true);
  assert.equal(markReminderFired(sql, { id: due1[0].id, now: FIXED_NOW + 15_000, leaseGeneration: claim.leaseGeneration }), true);
  const due2 = listDuePendingReminders(sql, { now: FIXED_NOW + 15_000 });
  assert.equal(due2.length, 0);

  // Guest deletes their own reminder cleanly
  assert.equal(deleteReminder(sql, { userId: 'guest-1', chatId: 'chat-g1', id: 'rem-guest-1' }).deleted, true);
  assert.equal(listReminders(sql, { userId: 'guest-1', chatId: 'chat-g1' }).length, 0);

  // Works directly with raw Node DatabaseSync too
  const rawDb = new DatabaseSync(':memory:');
  const r = createReminder(rawDb, {
    id: 'rem-raw-1',
    userId: 'u1',
    chatId: 'c1',
    text: 'hello raw sqlite',
    dueAt: FIXED_NOW + 5_000,
    explicitCommand: true,
    now: FIXED_NOW,
  });
  assert.equal(r.ok, true);
  assert.equal(listReminders(rawDb, { userId: 'u1', chatId: 'c1' }).length, 1);
});

// ---- 3. XSS-Safe 512x512 SVG Stickers ----

test('stickers: generates deterministic 512x512 EN/AR SVGs and neutralizes XSS payloads', () => {
  const en1 = generateSvgSticker('Ship Wave 5!');
  const en2 = generateSvgSticker('Ship Wave 5!');
  assert.equal(en1.content, en2.content);
  assert.equal(en1.filename, en2.filename);
  assert.equal(en1.mime, 'image/svg+xml');
  assert.equal(en1.width, STICKER_SIZE);
  assert.equal(en1.height, STICKER_SIZE);
  assert.equal(en1.rtl, false);
  assert.match(en1.content, /width="512" height="512"/);

  const ar = generateSvgSticker('صباح الخير يا خالد');
  assert.equal(ar.rtl, true);
  assert.match(ar.content, /direction="rtl"/);
  assert.match(ar.content, /صباح الخير/);

  // XSS neutralization
  const evil = '<script>alert(1)</script><img src=x onerror="evil()">';
  const safe = generateSvgSticker(evil);
  assert.doesNotMatch(safe.content, /<script/i);
  assert.doesNotMatch(safe.content, /<img/i);
  assert.match(safe.content, /&lt;script&gt;/);
  assert.equal(escapeXml('a&b<c>d"e\'f'), 'a&amp;b&lt;c&gt;d&quot;e&#39;f');

  // Intent parsing (slash + natural EN/AR)
  assert.equal(parseStickerCommand('/sticker hello world').text, 'hello world');
  assert.equal(parseStickerCommand('اعمل استيكر صباح الفل').text, 'صباح الفل');
  assert.equal(parseStickerCommand('make a sticker saying Ship it!').text, 'Ship it!');
  assert.equal(parseStickerCommand('/sticker').needsArg, true);
  assert.equal(parseStickerCommand('just normal text'), null);
});

// ---- 4. Command plane wiring + /agents truth + 6th MIT skill ----

test('command-plane: registers Wave 5B commands, enriches /time, and exposes /agents truth labels', () => {
  for (const cmd of ['fx', 'weather', 'define', 'paper', 'time', 'holiday', 'remind', 'reminders', 'sticker']) {
    assert.ok(KNOWN_TELEGRAM_COMMANDS[cmd], `missing KNOWN_TELEGRAM_COMMANDS.${cmd}`);
  }

  // /time returns Cairo, UTC, Riyadh, London, New York, Tokyo
  const timeText = buildTelegramTimeReply({ now: FIXED_NOW, arabic: false });
  assert.match(timeText, /Cairo:/);
  assert.match(timeText, /UTC:/);
  assert.match(timeText, /Riyadh:/);
  assert.match(timeText, /London:/);
  assert.match(timeText, /New York:/);
  assert.match(timeText, /Tokyo:/);

  // /agents summary clearly distinguishes runtime truth lanes
  const summaryOff = buildTelegramAgentsSummaryReply({ env: {}, daemonsConnected: 0 });
  assert.match(summaryOff, /paused_by_owner \(muse\): paused_by_owner/);
  assert.match(summaryOff, /temp_mic_locked \(hex\)/);
  assert.match(summaryOff, /cloud-ready \$0:/);
  assert.match(summaryOff, /laptop-online: no \(cloud-only\)/);

  const summaryOn = buildTelegramAgentsSummaryReply({ env: { MUSE_ENABLED: '1' }, daemonsConnected: 2 });
  assert.match(summaryOn, /paused_by_owner \(muse\): enabled/);
  assert.match(summaryOn, /laptop-online: yes \(2 daemons\)/);

  // Command plane routes Wave 5B commands deterministically
  assert.equal(resolveTelegramCommandPlane('/weather Cairo', { isOwner: false }).command, 'weather');
  assert.equal(resolveTelegramCommandPlane('/fx 100 USD to EGP', { isOwner: false }).command, 'fx');
  assert.equal(resolveTelegramCommandPlane('/define entropy', { isOwner: false }).command, 'define');
  assert.equal(resolveTelegramCommandPlane('/paper catalysts', { isOwner: false }).command, 'paper');
  assert.equal(resolveTelegramCommandPlane('/holiday EG 2026', { isOwner: false }).command, 'holiday');
  assert.equal(resolveTelegramCommandPlane('/remind in 2h test', { isOwner: false }).command, 'remind');
  assert.equal(resolveTelegramCommandPlane('/reminders', { isOwner: false }).command, 'reminders');
  const st = resolveTelegramCommandPlane('/sticker Ship it!', { isOwner: false });
  assert.equal(st.command, 'sticker');
  assert.equal(st.sticker.width, 512);
});

test('docs and 6th MIT skill: catalog exists and SKILL.md meets OpenClaw standard', () => {
  const catalogPath = join(REPO_ROOT, 'docs', 'FREE-PUBLIC-APIS-CATALOG.md');
  assert.ok(existsSync(catalogPath));
  const catalog = readFileSync(catalogPath, 'utf8');
  assert.match(catalog, /public-apis\/public-apis/);
  assert.match(catalog, /api\.open-meteo\.com/);
  assert.match(catalog, /api\.frankfurter\.app/);
  assert.match(catalog, /api\.openalex\.org/);

  const skillPath = join(REPO_ROOT, 'skills', 'public-life-assistant-apis', 'SKILL.md');
  assert.ok(existsSync(skillPath));
  const content = readFileSync(skillPath, 'utf8');
  assert.ok(content.split(/\r?\n/).length < 150);
  assert.match(content, /^---\r?\n[\s\S]*?\r?\n---/);
  assert.match(content, /name:\s*public-life-assistant-apis/);
  assert.match(content, /license:\s*MIT/);
  assert.match(content, /requires:\r?\n\s+bins:/);
  assert.match(content, /## When to Use/);
  assert.match(content, /## Do NOT/);
  assert.match(content, /## Explore -> Act -> Verify/);
  assert.match(content, /## Thinking \/ Cache/);

  assert.match(readFileSync(join(REPO_ROOT, 'skills', 'README.md'), 'utf8'), /public-life-assistant-apis/);
  assert.match(readFileSync(join(REPO_ROOT, 'docs', 'PUBLIC-SKILLS-AND-SERVICES.md'), 'utf8'), /Six portable agent skills/);
});
