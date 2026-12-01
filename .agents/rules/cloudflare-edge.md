---
trigger: glob
globs: "src/**/*.mjs, wrangler.jsonc"
description: "Cloudflare Worker Free-tier & SQLite Durable Object invariants."
---

# Cloudflare Edge & SQLite Durable Object Rules

1. **Free-Tier Telemetry Lock:** Keep `observability.traces.enabled = false`, `observability.traces.persist = false`, and `observability.logs.invocation_logs = false` in `wrangler.jsonc`.
2. **Atomic Transactions:** Perform idempotency deduplication, `MAX_QUEUED_JOBS` admission checks, job claims, heartbeats, completions, and `audit_events` writes inside `this.ctx.storage.transactionSync(() => { ... })`.
3. **Monotonic Lease Fencing:** Always increment `lease_token` on claim (`claimNextJob` / `claimJobForCloud`) and reject stale completions or heartbeats with `409 Conflict`.
4. **Bounded Bodies & Diagnostics:** Enforce `32 KiB` body limits on all ingress endpoints; strip `#< CLIXML` blocks, ANSI escapes, and secrets before persisting up to `2,048` chars in `last_error` / `error_details`.
5. **Control Mode Gate:** Respect `PAUSED` and `STOPPED` strictly — never trigger `executeOnCloud` or `claimNextJob` unless `control_mode === 'RUNNING'`.
