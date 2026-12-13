# Registry, Templates & Access Organization (deep-audit 2026-12-13)

Code-only on `main`; production pin `014b835` unchanged until a joint
re-pin + Khaled deploy. Secret **names** only everywhere below.

## Registry
- `registry/agents.json` — one manifest per `target_agent` (name,
  plane trio/local/cloud/provider, channels, `fallback`, enable-env
  name, secret-env names). A test pins the name set to
  `VALID_TARGET_AGENTS` (`src/cloud-executor.mjs`) exactly, so adding
  an agent without a manifest (or vice versa) fails CI.
- `registry/access-matrix.json` — actors × capabilities, fail-closed
  (`src/registry.mjs` `canAccess`: unknown actor/capability denies).
  Hard rules enforced by validator + tests: `deploy` and
  `secret_admin` are Khaled-only; trio agents are `fallback:false`.
  Runtime enforcement points remain the MCP scope table
  (`src/mcp.mjs` `TOOL_REQUIRED_SCOPE`: `mcp:read`/`mcp:write`/
  `bridge:control`), operator-token routes, and Khaled-only deploy —
  the matrix is the documented policy those points must match.
- `templates/` — `verdict-v1.json`, `task-envelope.json`,
  `handoff.md`, `incident.md`. Borrowed patterns (ideas only, no
  copied code/text): Temporal/LangGraph structured handoff + HITL,
  Zod-style strict schema validation, Rekor-style hash-chain +
  external checkpoint, LiteLLM per-key scoped access. See
  `docs/OSS-PATTERN-ADOPTION.md`.

## Structured verdict v1 (`src/verdict.mjs`)
Agents that can emit structure should end with a `verdict_version: 1`
object (template above). Once the marker appears, validation is
strict and fail-closed in `detectFalseSuccessOutput`: malformed,
`failed`/`blocked` (needs `error.code`), `unknown`, `succeeded`
without evidence, or unknown keys all reject. A valid `succeeded`
still passes through the full legacy classifier scan — the gate only
adds rejections, never approvals. Plain prose without the marker is
unchanged. This is the exit path from regex shape accretion: new
agents adopt the schema instead of adding classifier rows.

## Audit hash-chain (`src/audit-chain.mjs`)
`audit_events` and `oauth_audit_events` rows now carry `prev_hash` +
`entry_hash = SHA256(prev_hash || canonical(entry))` (sync SHA-256,
pinned against `crypto.subtle`). `verifyAuditChain()` recomputes the
retained ≤1000-row window: edited rows and deleted middle rows break
the chain. Honest limits: legacy pre-chain rows are counted, not
verified; tail truncation is detectable only against an externally
checkpointed head — `listAudits` exposes `chain.head_hash` for
checkpointing to GitHub/Notion. Retention is still a rolling window,
not an archive.

## Secret-scope residuals & workflow_dispatch prep
- `GITHUB_DISPATCH_TOKEN`: legacy `repository_dispatch` needs a
  Contents:write-capable token. Prep landed: set
  `GITHUB_DISPATCH_MODE=workflow_dispatch` (optional
  `GITHUB_DISPATCH_REF`, default `main`) and the Worker calls the
  Actions workflow-dispatch endpoint, which needs only Actions:write
  on a fine-grained token. The workflow now accepts
  `idempotency_key`/`lease_token`/`mode` inputs and treats a
  workflow_dispatch carrying job key+lease as a bridge job (reports
  back). Default mode is unchanged; Khaled issues the narrower token
  and flips the env — no code change needed then.
- `CF_WEBHOOK_SHARED_SECRET` residuals (names only): daemon bearer,
  GitHub Actions runner callback secret, internal MCP token. Narrowing
  already landed earlier (daemon scope `mcp:read`/`mcp:write`,
  `bridge:control` master/OAuth only, OpenClaw needs
  `OPENCLAW_API_TOKEN`). Per-purpose tokens landed in code
  (`src/scoped-tokens.mjs`): optional `BRIDGE_DAEMON_TOKEN` (daemon
  surface) and `BRIDGE_JOB_CALLBACK_TOKEN` (job claim/heartbeat/
  complete/status for daemon + runner). When a purpose token is
  configured, only it authorizes that purpose and the shared secret
  is rejected there; unset keeps legacy behaviour, so Khaled issues
  values and flips each purpose independently — no code change then.
  Internal split landed in the mesh union: `BRIDGE_INTERNAL_DO_TOKEN`
  (Worker→DO), `BRIDGE_INTERNAL_MCP_TOKEN` (static MCP),
  `BRIDGE_MESH_RELAY_TOKEN` (`/mesh/relay`), plus distinctness
  fail-closed, `SCOPED_TOKENS_STRICT=1` legacy kill-switch, and
  author-labelled replies on every channel. Full table + mesh
  protocol: `docs/scoped-tokens-and-mesh.md`.
