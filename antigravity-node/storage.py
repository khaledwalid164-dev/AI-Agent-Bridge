"""
SQLite-backed durable state store for the Antigravity A2A Bridge Node.

Provides atomic transactions for:
  - Idempotency key deduplication (prevents duplicate execution / race conditions)
  - Persistent task storage and state transition history
  - Signed-request nonce replay protection with TTL cleanup
  - Daily API call quota tracking (persists across server restarts)
"""

import os
import json
import sqlite3
import threading
from datetime import datetime, timezone
from typing import Optional


class BridgeStorage:
    """Thread-safe, atomic SQLite storage for A2A tasks, nonces, and quotas."""

    def __init__(self, db_path: Optional[str] = None):
        self.db_path = db_path or os.environ.get(
            "BRIDGE_DB_PATH",
            os.path.join(os.path.dirname(os.path.abspath(__file__)), "bridge_state.db"),
        )
        self._lock = threading.Lock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.db_path, timeout=10.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA foreign_keys=ON;")
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS tasks (
                        id TEXT PRIMARY KEY,
                        idempotency_key TEXT UNIQUE,
                        request_hash TEXT NOT NULL,
                        state TEXT NOT NULL,
                        status_message TEXT,
                        input_text TEXT NOT NULL,
                        output_text TEXT,
                        backend TEXT,
                        interaction_id TEXT,
                        environment_id TEXT,
                        artifacts_json TEXT NOT NULL DEFAULT '[]',
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS task_history (
                        seq INTEGER PRIMARY KEY AUTOINCREMENT,
                        task_id TEXT NOT NULL,
                        state TEXT NOT NULL,
                        message TEXT,
                        timestamp TEXT NOT NULL,
                        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
                    );

                    CREATE TABLE IF NOT EXISTS nonces (
                        nonce TEXT PRIMARY KEY,
                        expires_at INTEGER NOT NULL
                    );

                    CREATE TABLE IF NOT EXISTS daily_quota (
                        day_utc TEXT PRIMARY KEY,
                        call_count INTEGER NOT NULL DEFAULT 0
                    );
                    """
                )
            finally:
                conn.close()

    def acquire_idempotency_or_get(
        self,
        task_id: str,
        idempotency_key: str,
        request_hash: str,
        input_text: str,
        backend: str,
    ) -> tuple[str, dict]:
        """
        Atomically claim an idempotency key or return the existing task.

        Returns:
            ("created", task_dict) if newly claimed and ready for execution
            ("duplicate", task_dict) if same idempotency_key + same request_hash already exists
            ("conflict", existing_task_dict) if same idempotency_key or task_id has a different request_hash
        """
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE;")
                row = conn.execute(
                    "SELECT * FROM tasks WHERE idempotency_key = ? OR id = ?",
                    (idempotency_key, task_id),
                ).fetchone()

                if row is not None:
                    existing = self._row_to_task_dict(conn, row)
                    conn.execute("COMMIT;")
                    if row["request_hash"] == request_hash:
                        return ("duplicate", existing)
                    return ("conflict", existing)

                conn.execute(
                    """
                    INSERT INTO tasks (
                        id, idempotency_key, request_hash, state, status_message,
                        input_text, backend, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        task_id,
                        idempotency_key,
                        request_hash,
                        "working",
                        "Task accepted and queued for execution.",
                        input_text,
                        backend,
                        now,
                        now,
                    ),
                )
                conn.execute(
                    "INSERT INTO task_history (task_id, state, message, timestamp) VALUES (?, ?, ?, ?)",
                    (task_id, "working", "Task accepted and queued for execution.", now),
                )
                row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                created = self._row_to_task_dict(conn, row)
                conn.execute("COMMIT;")
                return ("created", created)
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                conn.close()

    def update_task_result(
        self,
        task_id: str,
        state: str,
        status_message: str,
        output_text: Optional[str] = None,
        interaction_id: Optional[str] = None,
        environment_id: Optional[str] = None,
        artifacts: Optional[list] = None,
    ) -> Optional[dict]:
        """Update task state and append an audit entry to task_history."""
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE;")
                existing = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                if existing is None:
                    conn.execute("COMMIT;")
                    return None

                # Do not overwrite a terminal 'canceled' state with late completion
                if existing["state"] == "canceled" and state != "canceled":
                    result = self._row_to_task_dict(conn, existing)
                    conn.execute("COMMIT;")
                    return result

                conn.execute(
                    """
                    UPDATE tasks
                    SET state = ?, status_message = ?, output_text = COALESCE(?, output_text),
                        interaction_id = COALESCE(?, interaction_id),
                        environment_id = COALESCE(?, environment_id),
                        artifacts_json = COALESCE(?, artifacts_json),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        state,
                        status_message,
                        output_text,
                        interaction_id,
                        environment_id,
                        json.dumps(artifacts) if artifacts is not None else None,
                        now,
                        task_id,
                    ),
                )
                conn.execute(
                    "INSERT INTO task_history (task_id, state, message, timestamp) VALUES (?, ?, ?, ?)",
                    (task_id, state, status_message, now),
                )
                row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                updated = self._row_to_task_dict(conn, row)
                conn.execute("COMMIT;")
                return updated
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                conn.close()

    def cancel_task(self, task_id: str, reason: str = "Canceled by caller.") -> tuple[str, Optional[dict]]:
        """
        Atomically cancel a non-terminal task.

        Returns:
            ("not_found", None)
            ("already_terminal", task_dict)
            ("canceled", task_dict)
        """
        terminal_states = {"completed", "failed", "canceled", "rejected"}
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE;")
                row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                if row is None:
                    conn.execute("COMMIT;")
                    return ("not_found", None)

                if row["state"] in terminal_states:
                    existing = self._row_to_task_dict(conn, row)
                    conn.execute("COMMIT;")
                    return ("already_terminal", existing)

                conn.execute(
                    "UPDATE tasks SET state = ?, status_message = ?, updated_at = ? WHERE id = ?",
                    ("canceled", reason, now, task_id),
                )
                conn.execute(
                    "INSERT INTO task_history (task_id, state, message, timestamp) VALUES (?, ?, ?, ?)",
                    (task_id, "canceled", reason, now),
                )
                updated_row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                updated = self._row_to_task_dict(conn, updated_row)
                conn.execute("COMMIT;")
                return ("canceled", updated)
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                conn.close()

    def get_task(self, task_id: str) -> Optional[dict]:
        """Fetch a task and its full state transition history."""
        with self._lock:
            conn = self._connect()
            try:
                row = conn.execute("SELECT * FROM tasks WHERE id = ?", (task_id,)).fetchone()
                if row is None:
                    return None
                return self._row_to_task_dict(conn, row)
            finally:
                conn.close()

    def check_and_consume_nonce(self, nonce: str, now_epoch: int, ttl_seconds: int = 600) -> bool:
        """
        Atomically record a signed-request nonce.
        Returns True if fresh and accepted, False if replayed.
        """
        expires_at = now_epoch + ttl_seconds
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE;")
                conn.execute("DELETE FROM nonces WHERE expires_at < ?", (now_epoch,))
                cur = conn.execute(
                    "INSERT OR IGNORE INTO nonces (nonce, expires_at) VALUES (?, ?)",
                    (nonce, expires_at),
                )
                accepted = cur.rowcount == 1
                conn.execute("COMMIT;")
                return accepted
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                conn.close()

    def check_and_increment_daily_quota(self, max_daily_calls: int) -> tuple[bool, int]:
        """
        Atomically check and increment UTC daily execution count.
        Returns (allowed, current_count).
        """
        day = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("BEGIN IMMEDIATE;")
                row = conn.execute("SELECT call_count FROM daily_quota WHERE day_utc = ?", (day,)).fetchone()
                current = row["call_count"] if row else 0
                if current >= max_daily_calls:
                    conn.execute("COMMIT;")
                    return (False, current)

                new_count = current + 1
                conn.execute(
                    """
                    INSERT INTO daily_quota (day_utc, call_count) VALUES (?, ?)
                    ON CONFLICT(day_utc) DO UPDATE SET call_count = excluded.call_count
                    """,
                    (day, new_count),
                )
                conn.execute("COMMIT;")
                return (True, new_count)
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                conn.close()

    @staticmethod
    def _row_to_task_dict(conn: sqlite3.Connection, row: sqlite3.Row) -> dict:
        history_rows = conn.execute(
            "SELECT state, message, timestamp FROM task_history WHERE task_id = ? ORDER BY seq ASC",
            (row["id"],),
        ).fetchall()
        return {
            "id": row["id"],
            "idempotency_key": row["idempotency_key"],
            "status": {
                "state": row["state"],
                "message": row["status_message"],
                "timestamp": row["updated_at"],
            },
            "input_text": row["input_text"],
            "output_text": row["output_text"],
            "backend": row["backend"],
            "interaction_id": row["interaction_id"],
            "environment_id": row["environment_id"],
            "artifacts": json.loads(row["artifacts_json"] or "[]"),
            "history": [
                {"state": h["state"], "message": h["message"], "timestamp": h["timestamp"]}
                for h in history_rows
            ],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }