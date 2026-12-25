// Consolidated non-secret feature flags (ARCH-01): stores 20 boolean flags
// in a single vars.BRIDGE_FEATURE_FLAGS_JSON entry while preserving direct env
// binding overrides for tests and emergency per-flag overrides.

export const CONSOLIDATED_FLAG_NAMES = Object.freeze([
  'CLAUDE_CODE_ENABLED',
  'DOT_ENABLED',
  'DSH_ENABLED',
  'ENABLE_KILO_KEYLESS',
  'ENABLE_LLM7_KEYLESS',
  'ENABLE_OVHCLOUD_KEYLESS',
  'FREEFALL_ENABLED',
  'GEMINI_FILES_API_ENABLED',
  'GOOSE_ENABLED',
  'INSTINCT_ENABLED',
  'LOCAL_AGENT_EXEC_ENABLED',
  'MEDIA_GEN_ENABLED',
  'OPENBOT_ENABLED',
  'OPENCODE_ENABLED',
  'TELEGRAM_ALBUM_AGGREGATION',
  'TELEGRAM_ALBUM_ALL_MEDIA',
  'TELEGRAM_ALBUM_DO_BUFFER',
  'TELEGRAM_DURABLE_INBOX',
  'TELEGRAM_SUPERPOWER_ENABLED',
  'TELEGRAM_ALLOW_PUBLIC_USERS',
]);

const CONSOLIDATED_FLAG_SET = new Set(CONSOLIDATED_FLAG_NAMES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const jsonParseCache = new Map();
const envProxyCache = new WeakMap();
const wrappedProxies = new WeakSet();

function normalizeFlagValue(raw) {
  if (raw === true || raw === 'true' || raw === '1' || raw === 1) return '1';
  if (raw === false || raw === 'false' || raw === '0' || raw === 0) return '0';
  if (typeof raw === 'string') return raw;
  return undefined;
}

function parseConsolidatedFlagsJson(rawJson) {
  if (rawJson === undefined || rawJson === null || rawJson === '') return null;
  if (typeof rawJson === 'object' && !Array.isArray(rawJson)) {
    const clean = Object.create(null);
    for (const [k, v] of Object.entries(rawJson)) {
      if (FORBIDDEN_KEYS.has(k) || !CONSOLIDATED_FLAG_SET.has(k)) continue;
      const norm = normalizeFlagValue(v);
      if (norm !== undefined) clean[k] = norm;
    }
    return clean;
  }
  if (typeof rawJson !== 'string') return null;
  if (jsonParseCache.has(rawJson)) return jsonParseCache.get(rawJson);
  let parsed = null;
  try {
    const obj = JSON.parse(rawJson);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      parsed = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        if (FORBIDDEN_KEYS.has(k) || !CONSOLIDATED_FLAG_SET.has(k)) continue;
        const norm = normalizeFlagValue(v);
        if (norm !== undefined) parsed[k] = norm;
      }
    }
  } catch {
    parsed = null;
  }
  if (jsonParseCache.size >= 64) jsonParseCache.delete(jsonParseCache.keys().next().value);
  jsonParseCache.set(rawJson, parsed);
  return parsed;
}

export function readFeatureFlag(env, name) {
  if (typeof name !== 'string' || !name) return undefined;
  if (env && typeof env === 'object') {
    const direct = env[name];
    if (direct !== undefined) return direct;
  }
  if (!CONSOLIDATED_FLAG_SET.has(name)) return undefined;
  const map = parseConsolidatedFlagsJson(env?.BRIDGE_FEATURE_FLAGS_JSON);
  return map ? map[name] : undefined;
}

export function withConsolidatedFlags(env) {
  if (!env || typeof env !== 'object') return env;
  if (wrappedProxies.has(env)) return env;
  const cached = envProxyCache.get(env);
  if (cached) return cached;

  const proxy = new Proxy(env, {
    get(target, prop, receiver) {
      const direct = Reflect.get(target, prop, receiver);
      if (direct !== undefined) return direct;
      if (typeof prop === 'string' && CONSOLIDATED_FLAG_SET.has(prop)) {
        const map = parseConsolidatedFlagsJson(target.BRIDGE_FEATURE_FLAGS_JSON);
        return map ? map[prop] : undefined;
      }
      return undefined;
    },
    has(target, prop) {
      if (Reflect.has(target, prop)) return true;
      if (typeof prop === 'string' && CONSOLIDATED_FLAG_SET.has(prop)) {
        const map = parseConsolidatedFlagsJson(target.BRIDGE_FEATURE_FLAGS_JSON);
        return Boolean(map && map[prop] !== undefined);
      }
      return false;
    },
  });
  wrappedProxies.add(proxy);
  envProxyCache.set(env, proxy);
  return proxy;
}
