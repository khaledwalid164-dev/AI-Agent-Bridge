import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import { handleIngress } from '../src/ingress.mjs';
import { deliverEmailDigestWebhook, deliverReplyTarget, validateReplyTarget } from '../src/reply-delivery.mjs';

const SECRET = 'w2-shared-secret-value';

function stubState(overrides = {}) {
  const analyticsCalls = [];
  const activityCalls = [];
  const crossChannelCalls = [];
  const dispatchCalls = [];
  const instance = {
    async recordTelegramUserActivity(payload) {
      activityCalls.push(payload);
      return { activity_status: 'regular', message_count: 1, active_days_count: 1 };
    },
    async recordCrossChannelActivity(payload) {
      crossChannelCalls.push(payload);
      return { recorded: true };
    },
    async dispatchEvent(key, channel, payload, decision) {
      dispatchCalls.push({ key, channel, payload, decision });
      return { status: 'queued', deduplicated: false };
    },
    async fetch(request) {
      const url = new URL(request.url);
      analyticsCalls.push({
        method: request.method,
        path: url.pathname + url.search,
        auth: request.headers.get('authorization'),
        geminiHeader: request.headers.get('x-goog-api-key'),
        body: request.method === 'POST' ? await request.json() : null,
      });
      if (url.pathname === '/analytics/preferences' && request.method === 'GET') {
        return Response.json({
          language: 'ar',
          preferred_format: 'concise',
          proactive_opt_in: 1,
          interests: [{ topic: 'chemeng', category: 'chemeng', score: 4 }],
        });
      }
      if (url.pathname === '/analytics/recommendations') {
        return Response.json([{ topic: 'chemeng', title: 'Cantera Update', suggestion_text: 'Check 3.3 ignition delay demo' }]);
      }
      if (url.pathname === '/analytics/preferences' && request.method === 'POST') {
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    },
    ...overrides,
  };
  return { instance, analyticsCalls, activityCalls, crossChannelCalls, dispatchCalls };
}

function makeEnv(stateInstance, extra = {}) {
  return {
    CF_WEBHOOK_SHARED_SECRET: SECRET,
    TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '12345',
    TELEGRAM_BOT_TOKEN: 'bot-token-123',
    GEMINI_API_KEY: 'gem-key-secret',
    BRIDGE_STATE: { getByName: () => stateInstance },
    ...extra,
  };
}

test('Telegram photo falls back to Gemini header auth with valid base64 and no query key', async () => {
  const originalFetch = globalThis.fetch;
  const geminiCalls = [];
  const dispatchedTasks = [];
  const rawBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a]); // 7 bytes (non-multiple of 3)
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/getFile?')) {
      return Response.json({ ok: true, result: { file_path: 'photos/pic.jpg', file_size: rawBytes.length } });
    }
    if (u.includes('/file/bot')) {
      return new Response(rawBytes, { status: 200 });
    }
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      geminiCalls.push({ url: u, headers: init.headers, body: JSON.parse(init.body) });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'A reactor diagram.' }] } }] });
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    const stub = stubState({
      async dispatchEvent(key, channel, payload, decision) {
        dispatchedTasks.push({ key, payload, decision });
        return { status: 'queued', deduplicated: false };
      },
    });
    const env = makeEnv(stub.instance, {
      AI: { async run() { throw new Error('workers-ai unavailable'); } },
    });
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: JSON.stringify({
        update_id: 901,
        message: {
          message_id: 11,
          chat: { id: 12345 },
          from: { id: 99, first_name: 'Khaled', language_code: 'ar' },
          photo: [{ file_id: 'photo-small' }, { file_id: 'photo-large', width: 800, height: 600 }],
        },
      }),
    });
    const res = await handleIngress(req, env, null);
    assert.equal(res.status, 200);
    assert.equal(geminiCalls.length, 1);
    assert.equal(geminiCalls[0].url.includes('key='), false);
    assert.equal(geminiCalls[0].headers['x-goog-api-key'], 'gem-key-secret');
    const inline = geminiCalls[0].body.contents[0].parts[1].inlineData;
    assert.equal(inline.mimeType, 'image/jpeg');
    assert.equal(inline.data, Buffer.from(rawBytes).toString('base64'));
    assert.match(dispatchedTasks[0].payload.image_description, /reactor diagram/i);
    assert.equal(stub.activityCalls[0].language_code, 'ar');
    assert.equal(stub.crossChannelCalls[0].source, 'telegram');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram video never sends raw video bytes to LLaVA and falls back from Gemini video to thumbnail image', async () => {
  const originalFetch = globalThis.fetch;
  const aiModels = [];
  const geminiUrls = [];
  const videoBytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  const thumbBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('file_id=vid-1')) return Response.json({ ok: true, result: { file_path: 'videos/clip.mp4', file_size: videoBytes.length } });
    if (u.includes('file_id=thumb-1')) return Response.json({ ok: true, result: { file_path: 'thumbnails/thumb.jpg', file_size: thumbBytes.length } });
    if (u.includes('videos/clip.mp4')) return new Response(videoBytes, { status: 200 });
    if (u.includes('thumbnails/thumb.jpg')) return new Response(thumbBytes, { status: 200 });
    if (u.startsWith('https://generativelanguage.googleapis.com/')) {
      geminiUrls.push(u);
      return new Response('rate limited', { status: 429 });
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    const stub = stubState();
    const env = makeEnv(stub.instance, {
      AI: {
        async run(model, input) {
          const dataUrl = input.messages?.[0]?.content?.find(c => c?.type === 'image_url')?.image_url?.url;
          const decodedLen = dataUrl ? Buffer.from(dataUrl.split(',')[1] || '', 'base64').length : 0;
          aiModels.push({ model, imageLen: input.image?.length ?? decodedLen });
          return { description: 'Thumbnail shows oscilloscope trace.' };
        },
      },
    });
    const req = new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: JSON.stringify({
        update_id: 902,
        message: {
          message_id: 12,
          chat: { id: 12345 },
          from: { id: 99, first_name: 'Khaled' },
          video: { file_id: 'vid-1', mime_type: 'video/mp4', thumbnail: { file_id: 'thumb-1' } },
        },
      }),
    });
    const res = await handleIngress(req, env, null);
    assert.equal(res.status, 200);
    assert.equal(geminiUrls.length, 6);
    assert.equal(aiModels.length >= 1, true);
    assert.ok(aiModels.every(m => m.imageLen === thumbBytes.length));
    assert.equal(aiModels[0].model, '@cf/meta/llama-3.2-11b-vision-instruct');
    assert.match(stub.dispatchCalls[0].payload.image_description, /oscilloscope trace/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram /interests, /recommend, and /mute commands use authenticated DO fetch without GEMINI_API_KEY leakage', async () => {
  const originalFetch = globalThis.fetch;
  const telegramReplies = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).includes('/sendMessage')) {
      telegramReplies.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return new Response('unexpected', { status: 500 });
  };
  try {
    const stub = stubState();
    const env = makeEnv(stub.instance);
    for (const [id, cmd] of [[1, '/interests'], [2, '/recommend'], [3, '/mute noisy_alerts']]) {
      const req = new Request('https://bridge.example/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
        body: JSON.stringify({
          update_id: 910 + id,
          message: { message_id: id, chat: { id: 12345 }, from: { id: 99, first_name: 'Khaled' }, text: cmd },
        }),
      });
      const res = await handleIngress(req, env, null);
      assert.equal(res.status, 200);
    }
    assert.equal(stub.analyticsCalls.length, 3);
    assert.ok(stub.analyticsCalls.every(c => c.auth === `Bearer ${SECRET}` && c.geminiHeader === null));
    assert.equal(stub.analyticsCalls[2].method, 'POST');
    assert.equal(stub.analyticsCalls[2].body.mute, 'noisy_alerts');
    assert.match(telegramReplies[0].text, /chemeng/);
    assert.match(telegramReplies[1].text, /Cantera Update/);
    assert.match(telegramReplies[2].text, /Muted topic: "noisy_alerts"/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Linear webhook records cross-channel activity cleanly', async () => {
  const stub = stubState();
  const env = makeEnv(stub.instance, { LINEAR_WEBHOOK_SECRET: 'lin-secret' });
  const raw = JSON.stringify({
    type: 'Issue',
    action: 'create',
    webhookTimestamp: Math.floor(Date.now() / 1000) * 1000,
    actor: { id: 'lin-user-1' },
    data: { id: 'ISS-1', title: 'Optimize heat exchanger Pinch analysis' },
  });
  const sig = createHmac('sha256', 'lin-secret').update(raw).digest('hex');
  const res = await handleIngress(new Request('https://bridge.example/webhooks/linear', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'linear-signature': sig, 'linear-delivery': 'del-1' },
    body: raw,
  }), env, null);
  assert.equal(res.status, 200);
  assert.equal(stub.crossChannelCalls.length, 1);
  assert.equal(stub.crossChannelCalls[0].channel, 'linear');
  assert.equal(stub.crossChannelCalls[0].user_id, 'lin-user-1');
});

