// Decentralized mesh protocol (Track A, 2026-12-13).
//
// Implements the no-central-bottleneck broadcast relay proposed to
// Instinct in Slack #chatgpt-instinct (correlation
// mesh-decentralized-20261213-2020; Instinct sign-off still pending —
// silence is not agreement, and the ingress route stays gate-off by
// default until Khaled enables it):
//  1. Peer nodes, no master: every named agent is a peer; relay duty
//     is claim-based, never a single permanent relayer.
//  2. Signed immutable envelope: HMAC-SHA256 over the canonical
//     envelope. Per-author token env NAMES below; the author's own
//     token is the ONLY key that can sign as that author. The
//     mesh-relay purpose token proves relay-surface access only and
//     can NEVER sign/verify as an author (author forgery via relay
//     token): no per-author token = fail closed, never a fallback.
//  3. Gossip/flood + dedup: dedup key correlation_id+author+id,
//     max hops 3, deterministic fanout selection (no coordinator).
//  4. Claim-based relay duty with TTL takeover: first live claim
//     relays; an expired claim may be taken over, and the takeover is
//     reported, never silent.
//  5. Anti-entropy digest: sorted id set + hash so peers can diff
//     seen-sets after a partition without replaying bodies.
//  6. Lamport ordering + supersedes/DISSENT: deterministic total
//     order (lamport, author, id); a superseding envelope replaces
//     its target for display, but DISSENT envelopes are never
//     superseded away — disagreement stays visible.
//  7. Quota/safety: bounded body/ids, strict keys, credential-shaped
//     bodies refused, secret names only, fail-closed gates ($0: pure
//     functions, no network, no storage writes in this module).

import { canonicalJsonStringify, hmacSha256Hex, redactSensitiveText, timingSafeEqual } from './security.mjs';

export const MESH_PROTOCOL_VERSION = 1;
export const MESH_MAX_HOPS = 3;
export const MESH_MAX_BODY_CHARS = 4000;
export const MESH_CLAIM_TTL_MS = 60_000;
export const MESH_GATE_ENV = 'MESH_PROTOCOL_ENABLED';
export const MESH_TYPES = Object.freeze(['INFO', 'CLAIM', 'RESULT', 'DISSENT', 'ESCALATE', 'ASK']);

// Conversational peers. Provider-mesh names are deliberately absent:
// providers answer jobs, they never author mesh envelopes or sign as
// a named agent.
export const MESH_PEERS = Object.freeze([
  'muse', 'instinct', 'dot', 'chatgpt', 'codex', 'antigravity-cloud',
]);

export const MESH_AUTHOR_TOKEN_ENV = Object.freeze({
  muse: 'BRIDGE_MESH_MUSE_TOKEN',
  instinct: 'BRIDGE_MESH_INSTINCT_TOKEN',
  dot: 'BRIDGE_MESH_DOT_TOKEN',
  chatgpt: 'BRIDGE_MESH_CHATGPT_TOKEN',
  codex: 'BRIDGE_MESH_CODEX_TOKEN',
  'antigravity-cloud': 'BRIDGE_MESH_ANTIGRAVITY_TOKEN',
});

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;
const ENVELOPE_KEYS = new Set([
  'mesh_version', 'id', 'correlation_id', 'author', 'type', 'body',
  'lamport', 'hops', 'supersedes', 'created_at', 'signature',
  'relay_attestations',
]);
// Refuse bodies that look like they carry a credential value. Names
// (e.g. BRIDGE_MESH_RELAY_TOKEN) are fine; bearer values / key blocks
// are not relayed, ever.
const CREDENTIAL_BODY_RE = /(?:bearer\s+[A-Za-z0-9._~+/=-]{16,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,})/i;

export function isMeshProtocolEnabled(env) {
  return Boolean(env) && typeof env === 'object' && env[MESH_GATE_ENV] === '1';
}

export function meshDedupKey(envelope) {
  return `${envelope?.correlation_id ?? ''}+${envelope?.author ?? ''}+${envelope?.id ?? ''}`;
}

