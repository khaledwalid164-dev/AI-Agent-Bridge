// Expand-2102 proof tests: daemon queue consumer wiring, Gemini
// Files API 14-19.5MiB gate, budgeted album all-media. Mock fetch /
// synthetic bytes only, $0, no secrets (fixture names/values only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  callGeminiFilesDetailed, isGeminiFilesApiEnabled,
  GEMINI_INLINE_MAX_BYTES, GEMINI_FILES_MAX_BYTES,
} from '../src/gemini-files.mjs';
import { callGeminiInlineDetailed } from '../src/ingress.mjs';
import {
  analyzeTelegramAlbumItems, isTelegramAlbumAllMediaEnabled,
  albumAnalysisBudget,
} from '../src/telegram-album-analysis.mjs';
import {
  consumeQueuedMediaEntry, extractMediaQueueEntries,
  mediaQueueEntryConfigured,
} from '../local/daemon-media-queue.mjs';
import { processClaimedJob } from '../local/daemon.mjs';
import {
  buildTelegramLinkQueueEntry, buildTelegramMediaQueueEntry,
} from '../src/telegram-media.mjs';

const MiB = 1024 * 1024;
const bigBytes = n => new Uint8Array(n).fill(7);

// --- Gemini Files API ------------------------------------------------
function filesFetchMock({ state = 'ACTIVE', pollState = 'ACTIVE', genStatus = [200] } = {}) {
  const calls = [];
  let gen = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    if (u.endsWith('/upload/v1beta/files')) {
      return new Response('{}', {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=fixture' },
      });
    }
    if (u.includes('upload_id=fixture')) {
      return Response.json({ file: {
        name: 'files/fixture-1', mimeType: 'video/mp4', state,
        uri: 'https://generativelanguage.googleapis.com/v1beta/files/fixture-1',
      } });
    }
    if (init.method === 'DELETE') return Response.json({});
    if (u.endsWith('/v1beta/files/fixture-1')) {
      return Response.json({ name: 'files/fixture-1', state: pollState, mimeType: 'video/mp4', uri: 'https://generativelanguage.googleapis.com/v1beta/files/fixture-1' });
    }
    if (u.includes(':generateContent')) {
      const status = genStatus[Math.min(gen, genStatus.length - 1)]; gen += 1;
      if (status !== 200) return new Response('{}', { status });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'exact 42 units at 09:30' }] } }] });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  return { calls, fetchImpl };
}
const filesEnv = { GEMINI_FILES_API_ENABLED: '1', GEMINI_API_KEY: 'fixture-key' };

test('gemini-files: gate off / inline-size / over-cap never fetch', async () => {
  assert.equal(isGeminiFilesApiEnabled({}), false);
  assert.equal(isGeminiFilesApiEnabled({ GEMINI_FILES_API_ENABLED: 'true' }), false);
  let fetched = 0;
  const fetchImpl = async () => { fetched += 1; throw new Error('no'); };
  const off = await callGeminiFilesDetailed(
    { GEMINI_API_KEY: 'fixture-key' }, bigBytes(15 * MiB), 'video/mp4', 'p', { fetchImpl });
  assert.equal(off.reason, 'GEMINI_FILES_API_ENABLED_missing');
  const inline = await callGeminiFilesDetailed(
    filesEnv, bigBytes(GEMINI_INLINE_MAX_BYTES), 'video/mp4', 'p', { fetchImpl });
  assert.equal(inline.reason, 'use_inline_path');
  const over = await callGeminiFilesDetailed(
    filesEnv, bigBytes(GEMINI_FILES_MAX_BYTES + 1), 'video/mp4', 'p', { fetchImpl });
  assert.equal(over.reason, 'provider_too_large');
  assert.equal(fetched, 0);
});

