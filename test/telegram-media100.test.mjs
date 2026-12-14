// Telegram all-media + 100MiB reference queue + agent-caption binding.
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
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
    if (url === 'cloudflare-workers-stub:DurableObject') return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    if (url.endsWith('.sql')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    return nextLoad(url, context);
  },
});
const { parseTelegramMedia, classifyTelegramMediaSize, telegramMediaReference,
  TELEGRAM_REFERENCE_MAX_BYTES, TELEGRAM_BOT_API_DOWNLOAD_MAX_BYTES } = await import('../src/telegram-media.mjs');
const { handleIngress, processTelegramMedia } = await import('../src/ingress.mjs');
const MiB = 1024 * 1024;

test('parser: every media type preserves id/name/mime/size/thumb/metadata', () => {
  const cases = [
    [{ photo: [{ file_id: 'a', file_size: 1 }, { file_id: 'b', file_unique_id: 'u', file_size: 99, width: 10, height: 20 }] }, 'photo', 'b'],
    [{ video: { file_id: 'v', file_name: 'x.MKV', file_size: 5, duration: 9, thumbnail: { file_id: 'tv' }, cover: [{ file_id: 'cv' }] } }, 'video', 'v'],
    [{ video_note: { file_id: 'vn', duration: 3, thumbnail: { file_id: 't' } } }, 'video_note', 'vn'],
    [{ animation: { file_id: 'an', file_name: 'g.mp4', mime_type: 'video/mp4' } }, 'animation', 'an'],
    [{ audio: { file_id: 'au', file_name: 's.flac', performer: 'P', title: 'T', duration: 4 } }, 'audio', 'au'],
    [{ voice: { file_id: 'vo', mime_type: 'audio/ogg', duration: 2 } }, 'voice', 'vo'],
    [{ document: { file_id: 'd', file_name: 'r.tar.gz', file_size: 7 } }, 'document', 'd'],
    [{ sticker: { file_id: 'st', is_video: true, emoji: '🔥', set_name: 's', type: 'custom_emoji', custom_emoji_id: 'ce1', needs_repainting: true, premium_animation: { file_id: 'pa', file_size: 3 }, thumbnail: { file_id: 'ts' } } }, 'sticker', 'st'],
    [{ paid_media: { star_count: 5, paid_media: [{ type: 'video', video: { file_id: 'pm', mime_type: 'video/mp4' } }] } }, 'paid_media', 'pm'],
  ];
  for (const [msg, type, id] of cases) {
    const m = parseTelegramMedia(msg);
    assert.equal(m.type, type); assert.equal(m.file_id, id);
    assert.equal(telegramMediaReference(m).file_id, id);
  }
  const video = parseTelegramMedia(cases[1][0]);
  assert.equal(video.mime_type, 'video/x-matroska'); assert.equal(video.extension, 'mkv');
  assert.equal(video.thumbnail_file_id, 'tv'); assert.equal(video.cover_file_id, 'cv');
  const sticker = parseTelegramMedia(cases[7][0]);
  assert.equal(sticker.custom_emoji_id, 'ce1'); assert.equal(sticker.premium_animation_file_id, 'pa');
  assert.equal(parseTelegramMedia({ story: { id: 42, chat: { id: 7 } } }).type, 'story');
  const poll = parseTelegramMedia({ poll: { id: 'p', question: 'Q?', options: [{ text: 'a', voter_count: 1 }] } });
  assert.equal(poll.type, 'attachment'); assert.equal(poll.attachment.question, 'Q?');
  const contact = parseTelegramMedia({ contact: { first_name: 'A', phone_number: '+201234567890' } });
  assert.equal(JSON.stringify(contact).includes('+201234567890'), false); // phone withheld
  assert.equal(parseTelegramMedia({ text: 'hi' }).type, 'text');
});