// Strict validation. Returns { ok, issues[] } — unknown keys, unknown
// author/type, unbounded or credential-shaped body, and hop/lamport
// abuse all reject. Signature shape is checked here; cryptographic
// verification is verifyMeshEnvelope().
export function validateMeshEnvelope(envelope) {
  const issues = [];
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    return { ok: false, issues: ['not_an_object'] };
  }
  for (const key of Object.keys(envelope)) {
    if (!ENVELOPE_KEYS.has(key)) issues.push(`unknown_key:${key}`);
  }
  if (envelope.mesh_version !== MESH_PROTOCOL_VERSION) issues.push('mesh_version_not_1');
  if (!SAFE_ID.test(String(envelope.id ?? ''))) issues.push('id_invalid');
  if (!SAFE_ID.test(String(envelope.correlation_id ?? ''))) issues.push('correlation_id_invalid');
  if (!MESH_PEERS.includes(envelope.author)) issues.push('author_not_peer');
  if (!MESH_TYPES.includes(envelope.type)) issues.push('type_invalid');
  if (typeof envelope.body !== 'string' || !envelope.body.trim()) issues.push('body_missing');
  else if (envelope.body.length > MESH_MAX_BODY_CHARS) issues.push('body_too_large');
  else if (CREDENTIAL_BODY_RE.test(envelope.body) || redactSensitiveText(envelope.body, [], Infinity) !== envelope.body) issues.push('body_credential_shaped');
  if (!Number.isSafeInteger(envelope.lamport) || envelope.lamport < 0) issues.push('lamport_invalid');
  if (!Number.isSafeInteger(envelope.hops) || envelope.hops < 0 || envelope.hops > MESH_MAX_HOPS) issues.push('hops_out_of_bounds');
  if (envelope.supersedes !== undefined && envelope.supersedes !== null
    && !SAFE_ID.test(String(envelope.supersedes))) issues.push('supersedes_invalid');
  if (envelope.type === 'DISSENT' && envelope.supersedes) issues.push('dissent_cannot_supersede');
  if (typeof envelope.created_at !== 'string' || Number.isNaN(Date.parse(envelope.created_at))) issues.push('created_at_invalid');
  if (envelope.signature !== undefined
    && !/^[0-9a-f]{64}$/.test(String(envelope.signature))) issues.push('signature_shape_invalid');
  if (envelope.relay_attestations !== undefined) {
    const atts = envelope.relay_attestations;
    if (!Array.isArray(atts) || atts.length > MESH_MAX_HOPS) issues.push('relay_attestations_invalid');
    else {
      const relayers = new Set();
      atts.forEach((att, i) => {
        if (!att || typeof att !== 'object' || Array.isArray(att)
          || Object.keys(att).some(k => !['relayer', 'hop', 'signature'].includes(k))
          || !MESH_PEERS.includes(att.relayer) || att.relayer === envelope.author
          || relayers.has(att.relayer) || att.hop !== i + 1
          || !/^[0-9a-f]{64}$/.test(String(att.signature ?? ''))) {
          issues.push('relay_attestations_invalid');
        }
        relayers.add(att?.relayer);
      });
    }
  }
  return { ok: issues.length === 0, issues };
}

// `hops` IS signed at origin (normally 0). Each relay hop must carry
// an attestation signed with the RELAYER's own per-author token over
// the origin signature + hop index; verifyMeshEnvelope reconstructs
// the origin hops (hops - attestations) for the origin signature and
// rejects any hop count not exactly attested (unsigned hops could be
// reset to flood forever or inflated to DoS the envelope).
function unsignedEnvelope(envelope, originHops = envelope.hops) {
  const { signature: _signature, relay_attestations: _atts, ...rest } = envelope;
  return { ...rest, hops: originHops };
}

function attestationPayload(envelope, relayer, hop) {
  return canonicalJsonStringify({
    mesh_relay_attestation: 1, id: envelope.id,
    correlation_id: envelope.correlation_id, author: envelope.author,
    origin_signature: envelope.signature, relayer, hop,
  });
}

// Append one signed relay hop. secretForRelayer(relayer) must resolve
// the relayer's OWN token; the relay purpose token is never accepted
// here by construction of the caller's resolver.
export async function attestMeshRelayHop(envelope, relayer, secretForRelayer) {
  const check = validateMeshEnvelope(envelope);
  if (!check.ok) return { ok: false, issues: check.issues };
  if (!envelope.signature) return { ok: false, issues: ['signature_missing'] };
  if (!MESH_PEERS.includes(relayer) || relayer === envelope.author) {
    return { ok: false, issues: ['relayer_not_peer'] };
  }
  const atts = envelope.relay_attestations ?? [];
  if (atts.some(a => a.relayer === relayer)) return { ok: false, issues: ['relayer_already_attested'] };
  if (envelope.hops >= MESH_MAX_HOPS) return { ok: false, issues: ['max_hops'] };
  const secret = typeof secretForRelayer === 'function' ? secretForRelayer(relayer) : secretForRelayer;
  if (typeof secret !== 'string' || !secret.trim()) return { ok: false, issues: ['relayer_secret_unconfigured'] };
  const hop = envelope.hops + 1;
  const signature = await hmacSha256Hex(secret.trim(), attestationPayload(envelope, relayer, hop));
  return {
    ok: true,
    envelope: { ...envelope, hops: hop, relay_attestations: [...atts, { relayer, hop, signature }] },
  };
}

