import assert from 'node:assert/strict';
import test from 'node:test';

import {
  generateGeminiImage,
  generateMediaImage,
  handleGatedMediaGen,
  handleTelegramStickerImageVoiceIntent,
  parseMediaGenRequest,
  parseVoiceGenRequest,
} from '../src/telegram-media-gen.mjs';
import {
  MAX_CLOUD_FILE_BYTES,
  handleTelegramCloudFileGen,
  isRefusedCredentialFilename,
  mimeTypeForFilename,
  stripOuterCodeFence,
} from '../src/telegram-file-gen.mjs';

function makeRecorderDeps() {
  const replies = [];
  const multiparts = [];
  return {
    replies,
    multiparts,
    deps: {
      async sendReply(_env, chatId, text, threadId) {
        replies.push({ chatId, text, threadId });
        return true;
      },
      async sendMultipart(_env, method, fields, fieldName, bytes, filename, contentType) {
        multiparts.push({ method, fields, fieldName, bytes, filename, contentType });
        return true;
      },
    },
  };
}

test('generateGeminiImage: no-key, success, 429/503 model fallback, oversize rejection, and no key leak', async () => {
  const noKey = await generateGeminiImage({ prompt: 'a cat', env: {} });
  assert.deepEqual(noKey, { ok: false, provider: 'gemini-image', reason: 'not_configured' });

  const secretKey = 'fixture-gemini-test-value';
  const calls = [];
  const sampleBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');

  const okRes = await generateGeminiImage({
    prompt: 'sunset over Cairo',
    env: { GEMINI_API_KEY: secretKey },
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return Response.json({
        candidates: [{
          content: {
            parts: [
              { text: 'Here is your image' },
              { inlineData: { mimeType: 'image/png; charset=binary', data: sampleBase64 } },
            ],
          },
        }],
      });
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.provider, 'gemini-image');
  assert.equal(okRes.model, 'gemini-3.1-flash-image');
  assert.equal(okRes.contentType, 'image/png');
  assert.deepEqual(okRes.bytes, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers['x-goog-api-key'], secretKey);
  assert.deepEqual(JSON.parse(calls[0].init.body).generationConfig.responseModalities, ['IMAGE', 'TEXT']);

  // Fallback on 429 -> 503 -> 200 (2.5-flash-image)
  const triedModels = [];
  const fallbackRes = await generateGeminiImage({
    prompt: 'blue dunes',
    env: { GEMINI_API_KEY: secretKey },
    fetchImpl: async (url) => {
      const m = /models\/([^:]+):generateContent/.exec(String(url))?.[1];
      triedModels.push(m);
      if (triedModels.length === 1) return new Response('rate limited', { status: 429 });
      if (triedModels.length === 2) return new Response('unavailable', { status: 503 });
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/webp', data: Buffer.from([1, 2, 3, 4]).toString('base64') } }] } }],
      });
    },
  });
  assert.deepEqual(triedModels, ['gemini-3.1-flash-image', 'gemini-3.1-flash-lite-image', 'gemini-3-pro-image']);
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.model, 'gemini-3-pro-image');
  assert.equal(fallbackRes.contentType, 'image/webp');

  // Oversize rejection before atob
  const origAtob = globalThis.atob;
  let atobCalled = false;
  globalThis.atob = (...args) => { atobCalled = true; return origAtob(...args); };
  try {
    const huge = 'A'.repeat(11 * 1024 * 1024);
    const overRes = await generateGeminiImage({
      prompt: 'oversize',
      env: { GEMINI_API_KEY: secretKey },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: huge } }] } }],
        }),
      }),
    });
    assert.equal(overRes.ok, false);
    assert.equal(overRes.reason, 'too_large');
    assert.equal(atobCalled, false);
    assert.equal(JSON.stringify(overRes).includes(secretKey), false);
  } finally {
    globalThis.atob = origAtob;
  }
});

