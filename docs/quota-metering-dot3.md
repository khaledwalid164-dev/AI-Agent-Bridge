# Quota metering, DOT-3 reader, staging, migrations (ExecB wave)

Code-only wave on `4847d9d`. Production stays on deployed `014b835`;
nothing here deploys, renames, or changes visibility. `$0`, secret
names only.

## DOT-3 named reader

`BridgeState.quotaMeteringSnapshot()` and `status().quota_metering`
expose aggregated `rows_read` / `rows_written` / `queries`:

- `totals_since_boot`, `totals_utc_today`
- `by_scope`: named entry points (`status`, `claimNextJob`,
  `completeJob`, `failJob`, `pruneExpired`, `listAudits`,
  `recordHopTelemetry`, `reconcileAlarm`, `alarm`, `routeEmail`,
  `releaseEmail`, `enqueue`, `jobStatus`, `listJobs`,
  `recordTelegramUserActivity`, `constructor`, `unscoped`)
- `by_label`: SQL verb:table (`select:jobs`, `insert:audit_events`, …)

Implementation: `src/metering.mjs` wraps `ctx.storage.sql.exec` once
and reads each cursor's own `rowsRead`/`rowsWritten` after
consumption (ignored cursors finalize on a microtask). Aggregation is
in-memory only — metering and sampling issue **zero SQL**, so DOT-3
verification cannot burn the quota it measures. Honest limits:

- Counters reset on Durable Object eviction/reconstruction.
  `instance_id` + `since_boot_at` delimit the window; DOT-3 must
  sample deltas within one instance lifetime (two `bridge_status`
  reads, same `instance_id`, subtract).
- Durable per-query persistence was rejected: it adds a rows-written
  per query to account for rows-read.
- If the platform object refuses the `exec` assignment, the snapshot
  reports `metering_installed: false` instead of crashing or faking
  numbers. Local `node:sqlite` rigs have no cursor `rowsRead`; the
  fallback counts returned rows and sets
  `rows_read_source: "returned_rows_fallback"`.

DOT-3 procedure (post-deploy, Khaled-approved deploy only): read
`bridge_status`, run the agreed probe set, read again, diff
`by_scope`. A scope whose rows-read grows faster than its job count
is the next quota suspect — that attribution did not exist during
the 2026-12-12 outage.

## EXPLAIN audit (seeded local SQLite, `ANALYZE`, 3000 jobs)

| Path | Plan after this wave | Verdict |
|---|---|---|
| `claimNextJob` select | `SEARCH jobs USING INDEX jobs_status_updated_key` ×2 branches | **Was `SCAN jobs` + temp B-tree** (every job row per daemon poll). Rewritten as queued/retry_wait indexed branches, semantics unchanged, regression-tested. |
| `status()` job counts | `SCAN jobs USING COVERING INDEX` | Reads one index entry per job; bounded by existing 60s cache + mutation invalidation. Durable aggregated counters rejected (write per mutation, drift risk); revisit only if metering shows `status` dominating. |
| `status()` email join | `SEARCH email_send_log USING INDEX email_send_log_provider_sent` | OK, 15s cached. |
| `listAudits(eventType)` count+page | `SEARCH audit_events USING INDEX idx_audit_event_seq` | Was full scan; new `(event_type, seq)` index. |
| `recordHopTelemetry` trim | PK head-trim `DELETE … ORDER BY seq ASC LIMIT excess` | OK, exact rolling window. |
| `pruneExpired` audit window | PK range `DELETE seq < (1000th-newest)` | Was `NOT IN (SELECT … LIMIT 1000)` scan. |
| `pruneExpired` jobs/inbound/slack/email | Index range searches | OK. |
| `pruneExpired` hitl/telegram_user_events/etc | `SCAN` (hourly, throttled) | Accepted: small/retention-bounded tables; extra indexes would tax every insert. Metering `by_label` will prove or refute. |
| `reconcileAlarm` MIN candidates | Covering-index `SEARCH` | OK (2026-12-12 fixes hold). |
| lease sweep | `SEARCH jobs USING INDEX jobs_lease` | OK. |

## Audit aggregation

`audit_events` remains a capped (1000) exact window with
`audit_total_ever` as the durable aggregated counter (persisted every
32 events, reconstructed from `MAX(seq)`), security-event coalescing
(60s), and now metering attribution under `recordHopTelemetry`.
No per-event counter table was added: each would be another
rows-written on the hottest path.

## Migrations

- Strict numeric order `0001`→`0008` (`MIGRATION_ORDER` in
  `src/worker.mjs`, test-asserted against `migrations/` on disk).
  Previously `0005`/`0006` ran before the `0004` marker and the
  `0007` import was misnamed `migrations0005`.
- Applied stamp in `bridge_meta.migrations_applied`: reconstruction
  skips the eight DDL files (one indexed read instead of eight DDL
  execs per cold start). Stamp loss re-runs everything; files stay
  idempotent (`IF NOT EXISTS` / `INSERT OR IGNORE`), data preserved —
  both directions regression-tested.
- Column guards (`PRAGMA table_info` + conditional `ALTER`) still run
  every construction; SQLite has no `ADD COLUMN IF NOT EXISTS`.
- `OAuthState.initOAuthSchema` still runs per construction (both DO
  classes); metering now attributes it under `constructor` so its
  real cost is measurable before optimizing blind.

## Staging + config portability

`wrangler.jsonc` gains `env.staging` (`ai-agent-bridge-staging`,
own Durable Object namespaces/state/quota, same classes/migrations,
traces + invocation logs off). Production vars/defaults are
unchanged. Staging ID vars are the literal `STAGING_NOT_CONFIGURED`:
empty strings would fall through to hardcoded production defaults
(`env.SLACK_CHANNEL_ID || '<prod channel>'` in ingress/reply code)
and silently point staging at production channels. Secrets are
per-environment in Cloudflare and none are configured here, so
staging fails closed until Khaled sets its own (names only, never
values in repo/chat). Deploying staging is Khaled/Codex only, like
production; this wave does not deploy.

Remaining hardcoded production defaults (env-first, default
preserved deliberately): Slack channel in `src/ingress.mjs` /
`src/reply-delivery.mjs`, worker origin in `src/oauth-mcp.mjs`,
endpoint defaults in several `scripts/*.mjs` (most already honor
`BRIDGE_WORKER_URL`). Removing defaults is a separate decision:
it would break production if a var is ever missing.

## WebSocket hibernation

Already hibernatable before this wave (`ctx.acceptWebSocket` +
`setWebSocketAutoResponse('ping','pong')` + `getWebSockets('daemon')`
stale sweep). Added: `serializeAttachment({role, connected_at})` so
a woken instance can identify daemon sockets, and `webSocketError`
rearming offline deadlines exactly like `webSocketClose`.

## Monolith note

`src/worker.mjs` is ~4k lines (BridgeState + OAuthState + trigger
DDL). This wave extracts only metering (`src/metering.mjs`) — the
seam with a testable pure contract. Splitting BridgeState further
without a behavior-preserving harness per subsystem would trade a
readability problem for a correctness risk; metering scopes now
show which subsystems actually cost quota, which is the evidence a
future split should be based on.