export async function signMeshEnvelope(envelope, secret) {
  const check = validateMeshEnvelope(envelope);
  if (!check.ok) throw new Error(`invalid mesh envelope: ${check.issues.join(',')}`);
  if (typeof secret !== 'string' || !secret.trim()) throw new Error('mesh signing secret required');
  const signature = await hmacSha256Hex(secret.trim(), canonicalJsonStringify(unsignedEnvelope(envelope)));
  return { ...envelope, signature };
}

// secretForAuthor(author) -> the author's OWN secret | '' . There is
// deliberately no shared/relay fallback. secretForRelayer(relayer)
// resolves each attesting relayer's own secret; required whenever
// hops exceed the origin-signed hop count.
export async function verifyMeshEnvelope(envelope, secretForAuthor, secretForRelayer = null) {
  const check = validateMeshEnvelope(envelope);
  if (!check.ok) return { ok: false, issues: check.issues };
  if (!envelope.signature) return { ok: false, issues: ['signature_missing'] };
  const secret = typeof secretForAuthor === 'function'
    ? secretForAuthor(envelope.author) : secretForAuthor;
  if (typeof secret !== 'string' || !secret.trim()) return { ok: false, issues: ['author_secret_unconfigured'] };
  const atts = envelope.relay_attestations ?? [];
  const originHops = envelope.hops - atts.length;
  if (originHops < 0) return { ok: false, issues: ['unsigned_hops'] };
  const expected = await hmacSha256Hex(secret.trim(), canonicalJsonStringify(unsignedEnvelope(envelope, originHops)));
  if (!timingSafeEqual(expected, envelope.signature)) return { ok: false, issues: ['signature_mismatch'] };
  // Origin hops must be 0: a signed non-zero origin hop count with no
  // attestation chain is exactly the unsigned-hop forgery shape.
  if (originHops !== 0) return { ok: false, issues: ['unsigned_hops'] };
  for (const att of atts) {
    const relayerSecret = typeof secretForRelayer === 'function'
      ? secretForRelayer(att.relayer) : secretForRelayer;
    if (typeof relayerSecret !== 'string' || !relayerSecret.trim()) {
      return { ok: false, issues: ['relayer_secret_unconfigured'] };
    }
    if (timingSafeEqual(relayerSecret.trim(), secret.trim())) {
      return { ok: false, issues: ['relayer_secret_not_distinct'] };
    }
    const attExpected = await hmacSha256Hex(
      relayerSecret.trim(), attestationPayload(envelope, att.relayer, att.hop));
    if (!timingSafeEqual(attExpected, att.signature)) {
      return { ok: false, issues: ['relay_attestation_mismatch'] };
    }
  }
  return { ok: true, issues: [] };
}

// Lamport clock: local tick and receive-merge.
export function nextLamport(local, received = null) {
  const base = Number.isSafeInteger(local) && local >= 0 ? local : 0;
  const seen = Number.isSafeInteger(received) && received >= 0 ? received : -1;
  return Math.max(base, seen) + 1;
}

// Deterministic total order every peer computes identically.
export function compareMeshEnvelopes(a, b) {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.author !== b.author) return a.author < b.author ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function sortMeshEnvelopes(envelopes) {
  return [...envelopes].sort(compareMeshEnvelopes);
}

// Display resolution: an envelope named by another's `supersedes` is
// hidden behind its successor — except DISSENT, which always stays
// visible, and a supersedes pointer at a missing id hides nothing.
export function resolveMeshDisplay(envelopes) {
  const byId = new Map(envelopes.map(e => [e.id, e]));
  const superseded = new Set();
  for (const e of envelopes) {
    // Only the same author may supersede; cross-author/self pointers
    // hide nothing (no censorship, no cycle wipe).
    if (e.supersedes && e.supersedes !== e.id && byId.has(e.supersedes)
      && byId.get(e.supersedes).author === e.author
      && byId.get(e.supersedes).type !== 'DISSENT') {
      superseded.add(e.supersedes);
    }
  }
  return sortMeshEnvelopes(envelopes.filter(e => !superseded.has(e.id)));
}

