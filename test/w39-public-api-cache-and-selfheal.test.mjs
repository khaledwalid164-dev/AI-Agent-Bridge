// Wave 39 tests: Public API Edge Cache (secret-free synthetic keys, unit-rate FX reuse,
// ok:true-only caching, bypass guardrails), API_LABELS leaf extraction, and self-heal --light-cf.
// Zero real network calls — globalThis.fetch and globalThis.caches are stubbed cleanly per test.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

import { API_LABELS as LEAF_API_LABELS } from '../src/public-apis-i18n.mjs';
import {
  API_LABELS,
  buildPublicApiEdgeCacheUrl,
  clearExtraPublicApiCaches,
  clearNasaApodCache,
  fetchArxivPapers,
  fetchChemCompound,
  fetchCountryInfo,
  fetchFxRate,
  fetchHackerNews,
  fetchHolidays,
  fetchNasaApod,
  fetchPapers,
  fetchWeather,
  fetchWikipediaSummary,
  formatPublicApiResult,
  withPublicApiEdgeCache,
} from '../src/public-apis-toolkit.mjs';
import {
  LIGHT_CF_MCP_INTERVAL_MS,
  shouldSkipMcpProbeInLightCf,
} from '../scripts/self-heal.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

function createMockEdgeCache() {
  const store = new Map();
  const calls = { match: [], put: [] };
  const cache = {
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      calls.match.push(key);
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      calls.put.push({ key, cacheControl: res.headers.get('cache-control') });
      store.set(key, res.clone());
    },
  };
  return { store, calls, cache };
}

function withStubbedGlobals(t, { caches, fetchImpl } = {}) {
  const origCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  const origFetch = globalThis.fetch;
  if (caches !== undefined) {
    Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: caches });
  }
  if (fetchImpl !== undefined) {
    globalThis.fetch = fetchImpl;
  }
  t.after(() => {
    if (origCaches) Object.defineProperty(globalThis, 'caches', origCaches);
    else delete globalThis.caches;
    globalThis.fetch = origFetch;
  });
}

test('W39: API_LABELS moved to leaf module with zero imports and re-exported identically', () => {
  const leafSrc = readFileSync(path.join(ROOT, 'src', 'public-apis-i18n.mjs'), 'utf8');
  assert.doesNotMatch(leafSrc, /^\s*import\s+/m, 'leaf i18n module must have zero imports');
  assert.strictEqual(API_LABELS, LEAF_API_LABELS);
  assert.ok(API_LABELS.en && API_LABELS.ar && API_LABELS.fr && API_LABELS.pl);
  assert.match(formatPublicApiResult({ kind: 'fx', ok: true, source: 'open.er-api.com', amount: 10, from: 'USD', to: 'EGP', unitRate: 50, converted: 500, date: '2026-12-31' }, { langCode: 'ar' }), /سعر الصرف/);
});

test('W39: withPublicApiEdgeCache caches ONLY ok:true under synthetic secret-free keys and uses ctx.waitUntil', async (t) => {
  const mock = createMockEdgeCache();
  withStubbedGlobals(t, { caches: { default: mock.cache } });

  const waitPromises = [];
  const ctx = { waitUntil: (p) => waitPromises.push(p) };
  let computeCalls = 0;

  // Failed result ({ ok: false }) must never be stored
  const failRes = await withPublicApiEdgeCache(
    { kind: 'fx', canonicalKey: 'USD|EGP', ttlSec: 900, ctx },
    async () => {
      computeCalls += 1;
      return { ok: false, error: 'upstream_error' };
    },
  );
  assert.equal(failRes.ok, false);
  assert.equal(mock.calls.put.length, 0);
  assert.equal(mock.store.size, 0);

  // OK result stored with public max-age and synthetic origin
  const ok1 = await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'cairo|en', ttlSec: 600, ctx },
    async () => {
      computeCalls += 1;
      return { ok: true, kind: 'weather', temperatureC: 22 };
    },
  );
  await Promise.all(waitPromises);
  assert.equal(ok1.ok, true);
  assert.equal(ok1.edge_cached, undefined);
  assert.equal(computeCalls, 2);
  const expectedUrl = buildPublicApiEdgeCacheUrl('weather', 'cairo|en');
  assert.equal(expectedUrl, 'https://cache.bridge.local/public-api/weather/cairo%7Cen');
  assert.equal(mock.calls.put[0].key, expectedUrl);
  assert.equal(mock.calls.put[0].cacheControl, 'public, max-age=600');

  // Cache hit returns cached:true, edge_cached:true without recomputing
  const ok2 = await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'cairo|en', ttlSec: 600, ctx },
    async () => {
      computeCalls += 1;
      return { ok: true, kind: 'weather', temperatureC: 99 };
    },
  );
  assert.equal(ok2.ok, true);
  assert.equal(ok2.temperatureC, 22);
  assert.equal(ok2.cached, true);
  assert.equal(ok2.edge_cached, true);
  assert.equal(computeCalls, 2);

  // Corrupt or ok:false cached entry is ignored safely
  mock.store.set(
    buildPublicApiEdgeCacheUrl('weather', 'bad|en'),
    new Response(JSON.stringify({ ok: false, error: 'stale_err' }), { status: 200 }),
  );
  const recovered = await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'bad|en', ttlSec: 600 },
    async () => ({ ok: true, temperatureC: 18 }),
  );
  assert.equal(recovered.ok, true);
  assert.equal(recovered.temperatureC, 18);
  assert.equal(recovered.edge_cached, undefined);
});

test('W39: withPublicApiEdgeCache bypasses completely on custom fetchImpl, now, bypassCache, or missing caches', async (t) => {
  const mock = createMockEdgeCache();
  withStubbedGlobals(t, { caches: { default: mock.cache } });

  const customFetch = async () => Response.json({});
  await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'alex|en', ttlSec: 600, fetchImpl: customFetch },
    async () => ({ ok: true, v: 1 }),
  );
  await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'alex|en', ttlSec: 600, now: 1700000000000 },
    async () => ({ ok: true, v: 2 }),
  );
  await withPublicApiEdgeCache(
    { kind: 'weather', canonicalKey: 'alex|en', ttlSec: 600, bypassCache: true },
    async () => ({ ok: true, v: 3 }),
  );
  assert.equal(mock.calls.match.length, 0);
  assert.equal(mock.calls.put.length, 0);

  // Non-fatal cache.put failure must still return computed result
  withStubbedGlobals(t, {
    caches: {
      default: {
        match: async () => { throw new Error('cache read boom'); },
        put: async () => { throw new Error('cache write boom'); },
      },
    },
  });
  const resilient = await withPublicApiEdgeCache(
    { kind: 'hn', canonicalKey: '5|en', ttlSec: 90 },
    async () => ({ ok: true, items: [{ id: 1 }] }),
  );
  assert.equal(resilient.ok, true);
  assert.deepEqual(resilient.items, [{ id: 1 }]);
});

test('W39: FX caches unit rate independently of amount and never caches HTTP-200 er-api error payloads', async (t) => {
  const mock = createMockEdgeCache();
  let upstreamCalls = 0;
  let shouldError = false;
  withStubbedGlobals(t, {
    caches: { default: mock.cache },
    fetchImpl: async (url) => {
      upstreamCalls += 1;
      const u = String(url);
      if (shouldError) {
        if (u.includes('open.er-api.com')) {
          return Response.json({ result: 'error', 'error-type': 'unsupported-code' });
        }
        return new Response('nope', { status: 404 });
      }
      return Response.json({
        result: 'success',
        base_code: 'USD',
        time_last_update_utc: 'Wed, 31 Dec 2026 00:00:00 +0000',
        rates: { EGP: 50.25 },
      });
    },
  });

  // HTTP-200 upstream error must NOT be cached
  shouldError = true;
  const errRes = await fetchFxRate({ amount: 10, from: 'USD', to: 'ZZZ' });
  assert.equal(errRes.ok, false);
  assert.equal(mock.calls.put.length, 0);

  // 10 USD -> EGP populates unit-rate cache key without amount
  shouldError = false;
  const beforeCalls = upstreamCalls;
  const r1 = await fetchFxRate({ amount: 10, from: 'USD', to: 'EGP' });
  assert.equal(r1.ok, true);
  assert.equal(r1.amount, 10);
  assert.equal(r1.unitRate, 50.25);
  assert.equal(r1.converted, 502.5);
  assert.equal(upstreamCalls - beforeCalls, 1);

  const fxCacheKey = mock.calls.put[0].key;
  assert.equal(fxCacheKey, 'https://cache.bridge.local/public-api/fx/USD%7CEGP');
  assert.equal(fxCacheKey.includes('10'), false);
  assert.equal(mock.calls.put[0].cacheControl, 'public, max-age=900');

  // 250 USD -> EGP reuses cached unit rate (1 total upstream call, exact scaled result)
  const r2 = await fetchFxRate({ amount: 250, from: 'USD', to: 'EGP' });
  assert.equal(r2.ok, true);
  assert.equal(r2.edge_cached, true);
  assert.equal(r2.cached, true);
  assert.equal(r2.amount, 250);
  assert.equal(r2.unitRate, 50.25);
  assert.equal(r2.converted, 12562.5);
  assert.equal(upstreamCalls - beforeCalls, 1);
});

