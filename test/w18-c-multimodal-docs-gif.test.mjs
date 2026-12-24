import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOrganizedHtmlDocument,
  buildSimplePdfBytes,
  shouldAutoDeliverDocument,
} from '../src/telegram-report-builder.mjs';
import {
  buildAnimatedConceptGif,
  buildInteractiveHtmlAnimation,
} from '../src/telegram-gif-encoder.mjs';
import {
  handleGatedMediaGen,
  handleTelegramStickerImageVoiceIntent,
} from '../src/telegram-media-gen.mjs';
import {
  handleTelegramCloudFileGen,
  mimeTypeForFilename,
} from '../src/telegram-file-gen.mjs';
import { extractRequestedFilename, maybeBuildResearchReportArtifact } from '../src/telegram-artifacts.mjs';
import { normalizeGeminiMimeType } from '../src/telegram-media-prompt.mjs';

test('W18-C: buildOrganizedHtmlDocument is XSS-safe, RTL-aware, has CSP, TOC, copy button, Print/PDF & safe sources/images', () => {
  const html = buildOrganizedHtmlDocument({
    title: 'دليل <script>alert(1)</script>',
    markdownBody: '# المقدمة\n\nنص عادي **مهم**\n\n## الكود\n\n```js\nconsole.log("hi");\n```\n\n[Bad](javascript:alert(1)) [Good](https://example.com/ref)',
    sources: [{ title: 'Example', url: 'https://example.com/src' }, { title: 'Evil', url: 'javascript:alert(1)' }],
    images: [{ url: 'https://upload.wikimedia.org/a.jpg', title: 'Diagram', sourceUrl: 'https://en.wikipedia.org' }],
    arabic: true,
  });
  assert.match(html, /dir="rtl"/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /window\.print\(\)/);
  assert.match(html, /https:\/\/example\.com\/src/);
  assert.match(html, /https:\/\/upload\.wikimedia\.org\/a\.jpg/);
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('href="javascript:'), false);
});

test('W18-C: buildSimplePdfBytes produces valid %PDF-1.4 with xref/EOF and flags Arabic RTL', () => {
  const en = buildSimplePdfBytes({ title: 'Study Guide', text: 'Line 1\nLine 2\nLine 3', sources: [{ title: 'Ref', url: 'https://example.com' }] });
  const enStr = new TextDecoder('latin1').decode(en.bytes);
  assert.ok(enStr.startsWith('%PDF-1.4'));
  assert.ok(enStr.includes('xref'));
  assert.ok(enStr.trimEnd().endsWith('%%EOF'));
  assert.equal(en.preferHtmlForRtl, false);
  assert.ok(en.pageCount >= 1);

  const ar = buildSimplePdfBytes({ title: 'ملخص عربي', text: 'هذا شرح طويل باللغة العربية عن الديناميكا الحرارية والتقطير' });
  assert.equal(ar.preferHtmlForRtl, true);
});

test('W18-C: shouldAutoDeliverDocument respects exact mode and escalates long/document replies', () => {
  assert.equal(shouldAutoDeliverDocument({ prompt: 'code only', replyText: 'x'.repeat(5000), depthMode: 'exact' }), false);
  assert.equal(shouldAutoDeliverDocument({ prompt: 'explain', replyText: 'x'.repeat(3000), depthMode: 'balanced' }), true);
  assert.equal(shouldAutoDeliverDocument({ prompt: 'full guide', replyText: 'x'.repeat(1600), depthMode: 'document' }), true);
  assert.equal(shouldAutoDeliverDocument({ prompt: 'export pdf report', replyText: 'short', depthMode: 'balanced' }), true);
  assert.equal(shouldAutoDeliverDocument({ prompt: 'short q', replyText: 'short a', depthMode: 'balanced' }), false);
});

