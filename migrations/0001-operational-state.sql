PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES tasks(id),
  correlation_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'PENDING', 'ACKNOWLEDGED', 'IN_PROGRESS', 'REVIEW', 'COMPLETED',
    'FAILED', 'BLOCKED', 'CANCELLED', 'WAITING_FOR_APPROVAL'
  )),
  envelope TEXT NOT NULL CHECK (json_valid(envelope)),
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tasks_by_correlation ON tasks (correlation_id, updated_at);

CREATE TABLE IF NOT EXISTS inbound_events (
  transport TEXT NOT NULL,
  event_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (transport, event_id)
);

CREATE TABLE IF NOT EXISTS task_messages (
  message_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  envelope TEXT NOT NULL CHECK (json_valid(envelope)),
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
  effect_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  status TEXT NOT NULL DEFAULT 'READY' CHECK (status IN (
    'READY', 'IN_FLIGHT', 'DELIVERED', 'UNKNOWN', 'FAILED', 'CANCELLED'
  )),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
  due_at INTEGER NOT NULL,
  lease_until INTEGER,
  provider_reference TEXT
);

CREATE INDEX IF NOT EXISTS outbox_due ON outbox (due_at, effect_id) WHERE status = 'READY';

CREATE TABLE IF NOT EXISTS audit_events (
  seq INTEGER PRIMARY KEY,
  task_id TEXT REFERENCES tasks(id),
  event_type TEXT NOT NULL,
  source TEXT NOT NULL,
  detail TEXT NOT NULL CHECK (json_valid(detail)),
  recorded_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bridge_control (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('PAUSED', 'RUNNING', 'STOPPED'))
);
INSERT OR IGNORE INTO bridge_control (id, mode) VALUES (1, 'PAUSED');
