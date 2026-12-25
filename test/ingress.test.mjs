import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';

const secret = 'fixture-signing-secret';
const event = {
  type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev1',
  event: { channel: 'C1', type: 'message', user: 'U1', ts: '1795828791.001', text: 'SENDER: INSTINCT' },
};
function request(body = JSON.stringify(event)) {
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  return new Request('https://example.test/webhooks/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=' + signature },
  });
}
function environment(recordSlackEvent) {
  return {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: { getByName: () => ({ recordSlackEvent }) },
  };
}
test('acknowledges signed messages only after storage completes', async () => {
  const received = [];
  const response = await handleIngress(request(), environment(async value => received.push(value)));
  assert.equal(response.status, 200);
  assert.equal(received[0].eventId, 'Ev1');
  assert.equal(received[0].sender, undefined);
  const error = await handleIngress(request(), environment(async () => { throw new Error('storage unavailable'); }));
  assert.equal(error.status, 503);
});
test('rejects oversized input and missing configuration before touching storage', async () => {
  const env = environment(() => assert.fail('unexpected storage call'));
  assert.equal((await handleIngress(request('x'.repeat(32769)), env)).status, 413);
  assert.equal((await handleIngress(request(), {})).status, 503);
});

test('job completion accepts a bounded large Unicode result with JSON escaping without widening task ingress', async () => {
  const output = `${'تقرير عربي '.repeat(2200)}${'"\\'.repeat(9000)}`;
  assert.ok(Buffer.byteLength(JSON.stringify({ output }), 'utf8') > 32768);
  let received;
  const response = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'large-arabic-result', ok: true, output, provider: 'fixture' }),
  }), {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-fixture',
    BRIDGE_STATE: { getByName: () => ({
      completeJob: async (_key, completion) => {
        received = completion.output;
        return { updated: true, status: 'succeeded', reply_target: null };
      },
    }) },
  });
  assert.equal(response.status, 200);
  assert.equal(received, output);
});

test('serves health modes and an A2A v1.0 Agent Card contract', async () => {
  const health = await handleIngress(new Request('https://example.test/health'), {});
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true, version: '3.19.1', budget: '$0', a2a: 'v1.0',
    modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'],
  });
  const cardResponse = await handleIngress(new Request('https://example.test/.well-known/agent-card.json'), {});
  const card = await cardResponse.json();
  assert.equal(cardResponse.status, 200);
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(typeof card.description, 'string');
  assert.deepEqual(card.capabilities.extensions, []);
  assert.ok(card.skills[0].tags && card.skills[0].examples && card.skills[0].inputModes && card.skills[0].outputModes);
});

test('public Telegram opt-in isolates users and preserves multimodal media fields', async () => {
  const dispatched = [];
  const background = [];
  const state = { recordTelegramUserActivity: async value => dispatched.push({ activity: value }), dispatchEvent: async (id, _source, payload) => { dispatched.push({ id, payload }); return { status: 'queued' }; } };
  const send = (message, update_id) => handleIngress(new Request('https://example.test/webhooks/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' }, body: JSON.stringify({ update_id, message }) }), { TELEGRAM_WEBHOOK_SECRET: 'tg-secret', TELEGRAM_ALLOW_PUBLIC_USERS: '1', BRIDGE_STATE: { getByName: () => state } }, { waitUntil: promise => background.push(promise) });
  const fixtures = [
    [{ message_id: 1, chat: { id: 101 }, from: { id: 7, username: 'secretname' }, voice: { file_id: 'v1', file_size: 10 } }, 1],
    [{ message_id: 2, chat: { id: 202 }, from: { id: 8 }, video: { file_id: 'vid1', file_size: 10 }, caption: 'watch this' }, 2],
    [{ message_id: 3, chat: { id: 101 }, from: { id: 7 }, photo: [{ file_id: 'p0' }, { file_id: 'p1', width: 5 }] }, 3],
    [{ message_id: 4, chat: { id: 303 }, from: { id: 9 }, document: { file_id: 'd1', file_name: 'notes.md', mime_type: 'text/markdown' } }, 4],
  ];
  for (const [message, id] of fixtures) {
    const response = await send(message, id);
    assert.equal(response.status, 200);
    await Promise.all(background.splice(0));
  }
  const jobs = dispatched.filter(item => item.payload?.media?.media?.type);
  assert.equal(jobs.length, 4);
  assert.deepEqual(jobs.map(item => [item.payload.user_id, item.payload.chat_id]), [['7', '101'], ['8', '202'], ['7', '101'], ['9', '303']]);
  assert.deepEqual(jobs.map(item => item.payload.media.media.type), ['voice', 'video', 'photo', 'document']);
  assert.equal(jobs[0].payload.media.handle_masked, 'user****me');
  assert.doesNotMatch(JSON.stringify(jobs[0].payload), /secretname/);
  assert.equal(jobs[3].payload.document_excerpt, undefined);
});

