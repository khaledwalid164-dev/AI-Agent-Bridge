// Telegram all-media/links wave: uniform 19.5MiB Bot-API-ceiling caps,
// caption agent routing, link understanding with explicit
// link_unreadable, broad document/sticker extension coverage, and
// structured non-file payloads. No fabricated contents anywhere.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    return nextLoad(url, context);
  },
});

const { handleIngress, processTelegramMedia, processTelegramMediaBytes, telegramMediaCapBytes, extractTelegramUrls, telegramStructuredText, TELEGRAM_MAX_MEDIA_BYTES } =
  await import('../src/ingress.mjs');
const { assertPublicUrl } = await import('../src/security.mjs');
const { fetchSafeUrlContent } = await import('../src/llm-mesh.mjs');

const SECRET = 'fixture-webhook-secret';
function stubState() {
  const dispatched = [];
  return {
    dispatched,
    state: {
      async recordTelegramUserActivity() {}, async recordCrossChannelActivity() {},
      async upsertClientProfile() {}, async getClientProfile() { return { first_use_notified_at: 1 }; },
      async dispatchEvent(key, channel, payload, decision, options) {
        dispatched.push({ key, channel, payload, decision, options });
        return { status: 'queued', deduplicated: false };
      },
    },
  };
}
async function send(message, { envExtra = {}, fetchImpl = null, updateId = 1 } = {}) {
  const { state, dispatched } = stubState();
  const sent = []; const fetched = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url); fetched.push(target);
    if (target.endsWith('/sendMessage')) { sent.push(JSON.parse(init.body).text); return Response.json({ ok: true }); }
    if (target.includes('/sendChatAction')) return Response.json({ ok: true });
    if (fetchImpl) return fetchImpl(target, init);
    return Response.json({ ok: true, result: { file_path: 'x/y.bin', file_size: 3 } });
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'fixture-bot-token', CF_WEBHOOK_SHARED_SECRET: 'fixture-shared',
      BRIDGE_STATE: { getByName: () => state }, ...envExtra,
    };
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
      body: JSON.stringify({ update_id: updateId, message }),
    }), env, null);
    assert.equal(res.status, 200);
    return { dispatched, sent, fetched };
  } finally { globalThis.fetch = original; }
}
const owner = extra => ({ message_id: 7, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, ...extra });

test('caps: every type at 19.5MiB Bot API ceiling; 100MB oversized before download', async () => {
  for (const t of ['photo', 'sticker', 'voice', 'audio', 'video', 'video_note', 'animation', 'document']) {
    assert.equal(telegramMediaCapBytes(t), TELEGRAM_MAX_MEDIA_BYTES, t);
  }
  let calls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: true }); };
  try {
    const out = await processTelegramMedia(
      { type: 'video', file_id: 'huge', file_size: 100 * 1024 * 1024 },
      { TELEGRAM_BOT_TOKEN: 'fixture' }, null, {});
    assert.equal(calls, 0);
    assert.deepEqual([out.media_oversized, out.media_unreadable_reason], [true, 'oversized']);
  } finally { globalThis.fetch = original; }
});

test('caption agent routing: /muse + photo binds to muse fallback:false with marker; disabled refuses', async () => {
  const fetchImpl = target => {
    if (target.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'p/a.jpg', file_size: 3 } });
    if (target.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]));
    return Response.json({ ok: true });
  };
  const on = await send(owner({ caption: '/muse describe this', photo: [{ file_id: 'ph1', file_size: 3 }] }),
    { envExtra: { MUSE_ENABLED: '1' }, fetchImpl, updateId: 11 });
  assert.equal(on.dispatched.length, 1);
  assert.equal(on.dispatched[0].decision.target_agent, 'muse');
  assert.equal(on.dispatched[0].decision.fallback, false);
  assert.match(on.dispatched[0].payload.task, /describe this/);
  assert.match(on.dispatched[0].payload.task, /\[media_unreadable: vision_failed\]/);
  assert.equal(on.dispatched[0].payload.media_unreadable, true);

  const off = await send(owner({ caption: '/dot describe this', photo: [{ file_id: 'ph2', file_size: 3 }] }),
    { fetchImpl, updateId: 12 });
  assert.equal(off.dispatched.length, 0);
  assert.match(off.sent.join('\n'), /dot is not enabled yet/);

  // Empty caption task + media is a valid agent job (analyze attached).
  const bare = await send(owner({ caption: '/instinct', document: { file_id: 'd1', file_name: 'a.txt', mime_type: 'text/plain', file_size: 5 } }),
    { envExtra: { INSTINCT_ENABLED: '1' }, updateId: 13, fetchImpl: target => {
      if (target.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'd/a.txt', file_size: 5 } });
      if (target.includes('/file/bot')) return new Response('hello');
      return Response.json({ ok: true });
    } });
  assert.equal(bare.dispatched.length, 1);
  assert.equal(bare.dispatched[0].decision.target_agent, 'instinct');
  assert.match(bare.dispatched[0].payload.task, /Document excerpt: hello/);
});

