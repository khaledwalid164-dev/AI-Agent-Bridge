import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const sql = readFileSync(new URL('../migrations/0001-operational-state.sql', import.meta.url), 'utf8');

test('retains tasks, event identity and outbox across database restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-db-'));
  const path = join(directory, 'state.sqlite');
  let db = new DatabaseSync(path);
  try {
    db.exec(sql);
    db.exec(`
      BEGIN;
      INSERT INTO inbound_events VALUES ('slack', 'Ev1', 1);
      INSERT INTO tasks VALUES ('task-1', NULL, 'root-1', 'PENDING', '{}', 1);
      INSERT INTO outbox (effect_id, task_id, kind, payload, due_at)
        VALUES ('effect-1', 'task-1', 'slack-record', '{}', 1);
      COMMIT;
    `);
    db.close();
    db = new DatabaseSync(path);
    db.exec(sql);
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get('task-1').status, 'PENDING');
    assert.equal(db.prepare('SELECT status FROM outbox WHERE effect_id = ?').get('effect-1').status, 'READY');
    assert.equal(db.prepare('SELECT mode FROM bridge_control').get().mode, 'PAUSED');
    assert.throws(() => db.exec("INSERT INTO inbound_events VALUES ('slack', 'Ev1', 2)"), /UNIQUE/);
    assert.throws(() => db.exec("UPDATE outbox SET attempts = 4"), /CHECK/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
