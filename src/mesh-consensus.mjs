// Decentralized mesh consensus: no central bottleneck, no master node.
//
// Every participant (muse/instinct/dot/chatgpt) is a peer. A question,
// claim, vote, dissent or digest travels as a signed immutable envelope
// that any peer may relay; correctness never depends on one relayer:
//
//  - Direct routing first: an envelope addressed to a peer goes over
//    that peer's own direct channels (registry channels, e.g.
//    muse: telegram/slack/whatsapp). Broadcast goes direct to every
//    enabled peer. Only peers unreachable directly are reached by
//    gossip relay through another peer (max 3 hops).
//  - Gossip / anti-entropy: peers exchange digests (sorted envelope
//    ids + SHA-256). diffDigests says exactly what to offer/want, so a
//    partitioned peer converges after heal without a coordinator.
//    Same id + different content hash = conflict, quarantined, never
//    silently merged.
//  - Claim / dedup: relay duty and answering duty are claimed per
//    correlation_id with a TTL; first live claim wins, an expired
//    claim may be taken over, and a duplicate (same dedup key) is
//    dropped. One signed vote per agent per correlation+round: the
//    first valid vote wins, later ones are duplicates, not edits.
//  - Signed attribution: each envelope is HMAC-SHA256 signed with the
//    ORIGIN agent's own secret (env names only below; values never
//    logged/returned). Verification is fail-closed: unknown agent,
//    missing secret, bad signature, tampered payload, expired or
//    over-hop envelope all reject. The human label is derived from
//    the verified `from`, never from payload text, so a body claiming
//    another author cannot impersonate it.
//  - Consensus: signed votes feed the existing deterministic
//    evaluateMultiConsensus (majority > half, dissent shown, numeric
//    conflict blocks agreement). No majority = no fabricated answer.
//  - Ordering: Lamport clock + (lamport, from, id) total order;
//    `supersedes` links a revision to the envelope it replaces and
//    kind='dissent' is preserved, never overwritten.
//
// Fail-closed gates, exact '1' only, all default-off:
// MESH_CONSENSUS_ENABLED AND each participant's existing consensus
// gates (see dual-consensus.mjs). Nothing here deploys, enables, or
// spends: relay plans are data for the caller, $0 channels only.

import { canonicalJsonStringify, hmacSha256Hex, timingSafeEqual } from './security.mjs';
import {
  CONSENSUS_AGENTS, consensusDisplayName, consensusParticipants,
  evaluateMultiConsensus, parseConsensusVote,
} from './dual-consensus.mjs';

export const MESH_CONSENSUS_GATE_ENV = 'MESH_CONSENSUS_ENABLED';
export const MESH_ENVELOPE_VERSION = 1;
export const MESH_MAX_HOPS = 3;
export const MESH_CLAIM_TTL_MS = 120_000;
export const MESH_ENVELOPE_TTL_MS = 15 * 60_000;
export const MESH_KINDS = Object.freeze(['question', 'claim', 'vote', 'dissent', 'digest', 'relay']);

// Direct channels mirror registry/agents.json trio entries. A peer is
// reachable "directly" on any of these; gossip relay is the fallback
// path, never the default, so no single intermediary is load-bearing.
export const MESH_PEERS = Object.freeze({
  muse: Object.freeze({ agent: 'muse', directChannels: Object.freeze(['telegram', 'slack', 'whatsapp']), signingSecretEnv: 'MESH_MUSE_SIGNING_SECRET' }),
  instinct: Object.freeze({ agent: 'instinct', directChannels: Object.freeze(['telegram', 'slack']), signingSecretEnv: 'MESH_INSTINCT_SIGNING_SECRET' }),
  dot: Object.freeze({ agent: 'dot', directChannels: Object.freeze(['telegram', 'notion']), signingSecretEnv: 'MESH_DOT_SIGNING_SECRET' }),
  chatgpt: Object.freeze({ agent: 'chatgpt', directChannels: Object.freeze(['notion']), signingSecretEnv: 'MESH_CHATGPT_SIGNING_SECRET' }),
});

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;