test('generateMediaImage: Workers AI -> Gemini -> Pollinations cascade', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const pngB64 = Buffer.from(pngBytes).toString('base64');

  // 1. Workers AI fails -> Gemini succeeds
  const viaGemini = await generateMediaImage({
    prompt: 'mountain peak',
    env: {
      GEMINI_API_KEY: 'gem-key',
      AI: { run: async () => { throw new Error('workers ai down'); } },
    },
    fetchImpl: async (url) => {
      assert.match(String(url), /generativelanguage\.googleapis\.com/);
      return Response.json({
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: pngB64 } }] } }],
      });
    },
  });
  assert.equal(viaGemini.ok, true);
  assert.equal(viaGemini.provider, 'gemini-image');

  // 2. Workers AI fails -> Gemini 429 across all models -> Pollinations succeeds
  const seenHosts = [];
  const viaPollinations = await generateMediaImage({
    prompt: 'red lighthouse',
    env: {
      GEMINI_API_KEY: 'gem-key',
      AI: { run: async () => ({}) },
    },
    fetchImpl: async (url) => {
      seenHosts.push(new URL(String(url)).hostname);
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return new Response('quota', { status: 429 });
      }
      return new Response(new Uint8Array([5, 6, 7]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg' },
      });
    },
  });
  assert.equal(viaPollinations.ok, true);
  assert.equal(viaPollinations.provider, 'pollinations');
  assert.ok(seenHosts.includes('generativelanguage.googleapis.com'));
  assert.ok(seenHosts.includes('image.pollinations.ai'));
});

test('parseMediaGenRequest (/draw, /img, /image, /video) and parseVoiceGenRequest (/voice, /tts, /say)', () => {
  assert.deepEqual(parseMediaGenRequest('/draw a skyline'), { kind: 'image', prompt: 'a skyline', command: true });
  assert.deepEqual(parseMediaGenRequest('/img@my_bot neon cat'), { kind: 'image', prompt: 'neon cat', command: true });
  assert.deepEqual(parseMediaGenRequest('/image@my_bot'), { kind: 'image', prompt: '', command: true });
  assert.deepEqual(parseMediaGenRequest('/video desert storm'), { kind: 'video', prompt: 'desert storm', command: true });
  assert.equal(parseMediaGenRequest('/voice hello'), null);

  assert.deepEqual(parseVoiceGenRequest('/voice hello world'), { text: 'hello world', command: true });
  assert.deepEqual(parseVoiceGenRequest('/tts@my_bot مرحبا'), { text: 'مرحبا', command: true });
  assert.deepEqual(parseVoiceGenRequest('/say good morning'), { text: 'good morning', command: true });
  assert.deepEqual(parseVoiceGenRequest('/voice'), { text: '', command: true });
  assert.equal(parseVoiceGenRequest('/sayhi test'), null);
  assert.equal(parseVoiceGenRequest('plain text'), null);
});

test('handleGatedMediaGen: offline video (daemonsConnected: 0) sends cloud GIF preview', async () => {
  const rec = makeRecorderDeps();
  const offlineEn = await handleGatedMediaGen({
    text: '/video ocean waves',
    env: { MEDIA_GEN_ENABLED: '1', LOCAL_AGENT_EXEC_ENABLED: '1' },
    chatId: 100,
    daemonsConnected: 0,
    deps: rec.deps,
  });
  assert.equal(offlineEn.handled, true);
  assert.equal(offlineEn.kind, 'video');
  assert.equal(offlineEn.provider, 'cloud-gif-preview');
  assert.equal(offlineEn.preview, true);
  assert.equal(offlineEn.unavailable, undefined);
  assert.equal(offlineEn.routeToLocalVideo, undefined);
  assert.equal(rec.replies.length, 0); // No text reply - sends GIF animation instead

  const offlineAr = await handleGatedMediaGen({
    text: 'أنشئ فيديو موج',
    env: { MEDIA_GEN_ENABLED: '1', LOCAL_AGENT_EXEC_ENABLED: '1' },
    chatId: 100,
    arabic: true,
    daemonsConnected: 0,
    deps: rec.deps,
  });
  assert.equal(offlineAr.handled, true);
  assert.equal(offlineAr.kind, 'video');
  assert.equal(offlineAr.provider, 'cloud-gif-preview');
  assert.equal(offlineAr.preview, true);
  assert.equal(offlineAr.unavailable, undefined);
  assert.equal(rec.replies.length, 0); // No text reply - sends GIF animation instead

  const onlinePassthrough = await handleGatedMediaGen({
    text: '/video ocean waves',
    env: { MEDIA_GEN_ENABLED: '1', LOCAL_AGENT_EXEC_ENABLED: '1' },
    chatId: 100,
    daemonsConnected: 1,
    deps: rec.deps,
  });
  assert.deepEqual(onlinePassthrough, { handled: false, routeToLocalVideo: true, prompt: 'ocean waves' });
});

