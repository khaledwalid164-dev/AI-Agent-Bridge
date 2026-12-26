-- Migration 0018: Drop duplicate single-column indexes and add missing hot-query indexes
-- (P9-SUP-01, P9-SUP-02)
DROP INDEX IF EXISTS inbound_events_received;
DROP INDEX IF EXISTS slack_inbox_received;
CREATE INDEX IF NOT EXISTS idx_mesh_envelopes_received ON mesh_envelopes(received_at);
CREATE INDEX IF NOT EXISTS idx_mesh_envelopes_global_order ON mesh_envelopes(lamport, origin, id);
CREATE INDEX IF NOT EXISTS idx_proactive_recs_channel_user_created ON proactive_recommendations(channel, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_proactive_recs_status_created ON proactive_recommendations(status, created_at);
CREATE INDEX IF NOT EXISTS idx_telegram_inbox_created ON telegram_inbox(created_at);
