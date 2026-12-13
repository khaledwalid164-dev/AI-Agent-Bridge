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
const { buildTelegramMediaQueueEntry, buildTelegramLinkQueueEntry, classifyTelegramReferenceSize, TELEGRAM_REFERENCE_MAX_BYTES } = await import('../src/telegram-media.mjs');
const { chunkPlan, validateQueueEntry, assertLocalBotApiBase, downloadQueuedTelegramMedia, downloadQueuedTelegramLink } = await import('../local/telegram-media-consumer.mjs');
const { createHash } = await import('node:crypto');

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

const MiB = 1024 * 1024;

test('queue contract: 19.5MiB inline, (19.5,100]MiB queued_unread, >100MiB and .env never queued', async () => {
  assert.equal(classifyTelegramReferenceSize(TELEGRAM_MAX_MEDIA_BYTES, TELEGRAM_MAX_MEDIA_BYTES), 'inline');
  assert.equal(classifyTelegramReferenceSize(100 * MiB, TELEGRAM_MAX_MEDIA_BYTES), 'queued_reference');
  assert.equal(classifyTelegramReferenceSize(100 * MiB + 1, TELEGRAM_MAX_MEDIA_BYTES), 'over_reference_limit');
  const entry = buildTelegramMediaQueueEntry({ media: { type: 'video', file_id: 'fid-1', file_unique_id: 'u1', file_name: 'clip.mp4', mime_type: 'video/mp4', file_size: 100 * MiB }, inlineCapBytes: TELEGRAM_MAX_MEDIA_BYTES, targetAgent: 'muse' });
  assert.equal(entry.status, 'queued_unread');
  assert.equal(entry.explicit_unread, true);
  assert.equal(entry.reference.file_id, 'fid-1');
  assert.deepEqual(entry.consumer.env_names, ['TELEGRAM_LOCAL_BOT_API_BASE_URL', 'TELEGRAM_BOT_TOKEN']);
  assert.equal(JSON.stringify(entry).includes('bot-token'), false);
  assert.equal(buildTelegramMediaQueueEntry({ media: { type: 'document', file_id: 'x', file_name: '.env', file_size: 50 * MiB }, inlineCapBytes: TELEGRAM_MAX_MEDIA_BYTES }), null);
  assert.equal(buildTelegramMediaQueueEntry({ media: { type: 'document', file_id: 'x', file_name: 'big.zip', file_size: 101 * MiB }, inlineCapBytes: TELEGRAM_MAX_MEDIA_BYTES }), null);
  // processTelegramMedia: queued without any download attempt; still unreadable/oversized.
  let calls = 0; const original = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return Response.json({ ok: true }); };
  try {
    const out = await processTelegramMedia({ type: 'document', file_id: 'fid-2', file_name: 'a.pdf', file_size: 80 * MiB }, {});
    assert.equal(calls, 0);
    assert.deepEqual([out.media_oversized, out.media_unreadable, out.media_unreadable_reason, out.media_queued, out.media_queue_status], [true, true, 'oversized', true, 'queued_unread']);
    assert.equal(out.media_queue_entry.reference.file_size, 80 * MiB);
    const over = await processTelegramMedia({ type: 'document', file_id: 'fid-3', file_name: 'a.pdf', file_size: 200 * MiB }, {});
    assert.equal(over.media_queued, undefined);
    assert.equal(over.media_unreadable_reason, 'over_reference_limit');
    const cred = await processTelegramMedia({ type: 'document', file_id: 'fid-env', file_name: '.env', file_size: 50 * MiB }, {});
    assert.equal(cred.media_reference_queued, undefined);
    assert.equal(cred.document_refused, true);
  } finally { globalThis.fetch = original; }
});

test('agent caption + 80MiB document: handoff carries queued_unread entry, fallback:false, unread marker', async () => {
  const { dispatched } = await send(owner({ caption: '/instinct summarize', document: { file_id: 'big-doc', file_name: 'report.pdf', mime_type: 'application/pdf', file_size: 80 * MiB } }),
    { envExtra: { INSTINCT_ENABLED: '1' }, updateId: 201 });
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].decision.target_agent, 'instinct');
  assert.equal(dispatched[0].decision.fallback, false);
  assert.equal(dispatched[0].payload.media_queued, true);
  assert.equal(dispatched[0].payload.media_queue_entry.reference.file_id, 'big-doc');
  assert.equal(dispatched[0].payload.media_queue_entry.explicit_unread, true);
  assert.match(dispatched[0].payload.task, /\[media_unreadable: oversized\][\s\S]*queued_unread[\s\S]*NOT been read/);
});