export function isMeshConsensusEnabled(env) {
  if (!env || typeof env !== 'object') return false;
  return env[MESH_CONSENSUS_GATE_ENV] === '1' && consensusParticipants(env).length >= 2;
}

// Participants for mesh consensus under current gates ([] when off).
export function meshParticipants(env) {
  return isMeshConsensusEnabled(env) ? consensusParticipants(env) : [];
}

// Names/booleans only — never secret values.
export function meshConsensusStatus(env) {
  const participants = meshParticipants(env);
  return {
    enabled: participants.length >= 2,
    gate_env: MESH_CONSENSUS_GATE_ENV,
    participants,
    peers: CONSENSUS_AGENTS.map(agent => ({
      agent,
      direct_channels: [...MESH_PEERS[agent].directChannels],
      signing_secret_env: MESH_PEERS[agent].signingSecretEnv,
      signing_configured: typeof env?.[MESH_PEERS[agent].signingSecretEnv] === 'string'
        && env[MESH_PEERS[agent].signingSecretEnv].trim().length > 0,
    })),
    max_hops: MESH_MAX_HOPS,
  };
}

// ---- Lamport clock -------------------------------------------------
export function lamportTick(local, observed = null) {
  const base = Math.max(0, Math.trunc(Number(local) || 0));
  const seen = observed == null ? 0 : Math.max(0, Math.trunc(Number(observed) || 0));
  return Math.max(base, seen) + 1;
}

export function compareEnvelopes(a, b) {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.from !== b.from) return a.from < b.from ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---- Envelope construction / signing -------------------------------
// The signed body excludes `signature` and `hop`/`relayed_by`/
// `relay_attestations`: relays increment hop only with an attestation
// signed by their own secret (attestMeshRelay), verified below — an
// unsigned hop reset/inflation is rejected, attribution stays origin.
export function meshSigningPayload(envelope) {
  const { signature, hop, relayed_by, relay_attestations, ...body } = envelope ?? {};
  return `mesh-v${MESH_ENVELOPE_VERSION}.${canonicalJsonStringify(body)}`;
}

export async function meshContentHash(envelope) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(meshSigningPayload(envelope)));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function signingSecretFor(agent, env) {
  const name = MESH_PEERS[agent]?.signingSecretEnv;
  const value = name && typeof env?.[name] === 'string' ? env[name].trim() : '';
  if (!value) return null;
  // Shared-secret impersonation: if any other peer is configured with
  // the SAME value, this secret proves membership only, not authorship
  // — fail closed for signing and verification alike.
  for (const peer of Object.keys(MESH_PEERS)) {
    if (peer === agent) continue;
    const otherName = MESH_PEERS[peer].signingSecretEnv;
    const other = typeof env?.[otherName] === 'string' ? env[otherName].trim() : '';
    if (other && timingSafeEqual(other, value)) return null;
  }
  return value;
}