test('links: entities extracted; http/private explicit unreadable, never fetched; html understood', async () => {
  assert.deepEqual(
    extractTelegramUrls('see https://example.com/a.', [{ type: 'text_link', url: 'https://example.org/b' }]),
    ['https://example.org/b', 'https://example.com/a']);
  const fetchedTargets = [];
  const { dispatched } = await send(owner({
    text: 'read http://example.com/x and https://127.0.0.1/admin and https://example.com/page',
  }), { updateId: 21, fetchImpl: target => {
    fetchedTargets.push(target);
    if (target === 'https://example.com/page') {
      return new Response('<title>Page T</title><p>real content here</p>', { headers: { 'content-type': 'text/html' } });
    }
    return new Response('unexpected', { status: 404 });
  } });
  assert.equal(fetchedTargets.some(u => u.includes('127.0.0.1') || u.startsWith('http://')), false);
  const task = dispatched[0].payload.task;
  assert.match(task, /\[link_unreadable: insecure_http\]/);
  assert.match(task, /\[link_unreadable: blocked_private_url\]/);
  assert.match(task, /real content here/);
  assert.deepEqual(dispatched[0].payload.url_excerpts.map(u => u.ok), [false, false, true]);
});

test('links: direct PDF file link understood via media pipeline; agent task carries link excerpt', async () => {
  const pdf = new TextEncoder().encode('%PDF-1.4 (Hello link pdf) Tj');
  const { dispatched } = await send(owner({ text: '/muse summarize https://files.example.com/doc.pdf' }),
    { envExtra: { MUSE_ENABLED: '1' }, updateId: 22, fetchImpl: target => {
      if (target === 'https://files.example.com/doc.pdf') return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
      return new Response('unexpected', { status: 404 });
    } });
  assert.equal(dispatched[0].decision.target_agent, 'muse');
  assert.match(dispatched[0].payload.task, /Hello link pdf/);
});

test('SSRF: non-443 port blocked; binary link returns bounded bytes not text garbage', async () => {
  assert.throws(() => assertPublicUrl('https://example.com:8443/x'), /SSRF_BLOCKED/);
  assert.equal(assertPublicUrl('https://example.com:443/x'), 'https://example.com/x');
  const out = await fetchSafeUrlContent({
    url: 'https://files.example.com/a.pdf', includeBytes: true, maxBytes: 1024,
    fetchImpl: async () => new Response(new Uint8Array([37, 80, 68, 70]), { headers: { 'content-type': 'application/pdf' } }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.bytes.byteLength, 4);
  assert.equal(out.contentType, 'application/pdf');
});

function storedZip(entries) {
  const enc = new TextEncoder(); const chunks = []; const central = []; let offset = 0;
  for (const [name, text] of entries) {
    const nameB = enc.encode(name); const data = enc.encode(text);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(26, nameB.length, true);
    local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    chunks.push(new Uint8Array(local.buffer), nameB, data);
    const cen = new DataView(new ArrayBuffer(46));
    cen.setUint32(0, 0x02014b50, true); cen.setUint16(28, nameB.length, true);
    cen.setUint32(20, data.length, true); cen.setUint32(24, data.length, true);
    cen.setUint32(42, offset, true);
    central.push(new Uint8Array(cen.buffer), nameB);
    offset += 30 + nameB.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true); eocd.setUint32(12, centralSize, true);
  eocd.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of all) { out.set(c, o); o += c.length; }
  return out;
}
async function gzip(bytes) {
  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter(); writer.write(bytes); writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}
const doc = (file_name, mime_type = '') => ({ type: 'document', file_name, mime_type });

test('extensions: odt/epub/tar/rtf/legacy/svg/ipynb/gz understood; 7z/mkv explicit unreadable', async () => {
  const env = {};
  const odt = await processTelegramMediaBytes(doc('a.odt'), storedZip([['content.xml', '<office><p>Odt hello world</p></office>']]), env);
  assert.match(odt.document_excerpt, /Odt hello world/);
  const epub = await processTelegramMediaBytes(doc('b.epub'), storedZip([['OEBPS/ch1.xhtml', '<html><body>Chapter one text</body></html>']]), env);
  assert.match(epub.document_excerpt, /Chapter one text/);
  const tarHeader = new Uint8Array(1024);
  tarHeader.set(new TextEncoder().encode('inside.txt'), 0);
  tarHeader.set(new TextEncoder().encode('00000000012\0'), 124);
  const tar = await processTelegramMediaBytes(doc('a.tar'), tarHeader, env);
  assert.match(tar.document_excerpt, /inside\.txt/);
  const rtf = await processTelegramMediaBytes(doc('a.rtf'), new TextEncoder().encode('{\\rtf1\\ansi Hello rtf document text here}'), env);
  assert.match(rtf.document_excerpt, /Hello rtf document/);
  const legacyText = 'Legacy doc content here';
  const legacyBytes = new Uint8Array(legacyText.length * 2);
  [...legacyText].forEach((c, i) => { legacyBytes[i * 2] = c.charCodeAt(0); });
  const legacy = await processTelegramMediaBytes(doc('a.doc'), legacyBytes, env);
  assert.match(legacy.document_excerpt, /Legacy doc content/);
  const svg = await processTelegramMediaBytes(doc('a.svg', 'image/svg+xml'),
    new TextEncoder().encode('<svg><script>evil()</script><text>Chart label</text></svg>'), env);
  assert.match(svg.document_excerpt, /Chart label/);
  assert.doesNotMatch(svg.document_excerpt, /evil/);
  const nb = await processTelegramMediaBytes(doc('a.ipynb'), new TextEncoder().encode('{"cells":[{"source":"print(1)"}]}'), env);
  assert.match(nb.document_excerpt, /print\(1\)/);
  const gz = await processTelegramMediaBytes(doc('a.txt.gz'), await gzip(new TextEncoder().encode('gzipped hello text')), env);
  assert.match(gz.document_excerpt, /gzipped hello/);
  const seven = await processTelegramMediaBytes(doc('a.7z'), new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 1, 2, 3]), env);
  assert.deepEqual([seven.media_unreadable, seven.media_unreadable_reason, seven.document_excerpt], [true, 'document_unreadable', undefined]);
  const mkv = await processTelegramMediaBytes(doc('a.mkv', 'video/x-matroska'), new Uint8Array([1, 2, 3]), env);
  assert.deepEqual([mkv.media_unreadable, mkv.media_unreadable_reason], [true, 'vision_failed']);
  const cred = await processTelegramMediaBytes(doc('.env'), new TextEncoder().encode('SECRET=fixture'), env);
  assert.equal(cred.document_refused, true);
  assert.doesNotMatch(cred.document_excerpt, /fixture/);
});

