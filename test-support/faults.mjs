// Deterministic fault-injection harness (Chaos Monkey / Litmus
// pattern, tests only). Seeded RNG => reproducible runs. NEVER import
// from src/: test/chaos-harness.test.mjs asserts no src/ file imports
// test-support, so faults can never reach the prod path.

export function seededRng(seed = 1) {
  let state = (Math.trunc(Number(seed)) || 1) >>> 0;
  return function rng() {
    // mulberry32
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const FAULT_KINDS = Object.freeze([
  'provider_timeout', 'provider_429', 'provider_5xx',
  'duplicate_delivery', 'out_of_order_reply',
  'lease_expiry_mid_activity', 'do_eviction', 'clock_skew',
]);

// Wrap an async provider call with a deterministic fault. The wrapper
// records every side effect attempt so tests can assert zero
// duplicate side effects under duplicate delivery / retries.
export function faultyProvider({ seed = 1, fault = null, succeedWith = 'ok', baseNowMs = undefined } = {}) {
  if (fault !== null && fault !== undefined && !FAULT_KINDS.includes(fault)) {
    throw new RangeError(`Unknown fault kind: ${String(fault)}`);
  }
  const rng = seededRng(seed);
  const calls = [];
  let attempt = 0;
  return {
    calls,
    async call(input) {
      attempt += 1;
      calls.push({ attempt, input, at: Math.floor(rng() * 1e9) });
      switch (fault) {
        case 'provider_timeout': throw Object.assign(new Error('provider timeout after 30000ms'), { code: 'ETIMEDOUT' });
        case 'provider_429': throw Object.assign(new Error('HTTP 429 rate limited'), { status: 429 });
        case 'provider_5xx': throw Object.assign(new Error('HTTP 503 upstream unavailable'), { status: 503 });
        case 'lease_expiry_mid_activity': throw Object.assign(new Error('lease expired mid-activity'), { code: 'LEASE_EXPIRED', stale_lease: true });
        case 'do_eviction': throw Object.assign(new Error('durable object evicted mid-request'), { code: 'DO_EVICTED', retryable: true });
        case 'clock_skew': {
          const anchor = Number.isFinite(baseNowMs) ? baseNowMs : Date.now();
          return { output: succeedWith, provider_ts: anchor + 3_600_000 };
        }
        default: return { output: succeedWith };
      }
    },
  };
}

// Deliver the same envelope N times (duplicate_delivery) or shuffled
// (out_of_order_reply) into a handler; returns handler results in
// delivery order. Deterministic for a given seed.
export async function deliverWithFaults(envelopes, handler, { fault = null, seed = 1, duplicates = 2 } = {}) {
  if (fault !== null && fault !== undefined && !FAULT_KINDS.includes(fault)) {
    throw new RangeError(`Unknown fault kind: ${String(fault)}`);
  }
  const rng = seededRng(seed);
  let sequence = [...envelopes];
  if (fault === 'duplicate_delivery') {
    sequence = sequence.flatMap(env => Array.from({ length: duplicates }, () => env));
  }
  if (fault === 'out_of_order_reply') {
    for (let i = sequence.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [sequence[i], sequence[j]] = [sequence[j], sequence[i]];
    }
  }
  const results = [];
  for (const env of sequence) results.push(await handler(env));
  return results;
}

// Replay hash: stable fingerprint of an outcome sequence, so a seeded
// fault run must reproduce byte-identically (replay equality).
export function replayHash(outcomes) {
  const text = JSON.stringify(outcomes);
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}
