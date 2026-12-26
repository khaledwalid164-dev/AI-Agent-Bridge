import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import { deliverReplyTarget, handleIngress } from '../src/ingress.mjs';
import { completionReplySummary, sendTelegramMedia } from '../src/reply-delivery.mjs';

test('allowlisted Telegram update persists telegram reply target for eventual completion delivery', async () => {
  const body = JSON.stringify({ update_id: 77, message: { message_id: 8, chat: { id: 1234567 }, text: 'Check bridge health' } });
  let dispatched;
  const tasks = [];
  const state = {
    dispatchEvent: async (_id, _source, payload, decision) => { dispatched = { payload, decision }; return { status: 'queued', control_mode: 'RUNNING', daemons_connected: 1 }; },
    status: async () => ({ control_mode: 'RUNNING', daemons_connected: 1 }),
  };
  const secret = 'telegram-webhook-test-secret';
  const response = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': secret },
    body,
  }), {
    TELEGRAM_WEBHOOK_SECRET: secret,
    TELEGRAM_ALLOWED_CHAT_ID: '1234567',
    BRIDGE_STATE: { getByName: () => state },
  }, { waitUntil: promise => tasks.push(promise) });
  await Promise.all(tasks);
  assert.equal(response.status, 200);
  assert.equal(dispatched.payload.reply_target, 'telegram:1234567:8');
  assert.equal(dispatched.decision.reply_target, 'telegram:1234567:8');
});

test('Telegram analytics migration is valid SQLite and enforces composite user/chat ownership', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(await readFile(new URL('../migrations/0003-telegram-user-analytics.sql', import.meta.url), 'utf8'));
  db.prepare(`INSERT INTO telegram_users(user_id,chat_id,first_seen_at,last_seen_at,updated_at) VALUES(?,?,?,?,?)`).run('u1', 'c1', 1, 1, 1);
  db.prepare(`INSERT INTO telegram_user_events(id,user_id,chat_id,media_type,created_at) VALUES(?,?,?,?,?)`).run('e1', 'u1', 'c1', 'voice', 2);
  assert.throws(() => db.prepare(`INSERT INTO telegram_user_events(id,user_id,chat_id,media_type,created_at) VALUES(?,?,?,?,?)`).run('e2', 'u1', 'c2', 'voice', 2));
  db.close();
});

test('Telegram identity migration is SQLite-valid and constructor-style column guards are idempotent', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(await readFile(new URL('../migrations/0003-telegram-user-analytics.sql', import.meta.url), 'utf8'));
    const migration = await readFile(new URL('../migrations/0004-telegram-seamless-identity.sql', import.meta.url), 'utf8');
    const apply = () => {
      db.exec(migration);
      const columns = new Set(db.prepare('PRAGMA table_info(telegram_users)').all().map(column => column.name));
      for (const name of ['display_name', 'telegram_number', 'phone_number']) if (!columns.has(name)) db.exec(`ALTER TABLE telegram_users ADD COLUMN ${name} TEXT`);
    };
    apply(); apply();
    assert.deepEqual(db.prepare('PRAGMA table_info(telegram_users)').all().filter(column => ['display_name', 'telegram_number', 'phone_number'].includes(column.name)).map(column => column.name), ['display_name', 'telegram_number', 'phone_number']);
    db.prepare('INSERT INTO telegram_users(user_id,chat_id,first_seen_at,last_seen_at,updated_at,display_name,telegram_number,phone_number) VALUES(?,?,?,?,?,?,?,?)').run('123', '123', 1, 1, 1, 'A Name', '123', '+123456789');
    assert.equal(db.prepare('SELECT phone_number FROM telegram_users WHERE user_id=?').get('123').phone_number, '+123456789');
  } finally { db.close(); }
});