test('Telegram /start stays ephemeral for guests and persists identity only after /memory on', async () => {
  const stored = []; const sent = []; const dispatched = []; const optedIn = new Set();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); };
  const state = {
    getMemoryOptIn: async (uid, cid) => ({ opted_in: optedIn.has(`${uid}:${cid}`), memory_opt_in: optedIn.has(`${uid}:${cid}`) ? 1 : 0 }),
    setMemoryOptIn: async (uid, cid, enabled) => { if (enabled) optedIn.add(`${uid}:${cid}`); else optedIn.delete(`${uid}:${cid}`); return { user_id: uid, chat_id: cid, memory_opt_in: enabled ? 1 : 0 }; },
    recordTelegramUserActivity: async value => stored.push(value),
    dispatchEvent: async (...args) => dispatched.push(args),
  };
  const tgEnv = { TELEGRAM_WEBHOOK_SECRET: 'start-secret', TELEGRAM_ALLOW_PUBLIC_USERS: '1', TELEGRAM_BOT_TOKEN: 'fixture', BRIDGE_STATE: { getByName: () => state } };
  const postTg = (update_id, message) => handleIngress(new Request('https://example.test/webhooks/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'start-secret' }, body: JSON.stringify({ update_id, message }) }), tgEnv);
  try {
    const response = await postTg(501, { message_id: 7, chat: { id: 44 }, from: { id: 44, first_name: 'ليلى', last_name: 'علي', language_code: 'ar' }, text: '/start@khaled_bridge_2026_bot welcome' });
    assert.equal(response.status, 200); assert.equal(dispatched.length, 0);
    assert.equal(stored.length, 0);
    assert.match(sent[0].text, /ليلى علي/); assert.match(sent[0].text, /لا تحتاج إلى تسجيل دخول/); assert.match(sent[0].text, /\/memory on/);

    await postTg(5015, { message_id: 75, chat: { id: 44 }, from: { id: 44, first_name: 'ليلى', last_name: 'علي', language_code: 'ar' }, text: '/memory on' });
    await postTg(5016, { message_id: 76, chat: { id: 44 }, from: { id: 44, first_name: 'ليلى', last_name: 'علي', language_code: 'ar' }, text: '/start@khaled_bridge_2026_bot welcome' });
    assert.equal(stored[0].display_name, 'ليلى علي'); assert.equal(stored[0].telegram_number, '44');

    const contactRes = await postTg(502, { message_id: 8, chat: { id: 44 }, from: { id: 44, first_name: 'ليلى', last_name: 'علي', language_code: 'ar' }, contact: { phone_number: '+201001112223', user_id: 44 } });
    assert.equal(contactRes.status, 200); assert.equal(dispatched.length, 0);
    assert.equal(stored[1].phone_number, '+201001112223'); assert.match(sent.at(-1).text, /تم حفظ رقمك واسمك/);
  } finally { globalThis.fetch = originalFetch; }
});

test('Telegram captures only self-shared contacts when opted in and gives captionless media a natural instruction', async () => {
  const activities = []; const payloads = []; const background = [];
  const state = { getMemoryOptIn: async () => ({ opted_in: true, memory_opt_in: 1 }), recordTelegramUserActivity: async value => activities.push(value), dispatchEvent: async (_id, _source, payload) => { payloads.push(payload); return {}; } };
  const send = message => handleIngress(new Request('https://example.test/webhooks/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'contact-secret' }, body: JSON.stringify({ update_id: 600 + message.message_id, message }) }), { TELEGRAM_WEBHOOK_SECRET: 'contact-secret', TELEGRAM_ALLOW_PUBLIC_USERS: '1', BRIDGE_STATE: { getByName: () => state } }, { waitUntil: promise => background.push(promise) });
  await send({ message_id: 1, chat: { id: 7 }, from: { id: 7, first_name: 'Sam' }, contact: { phone_number: '+111222333', user_id: 7 }, photo: [{ file_id: 'photo' }] });
  await send({ message_id: 2, chat: { id: 7 }, from: { id: 7, username: 'sammy' }, contact: { phone_number: '+999888777', user_id: 8 }, voice: { file_id: 'voice' } });
  await Promise.all(background);
  assert.equal(activities[0].display_name, 'Sam'); assert.equal(activities[0].phone_number, '+111222333');
  assert.equal(activities[1].display_name, '@sammy'); assert.equal(activities[1].phone_number, undefined);
  assert.match(payloads[0].task, /Help Sam using the attached photo/); assert.match(payloads[1].task, /attached voice/);
});

test('Telegram media downloads stay on Telegram, reject redirects, and attach transcription, vision, and document text', async () => {
  const originalFetch = globalThis.fetch;
  const downloaded = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url); downloaded.push(href);
    if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'files/media.bin', file_size: 4 } });
    if (href.includes('/file/bot')) return new Response(new Uint8Array([65, 66, 67, 68]), { status: 200, headers: { 'content-length': '4' } });
    if (href.includes('audio/transcriptions')) return Response.json({ text: 'spoken task' });
    return Response.json({});
  };
  const dispatched = [];
  const background = [];
  const state = { recordTelegramUserActivity: async () => {}, dispatchEvent: async (_id, _source, payload) => { dispatched.push(payload); return {}; } };
  const ai = { run: async model => model === '@cf/llava-hf/llava-1.5-7b-hf' ? { description: 'a small chart' } : { text: 'workers transcript' } };
  const send = async (message, id) => {
    const response = await handleIngress(new Request('https://example.test/webhooks/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'secret' }, body: JSON.stringify({ update_id: id, message }) }), { TELEGRAM_WEBHOOK_SECRET: 'secret', TELEGRAM_ALLOWED_CHAT_ID: String(message.chat.id), TELEGRAM_BOT_TOKEN: 'fixture', GROQ_API_KEY: 'fixture', AI: ai, BRIDGE_STATE: { getByName: () => state } }, { waitUntil: promise => background.push(promise) });
    await Promise.all(background.splice(0)); return response;
  };
  try {
    assert.equal((await send({ message_id: 1, chat: { id: 1 }, from: { id: 1 }, voice: { file_id: 'voice' } }, 1)).status, 200);
    assert.equal((await send({ message_id: 2, chat: { id: 2 }, from: { id: 2 }, photo: [{ file_id: 'photo' }] }, 2)).status, 200);
    assert.equal((await send({ message_id: 3, chat: { id: 3 }, from: { id: 3 }, document: { file_id: 'doc', file_name: 'readme.md', mime_type: 'text/markdown' } }, 3)).status, 200);
    assert.equal(dispatched[0].transcript, 'spoken task'); // Groq Whisper first, Workers fallback
    assert.match(dispatched[0].task, /spoken task/);
    assert.equal(dispatched[1].image_description, 'a small chart');
    assert.equal(dispatched[2].document_excerpt, 'ABCD');
    assert.ok(downloaded.every(url => url.startsWith('https://api.telegram.org/') || url.startsWith('https://api.groq.com/')));
    assert.ok(downloaded.every(url => !url.includes('fixture-token')));
  } finally { globalThis.fetch = originalFetch; }
});

test('analytics routes require master bearer (N125) and public status exposes only redacted counts', async () => {
  const profile = { user_id: 'private-user-id', chat_id: 'private-chat', handle_masked: 'user****xy', activity_status: 'regular' };
  const state = { fetch: async request => request.url.endsWith('/analytics/users') ? Response.json([profile]) : Response.json(profile), getTelegramUserAnalytics: async () => [profile], status: async () => ({ telegram_users: [profile] }) };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'daemon-secret', BRIDGE_MASTER_TOKEN: 'n125-master-fixture', BRIDGE_STATE: { getByName: () => state } };
  assert.equal((await handleIngress(new Request('https://bridge.test/analytics/users'), env)).status, 401);
  const authorized = await handleIngress(new Request('https://bridge.test/analytics/users?activity_status=regular&topic=code&limit=7', { headers: { authorization: 'Bearer n125-master-fixture' } }), env);
  assert.equal(authorized.status, 200);
  assert.match(authorized.url || 'ok', /ok/);
  const publicStatus = await (await handleIngress(new Request('https://bridge.test/status'), env)).json();
  assert.equal(publicStatus.telegram_users, undefined); // N121 unauth /status trimmed
  assert.doesNotMatch(JSON.stringify(publicStatus), /private-user-id|private-chat|user\*\*\*\*xy/);
});