test('handleTelegramStickerImageVoiceIntent: image fallback to Gemini + sticker + NL & /voice TTS', async () => {
  const rec = makeRecorderDeps();
  const imgBytes = new Uint8Array([137, 80, 78, 71]);
  const b64 = Buffer.from(imgBytes).toString('base64');

  // 1. Free image fails, falls back to Gemini image
  const imgFallback = await handleTelegramStickerImageVoiceIntent({
    text: 'draw an image of a falcon',
    env: { AI: { run: async () => null }, GEMINI_API_KEY: 'gem-key' },
    chatId: 42,
    threadId: 7,
    deps: rec.deps,
    generateFreeImage: async () => ({ ok: false }),
    fetchImpl: async () => Response.json({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: b64 } }] } }],
    }),
  });
  assert.equal(imgFallback.handled, true);
  assert.equal(imgFallback.kind, 'photo');
  assert.equal(imgFallback.provider, 'gemini-image');
  assert.equal(rec.multiparts[0].method, 'sendPhoto');
  assert.equal(rec.multiparts[0].fields.message_thread_id, 7);

  // 2. Sticker primary path
  const stickerRes = await handleTelegramStickerImageVoiceIntent({
    text: 'make a sticker of a smiling robot',
    env: { ENABLE_AI_HORDE: '1' },
    chatId: 42,
    deps: rec.deps,
    generateFreeImage: async ({ mode }) => {
      assert.equal(mode, 'sticker');
      return { ok: true, bytes: new Uint8Array([1, 2, 3]), contentType: 'image/webp', provider: 'build_ai_horde', kind: 'sticker' };
    },
  });
  assert.equal(stickerRes.handled, true);
  assert.equal(stickerRes.kind, 'sticker');
  assert.equal(rec.multiparts[1].method, 'sendSticker');
  assert.equal(rec.multiparts[1].filename, 'sticker.webp');

  // 3. Voice command (/tts) + NL voice with GEMINI_API_KEY / GROQ_API_KEY
  let spokenInput = null;
  const voiceCmdRes = await handleTelegramStickerImageVoiceIntent({
    text: '/tts Read this sentence cleanly',
    env: { GEMINI_API_KEY: 'gem-key' },
    chatId: 42,
    deps: rec.deps,
    generateFreeSpeech: async ({ text, lang }) => {
      spokenInput = { text, lang };
      return { ok: true, bytes: new Uint8Array([82, 73, 70, 70]), contentType: 'audio/wav', provider: 'mock-tts' };
    },
  });
  assert.deepEqual(spokenInput, { text: 'Read this sentence cleanly', lang: 'en' });
  assert.equal(voiceCmdRes.handled, true);
  assert.equal(voiceCmdRes.kind, 'voice');
  assert.equal(rec.multiparts[2].method, 'sendVoice');
  assert.equal(rec.multiparts[2].filename, 'voice.wav');

  const voiceNlAr = await handleTelegramStickerImageVoiceIntent({
    text: 'اقرأ بصوت: أهلاً بكم',
    env: { GROQ_API_KEY: 'gsk-test' },
    chatId: 42,
    arabic: true,
    deps: rec.deps,
    generateFreeSpeech: async ({ text, lang }) => {
      spokenInput = { text, lang };
      return { ok: true, bytes: new Uint8Array([1, 2]), contentType: 'audio/mpeg', provider: 'groq-orpheus' };
    },
  });
  assert.deepEqual(spokenInput, { text: 'أهلاً بكم', lang: 'ar' });
  assert.equal(voiceNlAr.handled, true);
  assert.equal(rec.multiparts[3].filename, 'voice.mp3');

  // 4. Non-matching or unconfigured returns handled: false
  const unmatched = await handleTelegramStickerImageVoiceIntent({ text: 'how are you?', env: { GEMINI_API_KEY: 'k' }, chatId: 42, deps: rec.deps });
  assert.deepEqual(unmatched, { handled: false });
});

