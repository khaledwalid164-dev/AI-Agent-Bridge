-- Delivery outbox + executor identity (external review P0/P1,
-- 2026-12-13). Code-only until a Khaled re-pinned deploy; applying
-- this migration is part of that deploy, never automatic here.
-- No secret VALUES are stored — channel/target strings only, same as
-- jobs.reply_target already holds.

-- One durable delivery intent per (job, channel, part, content
-- fingerprint), written in the SAME transaction that saves the job
-- result. A crash after result-save leaves a recoverable 'pending'
-- row; 'ambiguous' (channel may have accepted, ack lost) is never
-- auto-resent — it waits for review. 'sent' is never resent.
CREATE TABLE IF NOT EXISTS delivery_outbox (
  id TEXT PRIMARY KEY,
  job_key TEXT NOT NULL,
  channel TEXT NOT NULL,
  part INTEGER NOT NULL DEFAULT 0,
  reply_target TEXT,
  content_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_status ON delivery_outbox(status, created_at);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_job ON delivery_outbox(job_key);

-- Who was asked vs who actually executed (intended agent, actual
-- provider/model/adapter, whether a fallback substituted). Recorded
-- at completion; a named agent silently replaced by another provider
-- becomes visible instead of indistinguishable.
CREATE TABLE IF NOT EXISTS job_executor_identity (
  job_key TEXT PRIMARY KEY,
  intended_agent TEXT,
  actual_provider TEXT,
  actual_model TEXT,
  adapter TEXT,
  execution_plane TEXT,
  fallback_used INTEGER NOT NULL DEFAULT 0,
  identity_mismatch INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL
);
