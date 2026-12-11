import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress, sendTelegramChatAction } from '../src/ingress.mjs';

const WEBHOOK_SECRET = 'telegram-webhook-test-secret';

function stateStub() {
  const profiles = [];
  const calls = [];
  const dispatched = [];
  const state = {
    async recordTelegramUserActivity() {},
    async recordCrossChannelActivity() {},
    async upsertClientProfile(profile) { profiles.push(profile); },
    async getClientProfile() { return { first_use_notified_at: Date.now() }; },
    async dispatchEvent(key, channel, payload, decision) { dispatched.push({ key, channel, payload, decision }); return { status: 'queued', deduplicated: false }; },
    async fetch(request) {
      const body = request.method === 'POST' ? await request.json() : null;
      calls.push({ url: new URL(request.url), body });
      return Response.json(body?.generate ? [{ title: 'A recommendation' }] : { ok: true });
    },
  };
  return { state, profiles, calls, dispatched };
}

function makeEnv(state, extra = {}) {
  return {
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    TELEGRAM_ALLOWED_CHAT_ID: '12345',
    TELEGRAM_BOT_TOKEN: 'telegram-test-token',
    CF_WEBHOOK_SHARED_SECRET: 'bridge-shared-test-secret',
    BRIDGE_STATE: { getByName: () => state },
    ...extra,
  };
}

function telegramRequest(update) {
  return new Request('https://bridge.example/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': WEBHOOK_SECRET },
    body: JSON.stringify(update),
  });
}

test('Telegram PDF prefers inline Gemini and uses a redacted bounded extractor fallback when Gemini is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  const bytes = new TextEncoder().encode('%PDF-1.4 (Readable fallback text) Tj');
  const geminiCalls = [];
  const telegramBodies = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'docs/file.pdf', file_size: bytes.length } });
    if (target.includes('/file/bot')) return new Response(bytes);
    if (target.includes('generativelanguage.googleapis.com')) {
      geminiCalls.push(JSON.parse(init.body));
      return geminiCalls.length === 1
        ? Response.json({ candidates: [{ content: { parts: [{ text: 'Gemini PDF summary' }] } }] })
        : new Response('unavailable', { status: 503 });
    }
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    telegramBodies.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state, { GEMINI_API_KEY: 'gemini-test-key' });
    for (const [updateId, fileId] of [[401, 'pdf-one'], [402, 'pdf-two']]) {
      const response = await handleIngress(telegramRequest({
        update_id: updateId,
        message: { message_id: updateId, chat: { id: 12345 }, from: { id: 99, first_name: 'Test' }, document: { file_id: fileId, mime_type: 'application/pdf', file_name: 'report.pdf' } },
      }), env, null);
      assert.equal(response.status, 200);
    }
    assert.equal(geminiCalls.length, 2);
    assert.equal(geminiCalls[0].contents[0].parts[1].inlineData.mimeType, 'application/pdf');
    assert.match(geminiCalls[0].contents[0].parts[0].text, /verbatim.*original language/i);
    const tasks = stub.dispatched.map(call => call.payload);
    assert.equal(telegramBodies.length, 0);
    assert.match(tasks[0].document_excerpt, /Gemini PDF summary/);
    assert.match(tasks[1].document_excerpt, /Readable fallback text/);
    assert.doesNotMatch(tasks[1].document_excerpt, /gemini-test-key/);
    assert.equal(stub.profiles.length, 0);
    assert.equal(tasks.length, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test('sendTelegramChatAction formats action/thread and never throws on offline Telegram', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body), timeout: init.signal });
    return Response.json({ ok: true });
  };
  try {
    assert.equal(await sendTelegramChatAction({ TELEGRAM_BOT_TOKEN: 'bot' }, '-100123', 'upload_photo', 77), true);
    assert.match(calls[0].url, /\/sendChatAction$/);
    assert.deepEqual(calls[0].body, { chat_id: '-100123', action: 'upload_photo', message_thread_id: 77 });
    globalThis.fetch = async () => { throw new Error('network offline'); };
    assert.equal(await sendTelegramChatAction({ TELEGRAM_BOT_TOKEN: 'bot' }, '12345'), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('Telegram callbacks persist language/digest choices, answer the spinner, and fail closed for unauthorized chats', async () => {
  const originalFetch = globalThis.fetch;
  const telegramCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const body = init.body && !(init.body instanceof FormData) ? JSON.parse(init.body) : null;
    telegramCalls.push({ target, body });
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state);
    for (const [id, data] of [['cb-ar', 'lang:ar'], ['cb-pause', 'digest:pause']]) {
      const response = await handleIngress(telegramRequest({
        update_id: 500,
        callback_query: { id, data, from: { id: 99, language_code: 'en' }, message: { message_id: 10, chat: { id: 12345 } } },
      }), env, null);
      assert.equal(response.status, 200);
    }
    assert.equal(telegramCalls.filter(call => call.target.endsWith('/answerCallbackQuery')).length, 2);
    assert.ok(stub.calls.some(call => call.url.pathname === '/analytics/preferences' && call.body.language === 'ar'));
    assert.ok(stub.profiles.some(profile => profile.digest_enabled === 0));
    const sent = telegramCalls.filter(call => call.target.endsWith('/sendMessage')).map(call => call.body);
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, /العربية/);
    assert.match(sent[1].text, /paused/i);

    telegramCalls.length = 0;
    const blocked = await handleIngress(telegramRequest({
      callback_query: { id: 'cb-denied', data: 'lang:ar', from: { id: 99 }, message: { chat: { id: 99999 } } },
    }), env, null);
    assert.equal(blocked.status, 200);
    assert.equal(telegramCalls.filter(call => call.target.endsWith('/answerCallbackQuery')).length, 1);
    assert.equal(telegramCalls.some(call => call.target.endsWith('/sendMessage')), false);
    assert.equal(stub.profiles.length, 2);
  } finally { globalThis.fetch = originalFetch; }
});