test('Telegram delivers text without a document even when a provider included a declined report', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, result: { message_id: 9 } }));
  for (const [taskSummary, resultSummary] of [
    ['Explain the result. Do not attach a report.', 'The result is 300.'],
    ['Read the attached CSV. No attachments in your reply.', 'The stock counts are 11 and 14.'],
    ['Summarize the DOCX. Do not create a report.', 'The document records two decisions.'],
    ['QA-COMPLEX-451: Change only damaged C from 2 to 4. No report.', 'C: Wednesday, red, 6 intact. Total: 78.'],
    ['QA-ROUND-618: Change shipping to 7.20. Do not attach a report.', 'Shipping: 7.20. Total: 56.87.'],
    ['QA-CONSTRAINT-572: Follow the constraints. No report.', 'Constraints satisfied.'],
    ['QA-AMBIG-206: Explain the ambiguity. No report.', 'The supplied information is ambiguous.'],
  ]) {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567:8',
      idempotencyKey: 'tg-no-report',
      taskSummary,
      resultSummary,
      ok: true,
      body: { artifacts: [{ filename: 'research-report.md', base64: 'cmVwb3J0', mimeType: 'text/markdown' }] },
    });
    assert.equal(result.delivered, true);
    const [url, request] = send.mock.calls.at(-1).arguments;
    assert.match(String(url), /\/sendMessage$/);
    assert.equal(JSON.parse(request.body).text, resultSummary);
  }
  assert.equal(send.mock.callCount(), 7);
});

test('Telegram JSON-only format removes the research footer without adding HTML or attachments', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, result: { message_id: 9 } }));
  const base = {
    env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
    replyTarget: 'telegram:1234567:8',
    idempotencyKey: 'tg-json',
    taskSummary: 'Return JSON only.',
    ok: true,
    body: { artifacts: [{ filename: 'research-report.md', base64: 'cmVwb3J0', mimeType: 'text/markdown' }] },
  };
  for (const [resultSummary, expected] of [
    ['`'.repeat(3) + 'json\n{"stock":[11,14],"symbol":"<"}\n' + '`'.repeat(3) + '\n\nSources:\n- https://example.invalid', { stock: [11, 14], symbol: '<' }],
    ['Here is a malformed answer: {', { error: 'invalid_json_output' }],
    [JSON.stringify({ text: 'x'.repeat(4100) }), { error: 'json_output_too_long' }],
  ]) {
    assert.equal((await deliverReplyTarget({ ...base, resultSummary })).delivered, true);
    const [url, request] = send.mock.calls.at(-1).arguments;
    assert.match(String(url), /\/sendMessage$/);
    const payload = JSON.parse(request.body);
    assert.equal(payload.parse_mode, undefined);
    assert.equal(payload.reply_to_message_id, 8);
    assert.deepEqual(JSON.parse(payload.text), expected);
  }
  assert.equal(send.mock.callCount(), 3);
});

test('QA-PLAN-741 preserves independently calculated values and exactly five JSON keys', async (t) => {
  const expected = {
    stock_A: 24 - 4 - 8 + 10, stock_B: 16 - 2 - 6 + 5, stock_C: 10 - 3 - 4 + 7,
    purchase_total: ((10 * 3 + 5 * 4) * 90 + (7 * 2 + 6) * 100) / 100,
    finish_time: `09:${Math.max(20, 30) + 15}`,
  };
  assert.deepEqual(expected, { stock_A: 22, stock_B: 13, stock_C: 10, purchase_total: 65, finish_time: '09:45' });
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const result = await deliverReplyTarget({
    env: { TELEGRAM_BOT_TOKEN: 'fixture' }, replyTarget: 'telegram:123:9',
    idempotencyKey: 'qa-plan-741', ok: true,
    taskSummary: 'أرجع JSON فقط، بلا بحث أو ملف أو روابط.',
    resultSummary: JSON.stringify(expected) + '\n\nSources:\nhttps://example.invalid',
    body: { artifacts: [{ filename: 'research-report.md', base64: 'cmVwb3J0' }] },
  });
  assert.equal(result.delivered, true);
  assert.equal(send.mock.callCount(), 1);
  assert.match(String(send.mock.calls[0].arguments[0]), /\/sendMessage$/);
  const payload = JSON.parse(send.mock.calls[0].arguments[1].body);
  assert.deepEqual(JSON.parse(payload.text), expected);
  assert.equal(payload.parse_mode, undefined);
});