export async function buildMeshEnvelope({
  id, correlationId, kind, from, to = null, payload = {}, lamport = 1,
  supersedes = null, round = null, nowMs = Date.now(), env = {},
} = {}) {
  if (!MESH_PEERS[from]) throw new Error(`unknown mesh peer: ${from}`);
  if (!MESH_KINDS.includes(kind)) throw new Error(`unknown mesh kind: ${kind}`);
  if (to != null && !MESH_PEERS[to]) throw new Error(`unknown mesh recipient: ${to}`);
  if (to === from) throw new Error('mesh envelope cannot be addressed to its origin');
  const corr = String(correlationId ?? '');
  if (!SAFE_ID.test(corr)) throw new Error('invalid correlation_id');
  const envelopeId = id ?? `mesh:${corr}:${from}:${kind}:${lamport}`;
  if (!SAFE_ID.test(String(envelopeId))) throw new Error('invalid envelope id');
  if (supersedes != null && !SAFE_ID.test(String(supersedes))) throw new Error('invalid supersedes');
  const secret = signingSecretFor(from, env);
  if (!secret) throw new Error(`${MESH_PEERS[from].signingSecretEnv} is not configured`);
  const envelope = {
    v: MESH_ENVELOPE_VERSION,
    id: String(envelopeId),
    correlation_id: corr,
    kind,
    from,
    to: to ?? null,
    lamport: Math.max(1, Math.trunc(Number(lamport) || 1)),
    hop: 0,
    max_hops: MESH_MAX_HOPS,
    relayed_by: [],
    relay_attestations: [],
    supersedes: supersedes ?? null,
    round: round == null ? null : Math.trunc(Number(round)),
    payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {},
    created_at: Math.trunc(nowMs),
    expires_at: Math.trunc(nowMs) + MESH_ENVELOPE_TTL_MS,
  };
  envelope.signature = `sha256=${await hmacSha256Hex(secret, meshSigningPayload(envelope))}`;
  return envelope;
}

// Relay copy: hop+1, relayer appended, origin signature untouched.
// Returns null when the hop budget is exhausted (flood stop). NOTE:
// this sync copy carries an UNSIGNED hop and will fail verification;
// use attestMeshRelay (relayer's own secret) for a forwardable copy.
export function relayMeshEnvelope(envelope, relayer) {
  if (!envelope || !MESH_PEERS[relayer]) return null;
  if (relayer === envelope.from || (envelope.relayed_by ?? []).includes(relayer)) return null;
  if (!Number.isInteger(envelope.hop) || envelope.hop < 0) return null;
  const maxHopsRaw = envelope.max_hops === undefined ? MESH_MAX_HOPS : envelope.max_hops;
  if (!Number.isInteger(maxHopsRaw) || maxHopsRaw < 1) return null;
  const hop = envelope.hop + 1;
  if (hop > Math.min(MESH_MAX_HOPS, maxHopsRaw)) return null;
  return { ...envelope, hop, relayed_by: [...(envelope.relayed_by ?? []), relayer] };
}

function relayAttestationPayload(envelope, relayer, hop) {
  return `mesh-relay-attestation-v1.${canonicalJsonStringify({
    id: envelope.id, correlation_id: envelope.correlation_id,
    from: envelope.from, origin_signature: envelope.signature, relayer, hop,
  })}`;
}

// Forwardable relay copy: hop attested with the RELAYER's own secret.
export async function attestMeshRelay(envelope, relayer, env = {}) {
  const relayed = relayMeshEnvelope(envelope, relayer);
  if (!relayed) return null;
  const secret = signingSecretFor(relayer, env);
  if (!secret) return null;
  const signature = `sha256=${await hmacSha256Hex(secret, relayAttestationPayload(envelope, relayer, relayed.hop))}`;
  return {
    ...relayed,
    relay_attestations: [...(envelope.relay_attestations ?? []),
      { relayer, hop: relayed.hop, signature }],
  };
}

