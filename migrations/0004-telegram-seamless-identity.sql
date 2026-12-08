-- SQLite has no ALTER TABLE ... ADD COLUMN IF NOT EXISTS syntax. BridgeState
-- applies these columns using PRAGMA table_info guards after loading 0003.
-- This migration is deliberately executable and repeatable as a marker.
SELECT 1;
