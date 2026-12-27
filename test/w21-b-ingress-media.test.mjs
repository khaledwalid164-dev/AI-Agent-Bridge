import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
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
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { handleIngress, processTelegramMediaBytes } = await import('../src/ingress.mjs');
const { extractPdfTextFromBytes, runWorkersAiVision, runWorkersAiWhisper } = await import('../src/telegram-media-extract.mjs');
const { buildAggregatedAlbumUpdate } = await import('../src/telegram-album-buffer.mjs');
const { BridgeState } = await import('../src/worker.mjs');

function createAlbumHarness(env = {}) {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: /\bRETURNING\b/i.test(sql) ? rows.length : 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT w21b_tx');
        try {
          const out = fn();
          db.exec('RELEASE w21b_tx');
          return out;
        } catch (err) {
          db.exec('ROLLBACK TO w21b_tx');
          db.exec('RELEASE w21b_tx');
          throw err;
        }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  return { db, state: new BridgeState(ctx, env) };
}

test('DO-07: PDF extractor slices at 256 KiB and handles 512 KiB adversarial unclosed parens in < 20ms', () => {
  // 512 KiB of unclosed '(' characters
  const adv = new Uint8Array(512 * 1024).fill(40);
  const start = performance.now();
  const advOut = extractPdfTextFromBytes(adv, 12000);
  const elapsedMs = performance.now() - start;
  assert.equal(advOut, '');
  assert.ok(elapsedMs < 20, `expected < 20ms, took ${elapsedMs.toFixed(2)}ms`);

  // Verify 256 KiB pre-decode slice: text after 262,144 bytes must not be scanned
  const pad = new Uint8Array(262_144).fill(32);
  const early = new TextEncoder().encode('(EARLY_OK) Tj ');
  pad.set(early, 0);
  const tail = new TextEncoder().encode('(PAST_256K) Tj');
  const combined = new Uint8Array(pad.length + tail.length);
  combined.set(pad, 0);
  combined.set(tail, pad.length);
  const slicedOut = extractPdfTextFromBytes(combined, 12000);
  assert.equal(slicedOut, 'EARLY_OK');
});

test('DO-07: PDF extractor parses Tj, single-quote, TJ arrays, nested parens, and escapes cleanly', async () => {
  const pdfSrc = [
    '%PDF-1.4',
    'BT (Hello \\(world\\) \\\\ slash\\nline2\\r\\t!) Tj ET',
    "BT (Next 'quote' line) ' ET",
    'BT [(Array ) -20 (Part1) -250 (Part2)] TJ ET',
    'BT (Nested (inner) text) Tj ET',
  ].join('\n');
  const bytes = new TextEncoder().encode(pdfSrc);
  const extracted = extractPdfTextFromBytes(bytes, 12000);
  assert.match(extracted, /Hello \(world\) \\ slash\nline2\r\t!/);
  assert.match(extracted, /Next 'quote' line/);
  assert.match(extracted, /Array Part1 Part2/);
  assert.match(extracted, /Nested \(inner\) text/);

  const res = await processTelegramMediaBytes(
    { type: 'document', file_name: 'sample.pdf', mime_type: 'application/pdf' },
    bytes,
    {},
  );
  assert.match(res.document_excerpt, /Array Part1 Part2/);
});

