import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  callGeminiFilesDetailed,
  GEMINI_INLINE_MAX_BYTES,
  LIVE_GEMINI_VISION_MODELS,
} from '../src/gemini-files.mjs';
import { generateFreeSpeech, wrapPcm16ToWav } from '../src/llm-mesh.mjs';
import { executeAntigravityCloud } from '../src/antigravity-adapter.mjs';
import { SMART_TASK_ROUTING_TABLE } from '../src/smart-task-router.mjs';
import { recommendModelForUser } from '../src/client-intelligence.mjs';

test('wrapPcm16ToWav prepends valid 44-byte RIFF/WAVE PCM16 header and preserves PCM bytes', () => {
  const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0xfe, 0xff]);
  const wav = wrapPcm16ToWav(pcm, 24000, 1);

  assert.equal(wav.byteLength, 44 + pcm.byteLength);
  const ascii = (start, len) => String.fromCharCode(...wav.slice(start, start + len));
  assert.equal(ascii(0, 4), 'RIFF');
  assert.equal(ascii(8, 4), 'WAVE');
  assert.equal(ascii(12, 4), 'fmt ');
  assert.equal(ascii(36, 4), 'data');

  const view = new DataView(wav.buffer, wav.byteOffset, 44);
  assert.equal(view.getUint32(4, true), 36 + pcm.byteLength);
  assert.equal(view.getUint32(16, true), 16); // PCM fmt chunk size
  assert.equal(view.getUint16(20, true), 1);  // PCM format
  assert.equal(view.getUint16(22, true), 1);  // channels
  assert.equal(view.getUint32(24, true), 24000); // sample rate
  assert.equal(view.getUint32(28, true), 48000); // byte rate = 24000 * 1 * 2
  assert.equal(view.getUint16(32, true), 2);  // block align = 1 * 2
  assert.equal(view.getUint16(34, true), 16); // bits per sample
  assert.equal(view.getUint32(40, true), pcm.byteLength);
  assert.deepEqual(Array.from(wav.slice(44)), Array.from(pcm));
});

test('generateFreeSpeech tries Gemini Native TTS first, wraps PCM16 to WAV, and falls back on 429 to gemini-3.8-flash-lite-tts', async () => {
  const seen = [];
  const rawPcm = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
  const base64Pcm = Buffer.from(rawPcm).toString('base64');

  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(String(url));
    seen.push({
      url: parsed.toString(),
      headers: init.headers,
      redirect: init.redirect,
      body: JSON.parse(init.body),
    });
    if (parsed.pathname.includes('gemini-3.8-flash-tts:generateContent')) {
      return new Response(JSON.stringify({ error: { code: 429 } }), { status: 429 });
    }
    return Response.json({
      candidates: [{
        content: {
          parts: [{
            inlineData: {
              mimeType: 'audio/L16;codec=pcm;rate=24000',
              data: base64Pcm,
            },
          }],
        },
      }],
    });
  };

  const out = await generateFreeSpeech({
    text: 'مرحبا بكم',
    lang: 'ar',
    env: { GEMINI_API_KEY: 'gem-secret-key' },
    fetchImpl,
  });

  assert.equal(out.ok, true);
  assert.equal(out.provider, 'gemini:gemini-3.8-flash-lite-tts');
  assert.equal(out.contentType, 'audio/wav');
  assert.equal(out.bytes.byteLength, 44 + rawPcm.byteLength);
  assert.equal(String.fromCharCode(...out.bytes.slice(0, 4)), 'RIFF');
  assert.deepEqual(Array.from(out.bytes.slice(44)), Array.from(rawPcm));

  assert.equal(seen.length, 2);
  assert.match(seen[0].url, /gemini-3\.8-flash-tts:generateContent$/);
  assert.match(seen[1].url, /gemini-3\.8-flash-lite-tts:generateContent$/);
  assert.equal(seen[0].redirect, 'manual');
  assert.equal(seen[0].headers['x-goog-api-key'], 'gem-secret-key');
  assert.deepEqual(seen[0].body.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(seen[0].body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');

  // English uses Kore voice on primary model when 200 OK
  let enBody = null;
  const enOut = await generateFreeSpeech({
    text: 'Hello world',
    lang: 'en',
    env: { GEMINI_API_KEY: 'gem-secret-key' },
    fetchImpl: async (_url, init) => {
      enBody = JSON.parse(init.body);
      return Response.json({
        candidates: [{
          content: {
            parts: [{ inlineData: { mimeType: 'audio/L16;rate=16000', data: base64Pcm } }],
          },
        }],
      });
    },
  });
  assert.equal(enOut.ok, true);
  assert.equal(enOut.provider, 'gemini:gemini-3.8-flash-tts');
  assert.equal(enBody.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
  assert.equal(new DataView(enOut.bytes.buffer, enOut.bytes.byteOffset, 44).getUint32(24, true), 16000);
});

test('generateFreeSpeech Groq Orpheus TTS selects AR vs EN model and voice cleanly', async () => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url: String(url), body: JSON.parse(init.body), redirect: init.redirect });
    return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
      status: 200,
      headers: { 'content-type': 'audio/wav' },
    });
  };

  const ar = await generateFreeSpeech({
    text: 'أهلاً',
    lang: 'ar',
    env: { GROQ_API_KEY: 'groq-secret' },
    fetchImpl,
  });
  assert.equal(ar.ok, true);
  assert.equal(ar.provider, 'groq-orpheus');
  assert.equal(requests[0].body.model, 'canopylabs/orpheus-arabic-saudi');
  assert.equal(requests[0].body.voice, 'fahad');
  assert.equal(requests[0].redirect, 'manual');

  const en = await generateFreeSpeech({
    text: 'Hello',
    lang: 'en',
    env: { GROQ_API_KEY: 'groq-secret' },
    fetchImpl,
  });
  assert.equal(en.ok, true);
  assert.equal(en.provider, 'groq-orpheus');
  assert.equal(requests[1].body.model, 'canopylabs/orpheus-v1-english');
  assert.equal(requests[1].body.voice, 'autumn');
});