test('size tiers: caps downloadable, to 100MiB reference, over explicit', () => {
  assert.equal(TELEGRAM_BOT_API_DOWNLOAD_MAX_BYTES, 20 * MiB);
  assert.equal(TELEGRAM_REFERENCE_MAX_BYTES, 100 * MiB);
  assert.equal(classifyTelegramMediaSize({ type: 'video', file_size: 12 * MiB }).status, 'downloadable');
  const ref = classifyTelegramMediaSize({ type: 'video', file_size: 100 * MiB });
  assert.deepEqual([ref.status, ref.reference_queued, ref.needs_local_daemon, ref.cloud_downloadable],
    ['reference_queued', true, true, false]);
  assert.equal(classifyTelegramMediaSize({ type: 'document', file_size: 100 * MiB + 1 }).status, 'over_reference_limit');
  assert.equal(classifyTelegramMediaSize({ type: 'photo', file_size: null }).status, 'unknown_size');
});

async function withFetch(impl, fn) {
  const orig = globalThis.fetch; globalThis.fetch = impl;
  try { return await fn(); } finally { globalThis.fetch = orig; }
}
const env = extra => ({ TELEGRAM_BOT_TOKEN: 'fixture', ...extra });

test('process: 90MiB video reference-queued, no download attempt, thumb labeled', async () => {
  let getFileCalls = [];
  const impl = async url => {
    const t = String(url);
    if (t.includes('/getFile?')) { getFileCalls.push(t); return Response.json({ ok: true, result: { file_path: 't.jpg', file_size: 3 } }); }
    if (t.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]));
    return Response.json({ ok: true });
  };
  const out = await withFetch(impl, () => processTelegramMedia(
    { type: 'video', file_id: 'big90', file_name: 'movie.mp4', mime_type: 'video/mp4', file_size: 90 * MiB, thumbnail_file_id: 'th1' },
    env({ AI: { run: async () => ({ description: 'thumb scene' }) } }), null, {}));
  assert.equal(out.media_reference_queued, true);
  assert.equal(out.media_status, 'reference_queued');
  assert.equal(out.media_unreadable_reason, 'oversized');
  assert.equal(out.thumbnail_description, 'thumb scene');
  assert.equal(out.image_description, undefined); // full file never claimed read
  assert.equal(out.media_reference.file_id, 'big90');
  assert.ok(getFileCalls.every(u => u.includes('th1'))); // big file never getFile'd
  const over = await withFetch(async () => { throw new Error('must not fetch'); },
    () => processTelegramMedia({ type: 'document', file_id: 'x', file_size: 101 * MiB }, env({}), null, {}));
  assert.deepEqual([over.media_unreadable_reason, over.media_reference_queued], ['over_reference_limit', undefined]);
});

test('process: animated sticker TGS text, video sticker, unsupported doc reference', async () => {
  const tgs = gzipSync(Buffer.from(JSON.stringify({ layers: [{ t: 'hello sticker' }] })));
  const impl = bytes => async url => {
    const t = String(url);
    if (t.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 's.tgs', file_size: bytes.length } });
    if (t.includes('/file/bot')) return new Response(bytes);
    if (t.includes('generativelanguage')) return Response.json({ candidates: [{ content: { parts: [{ text: 'waving cat' }] } }] });
    return Response.json({ ok: true });
  };
  const anim = await withFetch(impl(new Uint8Array(tgs)), () => processTelegramMedia(
    { type: 'sticker', file_id: 's1', file_size: tgs.length, is_animated: true, emoji: '👋' }, env({}), null, {}));
  assert.match(anim.image_description, /animated sticker text: hello sticker/);
  const vid = await withFetch(impl(new Uint8Array([1, 2])), () => processTelegramMedia(
    { type: 'sticker', file_id: 's2', file_size: 2, is_video: true, mime_type: 'video/webm' },
    env({ GEMINI_API_KEY: 'fixture' }), null, {}));
  assert.match(vid.image_description, /waving cat/);
  const exe = await withFetch(impl(new Uint8Array([77, 90])), () => processTelegramMedia(
    { type: 'document', file_id: 'e1', file_name: 'setup.exe', mime_type: 'application/octet-stream', file_size: 2 }, env({}), null, {}));
  assert.deepEqual([exe.media_unreadable, exe.media_unreadable_reason, exe.media_reference_queued],
    [true, 'document_unreadable', undefined]); // honest: no queue entry, no queued claim
  const rtf = await withFetch(impl(new TextEncoder().encode('{\\rtf1 Hello brave new World of documents\\par Second line here}')), () => processTelegramMedia(
    { type: 'document', file_id: 'r1', file_name: 'a.rtf', file_size: 20 }, env({}), null, {}));
  assert.match(rtf.document_excerpt, /Hello/);
});