test('W39: APOD Edge Cache key omits NASA_API_KEY and reuses cache across cold isolate clears', async (t) => {
  clearNasaApodCache();
  const mock = createMockEdgeCache();
  let upstreamCalls = 0;
  const secretKey = 'NASA_TOP_SECRET_KEY_XYZ';
  withStubbedGlobals(t, {
    caches: { default: mock.cache },
    fetchImpl: async () => {
      upstreamCalls += 1;
      return Response.json({
        title: 'Horsehead Nebula',
        date: '2026-12-31',
        explanation: 'Iconic dark nebula in Orion.',
        url: 'https://apod.nasa.gov/horsehead.jpg',
        media_type: 'image',
      });
    },
  });

  const a1 = await fetchNasaApod({ env: { NASA_API_KEY: secretKey }, date: '2026-12-31' });
  assert.equal(a1.ok, true);
  assert.equal(upstreamCalls, 1);
  assert.equal(mock.calls.put.length, 1);
  const apodKey = mock.calls.put[0].key;
  assert.equal(apodKey, 'https://cache.bridge.local/public-api/apod/2026-12-31%7Cen');
  assert.equal(apodKey.includes(secretKey), false);
  assert.equal(mock.calls.put[0].cacheControl, 'public, max-age=21600');

  // Simulate cold isolate by clearing in-memory cache; Edge Cache serves with 0 upstream calls
  clearNasaApodCache();
  const a2 = await fetchNasaApod({ env: { NASA_API_KEY: 'DIFFERENT_KEY_ABC' }, date: '2026-12-31' });
  assert.equal(a2.ok, true);
  assert.equal(a2.edge_cached, true);
  assert.equal(a2.title, 'Horsehead Nebula');
  assert.equal(upstreamCalls, 1);
});

