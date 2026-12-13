import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { executeLlmMeshCascade, MESH_PROVIDER_CONFIGS } from '../src/llm-mesh.mjs';
import { executeAntigravityCloud } from '../src/antigravity-adapter.mjs';
import { sendTelegramReply } from '../src/ingress.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { readFileSync } = await import('node:fs');
const { BridgeState } = await import('../src/worker.mjs');

function createState(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(part => part.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const statement = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = statement.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = statement.run(...params);
    return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync: fn => fn(),
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  const state = new BridgeState(ctx, { TELEGRAM_BOT_TOKEN: 'fixture-token', ...extraEnv });
  return { state, db };
}

test('free model defaults use live keyless models and avoid timed-out Gemini model', async () => {
  const kiloModels = Object.values(MESH_PROVIDER_CONFIGS.kilo.defaultModels).flat();
  assert.ok(kiloModels.length > 0 && kiloModels.every(model => model.endsWith(':free')));
  assert.equal(MESH_PROVIDER_CONFIGS.llm7.defaultModels.coding[0], 'default');

  const attempted = [];
  await executeAntigravityCloud({
    prompt: 'fallback model check',
    env: { GEMINI_API_KEY: 'fixture-key' },
    fetchImpl: async url => {
      const model = decodeURIComponent(new URL(url).pathname.split('/').at(-1).split(':')[0]);
      attempted.push(model);
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  assert.ok(!attempted.includes('gemini-3.1-flash-lite'));
});

test('LLM mesh 429 retry sleep stays within a tight cascade deadline', async () => {
  const sleeps = [];
  const started = Date.now();
  await assert.rejects(executeLlmMeshCascade({
    task: 'short deadline retry',
    env: { ZAI_API_KEY: 'fixture-zai' },
    preferredProviders: ['zai'],
    totalBudgetMs: 140,
    max429Retries: 3,
    random: () => 0.999,
    sleep: async ms => { sleeps.push(ms); await new Promise(resolve => setTimeout(resolve, ms)); },
    fetchImpl: async () => Response.json({ error: { message: 'rate limited' } }, { status: 429, headers: { 'retry-after': '10' } }),
  }));
  assert.ok(sleeps.length > 0);
  assert.ok(sleeps.every(ms => ms <= 90), `retry sleep exceeded remaining budget: ${sleeps}`);
  assert.ok(Date.now() - started < 180, 'cascade ran beyond the tight totalBudgetMs');
});

test('sendTelegramReply sends bounded sequential chunks and replies to the source message only on chunk one', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  try {
    assert.equal(await sendTelegramReply({ TELEGRAM_BOT_TOKEN: 'fixture-token' }, '42', `first\n${'word '.repeat(900)}`, 7, 123), true);
    assert.ok(sent.length > 1 && sent.length <= 6);
    assert.ok(sent.every(body => body.text.length <= 3500));
    assert.equal(sent[0].reply_to_message_id, 123);
    assert.equal(sent[0].message_thread_id, 7);
    assert.equal('reply_to_message_id' in sent[1], false);
  } finally { globalThis.fetch = originalFetch; }
});

test('processClientAlarms chunks proactive digests and persists only after every chunk returns ok true', async () => {
  const originalFetch = globalThis.fetch;
  const { state, db } = createState();
  state.setControlMode('RUNNING'); // digests are external sends: paused control waits
  const user = { user_id: 'digest-user', chat_id: '42', text: 'python programming', event_id: 'digest-event' };
  try {
    state.recordTelegramUserActivity(user);
    db.prepare('UPDATE client_profiles SET digest_enabled=1,last_digest_at=NULL WHERE user_id=? AND chat_id=?').run(user.user_id, user.chat_id);
    const buildDigest = () => ({ text: 'digest '.repeat(1600) });
    const sent = [];
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(init.body);
      sent.push(body);
      return Response.json({ ok: sent.length === 1 });
    };
    const failedDelivery = await state.processClientAlarms(Date.now(), buildDigest);
    assert.equal(failedDelivery.digests, 0);
    assert.equal(db.prepare('SELECT last_digest_at FROM client_profiles WHERE user_id=? AND chat_id=?').get(user.user_id, user.chat_id).last_digest_at, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sent_digests WHERE user_id=? AND chat_id=?').get(user.user_id, user.chat_id).count, 0);
    assert.ok(sent.length > 1);
    assert.ok(sent.every(body => body.text.length <= 3500));

    sent.length = 0;
    globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); };
    const delivered = await state.processClientAlarms(Date.now() + 2*3600*1000, buildDigest); // N141 digest backoff elapsed
    assert.equal(delivered.digests, 1);
    assert.ok(sent.length > 1 && sent.length <= 6);
    assert.notEqual(db.prepare('SELECT last_digest_at FROM client_profiles WHERE user_id=? AND chat_id=?').get(user.user_id, user.chat_id).last_digest_at, null);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sent_digests WHERE user_id=? AND chat_id=?').get(user.user_id, user.chat_id).count, 1);
  } finally {
    globalThis.fetch = originalFetch;
    db.close();
  }
});
