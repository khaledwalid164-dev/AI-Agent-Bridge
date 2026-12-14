-- 0014: DO-backed Telegram album buffer (expand-do-album).
-- Code-only until a Khaled re-pinned deploy; both exact-'1' gates
-- (TELEGRAM_ALBUM_AGGREGATION + TELEGRAM_ALBUM_DO_BUFFER) default
-- off, so this table stays empty until Khaled enables them.
-- One row per buffered album generation: sanitized bounded items
-- (payload_json hard cap 128KiB enforced in the DO method), fixed
-- flush_at from the first item, claim lease via status='flushing'
-- + flush_at=lease expiry, bounded attempts, dead_letter rows
-- retained for review (never silent loss). No secret values.
CREATE TABLE IF NOT EXISTS telegram_album_buffer (
  album_key TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'buffered',
  flush_at INTEGER,
  item_count INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Alarm candidate MIN(flush_at) and due-claim scans are index
-- range lookups on (status, flush_at), never table scans
-- (2026-12-12 rows-read quota guard).
CREATE INDEX IF NOT EXISTS idx_telegram_album_buffer_due
  ON telegram_album_buffer(status, flush_at);
