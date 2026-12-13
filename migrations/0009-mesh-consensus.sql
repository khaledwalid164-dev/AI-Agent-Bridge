-- Decentralized mesh consensus (code-only, default-off behind
-- MESH_CONSENSUS_ENABLED=1): signed immutable envelopes + claim/dedup.
-- One row per envelope id; dedup_key is UNIQUE so a duplicate vote or
-- relay claim can never create a second counted copy. Indexes serve
-- correlation lookups and digest scans without full-table reads.
CREATE TABLE IF NOT EXISTS mesh_envelopes (
  id TEXT PRIMARY KEY,
  correlation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  origin TEXT NOT NULL,
  recipient TEXT,
  round INTEGER,
  lamport INTEGER NOT NULL DEFAULT 1,
  hop INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  dedup_key TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mesh_envelopes_correlation ON mesh_envelopes (correlation_id, kind, lamport);
CREATE INDEX IF NOT EXISTS mesh_envelopes_expires ON mesh_envelopes (expires_at);

CREATE TABLE IF NOT EXISTS mesh_claims (
  correlation_id TEXT NOT NULL,
  duty TEXT NOT NULL,
  agent TEXT NOT NULL,
  claimed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (correlation_id, duty)
);
CREATE INDEX IF NOT EXISTS mesh_claims_expires ON mesh_claims (expires_at);