test('DO-07: Workers AI vision and whisper do NOT receive JS Array from Array.from(bytes)', async () => {
  const seen = [];
  const aiEnv = {
    AI: {
      run: async (model, input) => {
        seen.push({ model, input });
        if (model.includes('whisper')) return { text: 'audio words ok' };
        return { description: 'Detailed chart showing reactor temperature profile over 60 minutes.' };
      },
    },
  };
  const imgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const vOut = await runWorkersAiVision(aiEnv, imgBytes, 'describe');
  assert.match(vOut.text, /reactor temperature/);
  assert.equal(Array.isArray(seen[0].input.image), false);
  assert.equal(Array.isArray(seen[0].input.messages), true);
  const dataUrl = seen[0].input.messages[0].content.find(c => c?.type === 'image_url')?.image_url?.url || '';
  assert.match(dataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(Buffer.from(dataUrl.split(',')[1], 'base64').length, imgBytes.length);

  // >64 KiB audio buffer to prove chunked base64 avoids spread stack overflow
  const audioBytes = new Uint8Array(70_000);
  for (let i = 0; i < audioBytes.length; i += 1) audioBytes[i] = i & 0xff;
  const wOut = await runWorkersAiWhisper(aiEnv, audioBytes);
  assert.equal(wOut, 'audio words ok');
  assert.equal(Array.isArray(seen[1].input.audio), false);
  assert.equal(typeof seen[1].input.audio, 'string');
  assert.equal(Buffer.from(seen[1].input.audio, 'base64').length, audioBytes.length);
});

test('DO-04: non-owner callback flood hits checkTelegramRate before callback handler executes', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return Response.json({ ok: true });
  };
  try {
    let rateChecks = 0;
    let profileUpserts = 0;
    const state = {
      claimEvent: async () => true,
      checkTelegramRate: async uid => {
        rateChecks += 1;
        return { allowed: uid === '99' };
      },
      upsertClientProfile: async () => { profileUpserts += 1; },
    };
    const env = {
      TELEGRAM_WEBHOOK_SECRET: 'tg-w21b-sec',
      TELEGRAM_OWNER_ID: '99',
      TELEGRAM_ALLOW_PUBLIC_USERS: '1',
      TELEGRAM_BOT_TOKEN: 'bot-w21b-fixture',
      BRIDGE_STATE: { getByName: () => state },
    };
    const res = await handleIngress(new Request('https://example.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-w21b-sec' },
      body: JSON.stringify({
        update_id: 5001,
        callback_query: { id: 'cb-flood', from: { id: 777 }, message: { chat: { id: 777 } }, data: 'lang:en' },
      }),
    }), env);
    assert.equal(res.status, 200);
    assert.equal(rateChecks, 1);
    assert.equal(profileUpserts, 0);
    assert.ok(calls.some(c => c.url.endsWith('/answerCallbackQuery')));
    assert.equal(calls.some(c => c.url.endsWith('/sendMessage')), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('DO-05: unsupported Telegram updates ignore cleanly before claimEvent and inbox storage', async () => {
  let claimCalls = 0;
  let inboxCalls = 0;
  const state = {
    claimEvent: async () => { claimCalls += 1; return true; },
    storeTelegramInboxUpdate: async () => { inboxCalls += 1; return { status: 'stored' }; },
  };
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-w21b-sec',
    TELEGRAM_DURABLE_INBOX: '1',
    BRIDGE_STATE: { getByName: () => state },
  };
  for (const [idx, update] of [
    [1, { update_id: 6001, edited_message: { message_id: 1, chat: { id: 10 }, text: 'edit' } }],
    [2, { update_id: 6002, channel_post: { message_id: 2, chat: { id: -1001 }, text: 'post' } }],
    [3, { update_id: 6003, edited_channel_post: { message_id: 3, chat: { id: -1001 }, text: 'edit post' } }],
    [4, { update_id: 6004, my_chat_member: { chat: { id: 10 }, from: { id: 10 } } }],
  ]) {
    const res = await handleIngress(new Request('https://example.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-w21b-sec' },
      body: JSON.stringify(update),
    }), env);
    assert.equal(res.status, 200, `case ${idx}`);
    assert.deepEqual(await res.json(), { ok: true, ignored: true }, `case ${idx}`);
  }
  assert.equal(claimCalls, 0);
  assert.equal(inboxCalls, 0);
});

