// Wave 9C focused tests:
//   C01/C02: /nasa, /apod, /country registered in SYSTEM_COMMANDS & never unknown
//   C08/C09/C10: opencode, openbot, freefall registered with truthful gates (no unknown_target)
//   L02: 21/21 short-phrase detection + hintLang/telegramLanguageCode tie-breaker
//   L03: All 21 languages localized in LOCALIZED_COPY & public-apis-toolkit headers
//   P03: Empty {} / missing required fields rejected as invalid_upstream_payload (0°C still valid)
//   P04: FX strict base_code/base check, positive finite rate check, no simulated "live" date
//   P06: /holiday truncation note when showing 8 of 12 holidays (localized)
//   Emoji-safe truncation across stickers, HTML split, and public API parsers

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { VALID_TARGET_AGENTS } from '../src/cloud-executor.mjs';
import {
  clearNasaApodCache,
  fetchCountryInfo,
  fetchDefinition,
  fetchFxRate,
  fetchHolidays,
  fetchNasaApod,
  fetchPapers,
  fetchWeather,
  formatPublicApiResult,
  parsePublicApiCommand,
} from '../src/public-apis-toolkit.mjs';
import {
  KNOWN_TELEGRAM_COMMANDS,
  buildTelegramAgentCardReply,
  buildTelegramAgentsSummaryReply,
  resolveCommandPlaneTarget,
  resolveTelegramCommandPlane,
} from '../src/telegram-command-plane.mjs';
import { splitTelegramHtmlWithMeta } from '../src/telegram-html-split.mjs';
import {
  SUPPORTED_LANGUAGES,
  detectUserLanguage,
  getLocalizedCopy,
} from '../src/telegram-language.mjs';
import { validateTelegramRoutingTarget } from '../src/telegram-routing.mjs';
import { generateSvgSticker } from '../src/telegram-stickers.mjs';

function hasUnpairedSurrogate(str) {
  return /[\uD800-\uDFFF]/.test(String(str).replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ''));
}

// ---- C01/C02: /nasa, /apod, /country ----

test('C01/C02: /nasa, /apod, and /country are registered in KNOWN_TELEGRAM_COMMANDS and resolve as async public APIs', () => {
  for (const cmd of ['nasa', 'apod', 'country']) {
    assert.ok(KNOWN_TELEGRAM_COMMANDS[cmd], `missing KNOWN_TELEGRAM_COMMANDS.${cmd}`);
    assert.equal(KNOWN_TELEGRAM_COMMANDS[cmd].category, 'system');
  }

  for (const owner of [false, true]) {
    const nasa = resolveTelegramCommandPlane('/nasa', { isOwner: owner });
    assert.equal(nasa.handled, true);
    assert.equal(nasa.command, 'nasa');
    assert.equal(nasa.pendingAsync, true);

    const apod = resolveTelegramCommandPlane('/apod', { isOwner: owner });
    assert.equal(apod.handled, true);
    assert.equal(apod.command, 'nasa');
    assert.equal(apod.pendingAsync, true);

    const country = resolveTelegramCommandPlane('/country Egypt', { isOwner: owner });
    assert.equal(country.handled, true);
    assert.equal(country.command, 'country');
    assert.equal(country.pendingAsync, true);
    assert.equal(country.parsed.query, 'Egypt');
  }
});

// ---- C08/C09/C10: opencode, openbot, freefall registry & truthful gates ----

