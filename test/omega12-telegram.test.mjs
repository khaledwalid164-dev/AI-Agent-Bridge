import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverReplyTarget, validateReplyTarget, sendTelegramReply } from '../src/ingress.mjs';
import { sendTelegramMedia } from '../src/reply-delivery.mjs';

test('OMEGA-12: deliverReplyTarget includes allow_sending_without_reply: true with reply_to_message_id', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: 100 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567:88',
      idempotencyKey: 'tg-allow',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '1234567');
    assert.equal(sent[0].reply_to_message_id, 88);
    assert.equal(sent[0].allow_sending_without_reply, true, 'must include allow_sending_without_reply: true');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: failure #14 root fix: deliverReplyTarget falls back without reply_to_message_id on 400 Bad Request', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    // Simulate failure #14: Telegram rejects synthetic/deleted reply_to_message_id with 400
    if (body.reply_to_message_id) {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ ok: true, result: { message_id: 101 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567:999999', // synthetic or deleted message
      idempotencyKey: 'omega12-probe-14',
      taskSummary: 'probe #14 delivery',
      resultSummary: 'probe response',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 2, 'should retry without reply_to_message_id');
    assert.equal(sent[0].reply_to_message_id, 999999);
    assert.equal('reply_to_message_id' in sent[1], false);
    assert.equal('allow_sending_without_reply' in sent[1], false);
    assert.equal(sent[1].chat_id, '1234567');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: deliverReplyTarget falls back to plain text on Telegram parse_mode 400 error', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    // Simulate Telegram rejecting unescaped characters in Markdown
    if (body.parse_mode) {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 400,
        description: "Bad Request: can't parse entities: Character '.' is reserved and must be escaped",
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ ok: true, result: { message_id: 102 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567',
      idempotencyKey: 'omega12-parse-mode',
      taskSummary: 'task with markdown',
      resultSummary: 'version 1.0.0 released with _errors_',
      ok: true,
      body: { parse_mode: 'MarkdownV2' },
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 2);
    assert.equal(sent[0].parse_mode, 'MarkdownV2');
    assert.equal('parse_mode' in sent[1], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: deliverReplyTarget falls back without message_thread_id on 400 thread not found', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if (body.message_thread_id) {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 400,
        description: 'Bad Request: message thread not found',
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ ok: true, result: { message_id: 103 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:-1001234567:88:555',
      idempotencyKey: 'omega12-thread-fallback',
      taskSummary: 'forum task',
      resultSummary: 'thread reply',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.ok(sent.length >= 2);
    assert.equal(sent[0].message_thread_id, 555);
    assert.equal('message_thread_id' in sent[sent.length - 1], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: deliverReplyTarget handles case-insensitivity and whitespace in replyTarget', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: 104 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: '  Telegram:1234567:99  ',
      idempotencyKey: 'omega12-case-tg',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent[0].chat_id, '1234567');
    assert.equal(sent[0].reply_to_message_id, 99);
    assert.equal(sent[0].allow_sending_without_reply, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: sendTelegramReply includes allow_sending_without_reply and supports fallbacks', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    if (body.reply_to_message_id === 777) {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ ok: true, result: { message_id: 105 } });
  };
  try {
    const ok = await sendTelegramReply({ TELEGRAM_BOT_TOKEN: 'fixture-token' }, '42', 'test message', null, 777);
    assert.equal(ok, true);
    assert.equal(sent.length, 2);
    assert.equal(sent[0].reply_to_message_id, 777);
    assert.equal(sent[0].allow_sending_without_reply, true);
    assert.equal('reply_to_message_id' in sent[1], false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: sendTelegramMedia includes allow_sending_without_reply and retries on failure', async () => {
  const originalFetch = globalThis.fetch;
  const attempts = [];
  globalThis.fetch = async (_url, init) => {
    attempts.push(init.body);
    if (init.body.get('reply_to_message_id') === '88') {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 400,
        description: 'Bad Request: message to be replied not found',
      }), { status: 400, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({ ok: true, result: { message_id: 106 } });
  };
  try {
    const res = await sendTelegramMedia(
      { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      '123456',
      { kind: 'photo', bytes: new Uint8Array([1, 2, 3]), filename: 'test.jpg', contentType: 'image/jpeg' },
      null,
      88,
      'photo caption'
    );
    assert.deepEqual(res, { delivered: true });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].get('reply_to_message_id'), '88');
    assert.equal(attempts[0].get('allow_sending_without_reply'), 'true');
    assert.equal(attempts[1].get('reply_to_message_id'), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-12: validateReplyTarget accepts case-insensitive telegram prefix', () => {
  assert.equal(validateReplyTarget('Telegram:123456'), 'Telegram:123456');
  assert.equal(validateReplyTarget('TELEGRAM:-10012345:12:34'), 'TELEGRAM:-10012345:12:34');
});
