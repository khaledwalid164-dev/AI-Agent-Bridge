// Subjects + consumer offsets (NATS JetStream + Kafka offsets
// pattern, architecture only). Pure helpers here; storage lives in
// migration 0011 (event_log / consumer_offsets / event_deliveries /
// event_dlq) and BridgeState methods gated by SUBJECT_ROUTER_ENABLED
// exact-'1' (default off). Additive: mesh_envelopes is not duplicated
// or replaced. At-least-once + idempotency-key dedup, bounded pull,
// max_deliver => DLQ + advisory, offsets advance only over contiguous
// acked sequences.

export const MAX_PULL_BATCH = 100;
export const DEFAULT_MAX_DELIVER = 5;
const TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidSubject(subject) {
  if (typeof subject !== 'string' || subject.length === 0 || subject.length > 255) return false;
  return subject.split('.').every(token => TOKEN_RE.test(token));
}

export function isValidSubjectPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 255) return false;
  const tokens = pattern.split('.');
  return tokens.every((token, i) => token === '*' || (token === '>' && i === tokens.length - 1) || TOKEN_RE.test(token));
}

// NATS-style matching: '*' = exactly one token, trailing '>' = one or
// more remaining tokens.
export function subjectMatches(pattern, subject) {
  if (!isValidSubjectPattern(pattern) || !isValidSubject(subject)) return false;
  const p = pattern.split('.');
  const s = subject.split('.');
  for (let i = 0; i < p.length; i += 1) {
    if (p[i] === '>') return s.length > i;
    if (i >= s.length) return false;
    if (p[i] !== '*' && p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}

export function clampPullBatch(value) {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) return 10;
  return Math.min(MAX_PULL_BATCH, n);
}

// Contiguous offset advance: given the current offset and a set of
// acked seqs, the new offset is the highest seq such that every seq
// in (offset, newOffset] is acked. A gap (unacked earlier seq) holds
// the offset — Kafka-style, never skip unprocessed work.
export function advanceOffset(currentOffset, ackedSeqs) {
  let offset = Math.max(0, Math.trunc(Number(currentOffset) || 0));
  const acked = new Set([...(ackedSeqs ?? [])].map(Number));
  while (acked.has(offset + 1)) offset += 1;
  return offset;
}

export function deliveryDecision({ deliveries = 0, maxDeliver = DEFAULT_MAX_DELIVER, action } = {}) {
  // No delivery, no resolution: ack/term/nak on a never-delivered
  // message would silently drop it.
  if (!(Number(deliveries) >= 1)) return { state: 'pending', dead_letter: false, reason: 'not_delivered' };
  if (action === 'ack') return { state: 'acked', dead_letter: false };
  if (action === 'term') return { state: 'terminated', dead_letter: true, reason: 'consumer_term' };
  if (action === 'nak') {
    if (deliveries >= maxDeliver) return { state: 'dead_letter', dead_letter: true, reason: 'max_deliver_exceeded' };
    return { state: 'pending', dead_letter: false };
  }
  return { state: 'pending', dead_letter: false, reason: 'unknown_action' };
}

export function isSubjectRouterEnabled(env = {}) {
  return env.SUBJECT_ROUTER_ENABLED === '1';
}