// Fail-closed verification. Returns { ok, reason } — reason is a code,
// never secret material.
export async function verifyMeshEnvelope(envelope, env = {}, { nowMs = Date.now() } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return { ok: false, reason: 'not_an_envelope' };
  if (envelope.v !== MESH_ENVELOPE_VERSION) return { ok: false, reason: 'bad_version' };
  if (!MESH_PEERS[envelope.from]) return { ok: false, reason: 'unknown_origin' };
  if (envelope.to != null && !MESH_PEERS[envelope.to]) return { ok: false, reason: 'unknown_recipient' };
  if (envelope.to != null && envelope.to === envelope.from) return { ok: false, reason: 'self_addressed' };
  if (!MESH_KINDS.includes(envelope.kind)) return { ok: false, reason: 'unknown_kind' };
  if (!SAFE_ID.test(String(envelope.id ?? '')) || !SAFE_ID.test(String(envelope.correlation_id ?? ''))) {
    return { ok: false, reason: 'bad_id' };
  }
  if (!Number.isInteger(envelope.hop) || !Number.isInteger(envelope.max_hops)) {
    return { ok: false, reason: 'invalid_hop_type' };
  }
  const hop = envelope.hop;
  const maxHops = envelope.max_hops;
  if (hop < 0 || maxHops < 1 || maxHops > MESH_MAX_HOPS || hop > maxHops) return { ok: false, reason: 'hop_budget' };
  const expiresAt = Number(envelope.expires_at);
  const createdAt = Number(envelope.created_at);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs) {
    return { ok: false, reason: 'expired' };
  }
  if (!Number.isFinite(createdAt) || createdAt > nowMs + 300_000) {
    return { ok: false, reason: 'future_dated' };
  }
  if (expiresAt <= createdAt || expiresAt - createdAt > MESH_ENVELOPE_TTL_MS) {
    return { ok: false, reason: 'invalid_ttl' };
  }
  const secret = signingSecretFor(envelope.from, env);
  if (!secret) return { ok: false, reason: 'signing_secret_not_configured' };
  const expected = `sha256=${await hmacSha256Hex(secret, meshSigningPayload(envelope))}`;
  if (!timingSafeEqual(expected, String(envelope.signature ?? ''))) return { ok: false, reason: 'bad_signature' };
  // Unsigned hops: hop must be exactly the attested chain length,
  // relayed_by must match it in order, each attestation signed by
  // that relayer's own distinct secret.
  const atts = envelope.relay_attestations ?? [];
  const relayedBy = envelope.relayed_by ?? [];
  if (!Array.isArray(atts) || !Array.isArray(relayedBy)
    || atts.length !== hop || relayedBy.length !== hop) {
    return { ok: false, reason: 'unsigned_hops' };
  }
  const seenRelayers = new Set();
  for (let i = 0; i < atts.length; i += 1) {
    const att = atts[i];
    if (!att || att.hop !== i + 1 || att.relayer !== relayedBy[i]
      || !MESH_PEERS[att.relayer] || att.relayer === envelope.from
      || seenRelayers.has(att.relayer)) return { ok: false, reason: 'unsigned_hops' };
    seenRelayers.add(att.relayer);
    const relayerSecret = signingSecretFor(att.relayer, env);
    if (!relayerSecret) return { ok: false, reason: 'relayer_secret_not_configured' };
    const attExpected = `sha256=${await hmacSha256Hex(relayerSecret, relayAttestationPayload(envelope, att.relayer, att.hop))}`;
    if (!timingSafeEqual(attExpected, String(att.signature ?? ''))) {
      return { ok: false, reason: 'relay_attestation_mismatch' };
    }
  }
  return { ok: true, reason: 'verified' };
}

// Human attribution from the VERIFIED origin only. The fingerprint is
// the first 8 hex of the signature — enough to correlate, useless as
// a credential.
export function meshAttributionLabel(envelope) {
  const from = consensusDisplayName(envelope?.from);
  const to = envelope?.to ? consensusDisplayName(envelope.to) : 'all peers';
  const fp = String(envelope?.signature ?? '').replace(/^sha256=/, '').slice(0, 8);
  return `[${from} → ${to}] mesh:${envelope?.kind ?? '?'} ${envelope?.correlation_id ?? '?'} sig=${fp}`;
}

