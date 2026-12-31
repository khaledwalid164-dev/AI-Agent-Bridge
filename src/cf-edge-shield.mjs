// Zero-cycle Cloudflare edge shield helpers (Wave 38):
// - Obvious bot/scanner probe rejection before waking any Durable Object
// - caches.default wrapper for explicitly public metadata routes only
// - Bounded per-isolate rate limiter for unauthenticated public/unknown routes
// - Weak ETag generator & matcher for /chat/sync 304 short-circuits

const BOT_PROBE_PREFIXES = [
  '/.env',
  '/.git',
  '/wp-admin',
  '/wp-login.php',
  '/xmlrpc.php',
  '/phpmyadmin',
  '/cgi-bin',
];

const BOT_PROBE_BASENAMES = new Set([
  'admin.php',
  'shell.php',
  'config.php',
]);

const BOT_PROBE_EXTENSIONS = [
  '.php',
  '.asp',
  '.aspx',
  '.jsp',
  '.cgi',
  '.bak',
  '.sql',
];

function matchesProbePath(rawPath) {
  const lower = String(rawPath || '').toLowerCase();
  if (!lower) return false;
  for (const prefix of BOT_PROBE_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`) || lower.startsWith(`${prefix}.`) || lower.startsWith(`${prefix}-`) || lower.startsWith(`${prefix}_`)) {
      return true;
    }
  }
  const trimmed = lower.replace(/\/+$/, '');
  const slashIdx = trimmed.lastIndexOf('/');
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  if (BOT_PROBE_BASENAMES.has(base)) return true;
  for (const ext of BOT_PROBE_EXTENSIONS) {
    if (trimmed.endsWith(ext)) return true;
  }
  return false;
}

export function isObviousBotProbe(pathname) {
  const raw = String(pathname || '');
  if (matchesProbePath(raw)) return true;
  if (raw.includes('%')) {
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded !== raw && matchesProbePath(decoded)) return true;
    } catch {
      // Malformed percent-encoding stays ignored by probe check.
    }
  }
  return false;
}

export async function withBridgeEdgeCache(cacheKeyUrl, ttlSec, producerFn, ctx = null) {
  const cache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  if (!cache || !cacheKeyUrl || typeof producerFn !== 'function') {
    return producerFn();
  }
  const safeTtl = Math.max(1, Math.trunc(Number(ttlSec) || 300));
  const keyReq = new Request(String(cacheKeyUrl), { method: 'GET' });
  try {
    const hit = await cache.match(keyReq);
    if (hit) {
      const headers = new Headers(hit.headers);
      headers.set('X-Bridge-Edge-Cache', 'HIT');
      return new Response(hit.body, {
        status: hit.status,
        statusText: hit.statusText,
        headers,
      });
    }
  } catch {
    // Cache read failure falls through cleanly to producerFn.
  }

  const produced = await producerFn();
  if (!produced || produced.status !== 200) return produced;

  const outHeaders = new Headers(produced.headers);
  if (!outHeaders.has('cache-control')) {
    outHeaders.set('Cache-Control', `public, max-age=${safeTtl}`);
  }
  outHeaders.set('X-Bridge-Edge-Cache', 'MISS');
  const wrapped = new Response(produced.body, {
    status: produced.status,
    statusText: produced.statusText,
    headers: outHeaders,
  });

  try {
    const forCache = wrapped.clone();
    forCache.headers.delete('X-Bridge-Edge-Cache');
    const putPromise = Promise.resolve(cache.put(keyReq, forCache)).catch(() => {});
    if (typeof ctx?.waitUntil === 'function') {
      ctx.waitUntil(putPromise);
    } else {
      await putPromise;
    }
  } catch {
    // Cache write failure must not break public metadata responses.
  }
  return wrapped;
}

const RATE_LIMIT_MAX_ENTRIES = 2048;
const isolateRateLimitMap = new Map();

export function checkBridgeIsolateRateLimit(
  request,
  bucket,
  env = {},
  { limit = 60, windowMs = 60_000, nowMs = Date.now() } = {},
) {
  const ip = String(request?.headers?.get?.('cf-connecting-ip') || '').trim();
  if (!ip && env?.BRIDGE_FORCE_RATE_LIMIT !== '1') {
    return { ok: true, skipped: true, remaining: limit, retryAfterSec: 0 };
  }
  const safeLimit = Math.max(1, Math.trunc(Number(limit) || 60));
  const safeWindow = Math.max(1000, Math.trunc(Number(windowMs) || 60_000));
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const key = `${String(bucket || 'public')}:${ip || 'global'}`;

  let entry = isolateRateLimitMap.get(key);
  if (!entry || now - entry.windowStart >= safeWindow) {
    if (!entry && isolateRateLimitMap.size >= RATE_LIMIT_MAX_ENTRIES) {
      const oldestKey = isolateRateLimitMap.keys().next().value;
      if (oldestKey !== undefined) isolateRateLimitMap.delete(oldestKey);
    }
    entry = { windowStart: now, count: 0 };
    isolateRateLimitMap.set(key, entry);
  }
  entry.count += 1;
  if (entry.count > safeLimit) {
    const retryAfterSec = Math.max(1, Math.ceil((entry.windowStart + safeWindow - now) / 1000));
    return { ok: false, skipped: false, remaining: 0, retryAfterSec };
  }
  return { ok: true, skipped: false, remaining: Math.max(0, safeLimit - entry.count), retryAfterSec: 0 };
}

export function buildChatSyncEtag({
  streamEpoch = '',
  latestSeq = 0,
  topic = '',
  sinceSeq = 0,
  limit = 100,
  mode = '',
  prunedFloorSeq = 0,
} = {}) {
  const safeEpoch = String(streamEpoch || '').replace(/["\\]/g, '').slice(0, 80);
  const safeSeq = Math.max(0, Math.trunc(Number(latestSeq) || 0));
  const safeSince = Math.max(0, Math.trunc(Number(sinceSeq) || 0));
  const safeLimit = Math.max(1, Math.trunc(Number(limit) || 100));
  const safeTopic = String(topic || '').replace(/["\\]/g, '').slice(0, 64);
  const safeMode = String(mode || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 16);
  const safeFloor = Math.max(0, Math.trunc(Number(prunedFloorSeq) || 0));
  return `W/"cs:${safeEpoch}:${safeSeq}:${safeSince}:${safeLimit}:${safeTopic}:${safeMode}:${safeFloor}"`;
}

export function matchesIfNoneMatch(headerVal, etag) {
  if (!headerVal || !etag) return false;
  const norm = value => String(value || '').trim().replace(/^W\//i, '');
  const target = norm(etag);
  return String(headerVal)
    .split(',')
    .some(token => {
      const trimmed = token.trim();
      return trimmed === '*' || norm(trimmed) === target;
    });
}

export function resetBridgeEdgeShieldForTest() {
  isolateRateLimitMap.clear();
}
