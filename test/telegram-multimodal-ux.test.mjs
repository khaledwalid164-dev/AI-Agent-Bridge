import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress, sendTelegramChatAction, TELEGRAM_CHANNEL_INSTRUCTION } from '../src/ingress.mjs';
import { isCloudEligible, CLOUD_ONLY_TARGET_AGENTS, buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { formatBridgeJobTask } from '../local/lib/resilience.mjs';
import { processClaimedJob } from '../local/daemon.mjs';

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

test('Telegram animation parsing routes to multimodal with GIF/video mime and cloud edge plane', async () => {
  const originalFetch = globalThis.fetch;
  const bytes = new TextEncoder().encode('fake-gif-bytes');
  const geminiCalls = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'anim/loop.mp4', file_size: bytes.length } });
    if (target.includes('/file/bot')) return new Response(bytes);
    if (target.includes('generativelanguage.googleapis.com')) {
      geminiCalls.push(JSON.parse(init.body));
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Animated GIF summary' }] } }] });
    }
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state, { GEMINI_API_KEY: 'gemini-key' });
    const response = await handleIngress(telegramRequest({
      update_id: 601,
      message: {
        message_id: 601,
        chat: { id: 12345 },
        from: { id: 99, first_name: 'Test' },
        animation: { file_id: 'anim-file-123', mime_type: 'video/mp4', file_name: 'cat_loop.mp4' },
      },
    }), env, null);
    assert.equal(response.status, 200);
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiCalls[0].contents[0].parts[1].inlineData.mimeType, 'video/mp4');
    assert.equal(stub.dispatched.length, 1);
    const { payload, decision } = stub.dispatched[0];
    assert.equal(payload.media.type, 'animation');
    assert.equal(payload.image_description, 'Animated GIF summary');
    assert.equal(decision.target_agent, 'multimodal');
    assert.equal(decision.execution_plane, 'cloudflare-edge');
  } finally { globalThis.fetch = originalFetch; }
});

test('Document extraction parses .py, .ts, .cpp even when Telegram sends application/octet-stream', async () => {
  const originalFetch = globalThis.fetch;
  const pyCode = 'def compute_energy(m, c=3e8):\n    return m * c ** 2\n';
  const tsCode = 'export interface AgentHandoff { id: string; target: string; }\n';
  const cppCode = '#include <iostream>\nint main() { std::cout << "OK"; return 0; }\n';
  const files = [
    { id: 'doc-py', name: 'solver.py', content: pyCode },
    { id: 'doc-ts', name: 'types.ts', content: tsCode },
    { id: 'doc-cpp', name: 'engine.cpp', content: cppCode },
  ];
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('/getFile?')) {
      const match = target.match(/file_id=([^&]+)/);
      const fileId = match ? match[1] : 'unknown';
      const file = files.find(f => f.id === fileId);
      return Response.json({ ok: true, result: { file_path: `docs/${file?.name ?? 'file.bin'}`, file_size: file?.content?.length ?? 10 } });
    }
    if (target.includes('/file/bot')) {
      const match = target.match(/docs\/([^/]+)$/);
      const fileName = match ? match[1] : '';
      const file = files.find(f => f.name === fileName);
      return new Response(new TextEncoder().encode(file?.content ?? ''));
    }
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state);
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const res = await handleIngress(telegramRequest({
        update_id: 700 + i,
        message: {
          message_id: 700 + i,
          chat: { id: 12345 },
          from: { id: 99, first_name: 'Dev' },
          document: { file_id: f.id, mime_type: 'application/octet-stream', file_name: f.name },
        },
      }), env, null);
      assert.equal(res.status, 200);
    }
    assert.equal(stub.dispatched.length, 3);
    assert.equal(stub.dispatched[0].payload.document_excerpt, pyCode);
    assert.equal(stub.dispatched[1].payload.document_excerpt, tsCode);
    assert.equal(stub.dispatched[2].payload.document_excerpt, cppCode);
  } finally { globalThis.fetch = originalFetch; }
});

test('Immediate sendChatAction sends typing for both text and photo messages', async () => {
  const originalFetch = globalThis.fetch;
  const actions = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/sendChatAction')) {
      actions.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'p.jpg', file_size: 10 } });
    if (target.includes('/file/bot')) return new Response(new Uint8Array(10));
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state);
    // 1. Plain text message
    await handleIngress(telegramRequest({
      update_id: 801,
      message: { message_id: 801, chat: { id: 12345 }, from: { id: 99 }, text: 'Hello bridge' },
    }), env, null);
    // 2. Photo message
    await handleIngress(telegramRequest({
      update_id: 802,
      message: { message_id: 802, chat: { id: 12345 }, from: { id: 99 }, photo: [{ file_id: 'photo-1' }] },
    }), env, null);

    assert.equal(actions.length, 2);
    assert.equal(actions[0].action, 'typing');
    assert.equal(actions[1].action, 'typing');
  } finally { globalThis.fetch = originalFetch; }
});

