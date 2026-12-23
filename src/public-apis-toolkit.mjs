// Free Keyless Public-APIs Toolkit inspired by github.com/public-apis/public-apis.
// Zero API keys, strict HTTPS host allowlist, redirect:'manual', hard timeout,
// bounded JSON body reads, and redacted error messages. World Clock uses pure
// Intl.DateTimeFormat with zero network calls.

import { assertPublicUrl, readBoundedJsonBody, redactSensitiveText } from './security.mjs';
import { commandSuffixAllowed } from './telegram-agents.mjs';

export const PUBLIC_API_ALLOWED_HOSTS = Object.freeze([
  'api.open-meteo.com',
  'geocoding-api.open-meteo.com',
  'api.frankfurter.app',
  'api.nasa.gov',
  'api.openalex.org',
  'api.dictionaryapi.dev',
  'date.nager.at',
  'restcountries.com',
]);

const ALLOWED_HOST_SET = new Set(PUBLIC_API_ALLOWED_HOSTS);

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_MAX_BYTES = 262_144;

export const WORLD_CLOCK_ZONES = Object.freeze([
  Object.freeze({ id: 'cairo', labelEn: 'Cairo', labelAr: 'القاهرة', timeZone: 'Africa/Cairo' }),
  Object.freeze({ id: 'utc', labelEn: 'UTC', labelAr: 'UTC', timeZone: 'UTC' }),
  Object.freeze({ id: 'riyadh', labelEn: 'Riyadh', labelAr: 'الرياض', timeZone: 'Asia/Riyadh' }),
  Object.freeze({ id: 'london', labelEn: 'London', labelAr: 'لندن', timeZone: 'Europe/London' }),
  Object.freeze({ id: 'new_york', labelEn: 'New York', labelAr: 'نيويورك', timeZone: 'America/New_York' }),
  Object.freeze({ id: 'tokyo', labelEn: 'Tokyo', labelAr: 'طوكيو', timeZone: 'Asia/Tokyo' }),
]);

const COUNTRY_CODE_MAP = Object.freeze({
  egypt: 'EG', eg: 'EG', 'مصر': 'EG',
  saudi: 'SA', 'saudi arabia': 'SA', ksa: 'SA', sa: 'SA', 'السعودية': 'SA',
  uae: 'AE', ae: 'AE', 'الامارات': 'AE', 'الإمارات': 'AE',
  us: 'US', usa: 'US', 'united states': 'US', america: 'US', 'امريكا': 'US', 'أمريكا': 'US',
  uk: 'GB', gb: 'GB', britain: 'GB', england: 'GB', 'بريطانيا': 'GB',
  germany: 'DE', de: 'DE', 'المانيا': 'DE', 'ألمانيا': 'DE',
  france: 'FR', fr: 'FR', 'فرنسا': 'FR',
  japan: 'JP', jp: 'JP', 'اليابان': 'JP',
});

const CURRENCY_ALIASES = Object.freeze({
  egp: 'EGP', 'جنيه': 'EGP', 'جنيه مصري': 'EGP',
  usd: 'USD', '$': 'USD', 'دولار': 'USD',
  eur: 'EUR', '€': 'EUR', 'يورو': 'EUR',
  gbp: 'GBP', '£': 'GBP', 'استرليني': 'GBP',
  sar: 'SAR', 'ريال': 'SAR',
  aed: 'AED', 'درهم': 'AED',
  jpy: 'JPY', 'ين': 'JPY',
  kwd: 'KWD', 'دينار': 'KWD',
});

function normalizeInput(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/')
    .trim();
}

function assertAllowedPublicApiUrl(rawUrl) {
  const safe = assertPublicUrl(rawUrl);
  const parsed = new URL(safe);
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (!ALLOWED_HOST_SET.has(host)) {
    throw new Error(`PUBLIC_API_HOST_BLOCKED: host ${host} is not allowlisted`);
  }
  return safe;
}