test('extensions: audio document transcribed; stickers tgs/video/static honest', async () => {
  const env = { AI: { run: async () => ({ text: 'audio doc transcript' }) } };
  const audio = await processTelegramMediaBytes(doc('song.mp3', 'audio/mpeg'), new Uint8Array([1, 2, 3]), env);
  assert.equal(audio.transcript, 'audio doc transcript');

  const tgs = await gzip(new TextEncoder().encode(JSON.stringify({ layers: [{ ty: 5, t: { d: { k: [{ s: { t: 'Sticker words' } }] } } }] })));
  const animated = await processTelegramMediaBytes(
    { type: 'sticker', is_animated: true, is_video: false, emoji: 'x' }, tgs, {});
  assert.match(animated.image_description, /Sticker words/);
  assert.equal(animated.media_unreadable, undefined);

  const badTgs = await processTelegramMediaBytes(
    { type: 'sticker', is_animated: true, is_video: false, emoji: 'x' }, new Uint8Array([9, 9, 9]), {});
  assert.equal(badTgs.media_unreadable, true);
  assert.match(badTgs.image_description, /Sticker/);

  const original = globalThis.fetch; const geminiMimes = [];
  globalThis.fetch = async (url, init) => {
    geminiMimes.push(JSON.parse(init.body).contents[0].parts[1].inlineData.mimeType);
    return Response.json({ candidates: [{ content: { parts: [{ text: 'video sticker desc' }] } }] });
  };
  try {
    const video = await processTelegramMediaBytes(
      { type: 'sticker', is_animated: false, is_video: true, mime_type: 'video/webm', emoji: 'y' },
      new Uint8Array([1, 2]), { GEMINI_API_KEY: 'fixture' });
    assert.match(video.image_description, /video sticker desc/);
    assert.deepEqual(geminiMimes, ['video/webm']);
  } finally { globalThis.fetch = original; }
});

test('structured payloads: poll/location/contact understood, phone withheld', async () => {
  assert.match(telegramStructuredText({ poll: { question: 'Lunch?', options: [{ text: 'Pizza' }, { text: 'Sushi' }] } }), /Poll: Lunch\?.*Pizza \/ Sushi/);
  const contact = telegramStructuredText({ contact: { first_name: 'A', phone_number: '+201234567890' } });
  assert.match(contact, /Shared contact: A/);
  assert.doesNotMatch(contact, /1234567890/);
  const { dispatched } = await send(owner({ location: { latitude: 30.1, longitude: 31.2 } }), { updateId: 31 });
  assert.match(dispatched[0].payload.task, /Shared location: 30\.1, 31\.2/);
});
