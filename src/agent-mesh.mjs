// Decentralized all-to-all agent mesh — protocol core (code-only).
//
// Khaled's system: every agent can reach every other agent. Direct
// channels are tried FIRST; intermediaries are fallback only, never the
// default path, and never a silent substitute for a named agent.
//
// Honest scope: this module is the pure, Worker-safe protocol core —
// routing plans, signed envelopes, dedup, claims, gossip/anti-entropy,
// consensus tally, and a hash-chained audit log. It performs NO network
// I/O and enables nothing by itself. Live peer-to-peer delivery is
// UNPROVEN until a re-pinned deploy (Khaled-only) plus a per-agent
// canary with exact-'1' gates; production still runs pin 014b835.
// Secret VALUES never appear here — only env NAMES (MESH_SIGNING_SECRET,
// MESH_SECRET_<AGENT>). $0: no paid transport is introduced.
//
// Fail-closed gate: MESH_ENABLED must be exact '1' (default off), and a
// named agent with an enable_env in the registry must also be exact '1'.

import { canonicalJcs, hmacSha256Hex, timingSafeEqual } from './security.mjs';

export const MESH_GATE_ENV = 'MESH_ENABLED';
export const MESH_SIGNING_SECRET_ENV = 'MESH_SIGNING_SECRET';
export const MESH_ENVELOPE_VERSION = 1;
export const MESH_MAX_TTL_HOPS = 8;
export const MESH_MAX_PAYLOAD_BYTES = 65_536;
export const MESH_DEFAULT_SKEW_MS = 300_000;

export function isMeshEnabled(env) {
  return Boolean(env) && typeof env === 'object' && env[MESH_GATE_ENV] === '1';
}

// Per-agent signing-secret env NAME (never a value). There is NO
// shared-secret fallback for authorship: MESH_SIGNING_SECRET proves
// mesh membership only and must never sign as a named agent.
export function meshSecretEnvName(agentName) {
  if (typeof agentName !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(agentName)) return null;
  return `MESH_SECRET_${agentName.toUpperCase().replace(/-/g, '_')}`;
}

// Resolve an agent's OWN signing secret from env, or null. Null when
// unconfigured, equal to the shared mesh secret, or equal to any
// other configured MESH_SECRET_* value (shared = impersonable).
export function resolveMeshSecret(env, agentName) {
  const name = meshSecretEnvName(agentName);
  if (!name || !env || typeof env !== 'object') return null;
  const value = typeof env[name] === 'string' ? env[name].trim() : '';
  if (!value) return null;
  const shared = typeof env[MESH_SIGNING_SECRET_ENV] === 'string'
    ? env[MESH_SIGNING_SECRET_ENV].trim() : '';
  if (shared && timingSafeEqual(shared, value)) return null;
  for (const [key, other] of Object.entries(env)) {
    if (key === name || !key.startsWith('MESH_SECRET_')) continue;
    if (typeof other === 'string' && other.trim() && timingSafeEqual(other.trim(), value)) return null;
  }
  return value;
}

// ---------------------------------------------------------------- HLC
// Hybrid logical clock: (ms, counter, node) totally orders mesh events
// across agents whose wall clocks disagree, without trusting any peer.
export function hlcTick(prev, nowMs, node) {
  const ms = Math.max(Number(nowMs) || 0, prev?.ms ?? 0);
  const counter = ms === (prev?.ms ?? -1) ? (prev.counter ?? 0) + 1 : 0;
  return { ms, counter, node: String(node ?? '') };
}
export function hlcReceive(prev, remote, nowMs, node) {
  const ms = Math.max(Number(nowMs) || 0, prev?.ms ?? 0, remote?.ms ?? 0);
  let counter = 0;
  if (ms === (prev?.ms ?? -1) && ms === (remote?.ms ?? -1)) counter = Math.max(prev.counter ?? 0, remote.counter ?? 0) + 1;
  else if (ms === (prev?.ms ?? -1)) counter = (prev.counter ?? 0) + 1;
  else if (ms === (remote?.ms ?? -1)) counter = (remote.counter ?? 0) + 1;
  return { ms, counter, node: String(node ?? '') };
}
export function hlcCompare(a, b) {
  if ((a?.ms ?? 0) !== (b?.ms ?? 0)) return (a?.ms ?? 0) < (b?.ms ?? 0) ? -1 : 1;
  if ((a?.counter ?? 0) !== (b?.counter ?? 0)) return (a?.counter ?? 0) < (b?.counter ?? 0) ? -1 : 1;
  const an = String(a?.node ?? ''); const bn = String(b?.node ?? '');
  return an === bn ? 0 : (an < bn ? -1 : 1);
}