// Bounded seen-set for dedup. Oldest entries evict first; eviction is
// reported via size so a peer knows its dedup window is finite.
export function createMeshSeenSet(maxEntries = 1000) {
  const cap = Math.min(10_000, Math.max(1, Math.floor(maxEntries) || 1000));
  const seen = new Map();
  return {
    has: key => seen.has(key),
    add(key) {
      if (seen.has(key)) return false;
      seen.set(key, true);
      while (seen.size > cap) seen.delete(seen.keys().next().value);
      return true;
    },
    get size() { return seen.size; },
    keys: () => [...seen.keys()],
  };
}

// Relay decision for one received envelope. Pure: caller owns the
// seen-set and claim store. claims: [{correlation_id, agent,
// expires_at}] for this correlation. Returns an action plus the
// envelope to forward (hops+1) when relaying.
export function decideMeshRelay({ envelope, seen = null, self = null, claims = [], nowMs = Date.now() } = {}) {
  const check = validateMeshEnvelope(envelope);
  if (!check.ok) return { action: 'drop_invalid', issues: check.issues, dedup_key: null };
  const dedupKey = meshDedupKey(envelope);
  if (seen?.has?.(dedupKey)) return { action: 'drop_duplicate', dedup_key: dedupKey };
  if (envelope.author === self) return { action: 'deliver_only', reason: 'own_envelope', dedup_key: dedupKey };
  // Caller-presented claims are untrusted: only a known peer with a
  // bounded TTL window can suppress relay (a forged far-future claim
  // must not DoS relay duty forever).
  const saneClaims = (Array.isArray(claims) ? claims : []).filter(c => c
    && c.correlation_id === envelope.correlation_id
    && MESH_PEERS.includes(c.agent)
    && Number.isFinite(c.expires_at)
    && c.expires_at <= nowMs + MESH_CLAIM_TTL_MS);
  const liveClaim = saneClaims.find(c => c.expires_at > nowMs);
  if (liveClaim && liveClaim.agent !== self) {
    return { action: 'deliver_only', reason: 'relay_claimed', claimed_by: liveClaim.agent, dedup_key: dedupKey };
  }
  const expiredClaim = saneClaims.find(c => c.expires_at <= nowMs && c.agent !== self);
  if (envelope.hops >= MESH_MAX_HOPS) {
    return { action: 'deliver_only', reason: 'max_hops', dedup_key: dedupKey };
  }
  return {
    action: 'deliver_and_relay',
    reason: expiredClaim ? 'claim_expired_takeover' : 'unclaimed',
    ...(expiredClaim ? { takeover_from: expiredClaim.agent } : {}),
    dedup_key: dedupKey,
    // Not a valid envelope until the relayer attests the hop with its
    // own token (attestMeshRelayHop); never forward this shape as-is.
    relay_envelope: { ...envelope, hops: envelope.hops + 1 },
    relay_envelope_requires_attestation: true,
    claim: {
      correlation_id: envelope.correlation_id, agent: self ?? 'bridge-relay',
      expires_at: nowMs + MESH_CLAIM_TTL_MS,
    },
  };
}

// Deterministic gossip fanout: every peer independently picks the
// same next peers for an envelope (hash of dedup key), so no
// coordinator assigns relay targets and duplicates converge.
export function selectRelayPeers({ envelope, peers = MESH_PEERS, self = null, fanout = 2 } = {}) {
  const candidates = [...new Set(peers)].filter(p => p !== self && p !== envelope?.author);
  const key = meshDedupKey(envelope ?? {});
  let hash = 2166136261;
  for (const ch of key) { hash ^= ch.codePointAt(0); hash = Math.imul(hash, 16777619); }
  const ranked = candidates
    .map(peer => {
      let h = hash;
      for (const ch of peer) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619); }
      return { peer, rank: h >>> 0 };
    })
    .sort((a, b) => a.rank - b.rank || (a.peer < b.peer ? -1 : 1));
  const count = Math.min(candidates.length, Math.max(0, Math.floor(fanout) || 0));
  return ranked.slice(0, count).map(r => r.peer);
}

// Anti-entropy digest over a seen id set: peers exchange digests,
// then request only ids the other side has that they lack.
export async function meshDigest(ids) {
  const sorted = [...new Set((Array.isArray(ids) ? ids : []).map(String))].sort();
  const hash = await hmacSha256Hex('mesh-digest-v1', sorted.join('\n'));
  return { count: sorted.length, ids: sorted, hash };
}

export function meshDigestDiff(mine, theirs) {
  const myIds = new Set(mine?.ids ?? []);
  const theirIds = new Set(theirs?.ids ?? []);
  return {
    missing_here: [...theirIds].filter(id => !myIds.has(id)).sort(),
    missing_there: [...myIds].filter(id => !theirIds.has(id)).sort(),
    converged: myIds.size === theirIds.size
      && [...myIds].every(id => theirIds.has(id)),
  };
}