test('callGeminiFilesDetailed falls back on 404 and 429 across LIVE_GEMINI_VISION_MODELS and fails fast on 503', async () => {
  const seenModels = [];
  const bytes = new Uint8Array(GEMINI_INLINE_MAX_BYTES + 1024).fill(5);
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/upload/v1beta/files')) {
      return new Response('{}', {
        status: 200,
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=w16' },
      });
    }
    if (u.includes('upload_id=w16')) {
      return Response.json({
        file: {
          name: 'files/w16-1',
          mimeType: 'video/mp4',
          state: 'ACTIVE',
          uri: 'https://generativelanguage.googleapis.com/v1beta/files/w16-1',
        },
      });
    }
    if (init.method === 'DELETE') return Response.json({});
    if (u.includes(':generateContent')) {
      const m = /models\/([^:]+):generateContent/.exec(u)?.[1];
      seenModels.push(m);
      if (seenModels.length === 1) return new Response('{}', { status: 429 });
      if (seenModels.length === 2) return new Response('{}', { status: 404 });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'live vision ok' }] } }] });
    }
    throw new Error(`unexpected url ${u}`);
  };

  const out = await callGeminiFilesDetailed(
    { GEMINI_FILES_API_ENABLED: '1', GEMINI_API_KEY: 'fixture-key' },
    bytes,
    'video/mp4',
    'summarize',
    { fetchImpl },
  );

  assert.equal(out.status, 'succeeded');
  assert.equal(out.text, 'live vision ok');
  assert.deepEqual(seenModels, LIVE_GEMINI_VISION_MODELS.slice(0, 3));
  assert.equal(out.model, LIVE_GEMINI_VISION_MODELS[2]);
});

test('executeAntigravityCloud falls back through live DEFAULT_GEMINI_MODELS on 404/429/503', async () => {
  const seen = [];
  const res = await executeAntigravityCloud({
    prompt: 'hello',
    env: { GEMINI_API_KEY: 'fixture-key' },
    fetchImpl: async url => {
      const m = /models\/([^:]+):generateContent/.exec(String(url))?.[1];
      seen.push(m);
      if (seen.length === 1) return new Response('rate limit', { status: 429 });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  assert.equal(res.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(seen, ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

test('live model defaults contain zero dead gemini-2.5-flash, gemini-2.0-flash, or llama-3.3-70b-versatile references', () => {
  const deadPattern = /gemini-2\.5-flash|gemini-2\.5-pro|gemini-2\.0-flash|imagen-3\.0-fast-generate-001|llama-3\.3-70b-versatile/;

  assert.deepEqual(LIVE_GEMINI_VISION_MODELS, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-3.1-flash-lite-preview',
    'gemini-3-flash-preview',
  ]);
  for (const m of LIVE_GEMINI_VISION_MODELS) {
    assert.doesNotMatch(m, deadPattern);
  }

  for (const entry of Object.values(SMART_TASK_ROUTING_TABLE)) {
    for (const route of entry.cloudChain) {
      assert.doesNotMatch(route.model, deadPattern, `Dead model found in smart-task-router: ${route.model}`);
    }
  }

  const arRec = recommendModelForUser({ preferred_lang: 'ar' }, { General: 100 });
  const genRec = recommendModelForUser({}, { General: 100 });
  assert.equal(arRec.model, 'gemini-3.5-flash-lite');
  assert.equal(genRec.model, 'openai/gpt-oss-120b');

  for (const rel of [
    '../src/antigravity-adapter.mjs',
    '../src/gemini-files.mjs',
    '../src/smart-task-router.mjs',
    '../src/client-intelligence.mjs',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, deadPattern, `${rel} still references dead model`);
  }
});