// ------------------------------------------------------------- routing
// Channel tiers. Tier 0 = direct (the Worker calls the provider itself).
// Tier 1 = relay intermediary (daemon / GitHub runner must poll+relay).
// Tier 2 = handoff intermediary (shared chat surface another system
// reads). Direct is always attempted before any intermediary.
export const CHANNEL_TIERS = Object.freeze({
  worker: 0,
  daemon: 1, github: 1, 'github-runner': 1, 'github-actions': 1,
  telegram: 2, slack: 2, notion: 2, whatsapp: 2,
});
export function channelTier(channel) {
  return Object.hasOwn(CHANNEL_TIERS, channel) ? CHANNEL_TIERS[channel] : 3;
}

function agentByName(registry, name) {
  const agents = Array.isArray(registry?.agents) ? registry.agents : [];
  return agents.find(a => a?.name === name) ?? null;
}
export function agentGateOpen(agent, env) {
  if (!agent) return false;
  if (!agent.enable_env) return true;
  return Boolean(env) && env[agent.enable_env] === '1';
}

// Ordered delivery plan from one agent to another. Attempts are the
// TARGET's own channels, direct tier first; an intermediary attempt is
// only listed after every direct attempt, and is labeled as such.
// Substitution (a different agent answering) is offered ONLY when the
// target's registry entry allows fallback, is labeled `substitute:true`,
// and never applies to trio agents (registry pins trio fallback:false).
// Returns {ok:false, reason} instead of fabricating a route.
export function planRoute({ registry, from, to, env = {}, health = {} } = {}) {
  if (!isMeshEnabled(env)) return { ok: false, reason: 'mesh_disabled', attempts: [] };
  const source = agentByName(registry, from);
  const target = agentByName(registry, to);
  if (!source) return { ok: false, reason: `unknown_source:${from}`, attempts: [] };
  if (!target) return { ok: false, reason: `unknown_target:${to}`, attempts: [] };
  if (from === to) return { ok: false, reason: 'self_route', attempts: [] };
  if (!agentGateOpen(target, env)) return { ok: false, reason: `target_gate_closed:${to}`, attempts: [] };
  if (!agentGateOpen(source, env)) return { ok: false, reason: `source_gate_closed:${from}`, attempts: [] };
  const now = Date.now();
  const attempts = [...(target.channels ?? [])]
    .map(channel => ({
      agent: to, channel, tier: channelTier(channel),
      direct: channelTier(channel) === 0, substitute: false,
      cooling: (health[to]?.cooldown_until ?? 0) > now,
    }))
    .sort((a, b) => a.tier - b.tier || a.channel.localeCompare(b.channel));
  if (attempts.length === 0) return { ok: false, reason: `no_channels:${to}`, attempts: [] };
  // Planners must not ok unreachable targets: unknown-tier channels
  // only, or every channel cooling, is not a route.
  if (attempts.every(a => a.tier >= 3)) return { ok: false, reason: `no_known_channel:${to}`, attempts };
  if (attempts.every(a => a.cooling)) return { ok: false, reason: `all_channels_cooling:${to}`, attempts };
  const plan = { ok: true, from, to, attempts, direct_first: attempts[0].direct };
  if (target.fallback === true && target.plane !== 'trio') {
    const substitutes = (registry.agents ?? [])
      .filter(a => a.name !== to && a.name !== from && a.fallback === true
        && (a.channels ?? []).some(c => channelTier(c) === 0) && agentGateOpen(a, env))
      .map(a => ({ agent: a.name, channel: 'worker', tier: 0, direct: true, substitute: true, cooling: (health[a.name]?.cooldown_until ?? 0) > now }))
      .sort((a, b) => Number(a.cooling) - Number(b.cooling) || a.agent.localeCompare(b.agent));
    plan.substitutes = substitutes;
  } else {
    plan.substitutes = [];
    plan.no_substitute_reason = target.plane === 'trio' ? 'trio_never_substituted' : 'fallback_not_allowed';
  }
  return plan;
}

