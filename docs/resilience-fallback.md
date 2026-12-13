# Resilience / fallback coverage

Executor B world-class resilience wave (2026-12-13), on top of `92f07b3`.
Code-only; production remains pinned at `014b835` until a joint re-pin
deploy. Patterns are architecture borrowings only (no source copied):
circuit breaker with half-open probe + escalating ejection
(Resilience4j / Polly / Envoy outlier-ejection shape), tamper-evident
audit hash-chain (Sigstore Rekor / Certificate Transparency log shape,
without a Merkle tree), degraded-mode health derivation (Kubernetes
readiness / Envoy degraded-state shape).

## Fallback coverage per subsystem (audited)

| Subsystem | Fallback / bound in place | Worst case | Gap closed this wave / remaining |
|---|---|---|---|
| Mesh providers (`llm-mesh`) | Task-class cascades, $0 cost gate, per-provider timeout bounded by cascade deadline, 429/backoff retries, EWMA ordering, cooldown ejection | All providers cooling → previously an empty cascade with a misleading "no keys configured" error | **Closed:** exactly one half-open probe (earliest ejection expiry), escalating cooldown 30s→15min by consecutive-failure streak, honest circuit-open error. Remaining: probe admission is per-cascade, not a cross-request single-flight lock |
| Cloud executor / council | Antigravity → Gemini → mesh → Workers AI ladders, `fallback:false` no-impersonation, council bulkhead of 2 advisors + synthesis fallback to primary draft | All cloud legs fail → chained error, job retry/dead-letter | No change needed this wave |
| Telegram media/links | Uniform 19.5MiB cloud cap, 100MiB reference queue, explicit `*_unreadable` markers, `fallback:false` agent binding, 429 retry budget, ambiguous-5xx no-retry | Oversized/unreadable media is queued or marked, never silently dropped or impersonated | No change needed this wave |
| Email | Provider leases, daily caps, inflight bulkheads, 16min rate-limit cooldown, primary→Instinct webhook fallthrough | All providers capped/cooling → `routeEmail` returns null | **Closed (visibility):** status health reports `email_all_providers_unavailable` / `email_provider_unavailable`. Remaining: no durable reply outbox (see below) |
| Slack / Notion / GitHub / Linear ingress | HMAC/signature verification, inbound dedupe tables, bounded bodies, master/daemon/public status tiers | Bad signature → 401; duplicate delivery → deduplicated | No change needed this wave |
| DO quota / alarm | Rows-read metering (DOT-3), status caches, past-candidate alarm backoff 60s→15min, indexed MIN() candidates, prune bounds | Quota exhaustion → alarm backoff instead of 1s reschedule loop | **Closed (visibility):** degraded health derives from already-read rows, zero extra SQL per poll |
| Daemon | Full-jitter reconnect backoff, heartbeat lease fencing, WS bulkhead (`MAX_DAEMON_WS`), cloud failover after 20s unclaimed | Laptop offline → cloud fallback or queued-work degraded reason | **Closed (visibility):** `queued_work_without_daemon` health reason |
| OAuth | PIN/register rate limits, token family revocation, bounded audit window | Credential stuffing → lockout buckets | **Closed:** OAuth audit rows are hash-chained like bridge audit rows |
| GitHub `repository_dispatch` | Lease-token + payload-size bounds, target allowlist, 15s timeout; dispatch failure falls through to Gemini/Workers AI for Goose | Dispatch accepted but runner never callbacks → job lease expiry/retry path | Remaining: no dispatch retry with idempotency key beyond the job lease; a lost dispatch relies on lease expiry |
| Audit log | Rolling 1000-row window, total-ever counter, coalesced security events | Row edited/deleted/reordered → previously undetectable | **Closed:** SHA-256 hash-chain (`prev_hash`/`entry_hash`), `verifyAuditWindow()`, master-only `GET /admin/audits?verify=1`; bridge detail now redacted + bounded to valid JSON like the OAuth path. Remaining: first retained row after trim anchors on its stored `prev_hash` (predecessor pruned); legacy rows verify as a prefix |
| Structured verdicts | Shared false-success classifier + SQL trigger backstop | Privileged job returns `{"verdict":"maybe"}` or conflicting verdicts → previously read as success | **Closed (narrow):** privileged modes fail closed on present-but-unknown or conflicting structured verdicts. Remaining: absent verdict envelope (prose/code) still valid by design — requiring one would break existing privileged completions |
| Reply delivery / outbox | Telegram chunk retry budget, Slack/email fallthrough, delivery recording | Worker crash mid-delivery → reply may be lost; `outbox` table exists in migration 0001 but no writer/reader uses it | **Remaining (largest):** durable outbox wiring for reply delivery is not implemented; delivery is direct with bounded retries |

## Circuit breaker semantics

- `provider_health.consecutive_failures`: failure increments, success
  resets (a success after failures writes through the 30s coalesce
  window so a recovered provider is not kept ejected on stale state).
- Cooldown on failure: `providerCooldownMs(streak)` = 30s, 60s, 120s,
  … capped at 15min. First failure is exactly the previous flat 30s.
- Ordering: healthy providers by latency EWMA; if none healthy,
  exactly one half-open probe — the earliest-expiring ejection.
  Cooled peers are never stampeded.
- If the probe cannot run (unconfigured/cost-excluded) while keyed
  providers are cooling, the cascade error says so
  (`cooling down (circuit open): …`) instead of claiming no keys exist.

## Degraded-mode health

`status().health = { state, degraded, reasons }`, state one of
`ok | degraded | paused | stopped`. Reasons: `control_paused`,
`control_stopped`, `queued_work_without_daemon`,
`dead_letter_present`, `email_all_providers_unavailable`,
`email_provider_unavailable`. Derived purely from rows `status()`
already reads — zero extra SQL. The daemon-authorized `/status`
subset includes `health`; the public liveness response is unchanged.

## Audit hash-chain

Each `audit_events` / `oauth_audit_events` row stores
`prev_hash`/`entry_hash` where
`entry_hash = SHA-256(prev_hash, event_type, source, detail, recorded_at)`.
The hash is computed synchronously (`src/resilience.mjs`,
FIPS 180-4, verified against WebCrypto vectors) because audit writes
run inside `transactionSync`. The chain head is cached per DO
instance: one PK-descending read per cold start, zero extra SQL per
insert. Verification is operator-triggered only
(`verifyAuditWindow()`, `GET /admin/audits?verify=1`, master-only) —
never on status polls. `listAudits` and `status().recent_audits`
expose the hashes for external anchoring.