// ---- Direct routing + gossip planning ------------------------------
// availability: { agent: { direct: bool, seen: [envelopeIds] } }.
// Direct first; a peer that is not directly reachable gets a gossip
// relay via the first reachable peer that has not seen the envelope;
// peers that already saw it, the origin, and non-recipients of a
// directed envelope are skipped with an explicit reason.
export function planMeshRouting(envelope, { participants = [], availability = {} } = {}) {
  const targets = envelope.to ? [envelope.to] : participants.filter(a => a !== envelope.from);
  const plan = [];
  for (const agent of targets) {
    const peer = availability[agent] ?? {};
    const seen = new Set(peer.seen ?? []);
    if (agent === envelope.from) { plan.push({ agent, action: 'skip', reason: 'origin' }); continue; }
    if (seen.has(envelope.id)) { plan.push({ agent, action: 'skip', reason: 'already_seen' }); continue; }
    if (!MESH_PEERS[agent]) { plan.push({ agent, action: 'skip', reason: 'unknown_agent_unreachable' }); continue; }
    // Unknown availability is NOT direct: only an explicit direct:true
    // may plan a direct leg (planners must not ok unreachable targets).
    if (peer.direct === true) {
      plan.push({ agent, action: 'direct', channels: [...MESH_PEERS[agent].directChannels] });
      continue;
    }
    const via = participants.find(a => a !== agent && a !== envelope.from
      && MESH_PEERS[a] && availability[a]?.direct === true
      && !(availability[a]?.seen ?? []).includes(envelope.id));
    const relay = via ? relayMeshEnvelope(envelope, via) : null;
    if (relay) plan.push({ agent, action: 'gossip', via: relay.relayed_by[relay.relayed_by.length - 1], hop: relay.hop });
    else plan.push({ agent, action: 'skip', reason: via ? 'hop_budget_exhausted' : 'unreachable_no_direct_or_relay' });
  }
  return plan;
}

// ---- Claim / dedup ---------------------------------------------------
// Pure decision over existing claims for one correlation_id.
// claims: [{ agent, duty, claimed_at, expires_at }] in arrival order.
export const MESH_CLAIM_DUTIES = Object.freeze(['relay', 'answer']);

export function decideMeshClaim({ correlationId, agent, duty = 'relay', claims = [], nowMs = Date.now(), ttlMs = MESH_CLAIM_TTL_MS } = {}) {
  if (!MESH_PEERS[agent] || !SAFE_ID.test(String(correlationId ?? ''))
    || !MESH_CLAIM_DUTIES.includes(duty)
    || !Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs < 1 || ttlMs > MESH_CLAIM_TTL_MS) {
    return { action: 'reject', reason: 'unknown_agent_or_correlation' };
  }
  // First claim wins by claimed_at, never by caller array order; a
  // claim with an unbounded/far-future expiry is not a live claim.
  const live = claims
    .filter(c => c && c.duty === duty && MESH_PEERS[c.agent]
      && Number.isFinite(Number(c.expires_at)) && Number(c.expires_at) > nowMs
      && Number(c.expires_at) <= nowMs + MESH_CLAIM_TTL_MS)
    .sort((a, b) => (Number(a.claimed_at) || 0) - (Number(b.claimed_at) || 0)
      || String(a.agent).localeCompare(String(b.agent)));
  const own = live.find(c => c.agent === agent);
  if (own) return { action: 'duplicate', reason: 'own_live_claim', holder: agent, expires_at: own.expires_at };
  const holder = live[0];
  if (holder) return { action: 'stand_down', reason: 'peer_claimed_first', holder: holder.agent, expires_at: holder.expires_at };
  const expired = claims.some(c => c && c.duty === duty && Number(c.expires_at) <= nowMs);
  return {
    action: 'claim', reason: expired ? 'takeover_after_expiry' : 'first_claim',
    holder: agent, claimed_at: nowMs, expires_at: nowMs + ttlMs,
    dedup_key: `${correlationId}+${agent}+${duty}`,
  };
}

export function meshDedupKey(envelope) {
  return envelope?.kind === 'vote'
    ? `${envelope.correlation_id}+${envelope.from}+vote+r${envelope.round ?? 1}`
    : `${envelope?.correlation_id}+${envelope?.from}+${envelope?.kind}`;
}