test('QA-FMT-462 keeps the supplied link verbatim, omits extra links, and sends no file', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const link = 'https://example.com/docs?q=qa&lang=ar';
  const result = await deliverReplyTarget({
    env: { TELEGRAM_BOT_TOKEN: 'fixture' }, replyTarget: 'telegram:123:9', idempotencyKey: 'qa-fmt-462',
    taskSummary: `احسب 3×4+2 ثم أجب في سطرين فقط دون ملف أو روابط إضافية: السطر الأول «المجموع: النتيجة»، والثاني الرابط التالي كما هو: ${link}`,
    resultSummary: `المجموع: 14\n[${link}](${link})\n\nRelated search references (unverified):\nhttps://example.invalid/extra`,
    body: { artifacts: [{ filename: 'research-report.md', base64: 'cmVwb3J0' }] }, ok: true,
  });
  assert.equal(result.delivered, true);
  assert.equal(send.mock.callCount(), 1);
  const [url, request] = send.mock.calls[0].arguments;
  assert.match(String(url), /\/sendMessage$/);
  const payload = JSON.parse(request.body);
  assert.equal(payload.text, `المجموع: 14\n${link}`);
  assert.equal(payload.parse_mode, undefined);
});

test('a normal short answer does not upload a provider-created research-report', async (t) => {
  const send = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const result = await deliverReplyTarget({
    env: { TELEGRAM_BOT_TOKEN: 'fixture' }, replyTarget: 'telegram:123:9', idempotencyKey: 'tg-short-report',
    taskSummary: 'كم ناتج 17 × 23؟ اشرح الحساب باختصار.',
    resultSummary: '17 × 23 = 391.',
    body: { artifacts: [{ filename: 'research-report.md', base64: 'cmVwb3J0' }] }, ok: true,
  });
  assert.equal(result.delivered, true);
  assert.equal(send.mock.callCount(), 1);
  assert.match(String(send.mock.calls[0].arguments[0]), /\/sendMessage$/);
});

test('Telegram completion strips internal cloud fallback banners', () => {
  assert.equal(completionReplySummary({ ok: true, output: '[Cloud fallback: workers-ai]\nHere is your answer.' }, 'telegram:123', [], 'succeeded'), 'Here is your answer.');
});

test('Telegram completion target sends a bounded status summary to the exact chat', async () => {
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => {
    sent = { url: String(url), body: JSON.parse(init.body) };
    return Response.json({ ok: true, result: { message_id: 9 } });
  };
  try {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567',
      idempotencyKey: 'tg-77',
      taskSummary: 'Check bridge health',
      resultSummary: 'healthy',
      ok: true,
      provider: 'workers-ai',
    });
    assert.deepEqual(result, { delivered: true, channel: 'telegram' });
    assert.match(sent.url, /\/sendMessage$/);
    assert.equal(sent.body.chat_id, '1234567');
    assert.doesNotMatch(sent.body.text, /Bridge|succeeded/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Telegram completion target includes reply message and forum thread identifiers', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => { sent.push(JSON.parse(init.body)); return Response.json({ ok: true }); };
  try {
    assert.deepEqual(await deliverReplyTarget({ env: { TELEGRAM_BOT_TOKEN: 'fixture-token' }, replyTarget: 'telegram:-99:12:34', idempotencyKey: 'tg-thread', taskSummary: '', resultSummary: 'done', ok: true }), { delivered: true, channel: 'telegram' });
    assert.equal(sent[0].chat_id, '-99');
    assert.equal(sent[0].reply_to_message_id, 12);
    assert.equal(sent[0].message_thread_id, 34);
  } finally { globalThis.fetch = originalFetch; }
});

test('Telegram generated media uses multipart delivery and preserves reply/thread metadata', async () => {
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (url, init) => { sent = { url: String(url), form: init.body }; return Response.json({ ok: true }); };
  try {
    const result = await deliverReplyTarget({ env: { TELEGRAM_BOT_TOKEN: 'fixture-token' }, replyTarget: 'telegram:-99:12:34', idempotencyKey: 'media-1', taskSummary: '', resultSummary: 'caption', ok: true, body: { media_reply: { kind: 'photo', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png', filename: 'generated.png', caption: 'generated' } } });
    assert.deepEqual(result, { delivered: true, channel: 'telegram', media: 'photo' });
    assert.match(sent.url, /\/sendPhoto$/);
    assert.equal(sent.form.get('chat_id'), '-99');
    assert.equal(sent.form.get('reply_to_message_id'), '12');
    assert.equal(sent.form.get('message_thread_id'), '34');
    assert.equal(sent.form.get('caption'), 'generated');
    assert.equal(sent.form.get('photo').name, 'generated.png');
  } finally { globalThis.fetch = originalFetch; }
});

test('Telegram media URL delivery rejects private targets and supports safe public URLs', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => { if (!String(url).includes('api.telegram.org')) return new Response(new Uint8Array([37,80,68,70]), { headers: { 'content-type': 'application/pdf' } }); requests.push({ url: String(url), body: init.body }); return Response.json({ ok: true }); }; // N144 media fetched+validated, uploaded multipart
  try {
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'fixture-token' }, '123', { kind: 'document', url: 'https://files.example.test/report.pdf' }), { delivered: true });
    assert.ok(requests[0].body instanceof FormData); assert.equal(requests[0].body.get('document').name, 'report.pdf');
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'fixture-token' }, '123', { kind: 'photo', url: 'https://127.0.0.1/private.png' }), { delivered: false, error: 'invalid_media_url' });
  } finally { globalThis.fetch = originalFetch; }
});