test('isCloudEligible returns true for multimodal even when daemonsConnected > 0', () => {
  const env = { GEMINI_API_KEY: 'test-key' };
  assert.equal(CLOUD_ONLY_TARGET_AGENTS.includes('multimodal'), true);
  assert.equal(isCloudEligible({ targetAgent: 'multimodal', daemonsConnected: 0, env }), true);
  assert.equal(isCloudEligible({ targetAgent: 'multimodal', daemonsConnected: 1, env }), true);
  assert.equal(isCloudEligible({ targetAgent: 'multimodal', daemonsConnected: 5, env }), true);
  // Without any cloud key or AI binding, it returns false
  assert.equal(isCloudEligible({ targetAgent: 'multimodal', daemonsConnected: 1, env: {} }), false);
});

test('1-shot multimodal passes effectiveText and natural Arabic prompt directly to callGeminiInline', async () => {
  const originalFetch = globalThis.fetch;
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const prompts = [];
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'photos/diagram.jpg', file_size: bytes.length } });
    if (target.includes('/file/bot')) return new Response(bytes);
    if (target.includes('generativelanguage.googleapis.com')) {
      const body = JSON.parse(init.body);
      prompts.push(body.contents[0].parts[0].text);
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Analysis answer' }] } }] });
    }
    return Response.json({ ok: true });
  };
  try {
    const stub = stateStub();
    const env = makeEnv(stub.state, { GEMINI_API_KEY: 'gemini-key' });
    // User provides caption/text with photo
    await handleIngress(telegramRequest({
      update_id: 901,
      message: {
        message_id: 901,
        chat: { id: 12345 },
        from: { id: 99, first_name: 'Khaled', language_code: 'en' },
        caption: 'Explain this architecture diagram in detail',
        photo: [{ file_id: 'photo-caption-1' }],
      },
    }), env, null);

    // Arabic user provides photo without caption
    await handleIngress(telegramRequest({
      update_id: 902,
      message: {
        message_id: 902,
        chat: { id: 12345 },
        from: { id: 99, first_name: 'خالد', language_code: 'ar' },
        photo: [{ file_id: 'photo-arabic-1' }],
      },
    }), env, null);

    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /Explain this architecture diagram in detail/); assert.match(prompts[0], /every visible number/);
    assert.match(prompts[0], /verbatim in its original language/);
    assert.match(prompts[1], /every visible number/);
  } finally { globalThis.fetch = originalFetch; }
});

test('OS-agnostic no-C:/E: prompt guard is included in Telegram context and cloud system prompt', async () => {
  // 1. Channel instruction constant content
  assert.match(TELEGRAM_CHANNEL_INSTRUCTION, /Never ask for or mention local PC filesystem paths \(C:, E:, \/home, or server drives\)/i);
  assert.match(TELEGRAM_CHANNEL_INSTRUCTION, /Fully OS-agnostic/i);

  // 2. formatBridgeJobTask includes OS-agnostic instructions for Telegram jobs
  const bridgeJob = {
    source: 'telegram',
    reply_target: 'telegram:12345:10',
    payload: { task: 'summarize notes', user_id: '99', display_name: 'Alice' },
    decision: { source: 'telegram' },
  };
  const taskFormatted = formatBridgeJobTask(bridgeJob);
  assert.match(taskFormatted, /Never ask for or mention local PC filesystem paths/i);
  assert.match(taskFormatted, /OS-agnostic/i);

  // 3. buildEnrichedCloudMessages includes Telegram channel instructions
  const cloudMessages = await buildEnrichedCloudMessages({
    task: 'check my status',
    reply_target: 'telegram:12345:10',
    userContext: { preferred_name: 'Alice' },
  });
  const systemMessage = cloudMessages.find(m => m.role === 'system')?.content ?? '';
  assert.match(systemMessage, /Telegram Channel Context/i);
  assert.match(systemMessage, /Never ask for or mention local PC filesystem paths/i);
});

test('Daemon defense-in-depth fails over to cloud on Telegram job with attached media missing content', async () => {
  const completedCalls = [];
  const fakeRequest = async (route, secret, body) => {
    if (route === '/jobs/complete') {
      completedCalls.push(body);
      return { ok: true };
    }
    return { ok: true };
  };
  const job = {
    idempotency_key: 'tg-job-media-guard',
    source: 'telegram',
    reply_target: 'telegram:12345:101',
    lease_token: 42,
    target_agent: 'auto',
    payload: {
      task: 'look at this picture',
      media: { type: 'photo', file_id: 'f123' },
      // notice: transcript, image_description, document_excerpt are all missing!
    },
  };
  const result = await processClaimedJob({
    secret: 'test-secret',
    job,
    request: fakeRequest,
    route: async () => { throw new Error('should not call local router'); },
  });

  assert.equal(result.status, 'failed_to_cloud');
  assert.equal(result.cloudFailoverEligible, true);
  assert.equal(completedCalls.length, 1);
  assert.equal(completedCalls[0].idempotency_key, 'tg-job-media-guard');
  assert.equal(completedCalls[0].ok, false);
  assert.equal(completedCalls[0].terminal, false);
  assert.equal(completedCalls[0].error_details?.retry_on_cloud, true);
  assert.equal(completedCalls[0].provider, 'multimodal');
});