test('gemini-files: resumable upload -> poll ACTIVE -> fileData -> delete, key header-only', async () => {
  const { calls, fetchImpl } = filesFetchMock({ state: 'PROCESSING' });
  const out = await callGeminiFilesDetailed(
    filesEnv, bigBytes(15 * MiB), 'video/mp4', 'read numbers',
    { fetchImpl, sleep: async () => {}, pollDelayMs: 0 });
  assert.equal(out.status, 'succeeded');
  assert.match(out.text, /42 units/);
  const [start, upload, poll, generate, del] = calls;
  assert.equal(start.init.headers['x-goog-upload-protocol'], 'resumable');
  assert.equal(start.init.headers['x-goog-upload-header-content-length'], String(15 * MiB));
  assert.equal(start.init.headers['x-goog-api-key'], 'fixture-key');
  assert.equal(upload.init.headers['x-goog-upload-command'], 'upload, finalize');
  assert.equal(upload.init.headers['x-goog-api-key'], undefined, 'key never sent to upload URL');
  assert.equal(poll.init.method, 'GET');
  const body = JSON.parse(generate.init.body);
  assert.equal(body.contents[0].parts[1].fileData.mimeType, 'video/mp4');
  assert.match(body.contents[0].parts[1].fileData.fileUri, /files\/fixture-1$/);
  assert.equal(del.init.method, 'DELETE', 'uploaded media deleted best-effort');
  assert.ok(!JSON.stringify(out).includes('fixture-key'));
  assert.ok(!calls.some(c => c.url.includes('fixture-key')), 'key never in a URL');
});

test('gemini-files: evil upload URL / FAILED state / model fallback', async () => {
  const evil = async () => new Response('{}', {
    status: 200, headers: { 'x-goog-upload-url': 'https://evil.example/upload' },
  });
  const refused = await callGeminiFilesDetailed(
    filesEnv, bigBytes(15 * MiB), 'application/pdf', 'p', { fetchImpl: evil });
  assert.equal(refused.reason, 'files_upload_url_invalid');

  const failed = filesFetchMock({ state: 'FAILED' });
  const outFailed = await callGeminiFilesDetailed(
    filesEnv, bigBytes(15 * MiB), 'video/mp4', 'p',
    { fetchImpl: failed.fetchImpl, sleep: async () => {}, pollDelayMs: 0 });
  assert.equal(outFailed.reason, 'files_processing_failed');
  assert.ok(failed.calls.some(c => c.init.method === 'DELETE'));

  const fallback = filesFetchMock({ genStatus: [400, 200] });
  const outFallback = await callGeminiFilesDetailed(
    filesEnv, bigBytes(15 * MiB), 'video/mp4', 'p', { fetchImpl: fallback.fetchImpl });
  assert.equal(outFallback.status, 'succeeded');
  assert.equal(outFallback.model, 'gemini-3.1-flash-lite');
});

test('ingress choke point: >14MiB gate-off unchanged, gate-on uses Files API', async () => {
  const bytes = bigBytes(15 * MiB);
  const off = await callGeminiInlineDetailed(
    { GEMINI_API_KEY: 'fixture-key' }, bytes, 'video/mp4', 'p');
  assert.deepEqual(
    { status: off.status, reason: off.reason },
    { status: 'unsupported', reason: 'provider_too_large' });
  const { fetchImpl } = filesFetchMock();
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    const on = await callGeminiInlineDetailed(filesEnv, bytes, 'video/mp4', 'p');
    assert.equal(on.status, 'succeeded');
    assert.equal(on.provider, 'gemini-files');
  } finally { globalThis.fetch = original; }
});

// --- Album all-media ---------------------------------------------------
const albumItem = (id, size, extra = {}) => ({
  message_id: id, caption: null,
  media_reference: {
    type: 'photo', file_id: `f${id}`, file_name: `p${id}.jpg`,
    mime_type: 'image/jpeg', file_size: size, ...extra,
  },
});

test('album: gates + budget clamps', () => {
  assert.equal(isTelegramAlbumAllMediaEnabled({ TELEGRAM_ALBUM_ALL_MEDIA: '1' }), false);
  assert.equal(isTelegramAlbumAllMediaEnabled(
    { TELEGRAM_ALBUM_AGGREGATION: '1', TELEGRAM_ALBUM_ALL_MEDIA: '1' }), true);
  assert.deepEqual(albumAnalysisBudget({}),
    { maxItems: 4, maxBytes: 40 * MiB, concurrency: 2 });
  assert.equal(albumAnalysisBudget(
    { TELEGRAM_ALBUM_ANALYSIS_MAX_ITEMS: '99' }).maxItems, 10);
});

