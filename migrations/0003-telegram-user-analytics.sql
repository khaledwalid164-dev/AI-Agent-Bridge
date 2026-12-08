PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS telegram_users (
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  handle_masked TEXT NOT NULL DEFAULT 'unknown',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  active_days_count INTEGER NOT NULL DEFAULT 0,
  last_active_day TEXT,
  streak_days INTEGER NOT NULL DEFAULT 0,
  activity_status TEXT NOT NULL DEFAULT 'dormant'
    CHECK (activity_status IN ('always_active', 'regular', 'occasional', 'dormant')),
  preferred_formats_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id),
  CHECK (json_valid(preferred_formats_json) OR preferred_formats_json IS NULL)
);

CREATE TABLE IF NOT EXISTS telegram_user_interests (
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  topic TEXT NOT NULL,
  category TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id, topic),
  FOREIGN KEY (user_id, chat_id) REFERENCES telegram_users(user_id, chat_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS telegram_user_events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('text', 'photo', 'voice', 'audio', 'video', 'video_note', 'document', 'sticker')),
  topics_json TEXT,
  created_at INTEGER NOT NULL,
  CHECK (json_valid(topics_json) OR topics_json IS NULL),
  FOREIGN KEY (user_id, chat_id) REFERENCES telegram_users(user_id, chat_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS telegram_users_last_seen ON telegram_users(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS telegram_users_activity ON telegram_users(activity_status, last_seen_at DESC);
CREATE INDEX IF NOT EXISTS telegram_user_interests_user_score ON telegram_user_interests(user_id, chat_id, score DESC);
CREATE INDEX IF NOT EXISTS telegram_user_interests_topic ON telegram_user_interests(topic);
CREATE INDEX IF NOT EXISTS telegram_user_events_user_created ON telegram_user_events(user_id, chat_id, created_at DESC);
CREATE INDEX IF NOT EXISTS telegram_user_events_media_type ON telegram_user_events(media_type, created_at DESC);

CREATE VIEW IF NOT EXISTS telegram_user_stats AS
SELECT activity_status, COUNT(*) AS user_count, SUM(message_count) AS total_messages,
       AVG(message_count) AS avg_messages_per_user, SUM(active_days_count) AS total_active_days,
       AVG(streak_days) AS avg_streak_days
FROM telegram_users
GROUP BY activity_status;