export async function safePublicApiFetch(
  rawUrl,
  {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    secrets = [],
    headers = {},
  } = {},
) {
  const url = assertAllowedPublicApiUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`PUBLIC_API_TIMEOUT after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        'User-Agent': 'AI-Agent-Bridge-PublicApis/1.0',
        ...headers,
      },
    });
    if (res.status >= 300 && res.status < 400) {
      return {
        ok: false,
        status: res.status,
        error: `PUBLIC_API_REDIRECT_BLOCKED: HTTP ${res.status}`,
      };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: `PUBLIC_API_HTTP_ERROR: HTTP ${res.status}`,
      };
    }
    const data = await readBoundedJsonBody(res, maxBytes);
    return { ok: true, status: res.status, url, data };
  } catch (err) {
    const msg = redactSensitiveText(err?.message ?? String(err), secrets, 240);
    return { ok: false, status: 0, error: msg || 'PUBLIC_API_FETCH_FAILED' };
  } finally {
    clearTimeout(timer);
  }
}

export function buildWorldClock({ now = Date.now(), zones = WORLD_CLOCK_ZONES } = {}) {
  const date = new Date(now);
  const entries = zones.map(z => {
    const formatted = new Intl.DateTimeFormat('en-GB', {
      timeZone: z.timeZone,
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: false,
    }).format(date);
    return Object.freeze({
      id: z.id,
      labelEn: z.labelEn,
      labelAr: z.labelAr,
      timeZone: z.timeZone,
      formatted,
    });
  });
  return Object.freeze({
    kind: 'time',
    ok: true,
    source: 'Intl.DateTimeFormat (0 network calls)',
    iso: date.toISOString(),
    entries: Object.freeze(entries),
  });
}

function parseFxArgs(arg) {
  const cleaned = String(arg ?? '').trim();
  if (!cleaned) return null;
  const m = cleaned.match(/^(?:(\d+(?:\.\d+)?)\s*)?([A-Za-z$€£\u0600-\u06FF]+)\s+(?:to|in|->|=>|إلى|الى|لـ|ل)\s+([A-Za-z$€£\u0600-\u06FF]+)$/i);
  if (!m) return null;
  const amount = m[1] ? Number(m[1]) : 1;
  const from = CURRENCY_ALIASES[m[2].toLowerCase()] ?? m[2].toUpperCase();
  const to = CURRENCY_ALIASES[m[3].toLowerCase()] ?? m[3].toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1e12) return null;
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return null;
  return { amount, from, to };
}

function parseHolidayArgs(arg, now = Date.now()) {
  const cleaned = String(arg ?? '').trim();
  const defaultYear = new Date(now).getUTCFullYear();
  if (!cleaned) return { countryCode: 'EG', year: defaultYear, rawCountry: 'EG' };
  const yearMatch = cleaned.match(/\b(20\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : defaultYear;
  const withoutYear = cleaned.replace(/\b20\d{2}\b/, '').trim().toLowerCase();
  const countryCode = COUNTRY_CODE_MAP[withoutYear] ?? (/^[a-z]{2}$/i.test(withoutYear) ? withoutYear.toUpperCase() : null);
  if (!countryCode) return null;
  return { countryCode, year, rawCountry: withoutYear || countryCode };
}

export function parsePublicApiCommand(text, expectedBotUsername) {
  const normalized = normalizeInput(text);
  const slash = normalized.match(/^\/(weather|fx|define|paper|time|holiday|nasa|apod|country)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!slash) return null;
  if (!commandSuffixAllowed(slash[2], expectedBotUsername)) return null;
  const rawCmd = slash[1].toLowerCase();
  const arg = String(slash[3] ?? '').trim();
  const cmd = rawCmd === 'apod' ? 'nasa' : rawCmd;

  if (cmd === 'time') return { kind: 'time', command: 'time', arg };
  if (cmd === 'nasa') return { kind: 'nasa', command: 'nasa', arg };

  if (cmd === 'weather') {
    if (!arg) return { kind: 'weather', command: 'weather', arg: '', needsArg: true };
    const coordMatch = arg.match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (coordMatch) {
      const lat = Number(coordMatch[1]);
      const lon = Number(coordMatch[2]);
      if (lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        return { kind: 'weather', command: 'weather', arg, lat, lon, city: null };
      }
    }
    return { kind: 'weather', command: 'weather', arg, city: arg, lat: null, lon: null };
  }

  if (cmd === 'fx') {
    if (!arg) return { kind: 'fx', command: 'fx', arg: '', needsArg: true };
    const parsed = parseFxArgs(arg);
    if (!parsed) return { kind: 'fx', command: 'fx', arg, invalid: true };
    return { kind: 'fx', command: 'fx', arg, ...parsed };
  }

  if (cmd === 'define') {
    if (!arg) return { kind: 'define', command: 'define', arg: '', needsArg: true };
    return { kind: 'define', command: 'define', arg, word: arg.split(/\s+/)[0].slice(0, 64) };
  }

  if (cmd === 'paper') {
    if (!arg) return { kind: 'paper', command: 'paper', arg: '', needsArg: true };
    return { kind: 'paper', command: 'paper', arg, query: arg.slice(0, 160) };
  }

  if (cmd === 'holiday') {
    const parsed = parseHolidayArgs(arg);
    if (!parsed) return { kind: 'holiday', command: 'holiday', arg, invalid: true };
    return { kind: 'holiday', command: 'holiday', arg, ...parsed };
  }

  if (cmd === 'country') {
    if (!arg) return { kind: 'country', command: 'country', arg: '', needsArg: true };
    return { kind: 'country', command: 'country', arg, query: arg.slice(0, 80) };
  }

  return null;
}

export async function fetchWeather({ city, lat, lon } = {}, opts = {}) {
  let targetLat = lat;
  let targetLon = lon;
  let resolvedName = city || `${lat}, ${lon}`;
  if (!Number.isFinite(targetLat) || !Number.isFinite(targetLon)) {
    const q = String(city ?? '').trim();
    if (!q) return { kind: 'weather', ok: false, error: 'City or coordinates required' };
    const geoUrl = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(q)}&count=1&language=en&format=json`;
    const geo = await safePublicApiFetch(geoUrl, opts);
    if (!geo.ok) return { kind: 'weather', ok: false, error: geo.error };
    const first = geo.data?.results?.[0];
    if (!first) return { kind: 'weather', ok: false, error: `Location not found: ${q}` };
    targetLat = first.latitude;
    targetLon = first.longitude;
    resolvedName = [first.name, first.country_code].filter(Boolean).join(', ');
  }
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${encodeURIComponent(targetLat)}&longitude=${encodeURIComponent(targetLon)}&current=temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min&timezone=auto&forecast_days=1`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'weather', ok: false, error: res.error };
  const cur = res.data?.current ?? {};
  const daily = res.data?.daily ?? {};
  return {
    kind: 'weather',
    ok: true,
    source: 'api.open-meteo.com',
    location: resolvedName,
    latitude: targetLat,
    longitude: targetLon,
    temperatureC: cur.temperature_2m ?? null,
    humidityPct: cur.relative_humidity_2m ?? null,
    windKmh: cur.wind_speed_10m ?? null,
    tempMaxC: daily.temperature_2m_max?.[0] ?? null,
    tempMinC: daily.temperature_2m_min?.[0] ?? null,
  };
}

export async function fetchFxRate({ amount = 1, from, to } = {}, opts = {}) {
  const f = String(from ?? '').toUpperCase();
  const t = String(to ?? '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(f) || !/^[A-Z]{3}$/.test(t)) {
    return { kind: 'fx', ok: false, error: 'Valid 3-letter currency codes required (e.g. 100 USD to EGP)' };
  }
  const url = `https://api.frankfurter.app/latest?amount=${encodeURIComponent(amount)}&from=${encodeURIComponent(f)}&to=${encodeURIComponent(t)}`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'fx', ok: false, error: res.error };
  const converted = res.data?.rates?.[t];
  if (typeof converted !== 'number') {
    return { kind: 'fx', ok: false, error: `Rate unavailable for ${f} -> ${t}` };
  }
  return {
    kind: 'fx',
    ok: true,
    source: 'api.frankfurter.app',
    amount,
    from: f,
    to: t,
    converted,
    unitRate: amount ? converted / amount : converted,
    date: res.data?.date ?? null,
  };
}

