CREATE TABLE IF NOT EXISTS telegram_chat_context (
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  summary_text TEXT NOT NULL DEFAULT '',
  recent_turns_json TEXT NOT NULL DEFAULT '[]',
  active_tasks_json TEXT NOT NULL DEFAULT '[]',
  media_refs_json TEXT NOT NULL DEFAULT '[]',
  turn_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id)
);

CREATE INDEX IF NOT EXISTS idx_telegram_chat_context_expires ON telegram_chat_context(expires_at);
