CREATE TABLE IF NOT EXISTS provider_health (
  provider TEXT PRIMARY KEY,
  success_count INTEGER NOT NULL DEFAULT 0,
  error_count INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms REAL NOT NULL DEFAULT 0,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS live_chat_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  harness TEXT NOT NULL,
  status TEXT NOT NULL,
  topic TEXT NOT NULL,
  message TEXT NOT NULL,
  peer_id TEXT NOT NULL DEFAULT 'edge',
  hlc_ms INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS peer_checkpoints (
  peer_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  hlc_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'online',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