export async function fetchNasaApod(opts = {}) {
  const url = 'https://api.nasa.gov/planetary/apod?api_key=DEMO_KEY';
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'nasa', ok: false, error: res.error };
  return {
    kind: 'nasa',
    ok: true,
    source: 'api.nasa.gov',
    title: res.data?.title ?? 'Astronomy Picture of the Day',
    date: res.data?.date ?? null,
    explanation: String(res.data?.explanation ?? '').slice(0, 420),
    mediaUrl: res.data?.url ?? null,
    mediaType: res.data?.media_type ?? 'image',
  };
}

export async function fetchPapers({ query, limit = 3 } = {}, opts = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { kind: 'paper', ok: false, error: 'Search query required' };
  const perPage = Math.max(1, Math.min(5, Number(limit) || 3));
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=${perPage}&select=display_name,doi,cited_by_count,publication_year`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'paper', ok: false, error: res.error };
  const items = (res.data?.results ?? []).slice(0, perPage).map(w => ({
    title: w.display_name ?? 'Untitled',
    doi: w.doi ?? null,
    citations: typeof w.cited_by_count === 'number' ? w.cited_by_count : 0,
    year: w.publication_year ?? null,
  }));
  return { kind: 'paper', ok: true, source: 'api.openalex.org', query: q, items };
}

export async function fetchDefinition({ word } = {}, opts = {}) {
  const w = String(word ?? '').trim();
  if (!w) return { kind: 'define', ok: false, error: 'Word required' };
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(w)}`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'define', ok: false, error: res.error };
  const entry = Array.isArray(res.data) ? res.data[0] : null;
  if (!entry) return { kind: 'define', ok: false, error: `No definition found for "${w}"` };
  const meanings = (entry.meanings ?? []).slice(0, 2).map(m => ({
    partOfSpeech: m.partOfSpeech ?? '',
    definition: m.definitions?.[0]?.definition ?? '',
    example: m.definitions?.[0]?.example ?? null,
  })).filter(m => m.definition);
  return {
    kind: 'define',
    ok: true,
    source: 'api.dictionaryapi.dev',
    word: entry.word ?? w,
    phonetic: entry.phonetic ?? null,
    meanings,
  };
}

