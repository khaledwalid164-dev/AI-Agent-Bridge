import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { verifySlackEvent } from '../src/slack-ingress.mjs';

function slackSigned(payload, secret = 'slack-sec', nowMs = Date.now()) {
  const raw = JSON.stringify(payload);
  const timestamp = String(Math.floor(nowMs / 1000));
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
  return { raw, timestamp, signature };
}

function githubSigned(payload, secret = 'gh-sec') {
  const raw = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  return { raw, signature };
}

function bridgeHmacHeaders(raw, secret = 'hmac-sec') {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${raw}`).digest('hex')}`;
  return { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig };
}

test('OpenClaw /v1/chat/completions and /hooks/agent routes authenticate and delegate cleanly', async () => {
  const dispatched = [];
  const env = {
    BRIDGE_MASTER_TOKEN: 'master-tok',
    OPENCLAW_HOOKS_TOKEN: 'hook-tok',
    AI: { run: async () => ({ response: 'openclaw-ok' }) },
    BRIDGE_STATE: {
      getByName: () => ({
        dispatchEvent: async (id, src, payload, decision) => {
          dispatched.push({ id, src, payload, decision });
          return { status: 'queued', deduplicated: false };
        },
      }),
    },
  };

  const unauthChat = await handleIngress(new Request('https://bridge.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(unauthChat.status, 401);

  const chatRes = await handleIngress(new Request('https://bridge.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer master-tok', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] }),
  }), env);
  assert.equal(chatRes.status, 200);
  const chatJson = await chatRes.json();
  assert.equal(chatJson.object, 'chat.completion');
  assert.equal(chatJson.choices[0].message.content, 'openclaw-ok');

  const hookRes = await handleIngress(new Request('https://bridge.test/hooks/agent', {
    method: 'POST',
    headers: { authorization: 'Bearer hook-tok', 'Idempotency-Key': 'hook-1', 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'research distributed consensus' }),
  }), env);
  assert.equal(hookRes.status, 202);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].id, 'openclaw:hook-1');
  assert.equal(dispatched[0].decision.mode, 'parallel-research');
  assert.equal(dispatched[0].decision.allowRequestSessionKey, false);
});

