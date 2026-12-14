# Telegram album buffer — DO-backed (gate-off)

Status: **CODE_ONLY_DEFAULT_OFF** (main-only; production pin
`014b835` unchanged; no live claim until a Khaled re-pinned deploy
+ canary). Team design vote 2026-12-14: gemini YES,
antigravity-cloud + workers-ai CONDITIONAL (128KiB payload cap,
indexed alarm candidate, no-loop proof, late-item/claim tests,
dead-letter not silent) — all conditions are proof tests in
`test/expand-do-album-buffer.test.mjs`.

## Problem

Telegram delivers each `media_group` album item as its own update.
Expand-next aggregated them in isolate memory behind
`TELEGRAM_ALBUM_AGGREGATION=1` + `ctx.waitUntil`; an isolate
eviction inside the window lost buffered items, so the gate stayed
default-off.

## Design

Both exact-`1` gates required: `TELEGRAM_ALBUM_AGGREGATION=1`
**and** `TELEGRAM_ALBUM_DO_BUFFER=1`. Either absent = previous
behaviour (per-item dispatch, or isolate buffer when only
aggregation is on).

- Ingress stores each item allowlist-sanitized + bounded in the
  BridgeState SQLite DO (`telegram_album_buffer`, migration
  `0014`): no contact phone, no charge ids, captions capped
  4000, entities capped, `payload_json` hard cap 128KiB enforced
  at the DO method, at most 10 items. Overflow / DO error falls
  through to per-item dispatch — never buffer-and-lose.
- First item fixes `flush_at` (window
  `TELEGRAM_ALBUM_WINDOW_MS` clamped 250..5000, default 1200);
  later items never extend it. Duplicate `message_id` deduped.
  No `waitUntil` needed; the webhook acks after the durable write.
- `reconcileAlarm` adds one indexed `MIN(flush_at)` candidate on
  `(status, flush_at)`. Due rows are cleared by the flush itself,
  so a past value cannot 1s-loop (2026-12-12 quota guard).
- DO `alarm()` claims due albums exactly once (status
  `buffered -> flushing` + 60s lease in `flush_at`, one
  transaction, batch ≤10) and dispatches ONE aggregated update
  (shared `buildAggregatedAlbumUpdate` shape with the isolate
  path). Success deletes the row. Failure requeues with
  exponential backoff (60s → 15min cap); after 5 attempts the row
  is retained as `dead_letter` + `telegram_album_dead_letter`
  audit, pruned only after 14 days. Buffered/flushing rows are
  never pruned. A retry after a partial dispatch dedupes on the
  job idempotency key `tg-<first update_id>`.
- Late item while a flush is in flight opens a new generation row
  and dispatches separately (honest); a duplicate of an in-flight
  `message_id` is deduped. Rows buffered before a gate flip still
  flush — accepted media is never stranded by config.
- Primary item is media-analyzed; other items travel as
  references in `payload.album.items` (same honest label as the
  isolate path). Stored payload retention is seconds (until
  flush), except dead-letter review rows (14d).

## Enable (Khaled, after re-pinned deploy)

Set both gate names to exact `1` on the Worker, send one real
album, prove: one dispatch, `payload.album.item_count` matches,
buffer table empty after flush, no alarm cadence change. Disable
by removing either gate; in-flight rows still flush once.