test('telegram-file-gen helpers: isRefusedCredentialFilename, stripOuterCodeFence, mimeTypeForFilename', () => {
  for (const bad of ['.env', '.env.local', 'prod.env', 'server.pem', 'priv.key', 'cert.p12', 'cert.pfx', 'vault.kdbx', 'app.keystore', 'trust.jks', 'id_rsa', 'id_rsa.pub', 'id_ed25519', 'id_ecdsa', 'id_dsa', '.npmrc', '.netrc', '.git-credentials', 'credentials.json', 'secrets.yaml', '/tmp/.env']) {
    assert.equal(isRefusedCredentialFilename(bad), true, `expected refused: ${bad}`);
  }
  for (const ok of ['report.md', 'script.py', 'data.csv', 'index.html', 'config.json', 'notes.txt']) {
    assert.equal(isRefusedCredentialFilename(ok), false, `expected allowed: ${ok}`);
  }

  const fencedWithInner = '```markdown\n# Title\n\n```js\nconsole.log(1);\n```\n\nEnd\n```';
  assert.equal(stripOuterCodeFence(fencedWithInner), '# Title\n\n```js\nconsole.log(1);\n```\n\nEnd');
  assert.equal(stripOuterCodeFence('plain\n```js\nx=1\n```'), 'plain\n```js\nx=1\n```');

  assert.equal(mimeTypeForFilename('a.md'), 'text/markdown; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.py'), 'text/x-python; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.csv'), 'text/csv; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.html'), 'text/html; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.json'), 'application/json; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.svg'), 'image/svg+xml');
  assert.equal(mimeTypeForFilename('a.sql'), 'application/sql; charset=utf-8');
  assert.equal(mimeTypeForFilename('a.yml'), 'text/yaml; charset=utf-8');
});