export async function fetchHolidays({ countryCode = 'EG', year = new Date().getUTCFullYear() } = {}, opts = {}) {
  const code = String(countryCode).toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return { kind: 'holiday', ok: false, error: '2-letter country code required (e.g. EG, SA, US)' };
  const url = `https://date.nager.at/api/v3/PublicHolidays/${encodeURIComponent(year)}/${encodeURIComponent(code)}`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'holiday', ok: false, error: res.error };
  const items = (Array.isArray(res.data) ? res.data : []).slice(0, 8).map(h => ({
    date: h.date ?? '',
    name: h.name ?? h.localName ?? '',
    localName: h.localName ?? '',
  }));
  return { kind: 'holiday', ok: true, source: 'date.nager.at', countryCode: code, year, items };
}

export async function fetchCountryInfo({ query } = {}, opts = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { kind: 'country', ok: false, error: 'Country name required' };
  const url = `https://restcountries.com/v3.1/name/${encodeURIComponent(q)}?fields=name,capital,population,region,currencies,cca2`;
  const res = await safePublicApiFetch(url, opts);
  if (!res.ok) return { kind: 'country', ok: false, error: res.error };
  const c = Array.isArray(res.data) ? res.data[0] : null;
  if (!c) return { kind: 'country', ok: false, error: `Country not found: ${q}` };
  const currencies = Object.entries(c.currencies ?? {}).map(([code, meta]) => `${code} (${meta?.name ?? code})`);
  return {
    kind: 'country',
    ok: true,
    source: 'restcountries.com',
    name: c.name?.common ?? q,
    code: c.cca2 ?? '',
    capital: c.capital?.[0] ?? 'N/A',
    region: c.region ?? 'N/A',
    population: c.population ?? null,
    currencies,
  };
}