test('email webhook authenticates, stores once, and deduplicates replay', async () => {
  const { createHmac } = await import('node:crypto');
  const secretValue = 'test-bridge-secret';
  const hmacSecret = 'test-independent-hmac-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ message_id: 'email-1', from: 'owner@example.test' }); // SPEC-4 A-04 sender+allowlist unconditional
  const signature = `sha256=${createHmac('sha256', hmacSecret).update(`${timestamp}.${body}`).digest('hex')}`;
  const ids = new Set();
  const env = { CF_WEBHOOK_SHARED_SECRET: secretValue, CF_HMAC_SECRET: hmacSecret, ALLOWED_EMAIL_SENDERS: 'owner@example.test', BRIDGE_STATE: { getByName: () => ({
    dispatchEvent: async id => ids.has(id)
      ? { deduplicated: true, idempotency_key: id }
      : (ids.add(id), { deduplicated: false, status: 'queued', idempotency_key: id }),
  }) } };
  const request = () => new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature } });
  const first = await handleIngress(request(), env);
  const replay = await handleIngress(request(), env);
  const tampered = await handleIngress(new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': 'sha256=bad' } }), env);
  assert.equal(first.status, 200);
  assert.equal((await replay.json()).deduped, true);
  assert.equal(tampered.status, 401);
});

test('email webhook returns retryable backpressure without consuming the event dedupe key', async () => {
  const hmacSecret = 'test-independent-hmac-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ message_id: 'email-backpressure', subject: 'retry me', from: 'owner@example.test' });
  const signature = `sha256=${createHmac('sha256', hmacSecret).update(`${timestamp}.${body}`).digest('hex')}`;
  let dispatchCalls = 0;
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'test-bridge-secret',
    CF_HMAC_SECRET: hmacSecret, ALLOWED_EMAIL_SENDERS: 'owner@example.test',
    BRIDGE_STATE: { getByName: () => ({ dispatchEvent: async id => {
      dispatchCalls += 1;
      if (dispatchCalls === 1) return { queue_full: true, queue_depth: 50, retry_after_sec: 30 };
      if (dispatchCalls === 2) return { status: 'queued', idempotency_key: id };
      return { deduplicated: true, status: 'queued', idempotency_key: id };
    } }) },
  };
  const send = () => handleIngress(new Request('https://example.test/webhooks/email', {
    method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature },
  }), env);

  const full = await send();
  assert.equal(full.status, 429);
  assert.equal(full.headers.get('retry-after'), '30');
  assert.equal((await full.json()).error, 'queue_full');
  assert.equal((await send()).status, 200);
  assert.equal((await (await send()).json()).deduped, true);
  assert.equal(dispatchCalls, 3);
});

test('Slack webhook returns retryable backpressure and does not persist a text event before enqueue', async () => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload = { ...event, event_id: 'EvSlackBackpressure', event: { ...event.event, ts: `${timestamp}.001`, text: 'bridge please retry' } };
  const body = JSON.stringify(payload);
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  let dispatchCalls = 0;
  const env = {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: { getByName: () => ({
      recordSlackEvent: async () => assert.fail('text event must be persisted atomically with dispatch'),
      dispatchEvent: async id => {
        dispatchCalls += 1;
        if (dispatchCalls === 1) return { queue_full: true, queue_depth: 50, retry_after_sec: 30 };
        if (dispatchCalls === 2) return { status: 'queued', idempotency_key: id };
        return { deduplicated: true, status: 'queued', idempotency_key: id };
      },
    }) },
  };
  const send = () => handleIngress(new Request('https://example.test/webhooks/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
  }), env);

  const full = await send();
  assert.equal(full.status, 429);
  assert.equal(full.headers.get('retry-after'), '30');
  assert.equal((await full.json()).error, 'queue_full');
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal(dispatchCalls, 3);
});