test('/chat/sync, /analytics/report (json/svg/mermaid), /clients/profile, /clients/plans, and redacted /status', async () => {
  const messages = [];
  const profiles = new Map();
  const plans = [];
  const sampleUsers = [
    {
      user_id: 'u1',
      chat_id: 'c1',
      display_name: 'Private Name',
      preferred_name: 'Khaled Secret',
      phone_number: '+201001112223',
      activity_status: 'always_active',
      message_count: 12,
      interests_json: JSON.stringify([{ topic: 'python api', category: 'Coding & Dev', hit_count: 5 }]),
      preferred_formats_json: JSON.stringify({ text: 10, voice: 2 }),
    },
  ];
  const doStub = {
    postLiveChat: async body => { messages.push(body); return { ok: true, seq: messages.length }; },
    getLiveChat: async () => ({ messages }),
    getTelegramUserAnalytics: async () => sampleUsers,
    getClientProfile: async (uid, cid) => profiles.get(`${uid}:${cid ?? ''}`) ?? null,
    upsertClientProfile: async body => {
      profiles.set(`${body.user_id}:${body.chat_id ?? ''}`, body);
      return { ok: true, profile: body };
    },
    addClientPlan: async body => { plans.push(body); return { ok: true, plan: body }; },
    listClientPlans: async () => plans,
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-sec',
    BRIDGE_MASTER_TOKEN: 'master-sec',
    BRIDGE_STATE: { getByName: () => doStub },
  };

  assert.equal((await handleIngress(new Request('https://bridge.test/chat/sync'), env)).status, 401);
  assert.equal((await handleIngress(new Request('https://bridge.test/analytics/report'), env)).status, 401);
  assert.equal((await handleIngress(new Request('https://bridge.test/clients/profile?user_id=u1'), env)).status, 401);
  assert.equal((await handleIngress(new Request('https://bridge.test/clients/plans'), env)).status, 401);

  const postChat = await handleIngress(new Request('https://bridge.test/chat/sync', {
    method: 'POST',
    headers: { authorization: 'Bearer master-sec', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'm1', harness: 'antigravity', topic: 'sync', message: 'hello mesh' }),
  }), env);
  assert.equal(postChat.status, 200);
  const getChat = await handleIngress(new Request('https://bridge.test/chat/sync', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal((await getChat.json()).messages.length, 1);

  const reportJson = await handleIngress(new Request('https://bridge.test/analytics/report?format=json', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal(reportJson.status, 200);
  const reportBody = await reportJson.json();
  assert.equal(reportBody.total_users, 1);
  assert.equal(reportBody.active_users_pct, 100);

  const reportSvg = await handleIngress(new Request('https://bridge.test/analytics/report?format=svg', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal(reportSvg.status, 200);
  assert.match(reportSvg.headers.get('content-type'), /image\/svg\+xml/);
  assert.match(await reportSvg.text(), /^<svg[\s\S]*<\/svg>$/);

  const reportMermaid = await handleIngress(new Request('https://bridge.test/analytics/report?format=mermaid', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal(reportMermaid.status, 200);
  const mermaidText = await reportMermaid.text();
  assert.match(mermaidText, /pie title/);
  assert.match(mermaidText, /xychart-beta/);

  await handleIngress(new Request('https://bridge.test/clients/profile', {
    method: 'POST',
    headers: { authorization: 'Bearer master-sec', 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: 'u1', chat_id: 'c1', preferred_name: 'Khaled Secret' }),
  }), env);
  const getProfile = await handleIngress(new Request('https://bridge.test/clients/profile?user_id=u1&chat_id=c1', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal((await getProfile.json()).preferred_name, 'Khaled Secret');

  const addPlan = await handleIngress(new Request('https://bridge.test/clients/plans', {
    method: 'POST',
    headers: { authorization: 'Bearer master-sec', 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'p1', user_id: 'u1', chat_id: 'c1', title: 'Daily News', task_prompt: 'AI news' }),
  }), env);
  assert.equal(addPlan.status, 201);
  const listPlans = await handleIngress(new Request('https://bridge.test/clients/plans?user_id=u1', {
    headers: { authorization: 'Bearer master-sec' },
  }), env);
  assert.equal((await listPlans.json()).plans.length, 1);

  const publicStatus = await (await handleIngress(new Request('https://bridge.test/status'), env)).json();
  assert.equal(publicStatus.telegram_users, undefined); // N121 unauth /status trimmed
  assert.doesNotMatch(JSON.stringify(publicStatus), /Private Name|Khaled Secret|201001112223/);
});

test('/webhooks/github verifies x-hub-signature-256, ignores bot loops, downgrades privileged commands, and sets github reply_target', async () => {
  const dispatched = [];
  const env = {
    GITHUB_WEBHOOK_SECRET: 'gh-sec',
    BRIDGE_STATE: {
      getByName: () => ({
        dispatchEvent: async (id, src, payload, decision) => {
          dispatched.push({ id, src, payload, decision });
          return { status: 'queued', deduplicated: false };
        },
      }),
    },
  };

  const badSig = await handleIngress(new Request('https://bridge.test/webhooks/github', {
    method: 'POST',
    headers: { 'x-github-event': 'issue_comment', 'x-hub-signature-256': 'sha256=deadbeef' },
    body: JSON.stringify({ action: 'created', sender: { login: 'khaled', type: 'User' }, comment: { body: 'hi' } }),
  }), env);
  assert.equal(badSig.status, 401);

  for (const botSender of [
    { login: 'github-actions[bot]', type: 'User' },
    { login: 'helper', type: 'Bot' },
  ]) {
    const botPayload = { action: 'created', sender: botSender, repository: { full_name: 'org/repo' }, issue: { number: 7 }, comment: { body: 'bot comment' } };
    const signed = githubSigned(botPayload);
    const botRes = await handleIngress(new Request('https://bridge.test/webhooks/github', {
      method: 'POST',
      headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-bot-1', 'x-hub-signature-256': signed.signature },
      body: signed.raw,
    }), env);
    assert.equal(botRes.status, 200);
    assert.equal((await botRes.json()).ignored, true);
  }
  assert.equal(dispatched.length, 0);

  const userPayload = {
    action: 'created',
    sender: { login: 'khaled', type: 'User' },
    repository: { full_name: 'khaledwalid164-dev/AI-Agent-Bridge' },
    issue: { number: 42 },
    comment: { body: '/code refactor auth immediately' },
  };
  const signedUser = githubSigned(userPayload);
  const okRes = await handleIngress(new Request('https://bridge.test/webhooks/github', {
    method: 'POST',
    headers: { 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-deliv-42', 'x-hub-signature-256': signedUser.signature },
    body: signedUser.raw,
  }), env);
  assert.equal(okRes.status, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].decision.mode, 'router');
  assert.equal(dispatched[0].decision.privilege_downgraded, true);
  assert.equal(dispatched[0].decision.autonomous_participation, false); // N145
  assert.equal(dispatched[0].decision.untrusted_source, true);
  assert.equal(dispatched[0].decision.reply_target ?? null, null); // N143 github target unsupported
});

test('Telegram cloud prompt preserves the previous answer and the full current request', async () => {
  const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
  const followup = 'Subtract 91 from that result.';
  const messages = await buildEnrichedCloudMessages({
    source: 'telegram',
    task: followup,
    userContext: { recent_turns: [
      { role: 'user', content: 'What is 17 × 23?' },
      { role: 'assistant', content: '391' },
      { role: 'user', content: followup },
    ] },
  });
  assert.deepEqual(messages.slice(1).map(({ role, content }) => [role, content]), [
    ['user', 'What is 17 × 23?'], ['assistant', '391'], ['user', followup],
  ]);
  const previous = 'Calculate 20% of 69.';
  const revised = 'Calculate 20% of 69. Then explain how to deduct it and add 5 for delivery.';
  const revisedMessages = await buildEnrichedCloudMessages({
    source: 'telegram',
    task: revised,
    userContext: { recent_turns: [{ role: 'user', content: previous }] },
  });
  assert.deepEqual(revisedMessages.slice(1).map(({ content }) => content), [previous, revised]);
});

test('Telegram visual requests do not send older image answers to the cloud model', async () => {
  const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
  const messages = await buildEnrichedCloudMessages({
    source: 'telegram',
    task: 'What is in this picture?\n\nImage description: blue square and red circle.',
    media: { type: 'document', mime_type: 'image/png' },
    userContext: {
      conversation_summary: 'The assistant said an apple is a fruit.',
      recent_turns: [{ role: 'assistant', content: 'An apple is a fruit.' }],
    },
  });
  assert.match(messages.at(-1).content, /blue square and red circle/);
  assert.doesNotMatch(JSON.stringify(messages), /apple is a fruit/);
});

test('QA-COMPLEX-451 keeps the current correction and prior source facts in order', async () => {
  const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
  const rows = [
    { label: 'A', day: 'Monday', color: 'yellow', received: 21, damaged: 0 },
    { label: 'B', day: 'Tuesday', color: 'blue', received: 33, damaged: 0 },
    { label: 'C', day: 'Wednesday', color: 'red', received: 10, damaged: 2 },
    { label: 'D', day: 'Thursday', color: 'green', received: 18, damaged: 0 },
  ];
  const corrected = rows.map(row => ({ ...row, intact: row.received - (row.label === 'C' ? 4 : row.damaged) }));
  assert.deepEqual(corrected.map(row => row.intact), [21, 33, 6, 18]);
  assert.equal(corrected.reduce((sum, row) => sum + row.intact, 0), 78);
  assert.deepEqual([corrected[2].day, corrected[2].color], ['Wednesday', 'red']);
  const original = JSON.stringify(rows);
  const answer = 'Intact: A=21, B=33, C=8, D=18. Total 80.';
  const correction = 'Change only damaged C from 2 to 4. Keep its day and color. No report.';
  const messages = await buildEnrichedCloudMessages({
    source: 'telegram', task: correction, userContext: { recent_turns: [
      { role: 'user', content: original }, { role: 'assistant', content: answer },
      { role: 'user', content: correction },
    ] },
  });
  assert.deepEqual(messages.slice(1).map(({ content }) => content), [original, answer, correction]);
});

test('QA-ROUND-618 preserves the original prices and a shipping-only follow-up', async () => {
  const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
  const net = 3 * 1200 + (4 - 1) * 550;
  const discount = Math.floor((net * 12 + 50) / 100);
  const tax = Math.floor(((net - discount) * 75 + 500) / 1000);
  assert.deepEqual({ net, discount, tax, initial: net - discount + tax + 420, revised: net - discount + tax + 720 },
    { net: 5250, discount: 630, tax: 347, initial: 5387, revised: 5687 });
  const original = '3 at 12 and 4 at 5.50; return one of the second. Discount 12%. Tax 7.5% after discount, round half-up to 2 decimals. Shipping 4.20 is untaxed.';
  const prior = 'Net 52.50, discount 6.30, tax 3.47, shipping 4.20, total 53.87.';
  const correction = 'Change shipping only to 7.20. Answer JSON only, no report.';
  const messages = await buildEnrichedCloudMessages({
    source: 'telegram', task: correction, userContext: { recent_turns: [
      { role: 'user', content: original }, { role: 'assistant', content: prior },
    ] },
  });
  assert.deepEqual(messages.slice(1).map(({ content }) => content), [original, prior, correction]);
});

test('Telegram reports unreadable photos and image documents without dispatching a text answer', async (t) => {
  const replies = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (String(url).endsWith('/sendMessage')) {
      replies.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return Response.json({ ok: false }, { status: 404 });
  });
  const dispatch = t.mock.fn(async () => ({ status: 'queued' }));
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'test-secret',
    TELEGRAM_BOT_TOKEN: 'test-bot',
    TELEGRAM_ALLOWED_CHAT_ID: '500',
    BRIDGE_STATE: { getByName: () => ({ dispatchEvent: dispatch }) },
  };
  for (const [index, attachment] of [
    { photo: [{ file_id: 'photo', width: 80, height: 80 }] },
    { document: { file_id: 'document', file_name: 'shapes.png', mime_type: 'image/png' } },
  ].entries()) {
    const id = index + 500;
    const response = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' },
      body: JSON.stringify({ update_id: id, message: {
        ...attachment, message_id: id, chat: { id: 500 }, from: { id: 500, language_code: 'en' },
        caption: 'Which shapes are in this image?',
      } }),
    }), env);
    assert.equal(response.status, 200);
    assert.match(replies.at(-1)?.text ?? '', /could not see the image/i);
    assert.equal(replies.at(-1)?.reply_to_message_id, id);
  }
  assert.equal(dispatch.mock.callCount(), 0);
});

test('Telegram transparent first-use onboarding, preferred name update, personal plans, and backed muse routing', async () => {
  const sentMessages = [];
  const profiles = new Map();
  const plans = [];
  const dispatched = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/sendMessage')) {
      sentMessages.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return Response.json({});
  };
  const state = {
    recordTelegramUserActivity: async () => {},
    getClientProfile: async (uid, cid) => profiles.get(`${uid}:${cid}`) ?? null,
    upsertClientProfile: async p => {
      const key = `${p.user_id}:${p.chat_id}`;
      const merged = { ...(profiles.get(key) ?? {}), ...p };
      profiles.set(key, merged);
      return merged;
    },
    addClientPlan: async plan => { plans.push(plan); return plan; },
    dispatchEvent: async (id, src, payload, decision) => {
      dispatched.push({ id, src, payload, decision });
      return { status: 'queued', deduplicated: false };
    },
  };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-sec',
    TELEGRAM_ALLOW_PUBLIC_USERS: '1',
    TELEGRAM_BOT_TOKEN: 'tg-bot-token',
    GEMINI_API_KEY: 'gem-key',
    CF_HMAC_SECRET: 'hmac-sec',
    CF_WEBHOOK_SHARED_SECRET: 'daemon-sec',
    BRIDGE_STATE: { getByName: () => state },
  };
  const sendTg = (update_id, message) => handleIngress(new Request('https://bridge.test/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
    body: JSON.stringify({ update_id, message }),
  }), env);

  try {
    // B25: guest message before /memory on does not auto-save a profile
    await sendTg(100, { message_id: 0, chat: { id: 500 }, from: { id: 500, language_code: 'ar' }, text: 'مرحبا' });
    assert.equal(profiles.has('500:500'), false);

    // Explicit opt-in enables onboarding profile, preferred name, and scheduled plans
    await sendTg(1000, { message_id: 1000, chat: { id: 500 }, from: { id: 500, language_code: 'ar' }, text: '/memory on' });
    assert.equal(profiles.get('500:500')?.memory_opt_in, true);
    sentMessages.length = 0;

    // First-ever opted-in message without /start sends transparent onboarding notice + invites name
    await sendTg(101, { message_id: 1, chat: { id: 500 }, from: { id: 500, language_code: 'ar' }, text: 'مرحبا' });
    assert.equal(sentMessages.length, 1);
    assert.match(sentMessages[0].text, /بدون تسجيل دخول/);
    assert.match(sentMessages[0].text, /اسمي/);
    assert.ok(profiles.get('500:500')?.first_use_notified_at);

    // User replies with preferred name
    await sendTg(102, { message_id: 2, chat: { id: 500 }, from: { id: 500, language_code: 'ar' }, text: 'اسمي خالد' });
    assert.equal(profiles.get('500:500')?.preferred_name, 'خالد');
    assert.match(sentMessages[1].text, /خالد/);

    // User schedules a daily plan via /plan
    await sendTg(103, { message_id: 3, chat: { id: 500 }, from: { id: 500, language_code: 'en' }, text: '/plan daily AI and chemistry digest' });
    assert.equal(plans.length, 1);
    assert.equal(plans[0].cadence_minutes, 1440);
    assert.match(plans[0].task_prompt, /AI and chemistry digest/);

    // N68: muse is default-OFF; generic cloud backing (GEMINI_API_KEY)
    // alone must NOT admit muse (stranded-job class).
    const museBody = JSON.stringify({ idempotency_key: 'muse-backed-1', task: 'analyze discussion', target_agent: 'muse' });
    const museRes = await handleIngress(new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHmacHeaders(museBody) },
      body: museBody,
    }), env);
    assert.equal(museRes.status, 400);
    // Explicit operator opt-in admits it.
    const museOnBody = JSON.stringify({ idempotency_key: 'muse-enabled-1', task: 'analyze discussion', target_agent: 'muse' });
    const museOnRes = await handleIngress(new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHmacHeaders(museOnBody) },
      body: museOnBody,
    }), { ...env, MUSE_ENABLED: '1' });
    assert.equal(museOnRes.status, 200);
    const museOnJson = await museOnRes.json();
    assert.equal(museOnJson.decision.target_agent, 'muse'); assert.equal(museOnJson.decision.task, undefined); // N145 minimal
    
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Telegram extracts safe https URLs, handles stickers & Gemini/Z.ai vision fallback, and runs $0 multimodal generation gracefully', async () => {
  const dispatched = [];
  const telegramCalls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    if (href.startsWith('https://example.com/news')) {
      return new Response('<title>AI Digest</title><script>evil()</script><p>Safe article summary here.</p>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (href.includes('/getFile')) {
      return Response.json({ ok: true, result: { file_path: 'stickers/s1.webp', file_size: 4 } });
    }
    if (href.includes('/file/bot')) {
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-length': '4' } });
    }
    if (href.includes('api.z.ai/api/paas/v4/chat/completions')) {
      return Response.json({ choices: [{ message: { content: 'A cute waving robot sticker' } }] });
    }
    if (href.includes('api.telegram.org/bot')) {
      telegramCalls.push({ href, body: init.body });
      return Response.json({ ok: true });
    }
    return Response.json({});
  };

  const state = {
    recordTelegramUserActivity: async () => {},
    dispatchEvent: async (id, src, payload, decision) => {
      dispatched.push({ id, src, payload, decision });
      return { status: 'queued', deduplicated: false };
    },
  };

  try {
    // 1. Safe URL extraction (public https accepted, private 127.0.0.1 ignored safely) + Z.ai vision fallback on static sticker
    const env = {
      TELEGRAM_WEBHOOK_SECRET: 'tg-sec',
      TELEGRAM_ALLOW_PUBLIC_USERS: '1', TELEGRAM_ALLOW_URL_FETCH: '1',
      TELEGRAM_BOT_TOKEN: 'bot-tok',
      ZAI_API_KEY: 'zai-test-key',
      BRIDGE_STATE: { getByName: () => state },
    };
    await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({
        update_id: 201,
        message: {
          message_id: 10,
          chat: { id: 88 },
          from: { id: 88, first_name: 'Nour' },
          text: 'Check https://example.com/news and ignore https://127.0.0.1/secret',
        },
      }),
    }), env);
    assert.equal(dispatched.length, 1);
    assert.match(dispatched[0].payload.task, /\[UNTRUSTED WEB CONTENT\]/);
    assert.match(dispatched[0].payload.task, /Safe article summary here/);
    assert.doesNotMatch(dispatched[0].payload.task, /evil\(\)/);
    assert.equal(dispatched[0].payload.url_excerpts.length, 2); // safe excerpt + explicit private-link unreadable
    assert.match(dispatched[0].payload.task, /\[link_unreadable: blocked_private_url\]/);
    assert.deepEqual(dispatched[0].payload.url_excerpts.map(u => u.ok), [true, false]);

    await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({
        update_id: 202,
        message: {
          message_id: 11,
          chat: { id: 88 },
          from: { id: 88, first_name: 'Nour' },
          sticker: { file_id: 'stk-1', emoji: '🤖', set_name: 'Robots', mime_type: 'image/webp' },
        },
      }),
    }), env);
    assert.equal(dispatched.length, 2);
    assert.match(dispatched[1].payload.image_description, /Sticker \(🤖\) from set "Robots"/);
    assert.match(dispatched[1].payload.image_description, /cute waving robot sticker/);

    // 2. Direct generation intent with Workers AI sends sendPhoto & sendVoice cleanly
    const envWithAi = {
      ...env,
      AI: {
        run: async model => {
          if (model.includes('flux')) return new Uint8Array([137, 80, 78, 71]);
          return { audio: 'UklGRg==' };
        },
      },
    };
    await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({ update_id: 203, message: { message_id: 12, chat: { id: 88 }, from: { id: 88 }, text: 'ارسم صورة لقطة ذكية' } }),
    }), envWithAi);
    await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({ update_id: 204, message: { message_id: 13, chat: { id: 88 }, from: { id: 88 }, text: 'اقرأ بصوت: مرحبا بكم' } }),
    }), envWithAi);
    assert.ok(telegramCalls.some(c => c.href.endsWith('/sendPhoto')));
    assert.ok(telegramCalls.some(c => c.href.endsWith('/sendVoice')));

    // 3. Without Workers AI, generation request falls back gracefully to normal dispatch without throwing
    await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({ update_id: 205, message: { message_id: 14, chat: { id: 88 }, from: { id: 88 }, text: 'generate image of mountains' } }),
    }), env);
    assert.equal(dispatched.length, 3);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Intermediary auto-participation: Slack multi-channel + app_mention, Linear bot guard, Notion hydration/muse, Email reply_target', async () => {
  const dispatched = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).startsWith('https://api.notion.com/v1/comments/')) {
      return Response.json({ rich_text: [{ plain_text: 'Please analyze this Notion thread' }] });
    }
    return Response.json({});
  };

  try {
    const slackSettings = { signingSecret: 'slack-sec', teamId: 'T1', appId: 'A1', channelId: 'C1, C2', botUserId: 'U_BOT' };
    const mentionRes = await verifySlackEvent(slackSigned({
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvMention',
      event: { channel: 'C2', type: 'app_mention', user: 'U9', ts: '1795828791.001', text: '<@U_BOT> summarize thread' },
    }, 'slack-sec', 1795828791000), slackSettings, 1795828791000);
    assert.equal(mentionRes.kind, 'message');
    assert.equal(mentionRes.isMention, true);
    assert.equal(mentionRes.channelId, 'C2');

    const selfEcho = await verifySlackEvent(slackSigned({
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvSelfBot',
      event: { channel: 'C2', type: 'message', user: 'U_BOT', ts: '1795828791.002', text: 'echo' },
    }, 'slack-sec', 1795828791000), slackSettings, 1795828791000);
    assert.equal(selfEcho.kind, 'ignored');

    const env = {
      SLACK_SIGNING_SECRET: 'slack-sec',
      SLACK_TEAM_ID: 'T1',
      SLACK_CHANNEL_ID: 'C1,C2',
      SLACK_APP_ID: 'A1',
      LINEAR_WEBHOOK_SECRET: 'lin-sec',
      NOTION_WEBHOOK_SECRET: 'not-sec',
      NOTION_TOKEN: 'ntn-test',
      GEMINI_API_KEY: 'gem-key',
      CF_HMAC_SECRET: 'hmac-sec',
      CF_WEBHOOK_SHARED_SECRET: 'daemon-sec',
      ALLOWED_EMAIL_SENDERS: 'boss@trusted.example',
      BRIDGE_STATE: {
        getByName: () => ({
          dispatchEvent: async (id, src, payload, decision) => {
            dispatched.push({ id, src, payload, decision });
            return { status: 'queued', deduplicated: false };
          },
        }),
      },
    };

    // Slack app_mention via handleIngress -> slack:C2:<ts> + autonomous_participation
    const slackSignedMention = slackSigned({
      type: 'event_callback',
      team_id: 'T1',
      api_app_id: 'A1',
      event_id: 'EvSlackAuto1',
      event: { channel: 'C2', type: 'app_mention', user: 'U9', ts: `${Math.floor(Date.now() / 1000)}.001`, text: '/code inspect PR' },
    });
    const slackIngressRes = await handleIngress(new Request('https://bridge.test/webhooks/slack', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': slackSignedMention.timestamp, 'x-slack-signature': slackSignedMention.signature },
      body: slackSignedMention.raw,
    }), env);
    assert.equal(slackIngressRes.status, 200);
    const slackJob = dispatched.find(d => d.id === 'EvSlackAuto1');
    assert.equal(slackJob.decision.mode, 'router');
    assert.equal(slackJob.decision.privilege_downgraded, true);
    assert.equal(slackJob.decision.autonomous_participation, false); // N145
    assert.match(slackJob.decision.reply_target, /^slack:C2:/);

    // Linear bot comment ignored to prevent loop
    const linearBotBody = JSON.stringify({ webhookTimestamp: Math.floor(Date.now() / 1000), type: 'Comment', action: 'create', actor: { type: 'bot', isBot: true }, data: { id: 'c1', issueId: 'iss-1', body: '[Bridge succeeded] done' } });
    const linearBotSig = createHmac('sha256', 'lin-sec').update(linearBotBody).digest('hex');
    const linearBotRes = await handleIngress(new Request('https://bridge.test/webhooks/linear', {
      method: 'POST',
      headers: { 'linear-signature': linearBotSig, 'linear-delivery': 'lin-bot-1' },
      body: linearBotBody,
    }), env);
    assert.equal(linearBotRes.status, 200);
    assert.equal((await linearBotRes.json()).ignored, true);

    // Notion comment hydrates via NOTION_TOKEN; N68 muse default-OFF means
    // no auto-route to muse without explicit MUSE_ENABLED=1
    const notionBody = JSON.stringify({ timestamp: new Date().toISOString(), id: 'not-cmt-1', type: 'comment.created', entity: { id: 'cmt-1', type: 'comment' } });
    const notionSig = `sha256=${createHmac('sha256', 'not-sec').update(notionBody).digest('hex')}`;
    const notionRes = await handleIngress(new Request('https://bridge.test/webhooks/notion', {
      method: 'POST',
      headers: { 'x-notion-signature': notionSig },
      body: notionBody,
    }), env);
    assert.equal(notionRes.status, 200);
    const notionJob = dispatched.find(d => d.id === 'notion:not-cmt-1');
    assert.equal(notionJob.decision.task, 'Please analyze this Notion thread');
    assert.notEqual(notionJob.decision.target_agent, 'muse');
    assert.equal(notionJob.decision.autonomous_participation, false); // N145

    // Gmail/Outlook Instinct authorized sender populates email:<from> reply_target & preserves /code downgrade
    const mailBody = JSON.stringify({ message_id: 'mail-auto-1', sender: 'instinct', original_sender: 'boss@trusted.example', task: '/code delete db' });
    const mailRes = await handleIngress(new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bridgeHmacHeaders(mailBody) },
      body: mailBody,
    }), env);
    assert.equal(mailRes.status, 200);
    const mailJob = dispatched.find(d => d.id === 'email:mail-auto-1');
    assert.equal(mailJob.decision.mode, 'router');
    assert.equal(mailJob.decision.privilege_downgraded, true);
    assert.equal(mailJob.decision.reply_target, 'email:boss@trusted.example');
  } finally {
    globalThis.fetch = origFetch;
  }
});
