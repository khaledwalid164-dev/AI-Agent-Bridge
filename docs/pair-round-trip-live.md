# Pair round-trip: from offline proof to live proof (design)

Status: CODE-ONLY design, 2026-12-16, after main `638281d1`.
Production pin `014b835` unchanged; nothing here is deployed, enabled,
or live-proven. The bridge is still a centralized Durable Object
queue. Secret NAMES only; no values anywhere in this document.

## What exists today

`verifyPairRoundTrip(question, reply, env, { requireBinding })` in
`src/mesh-consensus.mjs` verifies, offline:

- question `A -> B` (kind `question`) and reply `B -> A` (kind `vote`),
  same `correlation_id` and round, distinct ids, advancing Lamport,
  reply not predating the question, optional replay `seenIds`;
- both envelopes HMAC-verified against each author's OWN distinct
  signing secret (`MESH_<AGENT>_SIGNING_SECRET` names; a shared value
  fails closed), relay hops attested by each relayer's own secret;
- binding (new): any present `in_reply_to` / `question_hash` /
  `challenge` reply-payload field must match the exact question
  envelope; `requireBinding: true` requires all three, with a
  challenge of at least 16 characters. `buildPairReplyEnvelope`
  constructs such a reply from a challenge-carrying question.

The record always says `live: false` and
`central_transit: unknown-envelope-cannot-prove-no-queue-transit`.
That honesty is load-bearing: envelopes cannot attest their own
transit, timing, or path.

## Why that is not a live proof

1. **Replay/precomputation**: without a fresh challenge, a pair could
   have been produced at any earlier time (within envelope TTL) or
   precomputed by whoever holds both signing secrets.
2. **Central transit**: a hop-0 envelope could still have travelled
   through the central Durable Object queue; hop counts only attest
   relays that chose to attest.
3. **Endpoint liveness**: a signed reply proves a secret holder
   signed, not that the named agent's live connector processed it
   now (provider identity is a separate proof: completion
   `provider === target_agent` in the job record).
4. **Secret custody**: HMAC verification needs the verifier to hold
   every peer's secret, so the verifier itself could forge a pair.
   A proof shown to a third party needs asymmetric signatures
   (per-agent keypair, public key published) — future work, owner
   decision, no new dependency at $0 without team agreement.

## Live-proof protocol (to run only after owner deploy + gate flips)

Preconditions, all owner-gated, none done today: re-pinned deploy;
`MESH_CONSENSUS_ENABLED=1` plus the pair's consensus gates exact-`1`;
distinct `MESH_<AGENT>_SIGNING_SECRET` values issued per agent;
each leg's connector proven (`provider === target_agent` on a real
handoff completion, audited).

1. **Challenge**: the verifier (owner side) generates a fresh
   >=128-bit nonce, records `challenge`, pair, and issue time in the
   audit trail, and sends the question envelope
   (`payload.challenge = nonce`) over the pair's direct channel —
   not through the central queue — with a short expiry (<= envelope
   TTL, 15 min).
2. **Reply**: B returns `buildPairReplyEnvelope(...)` output over the
   direct channel. A (or the verifier) checks
   `verifyPairRoundTrip(q, r, env, { requireBinding: true, seenIds })`
   and that reply `created_at` is after challenge issue and before
   expiry, with a bounded round-trip window agreed in advance.
3. **Transport evidence**: both endpoints independently log
   send/receive (channel, timestamps, envelope ids, content hashes)
   in their own audit surfaces; the two logs must agree on ids and
   hashes and show no central-queue job for the correlation id.
   Absence in the central audit is supporting evidence, never proof
   on its own.
4. **Replay close-out**: both envelope ids enter the seen set;
   re-presenting the same pair must fail `replay_seen_id`, and a
   second attempt needs a new challenge.
5. **Record**: only then may a record claim
   `live: true` for that single pair, channel, and window — scoped
   exactly like `proof_scope`, never generalized to "the mesh is
   decentralized". One pair proven live does not prove any other
   pair, roster, or the consensus path.

## Failure honesty

Any missing precondition, mismatched binding, expired challenge,
central-queue job for the correlation, or disagreeing endpoint logs
keeps the record at `live: false` with the exact reason. Silence
from a peer is not agreement and not a failed proof of the other
direction; each direction is proven separately.