test('email reply target posts only to the configured public Instinct webhook and records bounded provider telemetry', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  const events = [];
  globalThis.fetch = async (url, init) => { request = { url: String(url), body: JSON.parse(init.body) }; return Response.json({ accepted: true }); };
  try {
    const result = await deliverReplyTarget({ env: { INSTINCT_EMAIL_WEBHOOK: 'https://mail.example.test/reply', CF_HMAC_SECRET: 'reply-hmac-fixture' }, replyTarget: 'email:user@example.test', idempotencyKey: 'email-job', taskSummary: 'task', resultSummary: 'done', ok: true, state: { recordHopTelemetry: (...args) => events.push(args) } });
    assert.equal(result.delivered, true);
    assert.equal(result.provider, 'gmail');
    assert.equal(request.url, 'https://mail.example.test/reply');
    assert.equal(request.body.reply_target, 'user@example.test');
    assert.equal(events[0][1], 'email_reply_delivery');
    assert.equal(events[0][2].agent, 'gmail');
    const unconfigured = await deliverReplyTarget({ env: {}, replyTarget: 'email:user@example.test', idempotencyKey: 'no-mail', taskSummary: '', resultSummary: '', ok: true });
    assert.equal(unconfigured.error, 'unconfigured');
    const blocked = await deliverReplyTarget({ env: { INSTINCT_EMAIL_WEBHOOK: 'https://127.0.0.1/hook', CF_HMAC_SECRET: 'reply-hmac-fixture' }, replyTarget: 'email:user@example.test', idempotencyKey: 'ssrf', taskSummary: '', resultSummary: '', ok: true });
    assert.equal(blocked.delivered, false);
  } finally { globalThis.fetch = originalFetch; }
});

