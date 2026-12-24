---
name: offline-sync-outbox
version: "1.0.0"
license: MIT
description: "Builds durable FIFO offline sync outboxes with pinned destination identity, strict ACK validation, quarantine-before-advance, persistent Retry-After backoff, and pruned-floor gap detection. Use when replicating events or chat state across offline or reconnecting agents."
requires:
  bins: ["node"]
  env: []
---

# Offline Sync Outbox

Durable store-and-forward pattern for peers that go offline, reconnect, and must replay events in strict order without losing, duplicating, or misdirecting state. Extracted from `AI-Agent-Bridge` sync catch-up and quota-guard modules (`src/sync-catchup.mjs`, `src/do-quota-guard.mjs`).

## When to Use

- When an agent, local daemon, or chat client can be offline while events continue to be produced.
- When events must be delivered strictly in FIFO order to one specific peer or destination identity.
- When receivers can fail, rate-limit (`429`), prune history, or acknowledge partially.
- When replaying after a long gap must detect missing history instead of silently skipping it.

## Do NOT

- Do NOT advance the outbox cursor before the receiver's ACK is strictly validated.
- Do NOT accept a bare `200 OK`, empty body, or mismatched destination as proof of delivery.
- Do NOT resend a quarantined or ambiguous item as if it were a fresh event.
- Do NOT store destination identity only in mutable configuration; pin it with the outbox item.
- Do NOT ignore `Retry-After` or convert it to a tight loop. Persist the deadline across restarts.
- Do NOT silently restart at the latest cursor when the receiver's pruned floor is ahead of your cursor.
- Do NOT depend on wall-clock ordering or sort by client timestamps; use monotonic sequence numbers.

## Core Invariants

1. **FIFO durable queue:** Persist each event with an auto-incrementing sequence id (`seq`) and a stable event id. Delivery and ACK advance one cursor in order; never parallelize ahead of the cursor.
2. **Pinned destination identity:** Store `destination_id` (workspace/peer/device fingerprint) on the outbox row and send it on every request. Reject configuration changes or replies from a different destination.
3. **Strict ACK validation:** An ACK must match `(event_id, seq, destination_id)`, carry the expected schema/version, and confirm receipt idempotently. Validate shape and signature/scope before advancing.
4. **Quarantine-before-advance:** If an item fails validation, retries are exhausted, or the payload is suspect, copy it to a quarantine table with the rejection reason **before** advancing the cursor. Never drop it or permanently block unrelated diagnostics.
5. **Persistent `Retry-After` backoff:** On `429`/`503` or an explicit `Retry-After`, persist `retry_at` and reason in SQLite/blob storage. Resume after the deadline even across process restarts; use bounded exponential backoff with jitter otherwise.
6. **Pruned-floor gap detection:** The receiver reports its oldest retained cursor/floor. If your cursor is below the pruned floor, stop and surface a gap report (missing range, requested snapshot/resync) instead of jumping forward silently.

## Reference Schema

```sql
CREATE TABLE sync_outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  destination_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending', -- pending | in_flight | quarantined
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,
  last_error TEXT
);
CREATE TABLE sync_cursor (
  destination_id TEXT PRIMARY KEY,
  acked_seq INTEGER NOT NULL DEFAULT 0,
  pinned_floor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE sync_quarantine (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  payload TEXT NOT NULL,
  quarantined_at INTEGER NOT NULL
);
```

## Explore -> Act -> Verify

1. **Explore:** Identify the producer, durable store, current cursor, receiver ACK contract, and whether history is pruned. Check existing retry handling for in-memory-only timers.
2. **Act:** Add the outbox/cursor/quarantine tables, include `destination_id` in every envelope, implement strict ACK matching, move invalid items to quarantine before advancing, persist `retry_at` from `Retry-After`, and compare cursor against the receiver's pruned floor on reconnect.
3. **Verify:**
   - Simulate offline enqueue of 100 events, reconnect, and assert exact sequence `1..100`.
   - Inject a wrong-destination ACK and a malformed ACK; assert cursor does not advance.
   - Force a quarantine path; assert the item is copied with reason before cursor advance.
   - Trigger `429 Retry-After`, restart the process, and assert no send occurs before the persisted deadline.
   - Set the receiver's pruned floor above the cursor; assert an explicit gap report and no silent jump.

## Failure Handling Notes

- Keep `in_flight` items recoverable: on restart, re-check with the receiver by `event_id` before resending.
- Cap page reads and payload bytes (UTF-8 byte length, not character count) so catch-up cannot blow free-tier read limits.
- Make ACK processing idempotent; duplicate ACKs must be harmless no-ops.
- Log counts and sequence ranges, never message contents or credentials.