test('deliverEmailDigestWebhook awaits HMAC signature and deliverReplyTarget preserves telegram targets', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return Response.json({ ok: true });
  };
  try {
    const bad = await deliverEmailDigestWebhook({
      env: { EMAIL_OUTBOUND_WEBHOOK_URL: 'http://127.0.0.1/hook' },
      idempotencyKey: 'job-1',
      taskSummary: 'test',
      resultSummary: 'done',
      ok: true,
      provider: 'zai',
    });
    assert.equal(bad.delivered, false);
    assert.equal(bad.error, 'invalid_webhook_url');

    const sent = await deliverReplyTarget({
      env: {
        EMAIL_OUTBOUND_WEBHOOK_URL: 'https://outlook.example.com/webhook',
        EMAIL_WEBHOOK_SECRET: 'email-hmac',
      },
      replyTarget: 'outlook:user@example.com',
      idempotencyKey: 'job-2',
      taskSummary: 'Digest',
      resultSummary: 'Ready',
      ok: true,
      provider: 'zai',
    });
    assert.equal(sent.delivered, true);
    assert.equal(sent.channel, 'email');
    assert.match(calls[0].headers['x-bridge-signature'], /^sha256=[0-9a-f]{64}$/); // F13 prefixed format

    const tg = await deliverReplyTarget({
      env: {
        EMAIL_OUTBOUND_WEBHOOK_URL: 'https://outlook.example.com/webhook',
        TELEGRAM_BOT_TOKEN: 'bot-tok',
      },
      replyTarget: 'telegram:12345:77',
      idempotencyKey: 'job-3',
      taskSummary: 'Photo',
      resultSummary: 'Reactor image described',
      ok: true,
      provider: 'gemini',
    });
    assert.equal(tg.channel, 'telegram');
    assert.ok(calls[1].url.includes('api.telegram.org'));
    assert.equal(validateReplyTarget('outlook:user@example.com'), 'outlook:user@example.com');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('deliverReplyTarget keeps Slack fallback for null replyTarget, supports outlook: instinct fallback, and analytics honors master token', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    return Response.json({ ok: true });
  };
  try {
    const slackFallback = await deliverReplyTarget({
      env: {
        EMAIL_OUTBOUND_WEBHOOK_URL: 'https://outlook.example.com/webhook',
        SLACK_BOT_TOKEN: 'xoxb-test',
        SLACK_CHANNEL_ID: 'C12345', REPLY_DEFAULT_SLACK: '1',
      },
      replyTarget: null,
      idempotencyKey: 'job-slack-fallback',
      taskSummary: 'Null target task',
      resultSummary: 'Delivered to Slack',
      ok: true,
      provider: 'zai',
    });
    assert.equal(slackFallback.delivered, true);
    assert.equal(slackFallback.channel, 'slack');
    assert.match(calls[0].url, /slack\.com\/api\/chat\.postMessage/);

    const outlookInstinct = await deliverReplyTarget({
      env: {
        INSTINCT_EMAIL_WEBHOOK: 'https://instinct.example.com/reply',
        CF_HMAC_SECRET: 'hmac-secret-val',
      },
      replyTarget: 'outlook:user@example.com',
      idempotencyKey: 'job-outlook-instinct',
      taskSummary: 'Outlook task',
      resultSummary: 'Outlook instinct ok',
      ok: true,
      provider: 'zai',
    });
    assert.equal(outlookInstinct.delivered, true);
    assert.equal(outlookInstinct.channel, 'email');
    assert.equal(calls[1].url, 'https://instinct.example.com/reply');

    const stub = stubState();
    const env = makeEnv(stub.instance, { BRIDGE_MASTER_TOKEN: 'master-tok-123' });
    const res = await handleIngress(new Request('https://bridge.example/analytics/preferences?user_id=99', {
      method: 'GET',
      headers: { authorization: 'Bearer master-tok-123' },
    }), env, null);
    assert.equal(res.status, 200);
    assert.equal(stub.analyticsCalls[0].auth, `Bearer ${SECRET}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
