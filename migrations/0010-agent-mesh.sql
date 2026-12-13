-- Decentralized all-to-all agent mesh storage (code-only; applying this
-- migration is part of a Khaled-only re-pinned deploy, never automatic).
-- Secret VALUES are never stored here — env names only in code/docs.

CREATE TABLE IF NOT EXISTS agent_mesh_envelopes (
  from_agent TEXT NOT NULL,
  id TEXT NOT NULL,
  to_agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  correlation_id TEXT,
  seq INTEGER,
  hlc_ms INTEGER NOT NULL,
  hlc_counter INTEGER NOT NULL DEFAULT 0,
  ttl_hops INTEGER NOT NULL DEFAULT 0,
  payload_hash TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (from_agent, id)
);
CREATE INDEX IF NOT EXISTS idx_agent_mesh_envelopes_to ON agent_mesh_envelopes(to_agent, hlc_ms);
CREATE INDEX IF NOT EXISTS idx_agent_mesh_envelopes_expiry ON agent_mesh_envelopes(expires_at_ms);

CREATE TABLE IF NOT EXISTS agent_mesh_claims (
  task_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  hlc_ms INTEGER NOT NULL,
  hlc_counter INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_mesh_claims_expiry ON agent_mesh_claims(expires_at_ms);

CREATE TABLE IF NOT EXISTS agent_mesh_audit (
  seq INTEGER PRIMARY KEY,
  at_ms INTEGER NOT NULL,
  event TEXT NOT NULL,
  agent TEXT NOT NULL,
  envelope_id TEXT,
  detail TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_mesh_peers (
  peer_id TEXT PRIMARY KEY,
  vector_json TEXT NOT NULL DEFAULT '{}',
  digest_root TEXT,
  last_seen_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);
