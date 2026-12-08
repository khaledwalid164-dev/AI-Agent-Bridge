import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';

const sql = readFileSync(new URL('../migrations/0001-operational-state.sql', import.meta.url), 'utf8');

test('retains tasks, event identity and outbox across database restart', () => {
  const directory = mkdtempSync(join(TEST_TEMP_DIR, 'bridge-db-'));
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
    assert.throws(() => db.exec("INSERT INTO tasks VALUES ('bad', NULL, 'root', 'UNKNOWN', '{}', 1)"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO task_messages VALUES ('orphan-message', 'missing-task', '{}', 1)"), /FOREIGN KEY/);
    assert.throws(() => db.exec("INSERT INTO outbox (effect_id, task_id, kind, payload, due_at) VALUES ('bad-json', 'task-1', 'x', '{', 1)"), /CHECK/);
    assert.throws(() => db.exec("INSERT INTO inbound_events VALUES (NULL, 'null-transport', 1)"), /NOT NULL/);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Slack inbox migration preserves one row per provider event', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migration = readFileSync(new URL('../migrations/0002-slack-inbox.sql', import.meta.url), 'utf8');
    db.exec(migration);
    const insert = db.prepare('INSERT INTO slack_inbox VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING');
    assert.equal(insert.run('Ev1', '{"text":"first"}', 1).changes, 1);
    assert.equal(insert.run('Ev1', '{"text":"replay"}', 2).changes, 0);
    assert.equal(db.prepare('SELECT event_json FROM slack_inbox').get().event_json, '{"text":"first"}');
  } finally {
    db.close();
  }
});
