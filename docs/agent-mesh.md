# Decentralized all-to-all agent mesh

Design + protocol core for every agent reaching every other agent, with
**direct channels first and intermediaries only as fallback**. Implemented
in `src/agent-mesh.mjs` (pure, Worker-safe, no network I/O), storage in
`migrations/0010-agent-mesh.sql`, tests in `test/agent-mesh.test.mjs`.

## Honest status

- **Code-only.** Production still runs deployed pin `014b835`; nothing here
  is live, deployed, or enabled. Deploy/re-pin is Khaled-only.
- **Default-off, fail-closed:** `MESH_ENABLED` must be exact `1`, and any
  target agent with a registry `enable_env` (e.g. `MUSE_ENABLED`,
  `INSTINCT_ENABLED`, `DOT_ENABLED`) must also be exact `1`.
- **UNPROVEN live:** peer-to-peer delivery, per-agent reachability, and
  gossip convergence over real transports. Proof requires a re-pinned
  deploy plus a per-agent canary; registry reachability (27 direct /
  12 intermediary-only of 39) is not delivery proof.
- **$0, secret names only:** signing uses env names `MESH_SIGNING_SECRET`
  / `MESH_SECRET_<AGENT>`; no values in code, docs, audit, or envelopes.

## Routing: direct first, intermediaries fallback

Channel tiers from `registry/agents.json`:

| Tier | Channels | Meaning |
|---|---|---|
| 0 | `worker` | Direct — the Worker calls the provider itself |
| 1 | `daemon`, `github`, `github-runner`, `github-actions` | Relay intermediary (poll + relay) |
| 2 | `telegram`, `slack`, `notion`, `whatsapp` | Handoff intermediary (shared surface) |

`planRoute()` orders the **target's own channels** tier-ascending, so an
intermediary is attempted only after every direct attempt. Substitution
(a different agent answering) is offered only when the target's registry
entry has `fallback: true`, is labeled `substitute: true`, and **never**
applies to trio agents (Muse, Instinct, dot, ChatGPT — registry pins
`fallback: false`). Unknown agent, closed gate, mesh off, or self-route
returns `{ok:false, reason}` — a route is never fabricated.

## Signed envelopes

`createEnvelope()` / `verifyEnvelope()`: HMAC-SHA256 over canonical JCS
(`src/security.mjs`), payload hash committed separately, expiry + clock
skew (5 min), TTL hops (max 8), 64 KiB payload cap, optional known-agent
allowlist. Any doubt fails closed with a reason. An intermediary relay
(`relayEnvelope()`) wraps the original envelope **untouched** inside its
own signed envelope with TTL−1 — the original author stays attributable
and a relay can never impersonate the sender; TTL 0 drops.

## Dedup, claim, ordering

- **Dedup:** bounded TTL `DedupStore` keyed `(from,id)` — direct copy,
  gossip copy, retry, and intermediary echo process exactly once. The
  migration enforces the same key as a primary key.
- **Claim:** first-wins leased `ClaimTable`; lease expiry frees a crashed
  holder; simultaneous claims merged from peers resolve deterministically
  by `(hlc, agent)` so every node picks the same winner with no leader.
- **Ordering:** hybrid logical clock (`hlcTick`/`hlcReceive`/`hlcCompare`)
  totally orders events across disagreeing wall clocks.

## Gossip + anti-entropy

- **Gossip:** `gossipPeers()` picks a deterministic fanout subset per
  (envelope, round, peer set) — retries re-flood the same peers, TTL +
  dedup bound every flood, no broadcast storm, no leader.
- **Anti-entropy:** version vectors per origin + a digest root hash over
  known envelope ids (`meshDigest()`); `planAntiEntropy()` computes
  want/offer ranges from vectors alone before any body exchange.
- **Merge:** `mergeEnvelopeLogs()` unions by `(from,id)`, HLC-orders, and
  honors `mesh.tombstone` retractions.

## Consensus + audit

- **Consensus:** `tallyMeshVotes()` requires a majority of **participants**
  (not just respondents), preserves dissent verbatim, names missing
  voters, and labels a lone voter `single-agent` — consensus is never
  fabricated. Same honesty rules as `src/dual-consensus.mjs`, mesh-wide.
- **Audit:** append-only hash-chained log (`appendMeshAuditEntry()` /
  `verifyMeshAuditChain()`); each entry commits to its predecessor, so a
  dropped or edited event is detectable by any peer. Entries carry
  ids/hashes only — never payloads or secrets.

## What remains before live mesh (not done here)

1. Khaled-only re-pinned deploy including migration `0010` + exact-`1`
   gates + secret names provisioned (values never in chat/repo).
2. Transport wiring (Worker routes / daemon / handoff pollers) calling
   this core; quota-aware persistence (rows read/written budgets, DOT-3).
3. Per-agent canary proving each named agent answers as itself
   (`provider === target_agent`) before its gate is opened.
4. B4 decision, branch protection, Notion webhook Resume: untouched,
   Khaled-reserved.