test('Slack failure completion honors the authorized reply target and thread', async () => {
  const originalFetch = globalThis.fetch;
  let sent;
  globalThis.fetch = async (_url, init) => {
    sent = JSON.parse(init.body);
    return Response.json({ ok: true, ts: '1710000000.000002' });
  };
  try {
    const result = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'slack:C123:1710000000.000001',
      idempotencyKey: 'slack-failure-fixture',
      taskSummary: 'run report',
      resultSummary: 'execution failed',
      ok: false,
      provider: 'fixture',
    });
    assert.deepEqual(result, { delivered: true, channel: 'slack' });
    assert.equal(sent.channel, 'C123');
    assert.equal(sent.thread_ts, '1710000000.000001');
    assert.match(sent.text, /^\[Bridge failed\] run report/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Slack HTTP 200 without explicit API success is not recorded as delivered', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ts: '1710000000.000002' });
  try {
    const result = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'slack:C123:1710000000.000001',
      idempotencyKey: 'slack-unconfirmed-fixture',
      taskSummary: 'run report',
      resultSummary: 'done',
      ok: true,
      provider: 'fixture',
    });
    assert.deepEqual(result, { delivered: false, channel: 'slack' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('job completion records Telegram reply delivery without persisting chat identifiers', async () => {
  const originalFetch = globalThis.fetch;
  const events = [];
  globalThis.fetch = async () => Response.json({ ok: true, result: { message_id: 10 } });
  const state = {
    completeJob: async () => ({ updated: true, task: 'health check', reply_target: 'telegram:1234567', status: 'succeeded' }),
    recordHopTelemetry: (key, event, details) => events.push({ key, event, details }),
  };
  try {
    const response = await handleIngress(new Request('https://bridge.test/jobs/complete', {
      method: 'POST',
      headers: { authorization: 'Bearer daemon-secret', 'content-type': 'application/json' },
      body: JSON.stringify({ idempotency_key: 'tg-proof-1', ok: true, output: 'healthy', provider: 'workers-ai' }),
    }), {
      CF_WEBHOOK_SHARED_SECRET: 'daemon-secret',
      TELEGRAM_BOT_TOKEN: 'fixture-token',
      BRIDGE_STATE: { getByName: () => state },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(events, [{
      key: 'tg-proof-1', event: 'telegram_reply_delivery',
      details: { agent: 'telegram', status: 'delivered', source: 'telegram', extra: { provider: 'workers-ai', failure_reason: null } },
    }]);
    assert.doesNotMatch(JSON.stringify(events), /1234567/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('both completion handlers preserve Telegram answer newlines, omit the echoed task, and do not truncate at 240 chars', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  const completion = async (path, auth, env) => {
    const state = {
      completeJob: async () => ({ updated: true, task: 'Summarize the private prompt', reply_target: 'telegram:1234567', status: 'succeeded' }),
    };
    const response = await handleIngress(new Request(`https://bridge.test${path}`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotency_key: `telegram-${path}`, ok: true, output: `first line\n${'answer '.repeat(60)}` }),
    }), { ...env, TELEGRAM_BOT_TOKEN: 'fixture-token', BRIDGE_STATE: { getByName: () => state } });
    assert.equal(response.status, 200);
  };
  try {
    await completion('/jobs/complete', 'Bearer daemon-secret', { CF_WEBHOOK_SHARED_SECRET: 'daemon-secret' });
    await completion('/jobs/cloud-callback', 'Bearer callback-secret', { CLOUD_CALLBACK_SECRET: 'callback-secret' });
    assert.equal(sent.length, 2);
    for (const text of sent) {
      assert.match(text, /^first line\n/); assert.doesNotMatch(text, /\[Bridge/);
      assert.ok(text.length > 240);
      assert.doesNotMatch(text, /Summarize the private prompt/);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('retry_wait Telegram completion reports a retry and does not claim terminal failure', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  const complete = async (path, authorization, env) => handleIngress(new Request(`https://bridge.test${path}`, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: `retry-${path}`, ok: false, error: 'temporary provider timeout', provider: 'fixture' }),
  }), {
    ...env,
    TELEGRAM_BOT_TOKEN: 'fixture-token',
    BRIDGE_STATE: { getByName: () => ({
      completeJob: async () => ({ updated: true, status: 'retry_wait', attempts: 1, task: 'make report', reply_target: 'telegram:1234567' }),
    }) },
  });
  try {
    const completeResponse = await complete('/jobs/complete', 'Bearer fixture', { CF_WEBHOOK_SHARED_SECRET: 'fixture' });
    const callbackResponse = await complete('/jobs/cloud-callback', 'Bearer callback', { CLOUD_CALLBACK_SECRET: 'callback' });
    assert.equal(completeResponse.status, 200);
    assert.equal(callbackResponse.status, 200);
    assert.equal(sent.length, 2);
    for (const message of sent) {
      assert.match(message, /will be retried/);
      assert.match(message, /temporary provider timeout/);
      assert.doesNotMatch(message, /\[Bridge/);
      assert.doesNotMatch(message, /permanent|terminal/i);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('long Telegram replies are split at newline boundaries and sent sequentially', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  let inFlight = 0;
  let maxInFlight = 0;
  globalThis.fetch = async (_url, init) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const text = JSON.parse(init.body).text;
    await new Promise(resolve => setTimeout(resolve, 2));
    sent.push(text);
    inFlight--;
    return Response.json({ ok: true, result: { message_id: sent.length } });
  };
  const answer = Array.from({ length: 9 }, (_, i) => `Line ${i + 1}: ${'x'.repeat(600)}`).join('\n');
  try {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567',
      idempotencyKey: 'tg-long',
      taskSummary: 'This prompt must not appear',
      resultSummary: answer,
      ok: true,
      provider: 'dsh',
    });
    assert.deepEqual(result, { delivered: true, channel: 'telegram' });
    assert.ok(sent.length > 1);
    assert.ok(sent.every(chunk => chunk.length <= 3500));
    assert.equal(maxInFlight, 1);
    assert.equal(sent.join(''), answer);
    assert.doesNotMatch(sent.join(''), /This prompt must not appear/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
