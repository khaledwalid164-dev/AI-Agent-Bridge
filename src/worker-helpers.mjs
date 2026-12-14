// Pure worker helpers extracted verbatim from src/worker.mjs
// (monolith shrink, root0919-b): zero imports, no env/this/state,
// so behaviour is identical by construction. worker.mjs imports
// these names and re-exports contentFingerprint for compatibility.

// F2: lease fencing token must be unguessable. 47 bits of CSPRNG
// entropy with the top bit set (value in [2^47, 2^48)): fits the
// existing INTEGER column, stays a JS safe integer for runner
// validation, and cannot be derived from attempts/lease_generation.
// Synchronous content fingerprint for outbox dedup keys (not a
// security hash): cyrb53 over the result text.
export function contentFingerprint(text) {
  const s = String(text ?? '');
  let h1 = 0xdeadbeef; let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${s.length}:${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}
export function randomLeaseToken() {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return 2 ** 47 + (words[0] & 0x7fff) * 2 ** 32 + words[1];
}

export function maskPhone(value) {
  if (!value) return null;
  const phone = String(value);
  return phone.replace(/\d/g, (digit, index) => {
    const laterDigits = phone.slice(index + 1).replace(/\D/g, '').length;
    return laterDigits <= 2 ? digit : '*';
  });
}

export const CROSS_CHANNELS = new Set(['slack','notion','linear','github','gmail','outlook','muse','instinct','dot','telegram']);
export const PREFERENCE_FIELDS = ['language','preferred_channel','preferred_format','proactive_opt_in','quiet_hours_utc','muted_topics_json'];

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function safeJsonParse(raw, fallback = null) {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export const PROTOTYPE_POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
export const ONBOARDING_STAGES = new Set(['new', 'awaiting_name', 'named', 'active']);

export function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function appendAttemptSummary(existingRaw, entry) {
  const parsed = safeJsonParse(existingRaw, []);
  const prev = Array.isArray(parsed) ? parsed : [];
  const next = prev.length > 0 && prev[prev.length - 1]?.attempt === entry.attempt
    ? [...prev.slice(0, -1), entry]
    : [...prev, entry];
  return JSON.stringify(next.slice(-6)).slice(0, 2000);
}
