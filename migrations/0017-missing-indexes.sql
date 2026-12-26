-- Migration 0017: Add missing retention/pruning, FK, recommendation, and mesh indexes
-- (P7-MIG-02, P7-MIG-03, P7-DO-08)

CREATE INDEX IF NOT EXISTS idx_inbound_events_received ON inbound_events(received_at);
CREATE INDEX IF NOT EXISTS idx_slack_inbox_received ON slack_inbox(received_at);
CREATE INDEX IF NOT EXISTS idx_live_chat_created ON live_chat_messages(created_at);
CREATE INDEX IF NOT EXISTS idx_outbox_task_id ON outbox(task_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_task_id ON audit_events(task_id);
CREATE INDEX IF NOT EXISTS idx_delivery_outbox_status_updated ON delivery_outbox(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_telegram_album_dl_updated ON telegram_album_buffer(status, updated_at) WHERE status = 'dead_letter';
CREATE INDEX IF NOT EXISTS idx_telegram_inbox_dl_updated ON telegram_inbox(status, updated_at) WHERE status = 'dead_letter';
CREATE INDEX IF NOT EXISTS idx_proactive_recs_created ON proactive_recommendations(created_at);
CREATE INDEX IF NOT EXISTS idx_mesh_envelopes_corr_order ON mesh_envelopes(correlation_id, lamport, origin, id);
