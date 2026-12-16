-- 0015: durable Telegram webhook inbox (Track C ack-fast).
-- Code-only until a Khaled re-pinned deploy; exact-'1'
-- TELEGRAM_DURABLE_INBOX default off, so this table stays empty
-- until Khaled enables it. One row per accepted update_id:
-- allowlist-sanitized payload (64KiB cap enforced in the DO method,
-- contact phone / payment charge ids never stored), claim lease via
-- status='processing' + next_attempt_at=lease expiry, bounded
-- attempts with backoff, dead_letter rows retained + audited 14d
-- (never silent loss). No secret values.
CREATE TABLE IF NOT EXISTS telegram_inbox (
  update_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'pending',
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- Alarm candidate MIN(next_attempt_at) and due-claim scans are index
-- range lookups on (status, next_attempt_at), never table scans
-- (2026-12-12 rows-read quota guard).
CREATE INDEX IF NOT EXISTS idx_telegram_inbox_due
  ON telegram_inbox(status, next_attempt_at);
