-- 0013: drop tables with zero src/ references (remaining-findings wave).
-- task_messages (0001) and peer_checkpoints (0005) were never wired;
-- client_memory_fts + its 3 triggers (0006) taxed every memory-note
-- write for an index nothing queries. Delivery outbox is 0012, kept.
DROP TRIGGER IF EXISTS client_memory_notes_ai;
DROP TRIGGER IF EXISTS client_memory_notes_ad;
DROP TRIGGER IF EXISTS client_memory_notes_au;
DROP TABLE IF EXISTS client_memory_fts;
DROP TABLE IF EXISTS task_messages;
DROP TABLE IF EXISTS peer_checkpoints;
