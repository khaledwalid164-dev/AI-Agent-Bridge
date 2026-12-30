// Zero-cycle provider load balancer & soft-RPM backpressure helper (Wave 38).
// Spreads traffic smoothly across healthy $0 providers before hitting HTTP 429,
// while honoring pinned orders, half-open probes, and Arabic tier-1 routing.

import { orderProvidersWithHalfOpen } from './resilience.mjs';

export const PROVIDER_SOFT_RPM = Object.freeze({
  groq: 24,
  gemini: 12,
  cohere: 18,
  zai: 24,
  'nvidia-nim': 20,
  ovhcloud: 20,
  llm7: 15,
  kilo: 15,
  sambanova: 15,
});

export const ARABIC_TIER1_PROVIDERS = Object.freeze([
  'gemini',
  'groq',
  'cohere',
  'zai',
  'ovhcloud',
]);

const ARABIC_TIER1_SET = new Set(ARABIC_TIER1_PROVIDERS);
const WINDOW_MS = 60_000;
const MAX_TRACKED_PROVIDERS = 64;
const MAX_EVENTS_PER_PROVIDER = 512;

const providerWindows = new Map();

function pruneEntryTimestamps(entry, cutoffMs) {
  if (!entry || !Array.isArray(entry.timestamps)) return [];
  const next = entry.timestamps.filter(ts => ts > cutoffMs);
  if (next.length > MAX_EVENTS_PER_PROVIDER) {
    entry.timestamps = next.slice(next.length - MAX_EVENTS_PER_PROVIDER);
  } else {
    entry.timestamps = next;
  }
  return entry.timestamps;
}

export function recordProviderDispatch(providerId, { now = Date.now(), ok = true, status = 0, latencyMs = 0 } = {}) {
  const id = String(providerId ?? '').trim().toLowerCase();
  if (!id) return null;
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  let entry = providerWindows.get(id);
  if (!entry) {
    if (providerWindows.size >= MAX_TRACKED_PROVIDERS) {
      const oldestKey = providerWindows.keys().next().value;
      if (oldestKey !== undefined) providerWindows.delete(oldestKey);
    }
    entry = { timestamps: [], ewmaMs: 0, failures60s: 0, lastStatus: 0 };
    providerWindows.set(id, entry);
  }
  const active = pruneEntryTimestamps(entry, ts - WINDOW_MS);
  active.push(ts);
  if (active.length > MAX_EVENTS_PER_PROVIDER) {
    active.splice(0, active.length - MAX_EVENTS_PER_PROVIDER);
  }
  entry.lastStatus = Number.isFinite(Number(status)) ? Math.trunc(Number(status)) : 0;
  if (!ok) {
    entry.failures60s += 1;
  } else if (entry.failures60s > 0) {
    entry.failures60s = Math.max(0, entry.failures60s - 1);
  }
  const lat = Number(latencyMs);
  if (Number.isFinite(lat) && lat > 0) {
    entry.ewmaMs = entry.ewmaMs > 0 ? Math.round(entry.ewmaMs * 0.7 + lat * 0.3) : Math.round(lat);
  }
  const softRpm = PROVIDER_SOFT_RPM[id] ?? 15;
  return {
    provider: id,
    count60s: active.length,
    softRpm,
    ratio: active.length / softRpm,
    ewmaMs: entry.ewmaMs,
  };
}

export function getProviderLoadSnapshot(now = Date.now()) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = ts - WINDOW_MS;
  const snapshot = {};
  for (const [id, entry] of providerWindows.entries()) {
    const active = pruneEntryTimestamps(entry, cutoff);
    if (active.length === 0 && entry.ewmaMs === 0) {
      providerWindows.delete(id);
      continue;
    }
    const softRpm = PROVIDER_SOFT_RPM[id] ?? 15;
    snapshot[id] = {
      count60s: active.length,
      softRpm,
      ratio: active.length / softRpm,
      ewmaMs: entry.ewmaMs,
    };
  }
  return snapshot;
}

export function resetProviderLoadBalancerForTest() {
  providerWindows.clear();
}

export function selectBalancedProviderOrder(
  candidates,
  {
    healthMap = {},
    now = Date.now(),
    taskClass = 'high-volume',
    userLang = 'en',
    pinned = false,
    random = Math.random,
  } = {},
) {
  const res = orderProvidersWithHalfOpen(candidates, healthMap, now);
  if (pinned === true || res.order.length <= 1 || res.half_open_probe !== null) {
    return { ...res, balanced: false };
  }

  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoff = ts - WINDOW_MS;
  const healthFor = id => (healthMap instanceof Map ? healthMap.get(id) : healthMap?.[id]);

  const balanceGroup = group => {
    if (group.length <= 1) return group;
    return group
      .map((id, index) => {
        const key = String(id ?? '').trim().toLowerCase();
        const softRpm = PROVIDER_SOFT_RPM[key] ?? 15;
        const entry = providerWindows.get(key);
        const count60s = entry ? pruneEntryTimestamps(entry, cutoff).length : 0;
        const util = count60s / softRpm;
        const backpressure = util >= 0.85 ? 10 : 0;
        const healthLat = Number(healthFor(id)?.avg_latency_ms) || 0;
        const avgLatencyMs = healthLat > 0 ? healthLat : (entry?.ewmaMs || 0);
        const latPenalty = avgLatencyMs > 0 ? Math.min(1.5, avgLatencyMs / 4000) : 0.25;
        const rawRand = typeof random === 'function' ? Number(random()) : 0;
        const jitter = Number.isFinite(rawRand) ? Math.max(0, Math.min(1, rawRand)) * 0.15 : 0;
        const score = util + latPenalty * 0.2 + backpressure + jitter;
        return { id, index, score };
      })
      .sort((a, b) => a.score - b.score || a.index - b.index)
      .map(item => item.id);
  };

  let balanced;
  if (String(userLang || '').toLowerCase().startsWith('ar')) {
    const tier1 = res.order.filter(id => ARABIC_TIER1_SET.has(String(id).toLowerCase()));
    const rest = res.order.filter(id => !ARABIC_TIER1_SET.has(String(id).toLowerCase()));
    balanced = [...balanceGroup(tier1), ...balanceGroup(rest)];
  } else {
    balanced = balanceGroup(res.order);
  }

  return {
    order: balanced,
    healthy: res.healthy,
    cooled: res.cooled,
    half_open_probe: res.half_open_probe,
    task_class: taskClass,
    balanced: true,
  };
}