test('handleTelegramCloudFileGen: .md/.py/.csv/.html/.json, fence stripping, credential refusals, local passthrough, guest rules', async () => {
  const rec = makeRecorderDeps();

  // 1. Markdown via Gemini (executeAntigravityCloud) with outer fence + inner fence preserved
  const mdRes = await handleTelegramCloudFileGen({
    text: '/file report.md summarize solar power',
    env: { GEMINI_API_KEY: 'gem-key' },
    chatId: 500,
    deps: rec.deps,
    fetchImpl: async () => Response.json({
      candidates: [{ content: { parts: [{ text: '```markdown\n# Solar\n\n```txt\n100W\n```\n```' }] } }],
    }),
  });
  assert.equal(mdRes.handled, true);
  assert.equal(mdRes.filename, 'report.md');
  assert.equal(mdRes.mimeType, 'text/markdown; charset=utf-8');
  assert.equal(mdRes.provider, 'antigravity-cloud');
  assert.equal(new TextDecoder().decode(rec.multiparts.at(-1).bytes), '# Solar\n\n```txt\n100W\n```');
  assert.equal(rec.multiparts.at(-1).method, 'sendDocument');

  // 2. Python via LLM mesh fallback when Gemini fails
  const pyRes = await handleTelegramCloudFileGen({
    text: '/doc script.py hello world',
    env: { GEMINI_API_KEY: 'gem-key', GROQ_API_KEY: 'fixture-groq-key' },
    chatId: 500,
    deps: rec.deps,
    fetchImpl: async (url) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return new Response('down', { status: 503 });
      }
      return Response.json({
        model: 'qwen/qwen3.8-27b',
        choices: [{ message: { content: '```python\nprint("hello")\n```' }, finish_reason: 'stop' }],
      });
    },
  });
  assert.equal(pyRes.handled, true);
  assert.equal(pyRes.filename, 'script.py');
  assert.equal(pyRes.mimeType, 'text/x-python; charset=utf-8');
  assert.equal(pyRes.provider, 'groq');
  assert.equal(new TextDecoder().decode(rec.multiparts.at(-1).bytes), 'print("hello")');

  // 3. CSV, HTML, JSON via Workers AI fallback
  for (const [cmd, expectedFile, expectedMime, body] of [
    ['/file data.csv two rows', 'data.csv', 'text/csv; charset=utf-8', 'a,b\n1,2'],
    ['/file page.html hello page', 'page.html', 'text/html; charset=utf-8', '<!doctype html><h1>Hi</h1>'],
    ['/file config.json sample json', 'config.json', 'application/json; charset=utf-8', '{"ok":true}'],
  ]) {
    const res = await handleTelegramCloudFileGen({
      text: cmd,
      env: { AI: { run: async () => ({ response: body }) } },
      chatId: 500,
      deps: rec.deps,
    });
    assert.equal(res.handled, true);
    assert.equal(res.filename, expectedFile);
    assert.equal(res.mimeType, expectedMime);
    assert.equal(res.provider, 'workers-ai');
  }

  // 4. Credential filename refusals (.env, id_rsa, secrets.json) in EN & AR
  for (const badCmd of ['/file .env', '/file id_rsa', '/file secrets.json']) {
    const refused = await handleTelegramCloudFileGen({
      text: badCmd,
      env: { GEMINI_API_KEY: 'gem-key' },
      chatId: 500,
      arabic: badCmd === '/file id_rsa',
      deps: rec.deps,
      fetchImpl: async () => { throw new Error('must not call LLM for refused credential filename'); },
    });
    assert.equal(refused.handled, true);
    assert.equal(refused.refused, true);
    assert.equal(refused.reason, 'credential_filename');
  }
  assert.match(rec.replies.at(-2).text, /مرفوض/);

  // 5. Local-repo passthrough when owner + LOCAL_AGENT_EXEC_ENABLED=1 + daemonsConnected > 0
  const localPassthrough = await handleTelegramCloudFileGen({
    text: '/file build.py fix the project repo script',
    env: { LOCAL_AGENT_EXEC_ENABLED: '1', GEMINI_API_KEY: 'gem-key' },
    chatId: 500,
    isOwner: true,
    daemonsConnected: 1,
    deps: rec.deps,
  });
  assert.deepEqual(localPassthrough, { handled: false, routeToLocal: true });

  // 6. Guest NL skip vs guest /file allow + MAX_CLOUD_FILE_BYTES cap
  const guestNl = await handleTelegramCloudFileGen({
    text: 'create a python file for sorting',
    env: { GEMINI_API_KEY: 'gem-key' },
    chatId: 500,
    isOwner: false,
    deps: rec.deps,
  });
  assert.deepEqual(guestNl, { handled: false });

  const hugeBody = 'أ'.repeat(MAX_CLOUD_FILE_BYTES);
  const guestCmd = await handleTelegramCloudFileGen({
    text: '/file notes.txt large note',
    env: { AI: { run: async () => ({ response: hugeBody }) } },
    chatId: 500,
    isOwner: false,
    deps: rec.deps,
  });
  assert.equal(guestCmd.handled, true);
  assert.ok(guestCmd.bytesLength <= MAX_CLOUD_FILE_BYTES);
  // Ensure UTF-8 truncation produced valid UTF-8 with no U+FFFD replacement chars from split multibyte sequences
  const decoded = new TextDecoder('utf-8', { fatal: true }).decode(rec.multiparts.at(-1).bytes);
  assert.ok(decoded.length > 0);

  // 7. Empty /file usage prompt & unavailable providers
  const emptyCmd = await handleTelegramCloudFileGen({ text: '/file', env: {}, chatId: 500, deps: rec.deps });
  assert.equal(emptyCmd.handled, true);
  assert.match(rec.replies.at(-1).text, /\/file/);

  const noProviders = await handleTelegramCloudFileGen({ text: '/file notes.txt hello', env: {}, chatId: 500, deps: rec.deps });
  assert.equal(noProviders.handled, true);
  assert.equal(noProviders.unavailable, true);
});