// All-to-all reachability matrix from the registry alone (no probing):
// who can be addressed directly vs only via intermediaries. Honest:
// registry reachability is not live proof of delivery.
export function meshReachability(registry) {
  const agents = Array.isArray(registry?.agents) ? registry.agents : [];
  const rows = agents.map(a => {
    const channels = a.channels ?? [];
    const bestTier = channels.length ? Math.min(...channels.map(channelTier)) : 3;
    return { name: a.name, plane: a.plane, channels: [...channels], best_tier: bestTier, direct: bestTier === 0 };
  });
  return {
    total: rows.length,
    direct: rows.filter(r => r.direct).length,
    intermediary_only: rows.filter(r => !r.direct).length,
    agents: rows,
  };
}

// ------------------------------------------------------ signed envelope
const enc = new TextEncoder();
export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(String(text)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

let envelopeCounter = 0;
export async function createEnvelope({
  from, to, kind, payload, correlationId = null, hlc, ttlHops = MESH_MAX_TTL_HOPS,
  nowMs = Date.now(), lifetimeMs = 600_000, secret, secretForAgent = null,
  allowSharedSecret = false, id = null,
} = {}) {
  if (!from || !to || !kind) throw new TypeError('envelope requires from, to, kind');
  // Require secretForAgent(from): the sender's OWN secret. Legacy shared
  // `secret` is only accepted when the caller explicitly sets allowSharedSecret: true.
  const signingSecret = typeof secretForAgent === 'function'
    ? secretForAgent(from)
    : (allowSharedSecret === true ? secret : null);
  if (!signingSecret) throw new TypeError('envelope requires the sender per-agent signing secret at runtime (name: MESH_SECRET_<AGENT>)');
  const payloadJson = canonicalJcs(payload ?? null);
  if (enc.encode(payloadJson).length > MESH_MAX_PAYLOAD_BYTES) throw new TypeError('payload_too_large');
  envelopeCounter += 1;
  const envelope = {
    v: MESH_ENVELOPE_VERSION,
    id: id ?? `${from}-${nowMs.toString(36)}-${envelopeCounter.toString(36)}`,
    from, to, kind,
    correlation_id: correlationId,
    hlc: hlc ?? { ms: nowMs, counter: 0, node: from },
    ttl_hops: Math.min(Math.max(0, ttlHops), MESH_MAX_TTL_HOPS),
    issued_at_ms: nowMs,
    expires_at_ms: nowMs + lifetimeMs,
    payload: payload ?? null,
    payload_hash: await sha256Hex(payloadJson),
  };
  envelope.signature = await hmacSha256Hex(signingSecret, canonicalJcs(envelope));
  return envelope;
}

// Verify signature, shape, expiry and clock skew. Fail-closed: any
// doubt returns {ok:false, reason}; a relay may decrement ttl_hops only
// by re-signing as itself (see relayEnvelope), never by editing in place.
export async function verifyEnvelope(envelope, {
  secret, secretForAgent = null, allowSharedSecret = false,
  nowMs = Date.now(), skewMs = MESH_DEFAULT_SKEW_MS, knownAgents = null,
} = {}) {
  if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'not_an_object' };
  const signingSecret = typeof secretForAgent === 'function'
    ? secretForAgent(envelope.from)
    : (allowSharedSecret === true ? secret : null);
  if (!signingSecret) return { ok: false, reason: 'no_secret_configured' };
  const { signature, ...unsigned } = envelope;
  if (typeof signature !== 'string' || !signature) return { ok: false, reason: 'missing_signature' };
  if (envelope.v !== MESH_ENVELOPE_VERSION) return { ok: false, reason: 'bad_version' };
  if (!envelope.id || !envelope.from || !envelope.to || !envelope.kind) return { ok: false, reason: 'missing_fields' };
  if (knownAgents && (!knownAgents.has(envelope.from) || !knownAgents.has(envelope.to))) {
    return { ok: false, reason: 'unknown_agent' };
  }
  if (!Number.isFinite(envelope.expires_at_ms) || envelope.expires_at_ms < nowMs - skewMs) {
    return { ok: false, reason: 'expired' };
  }
  if (!Number.isFinite(envelope.issued_at_ms) || envelope.issued_at_ms > nowMs + skewMs) {
    return { ok: false, reason: 'issued_in_future' };
  }
  if (envelope.expires_at_ms <= envelope.issued_at_ms) {
    return { ok: false, reason: 'bad_expiry' };
  }
  if (!Number.isInteger(envelope.ttl_hops) || envelope.ttl_hops < 0 || envelope.ttl_hops > MESH_MAX_TTL_HOPS) {
    return { ok: false, reason: 'bad_ttl' };
  }
  let payloadJson;
  try {
    payloadJson = canonicalJcs(envelope.payload ?? null);
  } catch {
    return { ok: false, reason: 'invalid_payload' };
  }
  if (enc.encode(payloadJson).length > MESH_MAX_PAYLOAD_BYTES) {
    return { ok: false, reason: 'payload_too_large' };
  }
  const payloadHash = await sha256Hex(payloadJson);
  if (!timingSafeEqual(payloadHash, String(envelope.payload_hash ?? ''))) return { ok: false, reason: 'payload_hash_mismatch' };
  const expected = await hmacSha256Hex(signingSecret, canonicalJcs(unsigned));
  if (!timingSafeEqual(expected, signature)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

// Intermediary relay: wraps the original envelope untouched inside a new
// signed envelope from the relay, with ttl-1. The original author stays
// attributable; the relay can never impersonate the sender. ttl 0 = drop.
export async function relayEnvelope(envelope, {
  relay, secret, secretForAgent = null, allowSharedSecret = false,
  nowMs = Date.now(), skewMs = MESH_DEFAULT_SKEW_MS, knownAgents = null,
} = {}) {
  if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'not_an_object' };
  if (!Number.isInteger(envelope.ttl_hops) || envelope.ttl_hops <= 0) {
    return { ok: false, reason: Number.isInteger(envelope.ttl_hops) ? 'ttl_exhausted' : 'bad_ttl' };
  }
  if (relay === envelope.from) return { ok: false, reason: 'origin_cannot_relay_own' };
  if (!Number.isFinite(envelope.expires_at_ms) || envelope.expires_at_ms <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  const verified = await verifyEnvelope(envelope, { secret, secretForAgent, allowSharedSecret, nowMs, skewMs, knownAgents });
  if (!verified.ok) return verified;
  const lifetimeMs = Math.max(1_000, Math.min(86_400_000, envelope.expires_at_ms - nowMs));
  const wrapped = await createEnvelope({
    from: relay, to: envelope.to, kind: 'mesh.relay',
    payload: { original: envelope, relayed_by: relay },
    correlationId: envelope.correlation_id ?? envelope.id,
    ttlHops: envelope.ttl_hops - 1, nowMs, secret, secretForAgent, allowSharedSecret,
    lifetimeMs,
  });
  return { ok: true, envelope: wrapped };
}

// ---------------------------------------------------------------- dedup
// Bounded TTL dedup: same (from,id) delivered twice (direct + gossip
// copy, retries, intermediary echo) is processed exactly once.
export class DedupStore {
  constructor({ maxEntries = 4096, ttlMs = 3_600_000 } = {}) {
    this.maxEntries = maxEntries; this.ttlMs = ttlMs; this.seen = new Map();
  }
  checkAndMark(envelope, nowMs = Date.now()) {
    const key = JSON.stringify([String(envelope?.from ?? ''), String(envelope?.id ?? '')]);
    this.prune(nowMs);
    if (this.seen.has(key)) return { duplicate: true, key };
    this.seen.set(key, nowMs);
    while (this.seen.size > this.maxEntries) this.seen.delete(this.seen.keys().next().value);
    return { duplicate: false, key };
  }
  prune(nowMs = Date.now()) {
    for (const [key, at] of this.seen) if (nowMs - at > this.ttlMs) this.seen.delete(key);
  }
  get size() { return this.seen.size; }
}

// ---------------------------------------------------------------- claim
// First-wins leased claim so exactly one agent works a task even when
// the request gossips to everyone. Lease expiry frees a crashed holder;
// simultaneous claims merged from peers resolve deterministically by
// (hlc, agent) so every node picks the same winner without a leader.
export class ClaimTable {
  constructor() { this.claims = new Map(); }
  claim(taskId, agent, { nowMs = Date.now(), leaseMs = 120_000, hlc = null } = {}) {
    if (!Number.isFinite(nowMs) || !Number.isFinite(leaseMs) || leaseMs < 1 || leaseMs > 300_000) {
      return { ok: false, reason: 'invalid_lease' };
    }
    const current = this.claims.get(taskId);
    if (current && current.expires_at_ms > nowMs && current.agent !== agent) {
      return { ok: false, reason: 'already_claimed', holder: current.agent, expires_at_ms: current.expires_at_ms };
    }
    const entry = { task_id: taskId, agent, claimed_at_ms: nowMs, expires_at_ms: nowMs + leaseMs, hlc: hlc ?? { ms: nowMs, counter: 0, node: agent } };
    this.claims.set(taskId, entry);
    return { ok: true, claim: entry, renewed: Boolean(current && current.agent === agent) };
  }
  release(taskId, agent) {
    const current = this.claims.get(taskId);
    if (!current || current.agent !== agent) return { ok: false, reason: 'not_holder' };
    this.claims.delete(taskId);
    return { ok: true };
  }
  holder(taskId, nowMs = Date.now()) {
    const current = this.claims.get(taskId);
    return current && current.expires_at_ms > nowMs ? current.agent : null;
  }
  // Merge a peer's claim view; deterministic winner, loser is told.
  merge(remoteClaims, nowMs = Date.now()) {
    const MAX_LEASE_MS = 300_000;
    const maxExpiry = nowMs + MAX_LEASE_MS;
    const conflicts = [];
    for (const remote of remoteClaims ?? []) {
      if (!remote?.task_id || !remote?.agent || !Number.isFinite(remote.expires_at_ms) || remote.expires_at_ms <= nowMs) continue;
      const clampedRemote = remote.expires_at_ms > maxExpiry
        ? { ...remote, expires_at_ms: maxExpiry }
        : remote;
      const local = this.claims.get(clampedRemote.task_id);
      if (!local || local.expires_at_ms <= nowMs) { this.claims.set(clampedRemote.task_id, clampedRemote); continue; }
      if (local.agent === clampedRemote.agent) {
        if (clampedRemote.expires_at_ms > local.expires_at_ms) this.claims.set(clampedRemote.task_id, clampedRemote);
        continue;
      }
      const cmp = hlcCompare(local.hlc, clampedRemote.hlc) || String(local.agent).localeCompare(String(clampedRemote.agent));
      const winner = cmp <= 0 ? local : clampedRemote;
      conflicts.push({ task_id: clampedRemote.task_id, winner: winner.agent, loser: winner === local ? clampedRemote.agent : local.agent });
      this.claims.set(clampedRemote.task_id, winner);
    }
    return { conflicts };
  }
  snapshot(nowMs = Date.now()) {
    return [...this.claims.values()].filter(c => c.expires_at_ms > nowMs);
  }
}

// ---------------------------------------------- gossip + anti-entropy
// Version vector: per-origin highest contiguous seq seen. Digest adds a
// root hash over known envelope ids so peers detect divergence cheaply
// before exchanging bodies (anti-entropy), and gossip fanout spreads
// new envelopes to a deterministic subset each round (no broadcast storm,
// no leader). TTL + dedup bound every flood.
// Highest CONTIGUOUS seq per origin (seqs are 1-based): {1,3} -> 1,
// not 3. The old max-only vector declared peers in_sync while seq 2
// was missing (external review). Gaps are reported separately.
export function versionVector(envelopes) {
  const seen = new Map();
  for (const e of envelopes ?? []) {
    if (e?.from && Number.isInteger(e.seq) && e.seq >= 1) {
      if (!seen.has(e.from)) seen.set(e.from, new Set());
      seen.get(e.from).add(e.seq);
    }
  }
  const vector = {};
  for (const [origin, seqs] of seen) {
    let contiguous = 0;
    while (seqs.has(contiguous + 1)) contiguous++;
    vector[origin] = contiguous;
  }
  return vector;
}
export function sequenceGaps(envelopes, { maxGapsPerOrigin = 1000 } = {}) {
  const cap = Math.max(0, Math.trunc(Number(maxGapsPerOrigin) || 0));
  const seen = new Map();
  for (const e of envelopes ?? []) {
    if (e?.from && Number.isInteger(e.seq) && e.seq >= 1) {
      if (!seen.has(e.from)) seen.set(e.from, new Set());
      seen.get(e.from).add(e.seq);
    }
  }
  const gaps = {};
  for (const [origin, seqs] of seen) {
    let max = 0;
    for (const s of seqs) if (s > max) max = s;
    const missing = [];
    for (let s = 1; s <= max && missing.length < cap; s++) if (!seqs.has(s)) missing.push(s);
    if (missing.length) gaps[origin] = missing;
  }
  return gaps;
}
export async function meshDigest(envelopes) {
  // Root commits to id AND content (canonical envelope), so same-id
  // different-payload peers cannot look converged.
  const entries = [...new Map((envelopes ?? []).filter(e => e?.from && e?.id)
    .map(e => [`${e.from}:${e.id}`, e])).entries()]
    .map(([key, e]) => ({ key, hash: null, envelope: e })).sort((a, b) => a.key.localeCompare(b.key));
  for (const entry of entries) entry.hash = (await sha256Hex(canonicalJcs(entry.envelope))).slice(0, 32);
  const ids = entries.map(e => e.key);
  return {
    count: ids.length, ids, entries: entries.map(({ key, hash }) => ({ key, hash })),
    vector: versionVector(envelopes), gaps: sequenceGaps(envelopes),
    root: await sha256Hex(entries.map(e => `${e.key}:${e.hash}`).join('\n')),
  };
}
// What to request from / offer to a peer. Accepts bare vectors or
// digests {vector, root, gaps}: equal vectors with different roots or
// known gaps are NOT in_sync — an audit exchange is required.
export function planAntiEntropy(localInput, remoteInput) {
  const localVector = localInput?.vector ?? localInput ?? {};
  const remoteVector = remoteInput?.vector ?? remoteInput ?? {};
  const want = []; const offer = [];
  const origins = new Set([...Object.keys(localVector), ...Object.keys(remoteVector)]);
  for (const origin of [...origins].sort()) {
    const local = localVector[origin] ?? 0;
    const remote = remoteVector[origin] ?? 0;
    if (remote > local) want.push({ origin, after_seq: local, up_to_seq: remote });
    if (local > remote) offer.push({ origin, after_seq: remote, up_to_seq: local });
  }
  const rootMismatch = Boolean(localInput?.root && remoteInput?.root && localInput.root !== remoteInput.root);
  const hasGaps = [localInput?.gaps, remoteInput?.gaps]
    .some(g => g && Object.values(g).some(list => list?.length));
  const auditRequired = rootMismatch || hasGaps;
  return {
    want, offer, audit_required: auditRequired,
    reason: rootMismatch ? 'digest_root_mismatch' : hasGaps ? 'sequence_gaps' : null,
    in_sync: want.length === 0 && offer.length === 0 && !auditRequired,
  };
}
// Deterministic fanout: same (envelope, peer set, round) -> same subset
// on every node, so retries don't re-flood different peers each time.
export async function gossipPeers({ envelopeId, peers, fanout = 3, round = 0, exclude = [] } = {}) {
  const excluded = new Set(exclude);
  const candidates = [...new Set(peers ?? [])].filter(p => !excluded.has(p)).sort();
  const scored = [];
  for (const peer of candidates) scored.push({ peer, score: await sha256Hex(`${envelopeId}:${round}:${peer}`) });
  return scored.sort((a, b) => a.score.localeCompare(b.score)).slice(0, Math.max(0, fanout)).map(s => s.peer);
}
// Merge two envelope logs: union by (from,id), HLC order, tombstones
// (kind 'mesh.tombstone', payload.target_id) suppress their target.
function syncDigestHex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ ((c << 1) ^ i), 0x01000193);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}
export function mergeEnvelopeLogsWithConflicts(local, remote) {
  const byKey = new Map();
  const conflictMap = new Map();
  for (const e of [...(local ?? []), ...(remote ?? [])]) {
    if (!(e?.from && e?.id)) continue;
    const key = `${e.from}:${e.id}`;
    const existing = byKey.get(key);
    if (!existing) { byKey.set(key, e); continue; }
    const a = canonicalJcs(existing); const b = canonicalJcs(e);
    if (a === b) continue;
    // Same (from,id), different content: deterministic winner
    // (lexicographically smaller canonical form) regardless of merge
    // order, with commutative conflict digests — never last-writer-wins.
    const [keptCanon, droppedCanon] = a < b ? [a, b] : [b, a];
    if (b < a) byKey.set(key, e);
    const entry = conflictMap.get(key) ?? { key, keptCanon, droppedCanons: new Set() };
    if (keptCanon < entry.keptCanon) {
      entry.droppedCanons.add(entry.keptCanon);
      entry.keptCanon = keptCanon;
    } else if (keptCanon !== entry.keptCanon) {
      entry.droppedCanons.add(keptCanon);
    }
    entry.droppedCanons.add(droppedCanon);
    conflictMap.set(key, entry);
  }
  const conflicts = [...conflictMap.values()]
    .map(({ key, keptCanon, droppedCanons }) => {
      const droppedDigests = [...droppedCanons].map(syncDigestHex).sort();
      return {
        key,
        kept_digest: syncDigestHex(keptCanon),
        dropped_digest: droppedDigests[0] ?? null,
        ...(droppedDigests.length > 1 ? { dropped_digests: droppedDigests } : {}),
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));
  const tombstoned = new Set([...byKey.values()]
    .filter(e => e.kind === 'mesh.tombstone' && e.payload?.target_id
      && (!e.payload.target_from || e.payload.target_from === e.from))
    .map(e => `${e.payload.target_from ?? e.from}:${e.payload.target_id}`));
  const merged = [...byKey.values()]
    .filter(e => e.kind === 'mesh.tombstone' || !tombstoned.has(`${e.from}:${e.id}`))
    .sort((a, b) => hlcCompare(a.hlc, b.hlc) || `${a.from}:${a.id}`.localeCompare(`${b.from}:${b.id}`));
  return { merged, conflicts };
}
export function mergeEnvelopeLogs(local, remote) {
  return mergeEnvelopeLogsWithConflicts(local, remote).merged;
}

// ------------------------------------------------------------ consensus
// Majority tally over structured votes. >half of PARTICIPANTS (not just
// respondents) must agree; dissent is preserved verbatim; a lone voter
// is labeled single-agent, never "consensus". Mirrors dual-consensus
// honesty rules for the mesh-wide case.
export function tallyMeshVotes({ participants, votes } = {}) {
  const roster = [...new Set(participants ?? [])];
  const allCast = (votes ?? [])
    .filter(v => roster.includes(v?.agent))
    .map(v => ({ agent: v.agent, choice: String(v?.choice ?? '').trim() }))
    .filter(v => v.choice.length > 0);
  // One voter, one choice: a voter casting conflicting choices is
  // excluded entirely and reported (old code counted them in both
  // camps and could manufacture a majority).
  const choicesByAgent = new Map();
  for (const vote of allCast) {
    if (!choicesByAgent.has(vote.agent)) choicesByAgent.set(vote.agent, new Set());
    choicesByAgent.get(vote.agent).add(vote.choice);
  }
  const conflictingVoters = [...choicesByAgent.entries()]
    .filter(([, choices]) => choices.size > 1).map(([agent]) => agent).sort();
  const conflictingSet = new Set(conflictingVoters);
  const cast = allCast.filter(v => !conflictingSet.has(v.agent));
  const byChoice = new Map();
  for (const vote of cast) {
    if (!byChoice.has(vote.choice)) byChoice.set(vote.choice, []);
    byChoice.get(vote.choice).push(vote.agent);
  }
  const ranked = [...byChoice.entries()]
    .map(([choice, agents]) => ({ choice, agents: [...new Set(agents)].sort() }))
    .sort((a, b) => b.agents.length - a.agents.length || a.choice.localeCompare(b.choice));
  const top = ranked[0] ?? null;
  const majority = roster.length >= 2 && Boolean(top) && top.agents.length * 2 > roster.length;
  const responded = [...new Set(cast.map(v => v.agent))].sort();
  const respondedSet = new Set(responded);
  return {
    participants: roster,
    responded,
    missing: roster.filter(a => !respondedSet.has(a) && !conflictingSet.has(a)),
    decision: majority ? top.choice : null,
    majority,
    label: roster.length <= 1 ? 'single-agent' : (majority ? 'majority' : 'no-majority'),
    dissent: majority ? ranked.slice(1) : ranked,
    conflicting_voters: conflictingVoters,
  };
}

// ---------------------------------------------------------------- audit
// Append-only hash-chained audit: each entry commits to its predecessor,
// so a dropped or edited mesh event is detectable by any peer replaying
// the chain. Entries carry ids/hashes only — never payloads or secrets.
export async function appendMeshAuditEntry(chain, { event, agent, envelopeId = null, detail = null, nowMs = Date.now() } = {}) {
  const prev = chain?.[chain.length - 1] ?? null;
  const entry = {
    seq: (prev?.seq ?? 0) + 1,
    at_ms: nowMs, event, agent, envelope_id: envelopeId, detail,
    prev_hash: prev?.hash ?? 'genesis',
  };
  entry.hash = await sha256Hex(canonicalJcs(entry));
  return [...(chain ?? []), entry];
}
export async function verifyMeshAuditChain(chain) {
  let prev = null;
  for (const entry of chain ?? []) {
    const { hash, ...unsigned } = entry;
    if (entry.prev_hash !== (prev?.hash ?? 'genesis')) return { ok: false, reason: `prev_hash_mismatch:${entry.seq}` };
    if (entry.seq !== (prev?.seq ?? 0) + 1) return { ok: false, reason: `seq_gap:${entry.seq}` };
    if (!timingSafeEqual(await sha256Hex(canonicalJcs(unsigned)), String(hash ?? ''))) {
      return { ok: false, reason: `hash_mismatch:${entry.seq}` };
    }
    prev = entry;
  }
  return { ok: true, entries: chain?.length ?? 0 };
}