test('C08/C09/C10: opencode, openbot, and freefall are registered in registry, command plane, and routing table with fail-closed gates', () => {
  const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
  const byName = new Map(registry.agents.map((a) => [a.name, a]));

  for (const name of ['opencode', 'openbot', 'freefall']) {
    assert.ok(VALID_TARGET_AGENTS.includes(name), `${name} missing from VALID_TARGET_AGENTS`);
    assert.ok(byName.has(name), `${name} missing from registry/agents.json`);
    assert.equal(byName.get(name).plane, 'local');
    assert.equal(byName.get(name).fallback, false);

    // Command plane resolves target even when gates are off
    const targetOff = resolveCommandPlaneTarget(name, {});
    assert.ok(targetOff, `resolveCommandPlaneTarget(${name}) returned null`);
    assert.equal(targetOff.target.name, name);
    assert.equal(targetOff.target.gate_on, false);

    // Routing blocks with agent_gate_disabled, never unknown_target
    const routeOff = validateTelegramRoutingTarget({ target: name, env: {}, fallback: false, source: 'telegram' });
    assert.equal(routeOff.ok, false);
    assert.equal(routeOff.reason, 'agent_gate_disabled');

    // Card reply works cleanly
    const card = buildTelegramAgentCardReply(name, { env: {} });
    assert.match(card, new RegExp(`^Agent: ${name}`));
  }

  assert.equal(byName.get('opencode').default_model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(byName.get('freefall').read_only, true);
  assert.equal(byName.get('freefall').alt_enable_env, 'BRIDGE_ALLOW_FREEFALL_OBSERVE');

  // Enablement gates open cleanly when exact '1' is set
  assert.equal(validateTelegramRoutingTarget({ target: 'opencode', env: { OPENCODE_ENABLED: '1' }, fallback: false, source: 'telegram' }).ok, true);
  assert.equal(validateTelegramRoutingTarget({ target: 'openbot', env: { OPENBOT_ENABLED: '1' }, fallback: false, source: 'telegram' }).ok, true);
  assert.equal(validateTelegramRoutingTarget({ target: 'freefall', env: { FREEFALL_ENABLED: '1' }, fallback: false, source: 'telegram' }).ok, true);
  assert.equal(validateTelegramRoutingTarget({ target: 'freefall', env: { BRIDGE_ALLOW_FREEFALL_OBSERVE: '1' }, fallback: false, source: 'telegram' }).ok, true);
  assert.equal(resolveCommandPlaneTarget('freefall', { BRIDGE_ALLOW_FREEFALL_OBSERVE: '1' }).target.gate_on, true);

  const summary = buildTelegramAgentsSummaryReply({ env: {} });
  assert.match(summary, /42 registry/);
  assert.match(summary, /opencode/);
  assert.match(summary, /openbot/);
  assert.match(summary, /freefall/);
});

// ---- L02: 21/21 short-phrase detection & hint tie-breaker ----

test('L02: detects all 21 short phrases accurately (with and without language_code hints)', () => {
  const shortSamples = {
    ar: 'شكرًا',
    en: 'Thank you',
    fr: 'Merci beaucoup',
    es: 'Muchas gracias',
    de: 'Vielen Dank',
    it: 'Grazie mille',
    pt: 'Muito obrigado',
    ru: 'Спасибо',
    zh: '谢谢',
    ja: '東京駅',
    ko: '감사합니다',
    tr: 'Teşekkür ederim',
    hi: 'धन्यवाद',
    ur: 'شکریہ',
    fa: 'ممنون',
    he: 'תודה',
    el: 'Ευχαριστώ',
    th: 'ขอบคุณ',
    id: 'Terima kasih',
    nl: 'Dank je wel',
    pl: 'Dziękuję',
  };

  assert.deepEqual(Object.keys(shortSamples).sort(), Object.keys(SUPPORTED_LANGUAGES).sort());
  for (const [expected, phrase] of Object.entries(shortSamples)) {
    assert.equal(detectUserLanguage(phrase).code, expected, `unhinted "${phrase}" expected ${expected}`);
    assert.equal(detectUserLanguage(phrase, { from: { language_code: expected } }).code, expected, `hinted "${phrase}" expected ${expected}`);
    assert.equal(detectUserLanguage(phrase, { hintLang: expected }).code, expected, `hintLang "${phrase}" expected ${expected}`);
  }

  // Tie-breaker via hintLang / telegramLanguageCode on ambiguous all-Kanji and ASCII
  assert.equal(detectUserLanguage('東京', { hintLang: 'ja' }).code, 'ja');
  assert.equal(detectUserLanguage('東京', { telegramLanguageCode: 'zh' }).code, 'zh');
  assert.equal(detectUserLanguage('ok', { hintLang: 'fr' }).code, 'fr');
  assert.equal(detectUserLanguage('42 / ok').code, 'en');
});

// ---- L03: All 21 languages localized copy & public API headers ----

test('L03: all 20 non-English languages have localized UI copy and public API headers', () => {
  const weather = {
    kind: 'weather', ok: true, source: 'api.open-meteo.com',
    location: 'Paris, FR', temperatureC: 20, humidityPct: 40, windKmh: 7, tempMinC: 15, tempMaxC: 22,
  };
  const fx = {
    kind: 'fx', ok: true, source: 'open.er-api.com',
    amount: 10, from: 'USD', to: 'EGP', unitRate: 49, converted: 490, date: '2026-12-23',
  };
  const paper = {
    kind: 'paper', ok: true, source: 'api.openalex.org', query: 'catalysis',
    items: [{ title: 'Paper A', year: 2024, citations: 5, doi: null }],
  };
  const holiday = {
    kind: 'holiday', ok: true, source: 'date.nager.at', countryCode: 'EG', year: 2026,
    items: [{ date: '2026-01-07', name: 'Sample' }], totalCount: 12, truncated: true,
  };
  const country = {
    kind: 'country', ok: true, source: 'restcountries.com', name: 'Egypt', code: 'EG',
    capital: 'Cairo', region: 'Africa', population: 110000000, currencies: ['EGP (pound)'],
  };

  for (const lang of Object.keys(SUPPORTED_LANGUAGES)) {
    if (lang === 'en') continue;
    for (const key of ['reminder_saved', 'api_failed', 'sticker_delivered', 'reminder_empty']) {
      assert.notEqual(getLocalizedCopy(lang, key), getLocalizedCopy('en', key), `${lang}.${key} fell back to English`);
    }
    assert.notEqual(formatPublicApiResult(weather, { langCode: lang }).split('Paris')[0], formatPublicApiResult(weather, { langCode: 'en' }).split('Paris')[0], `${lang} weather header fell back to English`);
    assert.notEqual(formatPublicApiResult(fx, { langCode: lang }).split(':')[0], formatPublicApiResult(fx, { langCode: 'en' }).split(':')[0], `${lang} fx header fell back to English`);
    assert.notEqual(formatPublicApiResult(paper, { langCode: lang }).split('\n')[0], formatPublicApiResult(paper, { langCode: 'en' }).split('\n')[0], `${lang} paper header fell back to English`);
    assert.notEqual(formatPublicApiResult(holiday, { langCode: lang }).split('\n')[0], formatPublicApiResult(holiday, { langCode: 'en' }).split('\n')[0], `${lang} holiday header fell back to English`);
    assert.notEqual(formatPublicApiResult(country, { langCode: lang }).split('\n')[0], formatPublicApiResult(country, { langCode: 'en' }).split('\n')[0], `${lang} country header fell back to English`);
  }
});

// ---- P03: Reject empty {} and missing required fields with invalid_upstream_payload ----

test('P03: empty {} and missing required fields return invalid_upstream_payload while 0°C weather remains valid', async () => {
  clearNasaApodCache();
  const emptyFetch = async () => Response.json({});

  const wEmpty = await fetchWeather({ lat: 30, lon: 31 }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: wEmpty.ok, error: wEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const wGeoEmpty = await fetchWeather({ city: 'Cairo' }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: wGeoEmpty.ok, error: wGeoEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const wZero = await fetchWeather({ lat: 30, lon: 31 }, { fetchImpl: async () => Response.json({ current: { temperature_2m: 0, relative_humidity_2m: 0, wind_speed_10m: 0 } }) });
  assert.equal(wZero.ok, true);
  assert.equal(wZero.temperatureC, 0);

  const nasaEmpty = await fetchNasaApod({ fetchImpl: emptyFetch, bypassCache: true });
  assert.deepEqual({ ok: nasaEmpty.ok, error: nasaEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const paperEmpty = await fetchPapers({ query: 'materials' }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: paperEmpty.ok, error: paperEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const holEmpty = await fetchHolidays({ countryCode: 'EG', year: 2026 }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: holEmpty.ok, error: holEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const holBadItem = await fetchHolidays({ countryCode: 'EG', year: 2026 }, { fetchImpl: async () => Response.json([{ bad: true }]) });
  assert.deepEqual({ ok: holBadItem.ok, error: holBadItem.error }, { ok: false, error: 'invalid_upstream_payload' });

  const countryEmpty = await fetchCountryInfo({ query: 'Egypt' }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: countryEmpty.ok, error: countryEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });

  const defEmpty = await fetchDefinition({ word: 'table' }, { fetchImpl: emptyFetch });
  assert.deepEqual({ ok: defEmpty.ok, error: defEmpty.error }, { ok: false, error: 'invalid_upstream_payload' });
});

// ---- P04: FX strict base/currency/sign validation & no simulated "live" ----

test('P04: fetchFxRate rejects base mismatch and negative/non-finite rates and omits simulated "live" label', async () => {
  const mismatch = await fetchFxRate(
    { amount: 10, from: 'USD', to: 'EGP' },
    { fetchImpl: async () => Response.json({ base: 'EUR', amount: 1, rates: { EGP: 50 } }) },
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, 'fx_base_mismatch');

  const negative = await fetchFxRate(
    { amount: 10, from: 'USD', to: 'EGP' },
    { fetchImpl: async () => Response.json({ base: 'USD', amount: 10, rates: { EGP: -3 } }) },
  );
  assert.equal(negative.ok, false);
  assert.equal(negative.error, 'invalid_upstream_payload');

  const zero = await fetchFxRate(
    { amount: 10, from: 'USD', to: 'EGP' },
    { fetchImpl: async () => Response.json({ base_code: 'USD', rates: { EGP: 0 } }) },
  );
  assert.equal(zero.ok, false);

  const noDateFmt = formatPublicApiResult({
    kind: 'fx', ok: true, source: 'open.er-api.com',
    amount: 10, from: 'USD', to: 'EGP', unitRate: 49, converted: 490, date: null,
  });
  assert.doesNotMatch(noDateFmt, /\(live\)/i);
  assert.match(noDateFmt, /date unknown/i);
});

// ---- P06: /holiday truncation note ----

test('P06: fetchHolidays flags truncation and formatPublicApiResult appends localized note', async () => {
  const twelve = Array.from({ length: 12 }, (_, i) => ({
    name: `Holiday ${i + 1}`,
    date: `2026-01-${String(i + 1).padStart(2, '0')}`,
  }));
  const res12 = await fetchHolidays({ countryCode: 'EG', year: 2026 }, { fetchImpl: async () => Response.json(twelve) });
  assert.equal(res12.ok, true);
  assert.equal(res12.items.length, 8);
  assert.equal(res12.totalCount, 12);
  assert.equal(res12.truncated, true);
  assert.match(formatPublicApiResult(res12), /Showing 8 of 12 holidays/);
  assert.match(formatPublicApiResult(res12, { langCode: 'ar' }), /8.*12/);
  assert.match(formatPublicApiResult(res12, { langCode: 'fr' }), /8.*12/);

  const res3 = await fetchHolidays({ countryCode: 'EG', year: 2026 }, { fetchImpl: async () => Response.json(twelve.slice(0, 3)) });
  assert.equal(res3.truncated, false);
  assert.doesNotMatch(formatPublicApiResult(res3), /Showing 3 of 3/);
});

// ---- Emoji-safe truncation ----

test('emoji-safe truncation never splits UTF-16 surrogate pairs in stickers, HTML splitter, or public API parsers', () => {
  const emojiText = '😀'.repeat(100);
  const sticker = generateSvgSticker(emojiText);
  assert.equal(hasUnpairedSurrogate(sticker.content), false);

  const split1 = splitTelegramHtmlWithMeta(`<b>${'🚀'.repeat(40)}</b>`, 20, 4);
  for (const chunk of split1.chunks) {
    assert.equal(hasUnpairedSurrogate(chunk), false);
  }
  const splitTiny = splitTelegramHtmlWithMeta('🔥abc', 2, 2);
  for (const chunk of splitTiny.chunks) {
    assert.equal(hasUnpairedSurrogate(chunk), false);
  }

  const paperParsed = parsePublicApiCommand(`/paper ${'a'.repeat(159)}🧪tail`);
  assert.equal(hasUnpairedSurrogate(paperParsed.query), false);

  const countryParsed = parsePublicApiCommand(`/country ${'a'.repeat(79)}🌍tail`);
  assert.equal(hasUnpairedSurrogate(countryParsed.query), false);
});
