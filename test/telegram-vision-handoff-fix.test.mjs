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
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { callGeminiInlineDetailed, processTelegramMediaBytes } = await import('../src/ingress.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { TELEGRAM_AGENT_GUARDRAIL } = await import('../src/telegram-identity.mjs');

async function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = original; }
}

function createState(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++;
        db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; }
        finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture', ...envExtra };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

test('callGeminiInlineDetailed tries live Gemini models and falls back on 404', async () => {
  const seenModels = [];
  const out = await withFetch(async (url) => {
    const match = String(url).match(/\/models\/([^:]+):generateContent/);
    if (match) seenModels.push(match[1]);
    if (match?.[1] === 'gemini-3.5-flash-lite') {
      return new Response('not found', { status: 404 });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  }, () => callGeminiInlineDetailed({ GEMINI_API_KEY: 'fixture' }, new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg', 'describe'));
  assert.equal(out.status, 'succeeded');
  assert.equal(out.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(seenModels, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);

  const all404Models = [];
  const failed = await withFetch(async (url) => {
    const match = String(url).match(/\/models\/([^:]+):generateContent/);
    if (match) all404Models.push(match[1]);
    return new Response('not found', { status: 404 });
  }, () => callGeminiInlineDetailed({ GEMINI_API_KEY: 'fixture' }, new Uint8Array([0xff, 0xd8, 0xff]), 'image/jpeg', 'describe'));
  assert.equal(failed.status, 'failed');
  assert.deepEqual(all404Models, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite-preview', 'gemini-3-flash-preview']);
});

test('video provider_too_large still allows Gemini on thumbnail_file_id, while 429 strips GEMINI_API_KEY', async () => {
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
  const oversizedVideo = new Uint8Array(15 * 1024 * 1024);
  let geminiThumbCalled = false;
  const outTooLarge = await withFetch(async (url) => {
    const s = String(url);
    if (s.includes('api.telegram.org/bot')) return Response.json({ ok: true, result: { file_path: 'thumb.jpg', file_size: jpegBytes.byteLength } });
    if (s.includes('api.telegram.org/file/bot')) return new Response(jpegBytes, { status: 200 });
    if (s.includes('generativelanguage.googleapis.com')) {
      geminiThumbCalled = true;
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Thumbnail shows a receipt total 99 USD' }] } }] });
    }
    throw new Error(`Unexpected URL: ${s}`);
  }, () => processTelegramMediaBytes(
    { type: 'video', mime_type: 'video/mp4', thumbnail_file_id: 'thumb-1' },
    oversizedVideo,
    { GEMINI_API_KEY: 'fixture', TELEGRAM_BOT_TOKEN: 'bot-fixture' },
    'what is in this video?',
    { language_code: 'en' },
  ));
  assert.equal(geminiThumbCalled, true);
  assert.match(outTooLarge.image_description, /\[thumbnail only\].*99 USD/);

  // Now simulate 429 on small video: Gemini should be skipped on thumbnail_file_id
  let geminiCalls = 0;
  const smallVideo = new Uint8Array([0, 0, 0, 24, ...new TextEncoder().encode('ftypisom'), 1]);
  const out429 = await withFetch(async (url) => {
    const s = String(url);
    if (s.includes('api.telegram.org/bot')) return Response.json({ ok: true, result: { file_path: 'thumb.jpg', file_size: jpegBytes.byteLength } });
    if (s.includes('api.telegram.org/file/bot')) return new Response(jpegBytes, { status: 200 });
    if (s.includes('generativelanguage.googleapis.com')) {
      geminiCalls++;
      return new Response('rate limited', { status: 429 });
    }
    throw new Error(`Unexpected URL: ${s}`);
  }, () => processTelegramMediaBytes(
    { type: 'video', mime_type: 'video/mp4', thumbnail_file_id: 'thumb-2' },
    smallVideo,
    { GEMINI_API_KEY: 'fixture', TELEGRAM_BOT_TOKEN: 'bot-fixture' },
    'what is in this video?',
    { language_code: 'en' },
  ));
  assert.equal(geminiCalls, 6);
  assert.equal(out429.media_unreadable, true);
});

test('claimNextJob skips muse-connector, instinct-connector, dot-connector, and chatgpt-connector jobs', async () => {
  const { db, state } = createState();
  state.setControlMode('RUNNING');
  const now = Date.now();
  await state.dispatchEvent('job-muse', 'telegram', { task: 'muse task', target_agent: 'muse', reply_target: 'telegram:1:1' }, { target_agent: 'muse', fallback: false }, { timestamp: now });
  await state.dispatchEvent('job-instinct', 'telegram', { task: 'instinct task', target_agent: 'instinct', reply_target: 'telegram:1:2' }, { target_agent: 'instinct', fallback: false }, { timestamp: now + 1 });
  await state.dispatchEvent('job-dot', 'telegram', { task: 'dot task', target_agent: 'dot', reply_target: 'telegram:1:3' }, { target_agent: 'dot', fallback: false }, { timestamp: now + 2 });
  await state.dispatchEvent('job-chatgpt', 'telegram', { task: 'chatgpt task', target_agent: 'chatgpt', reply_target: 'telegram:1:4', consensus: { session_id: 'sess-1' } }, { target_agent: 'chatgpt', fallback: false }, { timestamp: now + 3 });
  // Also simulate a connector-plane row where target_agent is null/auto
  db.prepare("INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,target_agent,execution_plane,created_at,updated_at) VALUES (?,?,?,'queued',NULL,'muse-connector',?,?)").run('job-muse-auto', '{}', '{}', now + 4, now + 4);

  assert.equal(state.claimNextJob({ now: now + 10 }), null);
  assert.equal(state.claimNextJob({ now: now + 10, targetAgent: 'codex' }), null);

  await state.dispatchEvent('job-local', 'telegram', { task: 'local task', target_agent: 'codex', reply_target: 'telegram:1:5' }, { target_agent: 'codex', fallback: false }, { timestamp: now + 5 });
  const claimed = state.claimNextJob({ now: now + 10, targetAgent: 'codex' });
  assert.equal(claimed?.idempotency_key, 'job-local');
});

test('media_unreadable audit details preserves bounded media_understanding_attempts (first 5)', async () => {
  const { db, state } = createState();
  state.setControlMode('RUNNING');
  const attempts = [
    { provider: 'gemini-video', status: 'unsupported', reason: 'provider_too_large' },
    { provider: 'workers-ai', status: 'failed', reason: 'http_500' },
    { provider: 'groq', status: 'failed', reason: 'http_404' },
    { provider: 'openrouter', status: 'failed', reason: 'timeout' },
    { provider: 'cohere', status: 'failed', reason: 'empty_output' },
    { provider: 'extra-6', status: 'failed', reason: 'should_be_trimmed' },
  ];
  const out = await state.dispatchEvent('job-media-unreadable', 'telegram', {
    task: 'read video',
    reply_target: 'telegram:1:9',
    media: {
      type: 'video',
      media_unreadable: true,
      media_unreadable_reason: 'vision_failed',
      media_understanding_attempts: attempts,
    },
    media_unreadable: true,
    media_unreadable_reason: 'vision_failed',
  }, { mode: 'router', task: 'read video', target_agent: 'multimodal', fallback: true }, { timestamp: Date.now() });
  assert.equal(out.status, 'queued', JSON.stringify(out));

  const row = db.prepare("SELECT detail FROM audit_events WHERE event_type='media_unreadable' ORDER BY seq DESC LIMIT 1").get();
  assert.ok(row, 'expected media_unreadable audit row');
  const detail = JSON.parse(row.detail);
  assert.equal(detail.media_unreadable, true);
  assert.equal(detail.media_unreadable_reason, 'vision_failed');
  assert.equal(detail.media_understanding_attempts.length, 5);
  assert.deepEqual(detail.media_understanding_attempts[0], { provider: 'gemini-video', status: 'unsupported', reason: 'provider_too_large' });
  assert.equal(detail.media_understanding_attempts[4].provider, 'cohere');
  assert.ok(typeof TELEGRAM_AGENT_GUARDRAIL === 'string' && TELEGRAM_AGENT_GUARDRAIL.length > 20);
});