test('album: budgeted statuses, primary not re-spent, concurrency <=2', async () => {
  const album = { items: [
    albumItem(1, 1 * MiB), albumItem(2, 2 * MiB), albumItem(3, 2 * MiB),
    albumItem(4, 2 * MiB), albumItem(5, null),
    albumItem(6, 30 * MiB), albumItem(7, 1 * MiB, { file_name: '.env' }),
    albumItem(8, 1 * MiB),
  ] };
  let active = 0; let peak = 0; const seen = [];
  const out = await analyzeTelegramAlbumItems({
    album, primaryFileId: 'f1',
    env: { TELEGRAM_ALBUM_ANALYSIS_MAX_ITEMS: '2', TELEGRAM_ALBUM_ANALYSIS_MAX_BYTES: String(5 * MiB) },
    analyzeItem: async media => {
      seen.push(media.file_id);
      active += 1; peak = Math.max(peak, active);
      await new Promise(r => setTimeout(r, 5));
      active -= 1;
      if (media.file_id === 'f3') return { media_unreadable: true, media_unreadable_reason: 'vision_failed' };
      return { image_description: `numbers in ${media.file_id}: 123` };
    },
  });
  assert.deepEqual(seen, ['f2', 'f3'], 'item+byte budget stops at 2 attempted');
  assert.ok(peak <= 2);
  assert.equal(out.items[0].status, 'analyzed_primary');
  assert.equal(out.items[1].status, 'analyzed');
  assert.equal(out.items[2].status, 'unreadable');
  assert.equal(out.items[3].reason, 'budget_exhausted');
  assert.equal(out.items[4].reason, 'unknown_size');
  assert.equal(out.items[5].reason, 'oversized_reference');
  assert.equal(out.items[6].reason, 'credential_refused');
  assert.equal(out.items[7].reason, 'budget_exhausted');
  assert.match(out.context, /NOT read — do not invent/);
  assert.match(out.context, /numbers in f2: 123/);
});

// --- Daemon queue consumer ---------------------------------------------
const mediaEntry = () => buildTelegramMediaQueueEntry({
  media: {
    type: 'document', file_id: 'big-doc', file_unique_id: 'u1',
    file_name: 'report.txt', mime_type: 'text/plain', file_size: 25 * MiB,
  },
  inlineCapBytes: Math.floor(19.5 * MiB),
});
const daemonEnv = {
  TELEGRAM_MEDIA_QUEUE_CONSUMER: '1',
  TELEGRAM_LOCAL_BOT_API_BASE_URL: 'http://localhost:8081',
  TELEGRAM_BOT_TOKEN: 'fixture-token',
};

test('daemon-queue: extract/dedupe + configured gates', () => {
  const entry = mediaEntry();
  const job = { payload: {
    media_queue_entry: entry,
    media: { media_queue_entry: entry },
    url_excerpts: [{ media_queue_entry: buildTelegramLinkQueueEntry({ url: 'https://example.com/big.pdf' }) }],
  } };
  assert.equal(extractMediaQueueEntries(job).length, 2);
  assert.equal(mediaQueueEntryConfigured(entry, {}), false);
  assert.equal(mediaQueueEntryConfigured(entry, { TELEGRAM_MEDIA_QUEUE_CONSUMER: '1' }), false,
    'media entry also needs local-bot-api + token names');
  assert.equal(mediaQueueEntryConfigured(entry, daemonEnv), true);
  assert.equal(mediaQueueEntryConfigured(job.payload.url_excerpts[0].media_queue_entry,
    { TELEGRAM_MEDIA_QUEUE_CONSUMER: '1' }), true);
});

