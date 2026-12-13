# Security mapping: ASVS IDs + verified rate-limit matrix (SPEC-4 step 1 / SPEC-6 step 1)

ASVS references are **IDs + own words + link only** (CC BY-SA text is
not copied): https://github.com/OWASP/ASVS . Gaps are marked gap.
Verified at base `40b3e00` by reading code; every "present" row names
the enforcing code. Secret **names only** — no values.

## Verified rate limits (SPEC-6 step 1)

| Surface | Present? | Key | Threshold / window | Retry-After | Enforcing code |
|---|---|---|---|---|---|
| PIN consent attempts | yes, escalating lockout | IP + client_id bucket | 5 failures -> 60s, 8 -> 300s, 10 -> 900s lockout; 15 min window | yes, 429 | `src/worker.mjs` `checkOAuthPinRateLimit`/`recordOAuthPinFailure` (OAUTH_PIN_WINDOW_MS), called from `src/oauth-mcp.mjs` authorize POST |
| `/oauth/register` (DCR) | yes | IP bucket + global | 20/bucket and 60/global per 10 min; client cap 100 (`MAX_OAUTH_CLIENTS`) | yes, 429 | `src/worker.mjs` `registerOAuthClient` (OAUTH_REG_*), `src/oauth-mcp.mjs` register handler |
| OAuth authorize GET | yes | IP bucket + global | 30/bucket and 300/global per 10 min | yes, 429 | `src/worker.mjs` `checkOAuthAuthorizeRate`, `src/oauth-mcp.mjs` authorize GET |
| CIMD fetch | bounded, not rate-limited per client | n/a | 64 KiB cap, 5 s timeout, no redirects, SSRF-checked | n/a | `src/oauth-mcp.mjs` CIMD resolve (`CIMD_MAX_BYTES`, `CIMD_TIMEOUT_MS`); per-client throttle + cache = SPEC-6 step 2 gap |
| Queue backpressure (`/inbox`, `/a2a`, webhooks) | yes (queue cap, not per-actor rate) | global queue | `MAX_QUEUED_JOBS` (default 50) -> 429 | yes, 30 s | `src/ingress.mjs` dispatch paths |
| Telegram non-owner users | yes | per user | see code | 429 path in ingress | `src/ingress.mjs` N137 per-user limit |
| MCP tool calls | gap: scope-gated, no per-actor rate limit found at base | n/a | — | — | `src/mcp.mjs` `TOOL_REQUIRED_SCOPE` only |
| Webhook ingress flood shed | gap: signature/HMAC + queue cap only | n/a | — | — | `src/ingress.mjs`; SPEC-6 step 2 candidate |
| Daemon claim/heartbeat | gap: lease-fenced, no rate limit found at base | n/a | — | — | lease expiry in `src/worker.mjs` alarm |
| Operator routes | gap: master-token gated, no rate limit found at base | n/a | — | — | `BRIDGE_MASTER_TOKEN` (name only) routes |

Conclusion vs the two disagreeing historical claims: PIN/DCR/authorize
limits **are** present and persisted in DO SQLite (survive eviction);
CIMD per-client throttle, MCP per-actor, webhook flood shed, daemon
and operator rate limits are **proven gaps** for SPEC-6 step 2.
Cloudflare-edge limits, if any, are unverified-outside-repo and are
not relied on in any claim.

## SPEC-4 tightenings landed in this wave (step 2, no new secret values)

- OAuth omitted scope now defaults to `mcp:read` only (was
  `mcp:read mcp:write offline_access`): `src/oauth-mcp.mjs`
  `DEFAULT_SCOPE`. Explicit scope requests are unchanged.
- `/webhooks/email` sender+allowlist is unconditional: a payload with
  no sender fields is rejected 403 (former hole): `src/ingress.mjs`.

Still open (SPEC-4): route x credential-class matrix test (A-01/A-11),
webhook repo/workspace/team source allowlists, per-purpose scoped
tokens + mandatory `OPENCLAW_API_TOKEN` (values/flip = Khaled alone),
coarse 3-scope MCP buckets (`mcp:read` bundles audit + Telegram PII;
`mcp:write` bundles any-target dispatch) — target is never published
as actual; see `registry/access-matrix.json`.

## ASVS ID mapping (own words)

| ASVS ID | Own-words topic | Bridge surface / test or gap |
|---|---|---|
| V2.2 | Anti-automation / credential-stuffing defenses | PIN lockout + DCR/authorize limits above |
| V4.1 | Access control enforced server-side, deny by default | `src/registry.mjs` `canAccess`, `src/mcp.mjs` scope table; A-01 matrix gap |
| V4.2 | Least privilege per function | OAuth default read-only (this wave); scope-split gap |
| V7.1 | Security event logging without secrets | audit hash-chain, denial auditing; redaction corpus gap A-07 |
| V13.1 | API input validation / resource limits | payload cap, CIMD caps, queue cap above |
| V14.2 | Dependency / supply-chain integrity | `docs/supply-chain.md` (SLSA ~L1 honest ceiling) |
