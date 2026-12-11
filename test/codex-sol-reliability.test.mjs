import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    if (url.endsWith('.sql')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    return nextLoad(url, context);
  },
});

const [{ BridgeState }, { TELEGRAM_OFFLINE_DEADLINE_MS, cloudRetryDelayMs, isTransientFreeProviderError }, { renderPersonalAnalyticsReport }, { handleTelegramGenerationIntent }] = await Promise.all([
  import('../src/worker.mjs'), import('../src/cloud-executor.mjs'), import('../src/client-intelligence.mjs'), import('../src/ingress.mjs'),
]);

function rig(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) { db.exec(sql); return { rowsWritten: 0, toArray: () => [] }; }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) { const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows }; }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); }, getWebSockets: () => [],
    storage: {
      sql: { exec }, transactionSync(fn) { db.exec('SAVEPOINT bridge_test'); try { const result = fn(); db.exec('RELEASE bridge_test'); return result; } catch (error) { db.exec('ROLLBACK TO bridge_test'); db.exec('RELEASE bridge_test'); throw error; } },
      async getAlarm() { return alarmAt; }, async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, { TELEGRAM_BOT_TOKEN: 'fixture-bot-token', ...extraEnv });
  return { db, state, pending, get alarmAt() { return alarmAt; } };
}

test('laptop-off Telegram jobs persist a deadline and transition to blocked with a single notice', async () => {
  const session = rig();
  const { db, state, pending } = session;
  state.setControlMode('RUNNING');
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => { requests.push({ url: String(url).replace(/bot[^/]+/, 'bot[REDACTED]'), body: JSON.parse(init.body) }); return Response.json({ ok: true, result: { message_id: 1 } }); };
  try {
    const now = Date.now();
    const result = await state.dispatchEvent('tg-offline-test', 'telegram', { task: 'hello', reply_target: 'telegram:42' }, { task: 'hello', mode: 'router', fallback: true, untrusted_source: true, reply_target: 'telegram:42' });
    assert.equal(result.status, 'queued');
    const row = db.prepare('SELECT status,offline_deadline_at FROM jobs WHERE idempotency_key=?').get('tg-offline-test');
    assert.ok(row.offline_deadline_at >= now + TELEGRAM_OFFLINE_DEADLINE_MS);
    await Promise.allSettled(pending);
    assert.ok(session.alarmAt >= row.offline_deadline_at, 'no provider should not schedule a 1-second alarm loop');
    await state.expireOfflineTelegramJobs(row.offline_deadline_at + 1);
    const blocked = db.prepare('SELECT status,offline_notice_attempts,offline_notice_sent_at FROM jobs WHERE idempotency_key=?').get('tg-offline-test');
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.offline_notice_attempts, 1);
    assert.ok(blocked.offline_notice_sent_at);
    assert.equal(requests.length, 1);
    await state.expireOfflineTelegramJobs(row.offline_deadline_at + 2);
    assert.equal(requests.length, 1);
    await Promise.allSettled(pending);
  } finally { globalThis.fetch = originalFetch; db.close(); }
});

test('cloud retries use bounded increasing deterministic backoff', () => {
  assert.ok(cloudRetryDelayMs(1, 'a') >= 30_000);
  assert.ok(cloudRetryDelayMs(2, 'a') >= 60_000);
  assert.ok(cloudRetryDelayMs(3, 'a') >= 120_000);
  assert.equal(cloudRetryDelayMs(1, 'a'), cloudRetryDelayMs(1, 'a'));
  assert.ok(cloudRetryDelayMs(3, 'a') <= 125_000);
  assert.equal(isTransientFreeProviderError('429 free-tier quota exhausted'), true);
  assert.equal(isTransientFreeProviderError('invalid API key'), false);
});

test('transient free-provider failure persists retry_wait instead of premature dead_letter', async () => {
  const { db, state, pending } = rig();
  try {
    state.setControlMode('RUNNING');
    await state.dispatchEvent('cloud-rate-test', 'mcp', { task: 'summarize' }, { task: 'summarize', mode: 'router', target_agent: 'gemini', fallback: true });
    const claimed = state.claimJobForCloud('cloud-rate-test');
    assert.ok(claimed?.lease_token);
    const result = state.completeJob('cloud-rate-test', { ok: false, error: '429 free-tier quota exhausted', provider: 'gemini', execution_plane: 'cloudflare-edge', lease_token: claimed.lease_token });
    assert.equal(result.status, 'retry_wait');
    const stored = db.prepare('SELECT status,next_run_at,attempts FROM jobs WHERE idempotency_key=?').get('cloud-rate-test');
    assert.equal(stored.status, 'retry_wait');
    assert.ok(stored.next_run_at > Date.now());
    assert.equal(stored.attempts, 1);
    await Promise.allSettled(pending);
  } finally { db.close(); }
});

test('private bilingual report uses only owner events, escapes topic markup and degrades without model quota', async () => {
  const now = Date.UTC(2026, 11, 11, 12);
  const profile = { user_id: '42', chat_id: '42', activity_status: 'regular', interests: [{ topic: '<script>x</script>', category: 'General', score: 8 }] };
  const events = [{ created_at: now - 86_400_000 }, { created_at: now - 86_400_000 }];
  const en = renderPersonalAnalyticsReport(profile, events, { language: 'en', now, availableRoutes: {} });
  const ar = renderPersonalAnalyticsReport(profile, events, { language: 'ar', now, availableRoutes: { gemini: true } });
  assert.equal(en.activity_series.length, 7);
  assert.equal(en.activity_series.at(-2).count, 2);
  assert.match(en.accessible_summary, /No free model/);
  assert.match(ar.accessible_summary, /المسار المجاني المتاح: gemini/);
  assert.match(en.mermaid_activity_timeline, /xychart-beta/);
  assert.doesNotMatch(en.activity_svg, /<script>/);
  assert.match(en.activity_svg, /&lt;script&gt;/);
  const { db, state } = rig();
  try {
    assert.equal(state.getPersonalAnalyticsReport('42', '-100'), null);
  } finally { db.close(); }
});

test('my-chart intent sends group users to a private chat without reading analytics', async () => {
  let reads = 0;
  const result = await handleTelegramGenerationIntent({ text: 'my chart', userId: '42', chatId: '-100', env: {}, doState: { getPersonalAnalyticsReport() { reads++; } } });
  assert.equal(result.private_only, true);
  assert.equal(reads, 0);
  const arabic = await handleTelegramGenerationIntent({ text: 'إحصائياتي', userId: '42', chatId: '-100', env: {}, doState: { getPersonalAnalyticsReport() { reads++; } } });
  assert.equal(arabic.private_only, true);
  assert.equal(reads, 0);
});

test('private my-chart intent delivers accessible bilingual SVG and Mermaid summary', async () => {
  const originalFetch = globalThis.fetch;
  const methods = [];
  globalThis.fetch = async url => { methods.push(String(url).split('/').at(-1)); return Response.json({ ok: true, result: { message_id: 2 } }); };
  try {
    const report = renderPersonalAnalyticsReport({ user_id: '42', chat_id: '42', activity_status: 'regular' }, [], { language: 'ar', availableRoutes: {} });
    const result = await handleTelegramGenerationIntent({ text: 'my chart', userId: '42', chatId: '42', env: { TELEGRAM_BOT_TOKEN: 'fixture-bot-token' }, doState: { getPersonalAnalyticsReport: () => report } });
    assert.equal(result.handled, true);
    assert.equal(result.delivered, true);
    assert.deepEqual(methods, ['sendDocument', 'sendMessage']);
  } finally { globalThis.fetch = originalFetch; }
});
