import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTelegramChunks, markdownToTelegramHtml, stripInternalTelegramTags, telegramHtmlToPlain, TELEGRAM_MEDIA_EXTRACTION_PROMPT, TELEGRAM_QUALITY_INSTRUCTION } from '../src/telegram-format.mjs';
import { deliverReplyTarget } from '../src/reply-delivery.mjs';
import { TELEGRAM_CHANNEL_INSTRUCTION } from '../src/ingress.mjs';
import { buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';

const SCREENSHOT_REPLY = `[Bridge succeeded]
أهلاً خالد. الصورة توضح **Google Cloud Billing**، وتحديداً **الميزانية (Budget)** مقابل (Actual Cost).

**إليك ملخص الحالة:**
1. **الاستهلاك:** جزء من رصيدك.
2. **التنبيه:** اقتربت من "حد التنبيه" (Alert threshold).`;

test('screenshot fixture: no internal tag, no raw markdown, RTL Arabic, bold rendered', () => {
  const [html] = formatTelegramChunks(SCREENSHOT_REPLY);
  assert.ok(!html.includes('[Bridge'));
  assert.ok(!html.includes('**'));
  assert.ok(html.includes('<b>Google Cloud Billing</b>'));
  assert.ok(html.includes('<b>إليك ملخص الحالة:</b>'));
  assert.ok(html.includes('\u200F'));
  assert.equal(stripInternalTelegramTags('[Bridge failed]\nخطأ'), 'خطأ');
});

test('escaping, code, links, lists, author tag only', () => {
  const [html] = formatTelegramChunks('a < b & **bold** `x<y` [docs](https://example.com)\n- item', { author: 'Muse' });
  assert.ok(html.startsWith('[Muse]'));
  assert.ok(html.includes('a &lt; b &amp; <b>bold</b> <code>x&lt;y</code>'));
  assert.ok(html.includes('<a href="https://example.com">docs</a>'));
  assert.ok(html.includes('• item'));
  assert.equal(telegramHtmlToPlain(html).includes('<b>'), false);
});

test('chunking preserves entities/tags and bounds', () => {
  const text = Array.from({ length: 80 }, (_, i) => `**سطر ${i}** قيمة & <${i}> ${'كلمة '.repeat(12)}`).join('\n');
  const chunks = formatTelegramChunks(text, { maxChars: 500, maxChunks: 6 });
  assert.ok(chunks.length > 1 && chunks.length <= 6);
  for (const c of chunks) {
    assert.ok(c.length <= 500, c.length);
    assert.equal((c.match(/<b>/g) || []).length, (c.match(/<\/b>/g) || []).length);
    assert.ok(!/&[a-z]*$/.test(c));
  }
  const pre = formatTelegramChunks('```\n' + 'x < y\n'.repeat(300) + '```', { maxChars: 400 });
  for (const c of pre) assert.equal((c.match(/<pre>/g) || []).length, (c.match(/<\/pre>/g) || []).length);
});

test('deliverReplyTarget sends clean HTML parse_mode, no Bridge tag', async () => {
  const sent = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }), headers: { get: () => null } }; };
  try {
    const r = await deliverReplyTarget({ env: { TELEGRAM_BOT_TOKEN: 't' }, replyTarget: 'telegram:123:9', idempotencyKey: 'k', taskSummary: 'x', resultSummary: SCREENSHOT_REPLY, ok: true, provider: 'gemini' });
    assert.equal(r.delivered, true);
    assert.equal(sent[0].parse_mode, 'HTML');
    assert.ok(!sent[0].text.includes('[Bridge'));
    assert.ok(!sent[0].text.includes('**'));
  } finally { globalThis.fetch = orig; }
});

test('media prompt demands exact extraction; quality/context instructions wired', async () => {
  assert.match(TELEGRAM_MEDIA_EXTRACTION_PROMPT, /every visible number/);
  assert.match(TELEGRAM_MEDIA_EXTRACTION_PROMPT, /never guess or invent/);
  assert.match(TELEGRAM_QUALITY_INSTRUCTION, /Egyptian Arabic/);
  assert.match(TELEGRAM_CHANNEL_INSTRUCTION, /Conversation continuity/);
  const msgs = await buildEnrichedCloudMessages({
    task: 'كمّل على الصورة اللي فاتت',
    reply_target: 'telegram:1',
    userContext: { recent_turns: [
      { role: 'user', content: 'الصورة فيها فاتورة جوجل' },
      { role: 'assistant', content: 'الاستهلاك ١٢ دولار' },
      { role: 'user', content: 'كمّل على الصورة اللي فاتت' },
    ] },
  }, { env: {} });
  const contents = msgs.map(m => m.content).join('\n');
  assert.match(contents, /فاتورة جوجل/);
  assert.equal(contents.split('كمّل على الصورة اللي فاتت').length - 1, 1, 'current turn not duplicated');
});
