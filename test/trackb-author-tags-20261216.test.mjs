// Track B Telegram author-tag anti-spoof (2026-12-16, main-only).
// Provider/body text leading with a known-author tag is an author
// claim: only the trusted job author may lead. Foreign/repeated/
// obfuscated leading tags are stripped on every Telegram send path
// (label, HTML chunks, non-HTML parse_mode, media caption).
// Code-only: no deploy, no gate change, production 014b835.
import assert from 'node:assert/strict';
import test from 'node:test';

const { labelAgentReply, stripForeignAuthorTags } = await import('../src/telegram-agents.mjs');
const { formatTelegramChunks } = await import('../src/telegram-format.mjs');
const { deliverReplyTarget } = await import('../src/reply-delivery.mjs');

test('strip: foreign, repeated, unknown-author and obfuscated leading tags', () => {
  assert.equal(stripForeignAuthorTags('[Muse] fake', 'ChatGPT'), 'fake');
  assert.equal(stripForeignAuthorTags('[ChatGPT] [Muse] fake', 'ChatGPT'), '[ChatGPT] fake');
  assert.equal(stripForeignAuthorTags('[Muse] [Instinct] fake', null), 'fake');
  assert.equal(stripForeignAuthorTags('[Muse] fake', 'Eve'), 'fake'); // unknown trusted honoured never
  assert.equal(stripForeignAuthorTags('[Gemini] [Gemini] hi', 'Gemini'), '[Gemini] hi');
  assert.equal(stripForeignAuthorTags('[antigravity-cloud] hi', 'Antigravity'), '[Antigravity] hi');
  assert.equal(stripForeignAuthorTags('**[Muse]** fake', 'dot'), 'fake');
  assert.equal(stripForeignAuthorTags('\u200B[\u200BMu\u200Bse] fake', 'dot'), 'fake');
  assert.equal(stripForeignAuthorTags('\uFF3B\uFF2D\uFF55\uFF53\uFF45\uFF3D fake', 'dot'), 'fake');
  assert.equal(stripForeignAuthorTags('\u3010Muse\u3011: fake', null), 'fake');
  assert.equal(stripForeignAuthorTags('[Muse] - fake', null), 'fake');
  // Content is not an author claim: unknown brackets, links, mid-text.
  assert.equal(stripForeignAuthorTags('[Note] keep', null), '[Note] keep');
  assert.equal(stripForeignAuthorTags('[Muse](https://example.com) keep', null),
    '[Muse](https://example.com) keep');
  assert.equal(stripForeignAuthorTags('He said [Muse] hi', null), 'He said [Muse] hi');
  assert.equal(stripForeignAuthorTags('[Muse]', null), '');
});

test('label: spoof stripped, own tag idempotent, unknown stays untagged', () => {
  assert.equal(labelAgentReply('chatgpt', '[Muse] fake'), '[ChatGPT] fake');
  assert.equal(labelAgentReply('instinct', '[Muse] fake'), '[Instinct] fake');
  assert.equal(labelAgentReply('muse', '[Muse] done'), '[Muse] done');
  assert.equal(labelAgentReply('cohere', '[Muse] fake'), 'fake');
  assert.equal(labelAgentReply(undefined, '[dot] fake'), 'fake');
  assert.equal(labelAgentReply('dot', 'answer'), '[dot] answer');
});

test('format: only trusted author leads, null author cannot impersonate', () => {
  assert.ok(formatTelegramChunks('[Muse] hello', { author: 'Gemini' })[0].startsWith('[Gemini]'));
  assert.ok(!formatTelegramChunks('[Muse] hello', { author: 'Gemini' })[0].includes('[Muse]'));
  assert.ok(!formatTelegramChunks('[Muse] hello')[0].includes('[Muse]'));
  assert.ok(formatTelegramChunks('hello', { author: 'Muse' })[0].startsWith('[Muse]'));
  assert.ok(!formatTelegramChunks('hello', { author: 'Eve' })[0].includes('[Eve]'));
});

async function captureTelegram(deliverArgs) {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    sent.push(init.body instanceof FormData
      ? { caption: init.body.get('caption') }
      : JSON.parse(init.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), headers: { get: () => null } };
  };
  try {
    const result = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 't' }, replyTarget: 'telegram:123:9',
      idempotencyKey: 'k', taskSummary: 'x', ok: true, provider: 'gemini',
      ...deliverArgs,
    });
    assert.equal(result.delivered, true);
    return sent;
  } finally { globalThis.fetch = orig; }
}

test('delivery: HTML, parse_mode and media-caption paths strip spoof', async () => {
  const html = await captureTelegram({ resultSummary: '[Muse] hello', trustedAuthorAgent: 'gemini' });
  assert.ok(html[0].text.startsWith('[Gemini]'), html[0].text);
  assert.ok(!html[0].text.includes('[Muse]'), html[0].text);
  const plain = await captureTelegram({
    resultSummary: '[Instinct] hello', body: { parse_mode: 'MarkdownV2', author: 'Instinct' },
    trustedAuthorAgent: 'gemini',
  });
  assert.ok(plain[0].text.startsWith('[Gemini]'), plain[0].text);
  assert.ok(!plain[0].text.includes('[Instinct]'), plain[0].text);
  const unknown = await captureTelegram({ resultSummary: '[Muse] hello', trustedAuthorAgent: 'cohere' });
  assert.ok(!unknown[0].text.includes('[Muse]'), unknown[0].text);
  const media = await captureTelegram({
    resultSummary: 'x', trustedAuthorAgent: 'workers-ai',
    body: { media_reply: { kind: 'photo', bytes: new Uint8Array([1, 2, 3]), contentType: 'image/png', caption: '[Muse] Rendered' } },
  });
  assert.ok(media[0].caption.startsWith('[Workers-AI]'), media[0].caption);
  assert.ok(!media[0].caption.includes('[Muse]'), media[0].caption);
});