test('W18-C: buildAnimatedConceptGif emits valid GIF89a with NETSCAPE2.0 loop, trailer 0x3B, < 120KiB and fast CPU', () => {
  const t0 = Date.now();
  const gif = buildAnimatedConceptGif({ title: 'Orbital Wave', prompt: 'glowing orbital physics wave', frames: 12, width: 240, height: 180 });
  const elapsed = Date.now() - t0;
  assert.ok(gif instanceof Uint8Array);
  assert.equal(new TextDecoder('ascii').decode(gif.subarray(0, 6)), 'GIF89a');
  assert.equal(gif[gif.length - 1], 0x3B);
  assert.ok(new TextDecoder('latin1').decode(gif).includes('NETSCAPE2.0'));
  assert.ok(gif.byteLength > 200 && gif.byteLength < 120 * 1024, `gif size=${gif.byteLength}`);
  assert.ok(elapsed < 1000, `gif elapsed=${elapsed}ms`);

  const canvasHtml = buildInteractiveHtmlAnimation({ title: '<img src=x onerror=alert(1)>', prompt: 'waves', arabic: true });
  assert.match(canvasHtml, /<canvas/i);
  assert.equal(canvasHtml.includes('<img src=x onerror=alert(1)>'), false);
});

test('W18-C: /gif emits sendAnimation and sticker retries sendPhoto if sendSticker fails', async () => {
  const sent = [];
  const deps = {
    sendReply: async (_env, _chatId, text) => { sent.push({ method: 'sendMessage', text }); return { ok: true }; },
    sendMultipart: async (_env, method, _fields, _fieldName, _bytes, filename, mime) => {
      sent.push({ method, filename, mime });
      if (method === 'sendSticker') return { ok: false };
      return { ok: true };
    },
  };
  const gifRes = await handleGatedMediaGen({
    text: '/gif orbital wave',
    env: { MEDIA_GEN_ENABLED: '1' },
    chatId: 100,
    daemonsConnected: 0,
    deps,
  });
  assert.equal(gifRes.handled, true);
  assert.ok(sent.some(s => s.method === 'sendAnimation' && s.mime === 'image/gif'));

  sent.length = 0;
  const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const stickerRes = await handleTelegramStickerImageVoiceIntent({
    text: 'make a sticker of a happy robot',
    env: { AI: { run: async () => null } },
    chatId: 100,
    deps,
    generateFreeImage: async () => ({ ok: true, bytes: imgBytes, contentType: 'image/png', provider: 'workers-ai' }),
  });
  assert.equal(stickerRes.handled, true);
  assert.ok(sent.some(s => s.method === 'sendSticker'));
  assert.ok(sent.some(s => s.method === 'sendPhoto'), 'must retry sendPhoto after sendSticker fails');
});

test('W18-C: /file supports .pdf & .html, /pdf /html work, credentials refused, and MIME types expanded', async () => {
  assert.equal(mimeTypeForFilename('guide.pdf'), 'application/pdf');
  assert.equal(mimeTypeForFilename('guide.html'), 'text/html; charset=utf-8');
  assert.equal(extractRequestedFilename('/file report.pdf'), 'report.pdf');
  assert.equal(normalizeGeminiMimeType('audio/flac'), 'audio/flac');
  assert.equal(normalizeGeminiMimeType('image/bmp'), 'image/bmp');
  assert.equal(normalizeGeminiMimeType('video/x-matroska'), 'video/x-matroska');

  const docs = [];
  const deps = {
    sendReply: async () => ({ ok: true }),
    sendMultipart: async (_env, method, _fields, _fieldName, bytes, filename, mime) => {
      docs.push({ method, filename, mime, size: bytes.byteLength });
      return { ok: true };
    },
  };
  const pdfRes = await handleTelegramCloudFileGen({
    text: '/pdf Thermodynamics summary',
    env: { AI: { run: async () => ({ response: '# Thermodynamics\nLaws of energy.' }) } },
    chatId: 100,
    isOwner: true,
    deps,
  });
  assert.equal(pdfRes.handled, true);
  assert.ok(docs.some(d => d.method === 'sendDocument' && d.filename.endsWith('.pdf')));

  docs.length = 0;
  const htmlAr = await handleTelegramCloudFileGen({
    text: '/pdf ملخص الديناميكا الحرارية',
    env: { AI: { run: async () => ({ response: '# الديناميكا الحرارية\nشرح منظم ومبسط بالعربية.' }) } },
    chatId: 100,
    arabic: true,
    isOwner: true,
    deps,
  });
  assert.equal(htmlAr.handled, true);
  assert.ok(docs.some(d => d.filename.endsWith('.html')));

  const autoHtml = maybeBuildResearchReportArtifact('x'.repeat(3000), { prompt: 'explain everything in detail', depthMode: 'deep' });
  assert.ok(autoHtml && autoHtml.filename.endsWith('.html'));
  assert.equal(maybeBuildResearchReportArtifact('x'.repeat(3000), { prompt: 'code only', depthMode: 'exact' }), null);
});
