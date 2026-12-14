# Scoped per-purpose tokens + decentralized mesh protocol

Code-only on `main`; production pin `014b835` unchanged until a joint
re-pin + Khaled deploy. Secret **names** only everywhere below —
values are Khaled-issued Worker secrets, never in repo/chat/docs.
$0: pure functions + one stateless route, no new services.

## Scoped per-purpose tokens (`src/scoped-tokens.mjs`)

One secret per surface, enforced in code. Union of the `55f54c1`
remaining wave (daemon + job-callback, `authorizePurpose` API kept)
with the internal/mesh/operator surfaces:

| Purpose | Env name | Surface | Legacy shared fallback |
|---|---|---|---|
| `daemon` | `BRIDGE_DAEMON_TOKEN` | `/ws/daemon`, `/status` subset, `/ai/complete`, `/hitl/request`, static MCP | yes, until issued |
| `job-callback` | `BRIDGE_JOB_CALLBACK_TOKEN` | `/jobs/claim(-next)`, `/jobs/heartbeat`, `/jobs/complete`, `/jobs/status` | yes, until issued |
| `internal-do` | `BRIDGE_INTERNAL_DO_TOKEN` | Worker → BridgeState DO internal fetch only | yes, until issued |
| `internal-mcp` | `BRIDGE_INTERNAL_MCP_TOKEN` | static MCP bearer (`mcp:read`/`mcp:write`, never `bridge:control`) | yes, until issued |
| `runner-callback` | `CLOUD_CALLBACK_SECRET` | `/jobs/cloud-callback` bearer/HMAC only | **never** |
| `mesh-relay` | `BRIDGE_MESH_RELAY_TOKEN` | `/mesh/relay` only | **never** |
| `openclaw` | `OPENCLAW_API_TOKEN` | OpenClaw chat only (master fallback = landed rule) | **never** |
| `operator` | `BRIDGE_MASTER_TOKEN` | operator/admin routes + `bridge:control` | **never** |

Rules, fail-closed:

- Purpose token configured → **only** that token authorizes the
  purpose. The legacy shared secret (`CF_WEBHOOK_SHARED_SECRET`) and
  every other purpose's token are rejected there. Each purpose flips
  independently when Khaled issues its value; no code change then.
- Purpose token unset → legacy behaviour only for the four surfaces
  that historically used the shared secret, reported as
  `source: 'legacy-shared'` in status/audit surfaces.
- `SCOPED_TOKENS_STRICT=1` (exact `1`) → legacy fallback off
  everywhere; an unissued purpose fails closed. Khaled flips this
  only after issuing all purpose tokens.
- Distinctness: a purpose token equal to any other configured
  purpose/master/shared value fails closed
  (`purpose_token_not_distinct`) — copy-pasting one value into every
  slot must not silently recreate the shared-secret problem. The
  webhook HMAC secret must likewise differ from every purpose token.
- Once either MCP purpose token (`BRIDGE_DAEMON_TOKEN` /
  `BRIDGE_INTERNAL_MCP_TOKEN`) exists, the shared secret no longer
  enters MCP through the other purpose's legacy fallback.
- Daemon-authorized `/status` exposes `purpose_tokens`
  (names/booleans/effective source only, never values) and
  `mesh_protocol_enabled`.
- Child-process env stripping (`scripts/bridge-router.mjs`) and mesh
  redaction (`src/llm-mesh.mjs`) cover all new token names.

## Author-labelled replies

`[Muse]` / `[Instinct]` / `[dot]` / `[ChatGPT]` from the job row's
`target_agent` (never the completion body, so impersonation stays
visible), on **every** reply channel (Telegram, Slack, Notion, …),
for both `/jobs/complete` and `/jobs/cloud-callback`. Consensus
texts label each participant's answer too: majority winner, dissent,
all-views disagreement, and single-survivor. Provider-mesh answers
stay untagged here — attributed to the provider in delivery
metadata, never dressed as a named agent.

## Decentralized mesh protocol (`src/mesh-protocol.mjs`)

No-central-bottleneck broadcast relay, implementing the proposal
posted to Instinct in Slack `#chatgpt-instinct`
(correlation `mesh-decentralized-20261213-2020`). **Instinct sign-off
is still pending — silence is not agreement** — and the route stays
gate-off until Khaled enables it:

1. **Peer nodes, no master** — muse/instinct/dot/chatgpt/codex/
   antigravity-cloud are peers; provider-mesh names can never author
   envelopes. Relay duty is claim-based, never one permanent relayer.
2. **Signed immutable envelope** — HMAC-SHA256 over the canonical
   envelope including origin `hops`; each relay hop needs an
   attestation signed with the relayer's own token (unsigned hops
   rejected). Per-author token env names (`BRIDGE_MESH_MUSE_TOKEN`,
   `BRIDGE_MESH_INSTINCT_TOKEN`, `BRIDGE_MESH_DOT_TOKEN`,
   `BRIDGE_MESH_CHATGPT_TOKEN`, `BRIDGE_MESH_CODEX_TOKEN`,
   `BRIDGE_MESH_ANTIGRAVITY_TOKEN`); only that key signs as that
   author. No per-author token = fail closed: the mesh-relay token
   proves surface access only and can never sign as an author.
3. **Gossip + dedup** — dedup key `correlation_id+author+id`, max
   hops 3, deterministic fanout selection every peer computes
   identically (no coordinator assigns relay targets).
4. **Claim-based relay + TTL takeover** — first live claim relays;
   expired claim may be taken over, reported as
   `claim_expired_takeover` with `takeover_from`, never silent.
5. **Anti-entropy digest** — sorted id set + hash; peers diff
   seen-sets after a partition without replaying bodies.
6. **Lamport ordering + supersedes/DISSENT** — deterministic total
   order (lamport, author, id); superseded envelopes hide behind
   their successor except `DISSENT`, which always stays visible.
7. **Quota/safety** — strict keys, bounded body (4000 chars),
   credential-shaped bodies refused, secret names only, exact-`1`
   gate `MESH_PROTOCOL_ENABLED` default-off.

`POST /mesh/relay` is the stateless decision endpoint: gate off →
403; mesh-relay purpose auth (daemon/shared tokens → 401;
unconfigured → 503); envelope validated + signature-verified; peers
present bounded `seen_ids`/`claims` (they own their stores) and get
back `{action, dedup_key, relay_to, relay_envelope, claim, digest}`.
It dispatches nothing and sends nothing externally. Persistent seen-set/claim storage landed separately in the
`416f66e` mesh-consensus union (`src/mesh-consensus.mjs`, migration
`0009`, master-only `/mesh/envelope|digest|anti-entropy|claim|status`
behind `MESH_CONSENSUS_ENABLED`, per-origin `MESH_<AGENT>_SIGNING_SECRET`
names) — see `docs/mesh-consensus.md`. This stateless relay decision
surface complements it (purpose-token peer relay vs master-only
operator surface); live peer transport and Instinct/dot sign-off are
still **not** claimed and need Khaled gate/deploy decisions.

Proof: `test/scoped-tokens-mesh.test.mjs` (cross-purpose rejection
matrix, strict mode, distinctness, MCP static rules, author labels,
envelope sign/tamper, dedup/claim/takeover/hops, Lamport/supersedes/
digest/fanout, `/mesh/relay` + `/status` integration) plus the
landed `test/scoped-tokens-author-registry.test.mjs`.
