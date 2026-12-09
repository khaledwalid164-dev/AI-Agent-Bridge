PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS client_profiles (
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  preferred_name TEXT,
  preferred_model TEXT,
  first_use_notified_at INTEGER,
  onboarding_stage TEXT NOT NULL DEFAULT 'new',
  digest_enabled INTEGER NOT NULL DEFAULT 1,
  digest_cadence_hours INTEGER NOT NULL DEFAULT 24,
  timezone_offset_min INTEGER NOT NULL DEFAULT 0,
  last_digest_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id)
);

CREATE TABLE IF NOT EXISTS client_plans (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  title TEXT NOT NULL,
  task_prompt TEXT NOT NULL,
  cadence_minutes INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  last_run_at INTEGER,
  last_summary TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS client_memory_notes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  memory_type TEXT NOT NULL CHECK(memory_type IN ('episodic','semantic','procedural')),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  confidence_score REAL NOT NULL DEFAULT 0.7,
  trust_level INTEGER NOT NULL DEFAULT 1,
  is_verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE VIRTUAL TABLE IF NOT EXISTS client_memory_fts USING fts5(
  content,
  content='client_memory_notes',
  content_rowid='rowid'
);

CREATE TRIGGER IF NOT EXISTS client_memory_notes_ai AFTER INSERT ON client_memory_notes BEGIN
  INSERT INTO client_memory_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS client_memory_notes_ad AFTER DELETE ON client_memory_notes BEGIN
  INSERT INTO client_memory_fts(client_memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS client_memory_notes_au AFTER UPDATE ON client_memory_notes BEGIN
  INSERT INTO client_memory_fts(client_memory_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO client_memory_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TABLE IF NOT EXISTS sent_digests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  summary TEXT NOT NULL,
  sent_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS client_plans_due ON client_plans(status, next_run_at);
CREATE INDEX IF NOT EXISTS client_plans_user ON client_plans(user_id, chat_id, status);
CREATE INDEX IF NOT EXISTS client_memory_notes_user ON client_memory_notes(user_id, chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS client_memory_notes_hash ON client_memory_notes(user_id, chat_id, content_hash);
CREATE INDEX IF NOT EXISTS sent_digests_user ON sent_digests(user_id, chat_id, sent_at DESC);