// ---- handler: agent caption + reference routing ----
const SECRET = 'fixture-webhook';
function stub() {
  const dispatched = [];
  return { dispatched, state: {
    async recordTelegramUserActivity() {}, async recordCrossChannelActivity() {},
    async upsertClientProfile() {}, async getClientProfile() { return { first_use_notified_at: 1 }; },
    async dispatchEvent(key, channel, payload, decision, options) {
      dispatched.push({ key, channel, payload, decision, options }); return { status: 'queued' };
    } } };
}
async function send(state, envExtra, message, id) {
  const sent = []; const orig = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const t = String(url);
    if (t.endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    if (t.includes('/getFile?')) return Response.json({ ok: true, result: { file_path: 'p.jpg', file_size: 3 } });
    if (t.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3]));
    return Response.json({ ok: true });
  };
  try {
    const res = await handleIngress(new Request('https://bridge.example/webhooks/telegram', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET },
      body: JSON.stringify({ update_id: id, message }) }),
    { TELEGRAM_WEBHOOK_SECRET: SECRET, TELEGRAM_ALLOWED_CHAT_ID: '12345', TELEGRAM_BOT_TOKEN: 'fixture',
      CF_WEBHOOK_SHARED_SECRET: 'fixture', BRIDGE_STATE: { getByName: () => state }, ...envExtra }, null);
    assert.equal(res.status, 200); return sent;
  } finally { globalThis.fetch = orig; }
}
const owner = extra => ({ message_id: 7, chat: { id: 12345 }, from: { id: 99, first_name: 'Owner' }, ...extra });

test('handler: /muse caption + photo binds to muse fallback:false with reference', async () => {
  const { state, dispatched } = stub();
  const sent = await send(state, { MUSE_ENABLED: '1', AI: { run: async () => ({ description: 'a chart' }) } },
    owner({ caption: '/muse explain this', photo: [{ file_id: 'ph1', file_size: 3, width: 8, height: 8 }] }), 101);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].decision.target_agent, 'muse');
  assert.equal(dispatched[0].decision.fallback, false);
  assert.match(dispatched[0].payload.task, /explain this/);
  assert.match(dispatched[0].payload.task, /a chart/);
  assert.equal(dispatched[0].payload.media_reference.file_id, 'ph1');
  assert.match(sent.join('\n'), /Queued for Muse/);
  // disabled agent + media: honest, no dispatch
  const off = stub();
  const sentOff = await send(off.state, {}, owner({ caption: '/dot look', photo: [{ file_id: 'ph2', file_size: 3 }] }), 102);
  assert.equal(off.dispatched.length, 0);
  assert.match(sentOff.join('\n'), /dot is not enabled yet/);
});

test('handler: owner 50MiB document queues reference to local daemon, no cloud answer', async () => {
  const { state, dispatched } = stub();
  await send(state, {}, owner({ caption: 'analyze', document: { file_id: 'doc50', file_name: 'big.zip', mime_type: 'application/zip', file_size: 50 * MiB } }), 103);
  assert.equal(dispatched.length, 1);
  const d = dispatched[0];
  assert.equal(d.decision.target_agent, 'auto');
  assert.equal(d.decision.fallback, false);
  assert.equal(d.options.executionPlane, 'local-daemon');
  assert.equal(d.payload.media_reference_queued, true);
  assert.equal(d.payload.media_reference.file_name, 'big.zip');
  assert.match(d.payload.task, /queued as a reference/);
  assert.match(d.payload.task, /not been read yet/);
});
