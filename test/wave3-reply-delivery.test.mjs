import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverReplyTarget, sendTelegramMedia, splitSlackReply } from '../src/reply-delivery.mjs';

test('Wave3 Telegram multi-chunk retries transient 429/5xx within budget and exposes non-enumerable per-part state', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  let chunk2Attempts = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (calls.length === 1) {
      return Response.json({ ok: true, result: { message_id: 201 } });
    }
    chunk2Attempts += 1;
    if (chunk2Attempts === 1) {
      return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0.01 } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (chunk2Attempts === 2) {
      return new Response(JSON.stringify({ ok: false, error_code: 503, description: 'Service Unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    return Response.json({ ok: true, result: { message_id: 202 + calls.length } });
  };
  const longAnswer = Array.from({ length: 6 }, (_, i) => `Section ${i + 1}: ${'a'.repeat(700)}`).join('\n');
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:-10099:10:55',
      idempotencyKey: 'w3-tg-retry',
      taskSummary: 'task',
      resultSummary: longAnswer,
      ok: true,
    });
    // N144: 503 is ambiguous (may have delivered) -> no retry, partial.
    assert.equal(res.delivered, false);
    assert.equal(res.chunks_sent, 1);
    assert.equal(res.total_chunks, 2);
    assert.equal(res.partial, true);
    assert.deepEqual(res.sent_message_ids, [201]);
    assert.equal(res.unknown_ambiguous_index, 1);
    assert.equal(chunk2Attempts, 2); // 429 retried once, 503 not retried
    assert.ok(calls.every(c => c.message_thread_id === 55));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave3 Telegram preserves message_thread_id strictly across parse_mode, reply_to_message_id, and permanent partial failure', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if (body.text.startsWith('[Bridge succeeded]') && body.parse_mode) {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (body.text.startsWith('[Bridge succeeded]') && body.reply_to_message_id) {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message to be replied not found' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (body.text.startsWith('[Bridge succeeded]')) {
      return Response.json({ ok: true, result: { message_id: 301 } });
    }
    if (body.text.startsWith('[Bridge] Partial reply:')) {
      return Response.json({ ok: true, result: { message_id: 399 } });
    }
    // Chunk 2 fails with 429 retry_after exceeding budget -> must NOT strip message_thread_id!
    return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 120 }, description: 'Too Many Requests: retry after 120' }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    });
  };
  const longAnswer = Array.from({ length: 6 }, (_, i) => `Part ${i + 1}: ${'b'.repeat(700)}`).join('\n');
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:-10099:44:777',
      idempotencyKey: 'w3-tg-partial',
      taskSummary: 'task',
      resultSummary: longAnswer,
      ok: true,
      body: { parse_mode: 'MarkdownV2' },
    });
    assert.equal(res.delivered, false);
    assert.equal(res.channel, 'telegram');
    assert.equal(res.chunks_sent, 1);
    assert.equal(res.total_chunks, 2);
    assert.equal(res.partial, true);
    assert.deepEqual(res.sent_message_ids, [301]);
    assert.equal(res.unknown_ambiguous_index, null);
    assert.equal(res.recovery_notice_sent, true);
    assert.ok(sent.every(c => c.message_thread_id === 777), 'message_thread_id must never leak into main chat');
    const notice = sent[sent.length - 1];
    assert.match(notice.text, /^\[Bridge\] Partial reply: sent 1\/2 parts; part 2 failed/);
    assert.equal(notice.parse_mode, undefined);
    assert.equal(notice.reply_to_message_id, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave3 Telegram marks ambiguous network failure via unknown_ambiguous_index and skips recovery notice; chunk 0 failure is non-partial', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if (sent.length === 1) return Response.json({ ok: true, result: { message_id: 401 } });
    throw new Error('network reset');
  };
  const longAnswer = Array.from({ length: 6 }, (_, i) => `Line ${i + 1}: ${'c'.repeat(700)}`).join('\n');
  try {
    const ambiguous = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:12345',
      idempotencyKey: 'job-email-case-alpha',
      taskSummary: 'task',
      resultSummary: longAnswer,
      ok: true,
    });
    assert.equal(ambiguous.delivered, false);
    assert.equal(ambiguous.chunks_sent, 1);
    assert.equal(ambiguous.total_chunks, 2);
    assert.equal(ambiguous.partial, true);
    assert.deepEqual(ambiguous.sent_message_ids, [401]);
    assert.equal(ambiguous.unknown_ambiguous_index, 1);
    assert.equal(ambiguous.recovery_notice_sent, undefined);
    assert.equal(sent.length, 2, 'must not send partial-failure notice on ambiguous failure');

    sent.length = 0;
    globalThis.fetch = async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    };
    const chunk0Fail = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:12345',
      idempotencyKey: 'job-email-case-beta',
      taskSummary: 'task',
      resultSummary: longAnswer,
      ok: true,
    });
    assert.equal(chunk0Fail.delivered, false);
    assert.equal(chunk0Fail.chunks_sent, 0);
    assert.equal(chunk0Fail.partial, false);
    assert.deepEqual(chunk0Fail.sent_message_ids, []);
    assert.equal(chunk0Fail.unknown_ambiguous_index, null);
    assert.equal(chunk0Fail.recovery_notice_sent, undefined);
    assert.equal(sent.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave3 Email primary webhook failure/throw falls through to HMAC-signed INSTINCT_EMAIL_WEBHOOK', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const telemetry = [];
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    calls.push({ url: href, headers: init.headers, body: JSON.parse(init.body) });
    if (href.includes('primary.example.test')) {
      return new Response('upstream error', { status: 502 });
    }
    return Response.json({ accepted: true }, { status: 202 });
  };
  try {
    const res1 = await deliverReplyTarget({
      env: {
        EMAIL_OUTBOUND_WEBHOOK_URL: 'https://primary.example.test/outbound',
        INSTINCT_EMAIL_WEBHOOK: 'https://instinct.example.test/reply',
        CF_HMAC_SECRET: 'hmac-secret-test',
      },
      replyTarget: 'outlook:owner@example.test',
      idempotencyKey: 'w3-email-fallback-1',
      taskSummary: 'Check reactor',
      resultSummary: 'Nominal',
      ok: true,
      provider: 'zai',
      state: { recordHopTelemetry: (...args) => telemetry.push(args) },
    });
    assert.equal(res1.delivered, true);
    assert.equal(res1.channel, 'email');
    assert.equal(res1.provider, 'outlook');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://primary.example.test/outbound');
    assert.equal(calls[1].url, 'https://instinct.example.test/reply');
    assert.equal(calls[1].body.reply_target, 'owner@example.test');
    assert.match(calls[1].headers['x-bridge-signature'], /^sha256=[0-9a-f]{64}$/); // F13 prefixed format
    assert.equal(telemetry[0][1], 'email_reply_delivery');
    assert.equal(telemetry[0][2].status, 'delivered');

    calls.length = 0;
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href.includes('primary.example.test')) throw new Error('ECONNRESET');
      calls.push({ url: href, headers: init.headers, body: JSON.parse(init.body) });
      return Response.json({ accepted: true });
    };
    const res2 = await deliverReplyTarget({
      env: {
        EMAIL_OUTBOUND_WEBHOOK_URL: 'https://primary.example.test/outbound',
        INSTINCT_EMAIL_WEBHOOK: 'https://instinct.example.test/reply',
        CF_HMAC_SECRET: 'hmac-secret-test',
      },
      replyTarget: 'gmail:owner@example.test',
      idempotencyKey: 'w3-email-fallback-2',
      taskSummary: 'Task',
      resultSummary: 'Done',
      ok: true,
    });
    assert.equal(res2.delivered, true);
    assert.equal(res2.provider, 'gmail');
    assert.equal(calls.length, 1);

    globalThis.fetch = async () => new Response('down', { status: 503 });
    const noFallback = await deliverReplyTarget({
      env: { EMAIL_OUTBOUND_WEBHOOK_URL: 'https://primary.example.test/outbound', CF_HMAC_SECRET: 'w3-secret' },
      replyTarget: 'email:owner@example.test',
      idempotencyKey: 'w3-email-no-fallback',
      taskSummary: 'Task',
      resultSummary: 'Done',
      ok: true,
    });
    assert.equal(noFallback.delivered, false);
    assert.equal(noFallback.channel, 'email');
    assert.equal(noFallback.status, 503);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave3 Slack fixes ok:false null-target asymmetry, missing token surfacing, and >40k char chunking guard', async () => {
  const originalFetch = globalThis.fetch;
  const posted = [];
  globalThis.fetch = async (_url, init) => {
    posted.push(JSON.parse(init.body));
    return Response.json({ ok: true, ts: `1710000000.${posted.length}` });
  };
  try {
    const failedFallback = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_CHANNEL_ID: 'C999', REPLY_DEFAULT_SLACK: '1' },
      replyTarget: null,
      idempotencyKey: 'w3-slack-fail-null',
      taskSummary: 'Nightly build',
      resultSummary: 'Exited with code 1',
      ok: false,
      jobStatus: 'dead_letter',
    });
    assert.deepEqual(failedFallback, { delivered: true, channel: 'slack' });
    assert.equal(posted[0].channel, 'C999');
    assert.match(posted[0].text, /^\[Bridge failed\] Nightly build/);

    const missingTok = await deliverReplyTarget({
      env: {},
      replyTarget: 'slack:C123:1710000000.0001',
      idempotencyKey: 'w3-slack-notok',
      taskSummary: 'Task',
      resultSummary: 'Done',
      ok: true,
    });
    assert.deepEqual(missingTok, { delivered: false, channel: 'slack', error: 'missing_token' });

    posted.length = 0;
    const hugeSummary = Array.from({ length: 120 }, (_, i) => `Row ${i}: ${'x'.repeat(700)}`).join('\n');
    assert.ok(hugeSummary.length > 80_000);
    const hugeRes = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'xoxb-test' },
      replyTarget: 'slack:C777:1710000000.555',
      idempotencyKey: 'w3-slack-40k',
      taskSummary: 'Huge output',
      resultSummary: hugeSummary,
      ok: true,
    });
    assert.deepEqual(hugeRes, { delivered: true, channel: 'slack' });
    assert.ok(posted.length >= 2);
    assert.ok(posted.every(p => p.channel === 'C777' && p.thread_ts === '1710000000.555'));
    assert.ok(posted.every(p => p.text.length <= 40_000));
    assert.ok(splitSlackReply('z'.repeat(90_000)).every(c => c.length <= 40_000));

    globalThis.fetch = async () => Response.json({ ok: false, error: 'msg_too_long' });
    const apiErr = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'xoxb-test' },
      replyTarget: 'slack:C777',
      idempotencyKey: 'w3-slack-err',
      taskSummary: 'Task',
      resultSummary: 'Body',
      ok: true,
    });
    assert.deepEqual(apiErr, { delivered: false, channel: 'slack', error: 'msg_too_long' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Wave3 sendTelegramMedia enforces 10MB photo cap, 20MB/50MB limits, and mirrors thread/reply/429/5xx retries without mutation', async () => {
  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount += 1;
    return Response.json({ ok: true });
  };
  try {
    const photo11Mb = Object.freeze({ kind: 'photo', bytes: new Uint8Array(10 * 1024 * 1024 + 1) });
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'tok' }, '123', photo11Mb), { delivered: false, error: 'media_too_large' });
    assert.equal(fetchCount, 0, 'photo >10MB must be rejected before Telegram upload');

    const doc12Mb = Object.freeze({ kind: 'document', bytes: new Uint8Array(12 * 1024 * 1024) });
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'tok' }, '123', doc12Mb), { delivered: true });
    assert.equal(fetchCount, 1);

    const voice21Mb = Object.freeze({ kind: 'voice', bytes: new Uint8Array(20 * 1024 * 1024 + 1) });
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'tok' }, '123', voice21Mb), { delivered: false, error: 'media_too_large' });

    const audio25Mb = Object.freeze({ kind: 'audio', bytes: new Uint8Array(25 * 1024 * 1024) });
    assert.deepEqual(await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'tok' }, '123', audio25Mb), { delivered: true });

    // URL media: 429 retry + 400 reply_to_message_id fallback preserves threadId and never re-fetches external URL
    let externalGets = 0;
    const tgAttempts = [];
    const mediaObj = Object.freeze({ kind: 'photo', url: 'https://files.example.test/pic.png' });
    globalThis.fetch = async (url, init = {}) => {
      const href = String(url);
      if (href === 'https://files.example.test/pic.png') {
        externalGets += 1;
        return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } });
      }
      tgAttempts.push({
        url: href,
        thread: init.body.get('message_thread_id'),
        replyTo: init.body.get('reply_to_message_id'),
      });
      if (tgAttempts.length === 1) {
        return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 0.01 } }), { status: 429 });
      }
      if (tgAttempts.length === 2) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: replied message not found' }), { status: 400 });
      }
      return Response.json({ ok: true, result: { message_id: 901 } });
    };
    const res = await sendTelegramMedia({ TELEGRAM_BOT_TOKEN: 'tok' }, '-1005', mediaObj, '77', '88', 'caption');
    assert.deepEqual(res, { delivered: true });
    assert.equal(externalGets, 1, 'must not re-fetch media URL on Telegram retries');
    assert.equal(tgAttempts.length, 3);
    assert.equal(tgAttempts[1].thread, '77');
    assert.equal(tgAttempts[1].replyTo, '88');
    assert.equal(tgAttempts[2].thread, '77', 'must preserve threadId when replyTo fails');
    assert.equal(tgAttempts[2].replyTo, null);

    // 400 message thread not found clears message_thread_id cleanly
    const threadAttempts = [];
    globalThis.fetch = async (_url, init) => {
      threadAttempts.push({ thread: init.body.get('message_thread_id') });
      if (init.body.get('message_thread_id')) {
        return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: message thread not found' }), { status: 400 });
      }
      return Response.json({ ok: true });
    };
    const threadRes = await sendTelegramMedia(
      { TELEGRAM_BOT_TOKEN: 'tok' },
      '-1005',
      Object.freeze({ kind: 'photo', bytes: new Uint8Array([9, 8, 7]) }),
      '555',
      null,
      'cap'
    );
    assert.deepEqual(threadRes, { delivered: true });
    assert.deepEqual(threadAttempts, [{ thread: '555' }, { thread: null }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
