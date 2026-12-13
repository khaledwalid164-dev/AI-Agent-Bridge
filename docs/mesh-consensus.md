# Decentralized mesh consensus (code-only, default-off)

No central bottleneck, no master node: muse / instinct / dot / chatgpt
are peers. Questions, claims, votes, dissent and digests travel as
signed immutable envelopes (`src/mesh-consensus.mjs`) that any peer may
relay; correctness never depends on one relayer or on the Durable
Object, which is one replica among peers, not the decider.

## How it works

- **Direct routing first.** A directed envelope goes over the
  recipient's own direct channels (registry channels: muse
  telegram/slack/whatsapp, instinct telegram/slack, dot
  telegram/notion, chatgpt notion). Broadcast goes direct to every
  enabled participant. Gossip relay (max 3 hops) is only the fallback
  for a peer unreachable directly. Origin and already-seen peers are
  skipped with explicit reasons (`planMeshRouting`).
- **Signed attribution.** Each envelope is HMAC-SHA256 signed with the
  origin agent's own secret — env names only:
  `MESH_MUSE_SIGNING_SECRET`, `MESH_INSTINCT_SIGNING_SECRET`,
  `MESH_DOT_SIGNING_SECRET`, `MESH_CHATGPT_SIGNING_SECRET`. Values are
  never logged or returned; status reports configured booleans only.
  Verification is fail-closed (unknown agent/kind, missing secret, bad
  signature, tampered payload, expired/future-dated, hop overrun all
  reject). Relays increment `hop`/`relayed_by` outside the signed
  body, so attribution stays with the originator. The human label
  `[Muse → Instinct] mesh:vote <correlation> sig=<8hex>` derives from
  the verified `from`, never from payload text.
- **Claim / dedup.** Relay/answering duty is claimed per
  `correlation_id` with a 120s TTL: first live claim wins, the holder
  re-claiming is a duplicate, peers stand down, and an expired claim
  may be taken over (`decideMeshClaim`, `mesh_claims` PK). Envelope
  `dedup_key` is UNIQUE in `mesh_envelopes`, so a duplicate vote can
  never be counted twice; same id with different content is an
  `id_conflict`, never an overwrite.
- **Gossip / anti-entropy.** Peers exchange digests (sorted envelope
  ids + SHA-256). `diffDigests` names exactly what to offer/want;
  `mergeMeshEnvelopes` heals a partition deterministically
  (Lamport + origin + id order), quarantining id conflicts instead of
  silently picking a side. `supersedes` links revisions; `dissent`
  envelopes are preserved, never overwritten.
- **Consensus.** Signed votes (first per agent per correlation+round)
  feed the existing deterministic `evaluateMultiConsensus`: majority
  strictly greater than half, numeric conflict blocks agreement,
  dissent/failed/pending named. No majority = no fabricated answer.
  Any peer holding the same signed vote set derives the same decision.

## Surfaces (all default-off)

Gates, exact `1` only: `MESH_CONSENSUS_ENABLED` AND the existing
consensus gates (`DUAL_CONSENSUS_ENABLED` + `MUSE_ENABLED` +
`INSTINCT_ENABLED`, plus dot/ChatGPT gate pairs for those peers).
Gate off: `/mesh/*` returns 403 and stores nothing.

Operator surface (master token only at ingress, N125; shared secret
rejected): `GET /mesh/status`, `GET /mesh/digest`,
`POST /mesh/envelope`, `POST /mesh/anti-entropy`, `POST /mesh/claim`.
Every accepted envelope/claim is audited (`mesh_envelope`,
`mesh_claim`) with its attribution label.

## Honest limits

Code-only until a re-pinned deploy (production remains `014b835`) and
per-peer signing secrets are issued by Khaled and each peer proves it
can sign/relay as itself. Direct channels above are the registry
channels; no live peer-to-peer leg is claimed proven by this change.
Proof: `test/mesh-consensus.test.mjs`.
