import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';

const migration = name => readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');

test('decentralized and client intelligence migrations initialize a fresh SQLite database repeatedly', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const sql = await Promise.all(['0001-operational-state.sql', '0002-slack-inbox.sql', '0003-telegram-user-analytics.sql', '0004-telegram-seamless-identity.sql', '0005-decentralized-mesh-sync.sql', '0006-client-intelligence-db.sql'].map(migration));
    const initialize = () => {
      for (const statement of sql) db.exec(statement);
      const columns = new Set(db.prepare('PRAGMA table_info(telegram_users)').all().map(row => row.name));
      for (const column of ['display_name', 'telegram_number', 'phone_number']) if (!columns.has(column)) db.exec(`ALTER TABLE telegram_users ADD COLUMN ${column} TEXT`);
    };
    assert.doesNotThrow(initialize);
    assert.doesNotThrow(initialize);
    for (const table of ['provider_health', 'live_chat_messages', 'peer_checkpoints', 'client_profiles', 'client_plans', 'client_memory_notes', 'sent_digests']) {
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table), `${table} exists`);
    }
    db.prepare('INSERT INTO live_chat_messages(id,harness,status,topic,message,peer_id,hlc_ms,created_at) VALUES(?,?,?,?,?,?,?,?)').run('msg-1', 'codex', 'open', 'test', 'hello', 'edge', 1, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM live_chat_messages').get().count, 1);
    db.prepare('INSERT INTO client_profiles(user_id,chat_id,updated_at) VALUES(?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET updated_at=excluded.updated_at').run('u', 'c', 1);
    db.prepare('INSERT INTO client_profiles(user_id,chat_id,updated_at) VALUES(?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET updated_at=excluded.updated_at').run('u', 'c', 2);
    assert.equal(db.prepare('SELECT updated_at FROM client_profiles WHERE user_id=? AND chat_id=?').get('u', 'c').updated_at, 2);
  } finally { db.close(); }
});

test('BridgeState source wires both migrations, authenticated decentralized routes, client alarms, and retry fallback', async () => {
  const source = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8')
    + await readFile(new URL('../src/worker-mesh-and-profiles.mjs', import.meta.url), 'utf8');
  // ExecB: migrations run via ordered MIGRATION_SQL + applied stamp,
  // not per-file exec calls; both files must be in the ordered list.
  assert.match(source, /const MIGRATION_SQL = \[[^\]]*decentralizedMeshSync[^\]]*clientIntelligenceDb[^\]]*\]/);
  assert.match(source, /'0005-decentralized-mesh-sync\.sql',\s*'0006-client-intelligence-db\.sql'/);
  for (const route of ['/chat/sync', '/provider-health', '/clients/profile', '/clients/plans', '/analytics/report']) assert.ok(source.includes(route), `${route} route exists`);
  assert.match(source, /async processClientAlarms\(/);
  assert.match(source, /decision\.fallback !== false/);
  assert.match(source, /classifyLifeCategories\(text, mediaType\)/);
  assert.match(source, /createClientMemoryNote\(/);
  // N110: DO internal auth is shared-secret only, never master token.
  assert.doesNotMatch(source, /internalAuth = \[this\.env\.CF_WEBHOOK_SHARED_SECRET, this\.env\.BRIDGE_MASTER_TOKEN\]/);
});