test('DO-08: 12-photo album preserves chronological order and caption across overflow', () => {
  const mkItem = (id, extra = {}) => ({
    update_id: 100 + id,
    received_at: 1_700_000_000_000 + id,
    message: {
      message_id: id,
      chat: { id: 101, type: 'private' },
      from: { id: 101 },
      media_group_id: 'grp-12',
      ...(extra.caption ? { caption: extra.caption } : {}),
      photo: [{ file_id: `f${id}`, file_unique_id: `u${id}`, file_size: 100 + id }],
    },
  });

  // Out-of-order 12 items with caption on item #12
  const shuffled = [
    mkItem(12, { caption: 'Keep this twelfth caption' }),
    mkItem(5), mkItem(2), mkItem(9), mkItem(1), mkItem(11),
    mkItem(4), mkItem(7), mkItem(3), mkItem(10), mkItem(6), mkItem(8),
  ];
  const built = buildAggregatedAlbumUpdate(shuffled);
  assert.equal(built.album.item_count, 12);
  assert.equal(built.album.carried_count, 10);
  assert.equal(built.album.overflow_count, 2);
  assert.equal(built.album.truncated, true);
  assert.equal(built.album.caption, 'Keep this twelfth caption');
  assert.equal(built.update.message.caption, 'Keep this twelfth caption');
  assert.deepEqual(built.album.message_ids, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const carriedIds = built.album.items.map(i => i.message_id);
  // Oldest non-captioned (1, 2) evicted so #12 with caption is retained in chronological order
  assert.deepEqual(carriedIds, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

  // Also test DO buffer preserves chronological order + captioned item on >10
  const { state } = createAlbumHarness();
  const now = 1_700_000_000_000;
  for (const id of [5, 2, 9, 1, 4, 7, 3, 10, 6, 8]) {
    state.bufferTelegramAlbumItem({ updateId: 200 + id, message: mkItem(id).message, windowMs: 1200, now });
  }
  // 11th non-captioned still returns overflow max_items (MED-05 invariant)
  assert.equal(
    state.bufferTelegramAlbumItem({ updateId: 211, message: mkItem(11).message, windowMs: 1200, now }).status,
    'overflow',
  );
  // 12th WITH caption evicts oldest non-captioned and keeps strict chronological order
  const capRes = state.bufferTelegramAlbumItem({
    updateId: 212,
    message: mkItem(12, { caption: 'Late album caption' }).message,
    windowMs: 1200,
    now,
  });
  assert.equal(capRes.status, 'flush_ready');
  assert.equal(capRes.count, 10);
  const [claimed] = state.claimDueTelegramAlbums(now);
  const bufferedIds = claimed.items.map(i => i.message.message_id);
  assert.deepEqual(bufferedIds, [2, 3, 4, 5, 6, 7, 8, 9, 10, 12]);
  assert.equal(claimed.items.at(-1).message.caption, 'Late album caption');
});

test('HD-08 & HD-09: /health includes version 3.23.0, /version is public, and /route receives live doStatus', async () => {
  const healthRes = await handleIngress(new Request('https://example.test/health'), {});
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.version, '3.23.0');
  assert.equal(healthJson.budget, '$0');
  assert.equal(healthJson.a2a, 'v1.0');
  assert.ok(Array.isArray(healthJson.modes));

  const versionRes = await handleIngress(
    new Request('https://example.test/version'),
    { CF_VERSION_METADATA: { id: 'ver-w21b-test' } },
  );
  assert.equal(versionRes.status, 200);
  assert.deepEqual(await versionRes.json(), {
    ok: true,
    version: '3.23.0',
    worker_version_id: 'ver-w21b-test',
  });

  const versionNull = await handleIngress(new Request('https://example.test/version'), {});
  assert.equal(versionNull.status, 200);
  assert.deepEqual(await versionNull.json(), {
    ok: true,
    version: '3.23.0',
    worker_version_id: null,
  });

  // HD-08: /route receives live doStatus from status() or getStatus()
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init = {}) => {
    if (String(url).endsWith('/sendMessage')) sent.push(JSON.parse(init.body).text);
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  try {
    const sendRoute = async stateObj => {
      sent.length = 0;
      const res = await handleIngress(new Request('https://example.test/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-w21b-sec' },
        body: JSON.stringify({
          update_id: 7001,
          message: { message_id: 71, chat: { id: 99 }, from: { id: 99 }, text: '/route summarize notes' },
        }),
      }), {
        TELEGRAM_WEBHOOK_SECRET: 'tg-w21b-sec',
        TELEGRAM_OWNER_ID: '99',
        TELEGRAM_BOT_TOKEN: 'bot-w21b-fixture',
        CODEX_ENABLED: '1',
        BRIDGE_STATE: { getByName: () => stateObj },
      });
      assert.equal(res.status, 200);
      return sent[0];
    };

    const onlineReply = await sendRoute({ getStatus: async () => ({ daemons_connected: 1 }) });
    assert.match(onlineReply, /Route plan/);
    assert.doesNotMatch(onlineReply, /offline \(cloud-only\)/);

    const offlineReply = await sendRoute({
      status: async () => { throw new Error('do status error'); },
    });
    assert.match(offlineReply, /Local boost: offline \(cloud-only\)/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
