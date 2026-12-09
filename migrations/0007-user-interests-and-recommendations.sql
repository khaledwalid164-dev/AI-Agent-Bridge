-- Idempotent schema for user preferences, cross-channel interests, and proactive recommendations.
CREATE TABLE IF NOT EXISTS user_preferences (
  channel TEXT,
  user_id TEXT,
  display_name TEXT,
  language TEXT,
  preferred_channel TEXT,
  preferred_format TEXT DEFAULT 'concise',
  proactive_opt_in INTEGER DEFAULT 1,
  quiet_hours_utc TEXT,
  muted_topics_json TEXT DEFAULT '[]',
  updated_at TEXT,
  PRIMARY KEY (channel, user_id)
);
CREATE TABLE IF NOT EXISTS cross_channel_interests (
  channel TEXT,
  user_id TEXT,
  topic TEXT,
  category TEXT,
  score REAL DEFAULT 1.0,
  hit_count INTEGER DEFAULT 1,
  confidence REAL DEFAULT 0.5,
  source TEXT,
  sentiment TEXT DEFAULT 'like',
  last_seen_at TEXT,
  PRIMARY KEY (channel, user_id, topic)
);
CREATE TABLE IF NOT EXISTS proactive_recommendations (
  id TEXT PRIMARY KEY,
  channel TEXT,
  user_id TEXT,
  topic TEXT,
  category TEXT,
  title TEXT,
  suggestion_text TEXT,
  reason TEXT,
  status TEXT DEFAULT 'queued',
  created_at TEXT,
  sent_at TEXT
);