test('daemon-queue: link download proof + text excerpt; SSRF + credential refused', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'expand2102-'));
  try {
    const payload = new TextEncoder().encode('invoice total 9876 EGP\n');
    const entry = buildTelegramLinkQueueEntry({ url: 'https://example.com/invoice.txt' });
    const proof = await consumeQueuedMediaEntry({
      entry, jobKey: 'job-1', outputDir: dir, env: daemonEnv,
      fetchImpl: async () => new Response(payload, { status: 200 }),
    });
    assert.equal(proof.status, 'downloaded_text_excerpt');
    assert.equal(proof.bytes, payload.byteLength);
    assert.equal(proof.sha256, createHash('sha256').update(payload).digest('hex'));
    assert.match(proof.text_excerpt, /9876/);
    assert.ok(!JSON.stringify(proof).includes('fixture-token'));

    // wave-0040: builder itself now refuses private hosts (stronger
    // than consumer-only SSRF check); a hand-crafted entry is still
    // refused by the consumer before any fetch.
    assert.equal(buildTelegramLinkQueueEntry({ url: 'https://localhost/admin.txt' }), null);
    const ssrf = { ...entry, reference: { url: 'https://localhost/admin.txt', file_name: 'admin.txt' } };
    await assert.rejects(
      consumeQueuedMediaEntry({ entry: ssrf, jobKey: 'j', outputDir: dir, env: daemonEnv }),
      /SSRF_BLOCKED|queue_link_refused/);
    const cred = { ...entry, reference: { ...entry.reference, file_name: '.env' } };
    await assert.rejects(
      consumeQueuedMediaEntry({ entry: cred, jobKey: 'j', outputDir: dir, env: daemonEnv }),
      /queue_credential_refused/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('daemon: configured queue job downloads under heartbeat, no cloud bounce', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'expand2102-'));
  try {
    const entry = mediaEntry();
    // Consumer streams exactly file_size bytes; use a small entry by
    // shrinking the declared size to the fixture payload.
    const payload = new TextEncoder().encode('queued report body 555\n');
    entry.reference.file_size = payload.byteLength;
    const calls = [];
    let routedTask = '';
    const result = await processClaimedJob({
      secret: 'fixture-secret', outputDir: dir, env: daemonEnv,
      job: {
        idempotency_key: 'queue-job', lease_token: 3, target_agent: 'auto',
        reply_target: 'telegram:1', source: 'telegram',
        payload: {
          task: 'read the report', media_queue_entry: entry,
          media: { type: 'document', file_name: 'report.txt' },
        },
      },
      fetchImpl: async url => (String(url).includes('/getFile')
        ? Response.json({ ok: true, result: { file_path: 'documents/report.txt', file_size: payload.byteLength } })
        : new Response(payload, { status: 200 })),
      request: async (route, secret, body) => {
        calls.push({ route, body });
        if (route === '/jobs/complete') return { updated: true, status: 'succeeded' };
        return { ok: true };
      },
      route: async task => {
        routedTask = task;
        return { status: 'succeeded', provider: 'fixture', output: 'report says 555' };
      },
    });
    assert.equal(result.status, 'succeeded');
    assert.match(routedTask, /Queued media consumed by local daemon/);
    assert.match(routedTask, /sha256=[0-9a-f]{64}/);
    assert.match(routedTask, /queued report body 555/);
    const complete = calls.find(c => c.route === '/jobs/complete');
    assert.equal(complete.body.ok, true);
    assert.ok((await readdir(path.join(dir, 'media-queue'))).length === 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('daemon: unconfigured queue job keeps failed_to_cloud; configured failure does not cloud-failover', async () => {
  const entry = mediaEntry();
  const job = {
    idempotency_key: 'queue-job-2', lease_token: 4, target_agent: 'auto',
    reply_target: 'telegram:1', source: 'telegram',
    payload: { task: 'read', media_queue_entry: entry, media: { type: 'document' } },
  };
  const completions = [];
  const request = async (route, secret, body) => {
    if (route === '/jobs/complete') {
      completions.push(body);
      return { updated: true, status: body.ok ? 'succeeded' : 'retry_wait' };
    }
    return { ok: true };
  };
  const unconfigured = await processClaimedJob({
    secret: 'fixture-secret', job, request, env: {},
    route: async () => { throw new Error('must not route'); },
  });
  assert.equal(unconfigured.status, 'failed_to_cloud');

  const dir = await mkdtemp(path.join(os.tmpdir(), 'expand2102-'));
  try {
    const failed = await processClaimedJob({
      secret: 'fixture-secret', job, request, env: daemonEnv, outputDir: dir,
      fetchImpl: async () => new Response('no', { status: 500 }),
      route: async () => { throw new Error('must not route after download failure'); },
    });
    assert.equal(failed.status, 'retry_wait');
    const last = completions.at(-1);
    assert.equal(last.ok, false);
    assert.equal(last.cloud_failover_eligible, undefined,
      'cloud cannot download it either — no bounce loop');
    assert.match(last.error, /queue_getfile_failed/);
    assert.deepEqual(await readdir(path.join(dir, 'media-queue')).catch(() => []), [],
      'partial download removed');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
