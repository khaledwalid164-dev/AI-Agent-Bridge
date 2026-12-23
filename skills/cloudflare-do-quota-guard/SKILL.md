---
name: cloudflare-do-quota-guard
version: "1.0.0"
license: MIT
description: "Protects Cloudflare Durable Object SQLite free-tier row budgets using O(1) trigger counters, quota-aware exponential backoff, keyset pushdown pagination, and UTF-8 response byte caps. Use when optimizing Cloudflare DO SQLite reads, writes, or alarms."
requires:
  bins: ["node"]
  env: []
---

# Cloudflare DO Quota Guard

Production SQLite row-budget protection extracted from `src/do-quota-guard.mjs` and `src/sync-catchup.mjs`.

## When to Use
- When running stateful queues, chat logs, or dashboards on Cloudflare Durable Objects SQLite free tier (limited `rowsRead` / `rowsWritten` per UTC day).
- When `SELECT COUNT(*)` or `OFFSET` pagination causes daily quota exhaustion spikes.
- When catch-up JSON payloads risk breaching client or Worker message byte limits (e.g., 256 KiB).

## Do NOT
- Do NOT run full-table `SELECT COUNT(*) FROM jobs GROUP BY status` on hot `/status` or alarm paths.
- Do NOT use `OFFSET` pagination on append-only logs; always push down a keyset predicate (`WHERE seq > ? ORDER BY seq ASC LIMIT ?`).
- Do NOT slice paginated JSON arrays by character count instead of UTF-8 byte length (multibyte Arabic/emoji text overflows 256 KiB limits).
- Do NOT write throttle timestamps on idle alarms that performed zero work.
- Do NOT retry immediately after a quota-exhausted error; shed non-critical routes while protecting `CRITICAL_ROUTE_CLASSES`.

## Core Pattern
1. **O(1) Trigger-Maintained Counters:** Maintain `job_status_counts(status, n)` via `AFTER INSERT`, `AFTER DELETE`, and `AFTER UPDATE OF status` triggers (`JOB_STATUS_COUNTS_DDL`). Reconcile only on bootstrap when empty.
2. **Quota Backoff & Reserve Ratio:** Detect exhaustion via `isQuotaExhaustedError(err)`, compute jittered backoff via `computeQuotaBackoffMs(attempt)`, and reserve `DEFAULT_QUOTA_RESERVE_RATIO` (`0.15`) for critical routes (`sync`, `complete`, `fail`, `heartbeat`, `health`).
3. **Coalesced Writes & Retention:** Coalesce low-priority stats/telemetry (`DEFAULT_USER_STATS_COALESCE_MS`, `DEFAULT_TELEMETRY_COALESCE_MS`), compact audit extras (`compactAuditExtra`), and prune terminal rows per `RETENTION_POLICY`.
4. **Keyset + UTF-8 Byte Pagination:** Paginate sync catch-up payloads with `paginateCatchupByUtf8Bytes(...)` under `CATCHUP_MAX_JSON_BYTES` (`240 * 1024` bytes, leaving headroom under `262,144` bytes).

## Explore -> Act -> Verify
1. **Explore:** Search all DO SQL statements for `COUNT(*)`, `OFFSET`, unbounded `SELECT *`, and per-request metadata writes.
2. **Act:** Replace hot counts with `job_status_counts`, convert catch-up queries to keyset + UTF-8 byte caps, and guard idle alarms with no-op detection.
3. **Verify:** Run unit tests verifying:
   - Status counter stays exact across insert/update/delete transitions.
   - Multibyte UTF-8 payloads never exceed `245,760` serialized bytes.
   - Quota exhaustion triggers jittered backoff without starving `CRITICAL_ROUTE_CLASSES`.

## Reference Anchors
- `src/do-quota-guard.mjs` — `JOB_STATUS_COUNTS_DDL`, `ensureJobStatusCountsTable`, `reconcileJobStatusCounts`, `computeQuotaBackoffMs`, `RETENTION_POLICY`.
- `src/sync-catchup.mjs` — `CATCHUP_MAX_JSON_BYTES`, `utf8JsonByteLength`, `parseCatchupQuery`, `paginateCatchupByUtf8Bytes`.

## Thinking / Cache
- Cache status summaries with short TTL (`DEFAULT_JOBS_STATUS_TTL_MS`) so polling clients read in-memory snapshots at zero SQLite row cost.