// ---- Anti-entropy ----------------------------------------------------
// Digest = sorted ids + SHA-256 over them. Two peers with equal
// digest hashes hold the same set; otherwise diffDigests names the
// exact ids to offer (I have, you lack) and want (you have, I lack).
export async function meshDigest(envelopes = []) {
  // Digest commits to id AND content hash: same id with different
  // payload must not look converged (external review).
  const byId = new Map();
  for (const e of envelopes) {
    const id = String(e?.id ?? '');
    if (id && !byId.has(id)) byId.set(id, e);
  }
  const entries = [];
  for (const id of [...byId.keys()].sort()) {
    entries.push({ id, hash: (await meshContentHash(byId.get(id))).slice(0, 32) });
  }
  const ids = entries.map(e => e.id);
  const digest = await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(entries.map(e => `${e.id}:${e.hash}`).join('\n')));
  const hash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  return { count: ids.length, ids, entries, hash };
}

// Accepts bare id arrays (legacy) or {id,hash} entry arrays. With
// hashes present, same-id/different-hash is a conflict: reported and
// never in_sync.
export function diffDigests(localInput = [], remoteInput = []) {
  const norm = input => new Map((input ?? []).map(item => typeof item === 'string'
    ? [item, null] : [String(item?.id ?? ''), item?.hash ?? null]).filter(([id]) => id));
  const local = norm(localInput); const remote = norm(remoteInput);
  const conflicts = [...local.keys()]
    .filter(id => remote.has(id) && local.get(id) && remote.get(id) && local.get(id) !== remote.get(id))
    .sort();
  const offer = [...local.keys()].filter(id => !remote.has(id)).sort();
  const want = [...remote.keys()].filter(id => !local.has(id)).sort();
  return {
    offer, want, conflicts,
    in_sync: offer.length === 0 && want.length === 0 && conflicts.length === 0,
  };
}