export async function runPublicApiCommand(parsed, opts = {}) {
  if (!parsed || !parsed.kind) return { ok: false, kind: 'unknown', error: 'Invalid public API command' };
  if (parsed.kind === 'time') return buildWorldClock({ now: opts.now ?? Date.now() });
  if (parsed.needsArg || parsed.invalid) {
    return { ok: false, kind: parsed.kind, error: 'Invalid or missing arguments', usage: true };
  }
  switch (parsed.kind) {
    case 'weather': return fetchWeather(parsed, opts);
    case 'fx': return fetchFxRate(parsed, opts);
    case 'nasa': return fetchNasaApod(opts);
    case 'paper': return fetchPapers(parsed, opts);
    case 'define': return fetchDefinition(parsed, opts);
    case 'holiday': return fetchHolidays(parsed, opts);
    case 'country': return fetchCountryInfo(parsed, opts);
    default: return { ok: false, kind: parsed.kind, error: `Unsupported command: ${parsed.kind}` };
  }
}

export function formatPublicApiResult(result, { arabic = false } = {}) {
  if (!result || !result.ok) {
    const err = redactSensitiveText(result?.error ?? 'Unknown error', [], 200);
    return arabic ? `تعذر تنفيذ الطلب (${result?.kind ?? 'api'}): ${err}` : `Public API request failed (${result?.kind ?? 'api'}): ${err}`;
  }
  switch (result.kind) {
    case 'time': {
      const header = arabic ? 'الوقت العالمي الآن (0 طلبات شبكة):' : 'World Clock (0 network calls):';
      const lines = result.entries.map(e => `- ${arabic ? e.labelAr : e.labelEn}: ${e.formatted} (${e.timeZone})`);
      return [header, ...lines, `UTC ISO: ${result.iso}`].join('\n');
    }
    case 'weather': {
      const range = result.tempMinC !== null && result.tempMaxC !== null
        ? (arabic ? ` | الصغرى/العظمى: ${result.tempMinC}° / ${result.tempMaxC}°C` : ` | Min/Max: ${result.tempMinC}° / ${result.tempMaxC}°C`)
        : '';
      return arabic
        ? `الطقس في ${result.location}: ${result.temperatureC}°C | الرطوبة: ${result.humidityPct}% | الرياح: ${result.windKmh} km/h${range}\nالمصدر: ${result.source}`
        : `Weather — ${result.location}: ${result.temperatureC}°C | Humidity: ${result.humidityPct}% | Wind: ${result.windKmh} km/h${range}\nSource: ${result.source}`;
    }
    case 'fx':
      return arabic
        ? `سعر الصرف (${result.date ?? 'live'}): ${result.amount} ${result.from} = ${result.converted.toFixed(2)} ${result.to} (1 ${result.from} = ${result.unitRate.toFixed(4)} ${result.to})\nالمصدر: ${result.source}`
        : `FX (${result.date ?? 'live'}): ${result.amount} ${result.from} = ${result.converted.toFixed(2)} ${result.to} (1 ${result.from} = ${result.unitRate.toFixed(4)} ${result.to})\nSource: ${result.source}`;
    case 'nasa':
      return arabic
        ? `ناسا APOD (${result.date ?? ''}): ${result.title}\n${result.explanation}${result.mediaUrl ? `\n${result.mediaUrl}` : ''}`
        : `NASA APOD (${result.date ?? ''}): ${result.title}\n${result.explanation}${result.mediaUrl ? `\n${result.mediaUrl}` : ''}`;
    case 'paper': {
      if (!result.items.length) {
        return arabic ? `لا توجد أبحاث مطابقة لـ "${result.query}".` : `No papers found for "${result.query}".`;
      }
      const header = arabic ? `أبحاث علمية لـ "${result.query}" (OpenAlex):` : `Academic papers for "${result.query}" (OpenAlex):`;
      const lines = result.items.map((p, i) => `${i + 1}. ${p.title} (${p.year ?? 'n/a'}, citations: ${p.citations})${p.doi ? ` — ${p.doi}` : ''}`);
      return [header, ...lines].join('\n');
    }
    case 'define': {
      const header = `${result.word}${result.phonetic ? ` [${result.phonetic}]` : ''}`;
      const lines = result.meanings.map(m => `- (${m.partOfSpeech}) ${m.definition}${m.example ? `\n  Ex: "${m.example}"` : ''}`);
      return [header, ...lines, `Source: ${result.source}`].join('\n');
    }
    case 'holiday': {
      if (!result.items.length) {
        return arabic ? `لا توجد عطلات مسجلة لـ ${result.countryCode} في ${result.year}.` : `No public holidays listed for ${result.countryCode} in ${result.year}.`;
      }
      const header = arabic ? `العطلات الرسمية — ${result.countryCode} (${result.year}):` : `Public holidays — ${result.countryCode} (${result.year}):`;
      const lines = result.items.map(h => `- ${h.date}: ${h.name}`);
      return [header, ...lines, `Source: ${result.source}`].join('\n');
    }
    case 'country':
      return arabic
        ? `${result.name} (${result.code}) | العاصمة: ${result.capital} | الإقليم: ${result.region} | السكان: ${result.population?.toLocaleString?.('en-US') ?? 'n/a'} | العملات: ${result.currencies.join(', ')}\nالمصدر: ${result.source}`
        : `${result.name} (${result.code}) | Capital: ${result.capital} | Region: ${result.region} | Population: ${result.population?.toLocaleString?.('en-US') ?? 'n/a'} | Currencies: ${result.currencies.join(', ')}\nSource: ${result.source}`;
    default:
      return JSON.stringify(result);
  }
}