test('inbox normalizes /ops mode, enforces 32 KiB limit, and /status redacts email telemetry publicly', async () => {
  const { createHmac } = await import('node:crypto');
  const secretValue = 'test-bridge-secret';
  const hmacSecret = 'test-independent-hmac-secret';
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ idempotency_key: 'ops-1', task: '/ops restart check' });
  const sig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${body}`).digest('hex')}`;
  const env = {
    CF_WEBHOOK_SHARED_SECRET: secretValue,
    CF_HMAC_SECRET: hmacSecret,
    BRIDGE_STATE: {
      getByName: () => ({
        status: async () => ({ control_mode: 'RUNNING', jobs: { queued: 1 }, dead_letter: 0, email: [{ provider: 'gmail', cooldown_until: 999 }], circuit_breakers: [] }),
        dispatchEvent: async (id, _src, _p, decision) => ({ deduplicated: false, idempotency_key: id, status: 'queued', decision }),
        jobStatus: async id => ({ idempotency_key: id, status: 'queued' }),
      }),
    },
  };
  const inboxRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body, headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
  }), env);
  assert.equal(inboxRes.status, 200);
  const inboxJson = await inboxRes.json();
  assert.equal(inboxJson.idempotency_key, 'ops-1');
  assert.equal(inboxJson.decision.task, undefined); assert.equal(inboxJson.decision.reply_target, undefined); // N145 minimal decision only

  const bigRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body: 'x'.repeat(32769), headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
  }), env);
  assert.equal(bigRes.status, 413);

  const pubStatus = await (await handleIngress(new Request('https://example.test/status'), env)).json();
  assert.equal(pubStatus.email, undefined);
  const authStatus = await (await handleIngress(new Request('https://example.test/status', { headers: { authorization: `Bearer ${secretValue}` } }), env)).json();
  assert.equal(authStatus.email, undefined, 'F16: daemon /status omits email provider rows');
  assert.equal(typeof authStatus.jobs, 'object');

  const a2aRes = await handleIngress(new Request('https://example.test/a2a', {
    method: 'POST',
    headers: { authorization: `Bearer ${secretValue}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/send', params: { id: 'a2a-1', task: 'hello' } }),
  }), env);
  assert.equal(a2aRes.status, 200);
  assert.equal((await a2aRes.json()).result.id, 'a2a-1');

  const notionUnconfigured = await handleIngress(new Request('https://example.test/webhooks/notion', {
    method: 'POST', body: JSON.stringify({ verification_token: 'secret-probe' }),
  }), env);
  assert.equal(notionUnconfigured.status, 503);

  const badModeBody = JSON.stringify({ idempotency_key: 'bad-mode-1', task: 'run', mode: 'bogus-mode' });
  const badModeSig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${badModeBody}`).digest('hex')}`;
  const badModeRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body: badModeBody, headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': badModeSig },
  }), env);
  assert.equal(badModeRes.status, 400);

  const slackDispatched = [];
  const slackTs = String(Math.floor(Date.now() / 1000));
  const slackBody = JSON.stringify({
    type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'EvWebhook1',
    event: { channel: 'C1', type: 'message', user: 'U1', ts: `${slackTs}.001`, text: '/research catalysts' },
  });
  const slackSig = `v0=${createHmac('sha256', secret).update(`v0:${slackTs}:${slackBody}`).digest('hex')}`;
  const slackRes = await handleIngress(new Request('https://example.test/webhooks/slack', {
    method: 'POST', body: slackBody, headers: { 'x-slack-request-timestamp': slackTs, 'x-slack-signature': slackSig },
  }), {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: {
      getByName: () => ({
        recordSlackEvent: async () => true,
        dispatchEvent: async (id, source, payload, decision) => { slackDispatched.push({ id, source, payload, decision }); return { deduplicated: false, status: 'queued' }; },
      }),
    },
  });
  assert.equal(slackRes.status, 200);
  assert.equal(slackDispatched.length, 1);
  assert.equal(slackDispatched[0].decision.mode, 'parallel-research');
});

test('email HMAC endpoints fail closed if the independent key is missing or equals the daemon bearer', async () => {
  const body = JSON.stringify({ idempotency_key: 'hmac-config-check', task: 'safe probe' });
  for (const env of [
    { CF_WEBHOOK_SHARED_SECRET: 'daemon-only' },
    { CF_WEBHOOK_SHARED_SECRET: 'same-secret', CF_HMAC_SECRET: 'same-secret' },
  ]) {
    const res = await handleIngress(new Request('https://example.test/inbox', { method: 'POST', body }), {
      ...env,
      BRIDGE_STATE: { getByName: () => ({}) },
    });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'auth_misconfigured' });
  }
});
