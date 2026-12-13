-- Subjects + consumer offsets (NATS JetStream / Kafka pattern).
-- Code-only until a Khaled re-pinned deploy; SUBJECT_ROUTER_ENABLED
-- exact-'1' default-off gates every BridgeState subject method, so
-- applying this migration alone changes no behaviour. Additive only:
-- mesh_envelopes (0010) is untouched. Secret VALUES never stored.
-- Rollback note: expand-contract — these tables are new and unread by
-- older code, so rollback is gate-off + optional DROP TABLE in a later
-- migration; no existing data is rewritten (irreversible only in that
-- published events would be lost if dropped, hence drop is manual).

CREATE TABLE IF NOT EXISTS event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  dedup_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  trace_id TEXT,
  published_at INTEGER NOT NULL,
  UNIQUE (subject, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_event_log_subject_seq ON event_log(subject, seq);

CREATE TABLE IF NOT EXISTS consumer_offsets (
  consumer TEXT NOT NULL,
  subject_pattern TEXT NOT NULL,
  offset_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (consumer, subject_pattern)
);

CREATE TABLE IF NOT EXISTS event_deliveries (
  consumer TEXT NOT NULL,
  seq INTEGER NOT NULL,
  deliveries INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending',
  visible_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (consumer, seq)
);
CREATE INDEX IF NOT EXISTS idx_event_deliveries_consumer_state ON event_deliveries(consumer, state, seq);

CREATE TABLE IF NOT EXISTS event_dlq (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  consumer TEXT NOT NULL,
  seq INTEGER NOT NULL,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  deliveries INTEGER NOT NULL DEFAULT 0,
  advisory TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (consumer, seq)
);