test('link queue: https443 only, .env/http/non-443/telegram-file refused; oversized direct link queued_unread', async () => {
  assert.ok(buildTelegramLinkQueueEntry({ url: 'https://example.com/big.pdf' }));
  assert.equal(buildTelegramLinkQueueEntry({ url: 'http://example.com/big.pdf' }), null);
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://example.com:8443/big.pdf' }), null);
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://example.com/.env' }), null);
  assert.equal(buildTelegramLinkQueueEntry({ url: 'https://api.telegram.org/file/botX/y.pdf' }), null);
  const fetchImpl = target => {
    if (target.includes('example.com')) return new Response(new Uint8Array(64), { headers: { 'content-type': 'application/pdf', 'content-length': String(60 * MiB) } });
    return Response.json({ ok: true });
  };
  const { dispatched } = await send(owner({ text: 'read https://example.com/big.pdf please' }), { fetchImpl, updateId: 202 });
  assert.equal(dispatched.length, 1);
  assert.match(dispatched[0].payload.task, /\[link_unreadable: oversized\][\s\S]*queued_unread/);
  assert.equal(dispatched[0].payload.url_excerpts[0].media_queued, true);
  assert.equal(dispatched[0].payload.url_excerpts[0].media_queue_entry.kind, 'telegram_link_reference');
});

test('laptop consumer: chunk plan, loopback/https base, streamed download proof, caps and refusals', async () => {
  assert.deepEqual(chunkPlan(20 * MiB, 8 * MiB).map(c => c.length), [8 * MiB, 8 * MiB, 4 * MiB]);
  assert.throws(() => chunkPlan(101 * MiB), /out_of_range/);
  assert.equal(assertLocalBotApiBase('http://localhost:8081/'), 'http://localhost:8081');
  assert.throws(() => assertLocalBotApiBase('http://example.com:8081'), /invalid/);
  assert.throws(() => validateQueueEntry({ kind: 'telegram_media_reference', status: 'queued_unread', explicit_unread: true, reference: { file_id: 'x', file_name: '.env', file_size: 30 * MiB } }), /credential/);

  const payload = new Uint8Array(1000).map((_, i) => i % 251);
  const entry = buildTelegramMediaQueueEntry({ media: { type: 'document', file_id: 'fid-9', file_name: 'a.bin', file_size: 30 * MiB }, inlineCapBytes: TELEGRAM_MAX_MEDIA_BYTES });
  entry.reference.file_size = payload.byteLength; // streamed-size proof path; queue-size gate tested above
  const chunks = [];
  const fetchImpl = async (url) => String(url).includes('/getFile')
    ? Response.json({ ok: true, result: { file_path: 'documents/a.bin' } })
    : new Response(payload);
  const proof = await downloadQueuedTelegramMedia({ entry, baseUrl: 'http://127.0.0.1:8081', token: 'fixture-token', fetchImpl, chunkBytes: 256, sink: async (b) => chunks.push(b.byteLength) });
  assert.equal(proof.bytes, 1000);
  assert.equal(proof.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.equal(proof.status, 'downloaded_unread');
  assert.ok(chunks.every(n => n <= 256));

  // Streamed over-cap aborts; link consumer revalidates https443 per hop.
  const linkEntry = buildTelegramLinkQueueEntry({ url: 'https://example.com/big.bin' });
  await assert.rejects(downloadQueuedTelegramLink({ entry: linkEntry, fetchImpl: async () => new Response(new Uint8Array(10), { headers: { 'content-length': String(101 * MiB) } }), sink: async () => {} }), /over_cap/);
  await assert.rejects(downloadQueuedTelegramLink({ entry: linkEntry, fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'http://example.com/x.bin' } }), sink: async () => {} }), /refused/);
  const linkProof = await downloadQueuedTelegramLink({ entry: linkEntry, fetchImpl: async () => new Response(payload), chunkBytes: 512, sink: async () => {} });
  assert.equal(linkProof.bytes, 1000);
});