export function publicApiUsageText(cmd, { arabic = false } = {}) {
  const usage = {
    weather: { en: 'Usage: /weather <city or lat,lon> (e.g. /weather Cairo)', ar: 'الاستخدام: /weather <مدينة أو إحداثيات> (مثال: /weather Cairo)' },
    fx: { en: 'Usage: /fx [amount] <FROM> to <TO> (e.g. /fx 100 USD to EGP)', ar: 'الاستخدام: /fx [مبلغ] <عملة> to <عملة> (مثال: /fx 100 USD to EGP)' },
    define: { en: 'Usage: /define <word> (e.g. /define entropy)', ar: 'الاستخدام: /define <كلمة بالإنجليزية> (مثال: /define entropy)' },
    paper: { en: 'Usage: /paper <topic> (e.g. /paper catalyst selectivity)', ar: 'الاستخدام: /paper <موضوع البحث> (مثال: /paper catalyst selectivity)' },
    holiday: { en: 'Usage: /holiday <country code> [year] (e.g. /holiday EG 2026)', ar: 'الاستخدام: /holiday <رمز الدولة> [سنة] (مثال: /holiday EG 2026)' },
    country: { en: 'Usage: /country <name> (e.g. /country Egypt)', ar: 'الاستخدام: /country <اسم الدولة> (مثال: /country Egypt)' },
  };
  const entry = usage[cmd];
  if (!entry) return arabic ? 'أمر API عام غير معروف.' : 'Unknown public API command.';
  return arabic ? entry.ar : entry.en;
}

export function resolvePublicApiCommandSync(text, { arabic = false, expectedBotUsername, now = Date.now() } = {}) {
  const parsed = parsePublicApiCommand(text, expectedBotUsername);
  if (!parsed) return null;
  if (parsed.kind === 'time') {
    const clock = buildWorldClock({ now });
    return { handled: true, command: 'time', result: clock, text: formatPublicApiResult(clock, { arabic }) };
  }
  if (parsed.needsArg || parsed.invalid) {
    return { handled: true, command: parsed.command, parsed, text: publicApiUsageText(parsed.command, { arabic }) };
  }
  const sourceMap = {
    weather: 'api.open-meteo.com',
    fx: 'api.frankfurter.app',
    nasa: 'api.nasa.gov',
    paper: 'api.openalex.org',
    define: 'api.dictionaryapi.dev',
    holiday: 'date.nager.at',
    country: 'restcountries.com',
  };
  const source = sourceMap[parsed.kind] ?? 'allowlisted public API';
  const msg = arabic
    ? `تم تحليل طلب /${parsed.command} (المصدر المجاني بدون مفتاح: ${source}). التنفيذ الشبكي غير متاح في المسار التزامني؛ استخدم runPublicApiCommand في المعالج غير التزامني.`
    : `Parsed /${parsed.command} (zero-key source: ${source}). Network fetch is deferred from the synchronous command plane; invoke runPublicApiCommand in the async handler.`;
  return {
    handled: true,
    command: parsed.command,
    pendingAsync: true,
    parsed,
    source,
    text: msg,
  };
}
