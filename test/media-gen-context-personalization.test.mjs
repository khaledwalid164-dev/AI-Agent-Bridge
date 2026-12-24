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

const { BridgeState, MIGRATION_ORDER } = await import('../src/worker.mjs');
const { handleIngress, processTelegramMediaBytes } = await import('../src/ingress.mjs');
const { buildEnrichedCloudMessages } = await import('../src/cloud-executor.mjs');
const { buildPersonalizationPromptContext } = await import('../src/personalization.mjs');
const { buildTelegramPersonalizationHint } = await import('../src/telegram-identity.mjs');
const { resolveTelegramCommandPlane } = await import('../src/telegram-command-plane.mjs');
const {
  DURABLE_CONTEXT_TTL_MS,
  DURABLE_MEDIA_TTL_MS,
  foldSummary,
  loadDurableChatContext,
  recordDurableChatTurn,
} = await import('../src/telegram-context-durable.mjs');
const {
  handleGatedMediaGen,
  isMediaGenEnabled,
  mediaGenReply,
  parseMediaGenRequest,
} = await import('../src/telegram-media-gen.mjs');

function createDoRig(existingDb = null) {
  const db = existingDb ?? new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { pending.push(p); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT media_ctx_tx');
        try {
          const out = fn();
          db.exec('RELEASE media_ctx_tx');
          return out;
        } catch (err) {
          db.exec('ROLLBACK TO media_ctx_tx');
          db.exec('RELEASE media_ctx_tx');
          throw err;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const state = new BridgeState(ctx, {});
  return { db, state, pending, drain: () => Promise.allSettled(pending.splice(0)) };
}

test('media-gen: gates require exact 1; parse commands and AR/EN natural requests', () => {
  assert.equal(isMediaGenEnabled({}), false);
  assert.equal(isMediaGenEnabled({ MEDIA_GEN_ENABLED: 'true' }), false);
  assert.equal(isMediaGenEnabled({ MEDIA_GEN_ENABLED: '1' }), true);
  assert.equal(isMediaGenEnabled({ IMAGE_GEN_ENABLED: '1' }), true);
  assert.equal(isMediaGenEnabled({ TELEGRAM_MEDIA_GEN: '1' }), true);

  assert.deepEqual(parseMediaGenRequest('/image a red cat'), { kind: 'image', prompt: 'a red cat', command: true });
  assert.deepEqual(parseMediaGenRequest('/video ocean sunset'), { kind: 'video', prompt: 'ocean sunset', command: true });
  assert.equal(parseMediaGenRequest('generate an image of a desert fox').prompt, 'a desert fox');
  assert.equal(parseMediaGenRequest('ارسم لي قطة ذكية').kind, 'image');
  assert.equal(parseMediaGenRequest('أنشئ لي فيديو عن الفضاء').kind, 'video');
  assert.equal(parseMediaGenRequest('what is in this image?'), null);
  assert.equal(parseMediaGenRequest('اشرح لي هذه الصورة'), null);
  assert.equal(parseMediaGenRequest('/status'), null);
});

test('media-gen: command plane blocks /image when gate off, passes when gate on', () => {
  const off = resolveTelegramCommandPlane('/image sunset', { env: {}, isOwner: true });
  assert.equal(off.handled, true);
  assert.equal(off.command, 'image');
  assert.match(off.text, /disabled|gate is off/i);

  const on = resolveTelegramCommandPlane('/image sunset', { env: { MEDIA_GEN_ENABLED: '1' }, isOwner: true });
  assert.equal(on, null);
});

test('media-gen: Workers AI flux/sdxl -> Pollinations fallback -> honest error & honest video', async () => {
  const sent = [];
  const deps = {
    sendReply: async (_e, _c, t) => { sent.push(['reply', t]); return true; },
    sendMultipart: async (_e, m, _f, _fn, bytes, _name, ct) => { sent.push(['media', m, bytes.byteLength, ct]); return true; },
  };

  assert.equal((await handleGatedMediaGen({ text: '/image cat', env: {}, chatId: 1, deps })).handled, false);

  // Workers AI primary (flux-1-schnell)
  const fluxEnv = { MEDIA_GEN_ENABLED: '1', AI: { run: async (m) => m.includes('flux') ? new Uint8Array([1, 2, 3]) : null } };
  const fluxRes = await handleGatedMediaGen({ text: '/image cat', env: fluxEnv, chatId: 1, deps });
  assert.equal(fluxRes.provider, 'workers-ai');
  assert.equal(sent.at(-1)[1], 'sendPhoto');

  // Workers AI secondary fallback (sdxl) when flux throws
  const sdxlEnv = { IMAGE_GEN_ENABLED: '1', AI: { run: async (m) => { if (m.includes('flux')) throw new Error('down'); return { image: 'AQID' }; } } };
  const sdxlRes = await handleGatedMediaGen({ text: 'ارسم لي بحر', env: sdxlEnv, chatId: 1, deps, arabic: true });
  assert.equal(sdxlRes.provider, 'workers-ai');

  // Pollinations keyless fallback
  const polRes = await handleGatedMediaGen({
    text: '/image nebula',
    env: { MEDIA_GEN_ENABLED: '1' },
    chatId: 1,
    deps,
    fetchImpl: async () => ({ ok: true, headers: { get: () => 'image/png' }, arrayBuffer: async () => new Uint8Array([9, 8]).buffer }),
  });
  assert.equal(polRes.provider, 'pollinations');

  // Honest error when all $0 providers fail
  const failRes = await handleGatedMediaGen({
    text: '/image nebula',
    env: { MEDIA_GEN_ENABLED: '1' },
    chatId: 1,
    deps,
    fetchImpl: async () => { throw new Error('offline'); },
  });
  assert.equal(failRes.unavailable, true);
  assert.match(sent.at(-1)[1], /No image was created/);

  // Honest cloud GIF89a animated preview in EN and AR when no FREE_VIDEO_GEN_URL is configured
  const vidEn = await handleGatedMediaGen({ text: '/video waves', env: { MEDIA_GEN_ENABLED: '1' }, chatId: 1, deps });
  assert.equal(vidEn.handled, true);
  assert.equal(vidEn.kind, 'video');
  assert.ok(vidEn.preview === true || vidEn.unavailable === true);

  const vidAr = await handleGatedMediaGen({ text: 'أنشئ فيديو موج', env: { MEDIA_GEN_ENABLED: '1' }, chatId: 1, deps, arabic: true });
  assert.equal(vidAr.handled, true);
  assert.equal(vidAr.kind, 'video');
  assert.ok(vidAr.preview === true || vidAr.unavailable === true);

  // Configured $0 video endpoint works and sends sendVideo
  const vidCustom = await handleGatedMediaGen({
    text: '/video waves',
    env: { MEDIA_GEN_ENABLED: '1', FREE_VIDEO_GEN_URL: 'https://video.example.com/gen' },
    chatId: 1,
    deps,
    fetchImpl: async () => ({ ok: true, headers: { get: () => 'video/mp4' }, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }),
  });
  assert.equal(vidCustom.provider, 'free-video-endpoint');
  assert.equal(sent.at(-1)[1], 'sendVideo');

  // Empty prompt asks for description
  await handleGatedMediaGen({ text: '/image', env: { MEDIA_GEN_ENABLED: '1' }, chatId: 1, deps });
  assert.equal(sent.at(-1)[1], mediaGenReply('image', { reason: 'empty' }));
});

test('video understanding up to 19.5 MiB via GEMINI_FILES_API_ENABLED fixes provider_too_large', async () => {
  // 15 MiB MP4 with misdeclared video/x-m4v mime_type + ftyp magic bytes
  const bytes = new Uint8Array(15 * 1024 * 1024);
  bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32], 0);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/upload/v1beta/files')) {
      return new Response('{}', { status: 200, headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=v1' } });
    }
    if (u.includes('upload_id=v1')) {
      return Response.json({ file: { name: 'files/vid-15m', mimeType: 'video/mp4', state: 'ACTIVE', uri: 'https://generativelanguage.googleapis.com/v1beta/files/vid-15m' } });
    }
    if (init.method === 'DELETE') return Response.json({});
    if (u.includes(':generateContent')) {
      return Response.json({ candidates: [{ content: { parts: [{ text: 'Video shows a chemistry lab titration at 00:05.' }] } }] });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    const res = await processTelegramMediaBytes(
      { type: 'video', mime_type: 'video/x-m4v', file_name: 'lab.m4v', file_size: bytes.byteLength },
      bytes,
      { GEMINI_API_KEY: 'gem-fixture', GEMINI_FILES_API_ENABLED: '1' },
      'Summarize the video',
      { id: 1, language_code: 'en' },
    );
    assert.match(res.image_description, /titration/);
    assert.equal(res.media_unreadable, undefined);
    assert.ok(res.media_understanding_attempts.some(a => a.provider === 'gemini-video' && a.status === 'succeeded'));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('durable context survives cold start and separates text+task from expiring media', async () => {
  assert.ok(MIGRATION_ORDER.includes('0016-telegram-chat-context.sql'));
  const t0 = 1_800_000_000_000;
  const rig1 = createDoRig();
  try {
    await rig1.drain();
    for (let i = 0; i < 13; i += 1) {
      rig1.state.recordConversationTurn({
        id: `turn-${i}`,
        user_id: 'u-durable',
        chat_id: 'c-durable',
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message ${i} about chemical reactors`,
        task_text: i === 12 ? 'design catalytic reactor' : null,
        media_ref: i === 12 ? { type: 'photo', file_id: 'photo-12', file_name: 'reactor.jpg' } : null,
        created_at: t0 + i * 1000,
      });
    }
    // Simulate Worker cold start / DO eviction by constructing a fresh BridgeState over same SQLite DB
    const rig2 = createDoRig(rig1.db);
    await rig2.drain();

    // Unrelated text does NOT surface media_refs, but preserves rolling summary + tasks
    const ctxText = loadDurableChatContext(rig2.db.prepare ? { exec: (q, ...p) => ({ toArray: () => rig2.db.prepare(q).all(...p) }) } : null, {
      userId: 'u-durable', chatId: 'c-durable', currentText: 'tell me about thermodynamics', now: t0 + 20_000,
    });
    assert.match(ctxText.summary, /message 0/);
    assert.equal(ctxText.recent_turns.length, 10);
    assert.equal(ctxText.active_tasks.length, 1);
    assert.equal(ctxText.media_refs.length, 0);

    // Explicit media back-reference within 10m returns media_refs
    const ctxWithMedia = loadDurableChatContext({ exec: (q, ...p) => ({ toArray: () => rig2.db.prepare(q).all(...p) }) }, {
      userId: 'u-durable', chatId: 'c-durable', currentText: 'check the image again', now: t0 + 20_000,
    });
    assert.equal(ctxWithMedia.media_refs.length, 1);
    assert.equal(ctxWithMedia.media_refs[0].file_name, 'reactor.jpg');

    // After 10m TTL, media_refs expire while text + summary stay durable
    const ctxAfterMediaExpiry = loadDurableChatContext({ exec: (q, ...p) => ({ toArray: () => rig2.db.prepare(q).all(...p) }) }, {
      userId: 'u-durable', chatId: 'c-durable', currentText: 'check the image again', now: t0 + DURABLE_MEDIA_TTL_MS + 30_000,
    });
    assert.equal(ctxAfterMediaExpiry.media_refs.length, 0);
    assert.equal(ctxAfterMediaExpiry.recent_turns.length, 10);

    // After 30d TTL, context expires cleanly
    const ctxExpired = loadDurableChatContext({ exec: (q, ...p) => ({ toArray: () => rig2.db.prepare(q).all(...p) }) }, {
      userId: 'u-durable', chatId: 'c-durable', currentText: 'hello', now: t0 + DURABLE_CONTEXT_TTL_MS + 60_000,
    });
    assert.equal(ctxExpired.summary, '');
    assert.equal(ctxExpired.recent_turns.length, 0);
  } finally {
    await rig1.drain();
    rig1.db.close();
  }
});

test('personalization wired into live chat without leaking raw DB metadata', async () => {
  const ctx = {
    user_id: '99887766',
    chat_id: '99887766',
    preferred_name: 'Khaled',
    profile: {
      user_id: '99887766',
      handle_masked: 'user****kw',
      language: 'ar',
      preferred_format: 'concise',
      activity_status: 'always_active',
    },
    interests: [{ topic: 'chemeng', category: 'chemeng' }, { topic: 'ai_agents', category: 'ai_agents' }],
    conversation_summary: 'U: asked about HYSYS\nA: shared Peng-Robinson setup',
    active_tasks: [{ task: 'simulate distillation column' }],
    recent_turns: [],
  };

  const line = buildPersonalizationPromptContext(ctx);
  assert.match(line, /Khaled/);
  assert.match(line, /"ar"/);
  assert.match(line, /concise/);
  assert.match(line, /always_active/);
  assert.match(line, /chemeng, ai_agents/);
  assert.doesNotMatch(line, /99887766|user\*\*\*\*kw|user_id|chat_id|handle_masked/);
  assert.equal(buildTelegramPersonalizationHint(ctx), line);

  const msgs = await buildEnrichedCloudMessages({ task: 'كمّل الشرح', userContext: ctx, source: 'telegram' }, { env: {} });
  assert.doesNotMatch(msgs[0].content, /Khaled|99887766|handle_masked/);
  assert.match(msgs.at(-1).content, /address the user as "Khaled"/);
  assert.match(msgs.at(-1).content, /cadence: always_active/);
  assert.match(msgs.at(-1).content, /Earlier conversation summary/);
  assert.match(msgs.at(-1).content, /simulate distillation column/);
  assert.doesNotMatch(msgs.at(-1).content, /99887766|handle_masked/);
});
