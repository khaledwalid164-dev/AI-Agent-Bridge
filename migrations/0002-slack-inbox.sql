CREATE TABLE IF NOT EXISTS slack_inbox (
  event_id TEXT PRIMARY KEY,
  event_json TEXT NOT NULL CHECK (json_valid(event_json)),
  received_at INTEGER NOT NULL
);