test('W39: remaining public API endpoints wire expected Edge Cache keys and TTLs', async (t) => {
  clearExtraPublicApiCaches();
  const mock = createMockEdgeCache();
  withStubbedGlobals(t, {
    caches: { default: mock.cache },
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.includes('geocoding-api.open-meteo.com')) return Response.json({ results: [{ name: 'Cairo', country_code: 'EG', latitude: 30.04, longitude: 31.24 }] });
      if (u.includes('api.open-meteo.com')) return Response.json({ current: { temperature_2m: 20, relative_humidity_2m: 50, wind_speed_10m: 10 }, daily: { temperature_2m_max: [24], temperature_2m_min: [12] } });
      if (u.includes('date.nager.at')) return Response.json([{ date: '2026-01-07', name: 'Christmas', localName: 'عيد الميلاد' }]);
      if (u.includes('restcountries.com')) return Response.json([{ name: { common: 'Egypt' }, cca2: 'EG', capital: ['Cairo'], region: 'Africa', population: 110000000, currencies: { EGP: { name: 'Pound' } } }]);
      if (u.includes('en.wikipedia.org')) return Response.json({ title: 'Entropy', extract: 'Thermodynamic property.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Entropy' } } });
      if (u.includes('pubchem.ncbi.nlm.nih.gov')) return Response.json({ PropertyTable: { Properties: [{ CID: 2244, MolecularFormula: 'C9H8O4', MolecularWeight: '180.16', IUPACName: 'aspirin', CanonicalSMILES: 'CC(=O)O' }] } });
      if (u.includes('export.arxiv.org')) return new Response('<feed><entry><title>Test</title><id>https://arxiv.org/abs/1</id><published>2026-01-01</published><summary>S</summary></entry></feed>', { status: 200 });
      if (u.includes('api.openalex.org')) return Response.json({ results: [{ display_name: 'Paper', doi: 'https://doi.org/10.1/a', cited_by_count: 5, publication_year: 2026 }] });
      if (u.includes('topstories.json')) return Response.json([1]);
      if (u.includes('/item/1.json')) return Response.json({ id: 1, title: 'HN Story', url: 'https://example.com', score: 10, by: 'alice' });
      return new Response('unexpected', { status: 404 });
    },
  });

  await fetchWeather({ city: '  Cairo  ' }, { lang: 'ar' });
  await fetchHolidays({ countryCode: 'eg', year: 2026 }, { lang: 'en' });
  await fetchCountryInfo({ query: 'Egypt' }, { lang: 'en' });
  await fetchWikipediaSummary('Entropy', 'en');
  await fetchChemCompound('Aspirin', { lang: 'en' });
  await fetchArxivPapers({ query: 'Routing', limit: 2 }, { lang: 'en' });
  await fetchPapers({ query: 'Catalysis', limit: 3 }, { lang: 'en' });
  await fetchHackerNews(1, { lang: 'en' });

  const entries = new Map(mock.calls.put.map(p => [p.key, p.cacheControl]));
  assert.equal(entries.get('https://cache.bridge.local/public-api/weather/cairo%7Car'), 'public, max-age=600');
  assert.equal(entries.get('https://cache.bridge.local/public-api/holiday/EG%7C2026%7Cen'), 'public, max-age=86400');
  assert.equal(entries.get('https://cache.bridge.local/public-api/country/egypt%7Cen'), 'public, max-age=86400');
  assert.equal(entries.get('https://cache.bridge.local/public-api/wiki/en%7Centropy'), 'public, max-age=900');
  assert.equal(entries.get('https://cache.bridge.local/public-api/chem/aspirin%7Cen'), 'public, max-age=900');
  assert.equal(entries.get('https://cache.bridge.local/public-api/arxiv/routing%7C2%7Cen'), 'public, max-age=900');
  assert.equal(entries.get('https://cache.bridge.local/public-api/paper/catalysis%7C3%7Cen'), 'public, max-age=900');
  assert.equal(entries.get('https://cache.bridge.local/public-api/hn/1%7Cen'), 'public, max-age=90');
});

test('W39: shouldSkipMcpProbeInLightCf enforces PID, /health, 2h interval, platform, and CI guardrails', () => {
  const now = 1_760_000_000_000;
  const freshTs = now - (LIGHT_CF_MCP_INTERVAL_MS - 1_000);
  const expiredTs = now - LIGHT_CF_MCP_INTERVAL_MS;

  // Skip only when ALL conditions hold
  assert.equal(shouldSkipMcpProbeInLightCf({
    lightCf: true, ci: false, platform: 'win32',
    daemonLockPidAlive: true, healthOk: true, lastMcpCheckedAtMs: freshTs, nowMs: now,
  }), true);

  // Disabled by default (lightCf: false)
  assert.equal(shouldSkipMcpProbeInLightCf({
    lightCf: false, ci: false, platform: 'win32',
    daemonLockPidAlive: true, healthOk: true, lastMcpCheckedAtMs: freshTs, nowMs: now,
  }), false);

  // Forces /mcp when PID dead, /health failed, >= 2h elapsed, missing/bad timestamp, CI, non-win32, or clock jump
  for (const override of [
    { daemonLockPidAlive: false },
    { healthOk: false },
    { lastMcpCheckedAtMs: expiredTs },
    { lastMcpCheckedAtMs: null },
    { lastMcpCheckedAtMs: 0 },
    { lastMcpCheckedAtMs: now + 60_000 },
    { ci: true },
    { platform: 'linux' },
  ]) {
    assert.equal(shouldSkipMcpProbeInLightCf({
      lightCf: true, ci: false, platform: 'win32',
      daemonLockPidAlive: true, healthOk: true, lastMcpCheckedAtMs: freshTs, nowMs: now,
      ...override,
    }), false, `expected /mcp NOT skipped for ${JSON.stringify(override)}`);
  }

  const help = spawnSync(process.execPath, ['scripts/self-heal.mjs', '--help'], {
    cwd: ROOT, encoding: 'utf8', shell: false, windowsHide: true,
  });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--light-cf/);
});