// Merge two envelope sets (partition heal). Dedup by id; same id with
// different content hash is a conflict — kept out of `merged` and
// reported, never silently picked. Result is Lamport-ordered.
export async function mergeMeshEnvelopes(local = [], remote = [], { quarantine = [], env = null, verifySignatures = Boolean(env), nowMs = Date.now() } = {}) {
  const localItems = Array.isArray(local) ? local : (local?.merged ?? []);
  const remoteItems = Array.isArray(remote) ? remote : (remote?.merged ?? []);
  const quarantined = new Set([
    ...(quarantine ?? []),
    ...(Array.isArray(local) ? [] : (local?.quarantine ?? [])),
    ...(Array.isArray(remote) ? [] : (remote?.quarantine ?? [])),
  ]);
  const byId = new Map();
  const conflictsById = new Map();
  const rejected = [];
  for (const envelope of [...localItems, ...remoteItems]) {
    if (!envelope?.id) continue;
    if (verifySignatures) {
      const verdict = await verifyMeshEnvelope(envelope, env ?? {}, { nowMs });
      if (!verdict.ok) {
        rejected.push({ id: envelope.id, reason: verdict.reason });
        continue;
      }
    }
    const id = envelope.id;
    const hash = await meshContentHash(envelope);
    if (quarantined.has(id)) {
      const entry = conflictsById.get(id) ?? { id, hashes: new Set() };
      entry.hashes.add(hash.slice(0, 16));
      conflictsById.set(id, entry);
      continue;
    }
    const existing = byId.get(id);
    if (!existing) { byId.set(id, { envelope, hash }); continue; }
    if (existing.hash !== hash) {
      quarantined.add(id);
      byId.delete(id);
      const entry = conflictsById.get(id) ?? { id, hashes: new Set() };
      entry.hashes.add(existing.hash.slice(0, 16));
      entry.hashes.add(hash.slice(0, 16));
      conflictsById.set(id, entry);
    }
  }
  const conflicts = [...conflictsById.values()]
    .map(({ id, hashes }) => {
      const sorted = [...hashes].sort();
      return { id, hashes: sorted, local_hash: sorted[0] ?? null, remote_hash: sorted[1] ?? sorted[0] ?? null };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
  const merged = [...byId.values()].map(v => v.envelope)
    .filter(e => !quarantined.has(e.id))
    .sort(compareEnvelopes);
  return { merged, conflicts, quarantine: [...quarantined].sort(), ...(rejected.length ? { rejected } : {}) };
}

// ---- Consensus over signed mesh votes --------------------------------
// votes: verified vote envelopes for one correlation_id+round (caller
// verifies signatures first; unverified input must never reach here).
// First vote per agent wins; duplicates and non-participants are
// reported, not counted. Majority/dissent reuse dual-consensus rules.
export function evaluateMeshConsensus({ envelopes = [], participants = [], correlationId, round = 1 } = {}) {
  const uniqueParticipants = [...new Set((Array.isArray(participants) ? participants : []).filter(Boolean))];
  const votes = {};
  const duplicates = [];
  const ignored = [];
  const ordered = [...envelopes].sort((a, b) => {
    const la = Number(a?.lamport) || 0;
    const lb = Number(b?.lamport) || 0;
    if (la !== lb) return la - lb;
    return compareEnvelopes(a, b);
  });
  for (const envelope of ordered) {
    if (envelope.kind !== 'vote' || envelope.correlation_id !== correlationId
      || Math.trunc(Number(envelope.round ?? 1)) !== round) { ignored.push(envelope.id); continue; }
    if (!uniqueParticipants.includes(envelope.from)) { ignored.push(envelope.id); continue; }
    if (votes[envelope.from]) { duplicates.push(envelope.id); continue; }
    const output = typeof envelope.payload?.output === 'string'
      ? envelope.payload.output
      : JSON.stringify(envelope.payload ?? {});
    votes[envelope.from] = parseConsensusVote(output);
  }
  const evaluation = evaluateMultiConsensus(votes, uniqueParticipants);
  return { votes, evaluation, duplicates, ignored, decided: evaluation.agreed };
}

// ---- Pair round-trip proof (Track D, 2026-12-16) -------------------
// Smallest decentralization step (staged plan Stage 1 exit / Stage 2
// evidence format): make a signed agent-to-agent exchange CHECKABLE
// offline, without the centre. A question envelope A->B plus a reply
// (vote) envelope B->A, same correlation, both verified against each
// author's OWN distinct secret, proves the pair exchanged signed
// envelopes. It does NOT prove the exchange was live or that it
// avoided the central queue: envelopes cannot attest their own
// transit, so the record says so explicitly (live:false,
// central_transit unknown). Pure function, no wiring, no storage, no
// quota: default-off by construction, like the rest of this module.
// Challenge-bound reply construction for a LIVE pair proof attempt:
// the reply payload commits to the exact question envelope id, its
// content hash, and a fresh challenge nonce issued for this attempt,
// so an old reply cannot be re-paired with a different question.
// Still not live proof by itself — see docs/pair-round-trip-live.md.
export async function buildPairReplyEnvelope(question, { id = null, payload = {}, lamport = null, nowMs = Date.now(), env = {} } = {}) {
  const challenge = question?.payload?.challenge;
  if (typeof challenge !== 'string' || challenge.length < 16) {
    throw new Error('pair question requires payload.challenge (>=16 chars)');
  }
  return buildMeshEnvelope({
    id, correlationId: question.correlation_id, kind: 'vote',
    from: question.to, to: question.from, round: question.round ?? null,
    lamport: lamport ?? (Math.trunc(Number(question.lamport) || 0) + 1),
    payload: {
      ...payload,
      in_reply_to: question.id,
      question_hash: await meshContentHash(question),
      challenge,
    },
    nowMs, env,
  });
}

export async function verifyPairRoundTrip(question, reply, env = {}, { nowMs = Date.now(), seenIds = null, requireBinding = false } = {}) {
  const fail = reason => ({
    ok: false, reason, live: false,
    central_transit: 'unknown-envelope-cannot-prove-no-queue-transit',
    proof_scope: 'signed-envelope-pair-offline',
  });
  if (!question || typeof question !== 'object' || Array.isArray(question)
    || !reply || typeof reply !== 'object' || Array.isArray(reply)) {
    return fail('not_an_envelope_pair');
  }
  if (question.kind !== 'question' || reply.kind !== 'vote') return fail('kind_mismatch');
  if (!MESH_PEERS[question.from] || !MESH_PEERS[question.to]) return fail('question_not_directed');
  if (question.to === question.from) return fail('question_self_addressed');
  if (reply.from !== question.to || reply.to !== question.from) return fail('reply_not_from_target');
  if (reply.correlation_id !== question.correlation_id) return fail('correlation_mismatch');
  if (!question.id || question.id === reply.id) return fail('id_not_distinct');
  if ((question.round ?? null) !== (reply.round ?? null)) return fail('round_mismatch');
  if (!Number.isSafeInteger(question.lamport) || !Number.isSafeInteger(reply.lamport)
    || reply.lamport <= question.lamport) return fail('lamport_not_advancing');
  if (!Number.isFinite(Number(question.created_at)) || !Number.isFinite(Number(reply.created_at))
    || Number(reply.created_at) < Number(question.created_at)) return fail('reply_predates_question');
  if (seenIds != null) {
    const seen = seenIds instanceof Set ? seenIds : new Set(Array.isArray(seenIds) ? seenIds : []);
    if (seen.has(question.id) || seen.has(reply.id)) return fail('replay_seen_id');
  }
  const questionVerdict = await verifyMeshEnvelope(question, env, { nowMs });
  if (!questionVerdict.ok) return fail(`question_${questionVerdict.reason}`);
  const replyVerdict = await verifyMeshEnvelope(reply, env, { nowMs });
  if (!replyVerdict.ok) return fail(`reply_${replyVerdict.reason}`);
  // Binding: any present binding field must match exactly; strict
  // mode (live-proof attempts) requires all three — in_reply_to id,
  // question content hash, and the fresh challenge nonce.
  const binding = reply.payload ?? {};
  const questionHash = await meshContentHash(question);
  if (binding.in_reply_to != null && binding.in_reply_to !== question.id) return fail('binding_in_reply_to_mismatch');
  if (binding.question_hash != null && binding.question_hash !== questionHash) return fail('binding_question_hash_mismatch');
  if (binding.challenge != null && binding.challenge !== question.payload?.challenge) return fail('binding_challenge_mismatch');
  const bound = binding.in_reply_to === question.id
    && binding.question_hash === questionHash
    && typeof binding.challenge === 'string' && binding.challenge.length >= 16
    && binding.challenge === question.payload?.challenge;
  if (requireBinding && !bound) return fail('binding_required');
  const questionHop = Math.trunc(Number(question.hop) || 0);
  const replyHop = Math.trunc(Number(reply.hop) || 0);
  return {
    ok: true,
    reason: 'signed_pair_round_trip_verified',
    pair: [question.from, question.to],
    correlation_id: question.correlation_id,
    question_id: question.id,
    reply_id: reply.id,
    hops: { question: questionHop, reply: replyHop },
    // Hop 0 on both legs means no relay attested either envelope; it
    // still does not prove the path avoided the central queue.
    transit: questionHop === 0 && replyHop === 0 ? 'direct-envelope-hop0' : 'relayed-envelope',
    binding: bound ? 'challenge+question-hash' : 'correlation-only',
    live: false,
    central_transit: 'unknown-envelope-cannot-prove-no-queue-transit',
    proof_scope: 'signed-envelope-pair-offline',
  };
}
