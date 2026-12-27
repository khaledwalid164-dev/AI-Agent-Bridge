// Extracted Telegram media understanding & PDF text extraction helpers.
// Kept separate from src/ingress.mjs so ingress stays cleanly under its
// size ratchet and avoids Array.from(bytes) heap blowups or regex backtracking.
import { assertPublicUrl, readBoundedJsonBody, redactSensitiveText } from './security.mjs';
import { envSecrets } from './reply-delivery.mjs';
import { LIVE_GEMINI_VISION_MODELS, callGeminiFilesDetailed, isGeminiFilesApiEnabled } from './gemini-files.mjs';
import {
  buildTelegramMediaExtractionPrompt,
  isArabicTelegramUser,
  normalizeGeminiMimeType,
  sniffTelegramMediaMime,
} from './telegram-media-prompt.mjs';
import { uint8ToBase64 } from './telegram-archive.mjs';
import { TELEGRAM_MEDIA_CAPS } from './telegram-media.mjs';
import { TELEGRAM_MEDIA_EXTRACTION_PROMPT } from './telegram-format.mjs';
import { runWorkersAiGuarded } from './workers-ai-budget.mjs';

export const LLAVA_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const TELEGRAM_EXTRACT_MAX_MEDIA_BYTES = Math.floor(19.5 * 1024 * 1024);
const PDF_SCAN_MAX_BYTES = 262_144;
const PDF_MAX_STREAMS = 16;
const PDF_MAX_INFLATED_BYTES = 524_288;
const PDF_CMAP_MAX_ENTRIES = 8_192;
const PDF_CMAP_MAX_RANGE = 2_048;
const WHISPER_MAX_BYTES = 10 * 1024 * 1024;

export function mediaAttempt(provider, status, reason = null) {
  return { provider, status, ...(reason ? { reason: String(reason).slice(0, 80) } : {}) };
}

export function weakMediaText(text) {
  const clean = String(text ?? '').trim();
  return clean.length < 40 || /^(a|an|the)?\s*(image|photo|picture|screenshot|video|file)( shows| contains| depicts)?\.?$/i.test(clean);
}

/**
 * Chunked Uint8Array -> base64 conversion (32 KiB chunks, zero spread overflow).
 */
export function bytesToBase64Chunked(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (u8.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
  }
  const chunkSize = 32_768;
  const parts = [];
  for (let i = 0; i < u8.byteLength; i += chunkSize) {
    const end = Math.min(i + chunkSize, u8.byteLength);
    let chunk = '';
    for (let j = i; j < end; j += 1) chunk += String.fromCharCode(u8[j]);
    parts.push(chunk);
  }
  return btoa(parts.join(''));
}

export async function callGeminiInlineDetailed(env, bytes, mimeType, prompt) {
  if (!env.GEMINI_API_KEY) return { text: null, provider: 'gemini', status: 'not_configured', reason: 'GEMINI_API_KEY_missing' };
  if (!bytes?.byteLength || typeof fetch !== 'function') return { text: null, provider: 'gemini', status: 'failed', reason: 'empty_bytes' };
  const cleanMime = normalizeGeminiMimeType(mimeType);
  if (!cleanMime) return { text: null, provider: 'gemini', status: 'unsupported', reason: 'unsupported_mime' };
  if (bytes.byteLength > 14 * 1024 * 1024) {
    // 14-19.5MiB gap (expand-2102): Files API leg only behind the
    // exact-'1' GEMINI_FILES_API_ENABLED gate; gate off keeps the
    // previous provider_too_large verdict byte-for-byte.
    if (!isGeminiFilesApiEnabled(env)) return { text: null, provider: 'gemini', status: 'unsupported', reason: 'provider_too_large' };
    const files = await callGeminiFilesDetailed(env, bytes, cleanMime, prompt);
    return files.text
      ? { ...files, text: redactSensitiveText(files.text, envSecrets(env), 12000) }
      : files;
  }
  const configured = typeof env.GEMINI_VISION_MODEL === 'string' && /^[a-z0-9._-]{3,80}$/i.test(env.GEMINI_VISION_MODEL.trim())
    ? env.GEMINI_VISION_MODEL.trim() : null;
  const models = [...new Set([configured, ...LIVE_GEMINI_VISION_MODELS].filter(Boolean))];
  let lastReason = 'request_failed';
  for (const model of models) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: cleanMime, data: uint8ToBase64(bytes) } }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 4096 },
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok || res.status >= 300) {
        lastReason = `http_${res.status}`;
        try { await res.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
        if ([400, 404, 429].includes(res.status)) continue;
        return { text: null, provider: 'gemini', model, status: 'failed', reason: lastReason };
      }
      const json = await readBoundedJsonBody(res, 1_048_576).catch(() => null);
      const text = String(json?.candidates?.[0]?.content?.parts?.map(part => part?.text).filter(Boolean).join('\n') ?? '').trim().slice(0, 12000);
      if (text) return { text: redactSensitiveText(text, envSecrets(env), 12000), provider: 'gemini', model, status: 'succeeded' };
      lastReason = json?.promptFeedback?.blockReason ? 'blocked' : 'empty_output';
    } catch (error) {
      lastReason = error?.name === 'TimeoutError' ? 'timeout' : 'network_error';
    }
  }
  return { text: null, provider: 'gemini', status: 'failed', reason: lastReason };
}

export async function callGeminiInline(env, bytes, mimeType, prompt) {
  return (await callGeminiInlineDetailed(env, bytes, mimeType, prompt)).text;
}

function isWorkersAiSchemaError(err) {
  const msg = `${err?.name ?? ''} ${err?.code ?? ''} ${err?.message ?? ''}`;
  if (/unavailable|timeout|timed out|rate limit|\b429\b|\b5\d\d\b|network|budget|disabled/i.test(msg)) return false;
  return /(?:schema|invalid[_ ]?(?:input|type|argument|param|request|schema)|validation|expected\b|required\b|must\s+be|oneof|messages|image_url|data\s+url|ai_err\s*:\s*5006|\b5006\b|typeerror|bad\s+request|\b400\b)/i.test(msg);
}

function extractWorkersAiVisionText(vision) {
  if (typeof vision?.description === 'string' && vision.description.trim()) return vision.description.trim();
  if (typeof vision?.response === 'string' && vision.response.trim()) return vision.response.trim();
  const content = vision?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('').trim();
  }
  return '';
}

/**
 * Run Workers AI vision models using raw Uint8Array (avoids 8x JS-array heap blowup).
 */
export async function runWorkersAiVision(env, bytes, prompt, attempts = null, state = null, mimeType = 'image/jpeg') {
  const imageBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const safeMime = /^image\/[a-z0-9.+-]+$/i.test(String(mimeType || '').split(';')[0].trim())
    ? String(mimeType).split(';')[0].trim().toLowerCase()
    : 'image/jpeg';
  let weakFallback = '';
  for (const vModel of ['@cf/meta/llama-3.2-11b-vision-instruct', '@cf/llava-hf/llava-1.5-7b-hf']) {
    const label = vModel.includes('llama-3.2') ? 'workers-ai-llama32-vision' : 'workers-ai-llava';
    try {
      let guarded;
      const isLlama32 = vModel === '@cf/meta/llama-3.2-11b-vision-instruct';
      const primaryInput = isLlama32
        ? {
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: `data:${safeMime};base64,${bytesToBase64Chunked(imageBytes)}` } },
              ],
            }],
            max_tokens: 1024,
          }
        : { image: imageBytes, prompt };
      try {
        guarded = await runWorkersAiGuarded({
          env,
          model: vModel,
          input: primaryInput,
          state,
        });
      } catch (err) {
        if (!isWorkersAiSchemaError(err)) throw err;
        if (isLlama32) {
          guarded = await runWorkersAiGuarded({
            env,
            model: vModel,
            input: { image: imageBytes, prompt },
            state,
            skipReservation: true,
          });
        } else if (vModel === '@cf/llava-hf/llava-1.5-7b-hf' && imageBytes.byteLength <= 1_500_000) {
          guarded = await runWorkersAiGuarded({
            env,
            model: vModel,
            input: { image: Array.from(imageBytes), prompt },
            state,
            skipReservation: true,
          });
        } else {
          throw err;
        }
      }
      if (guarded.blocked) {
        attempts?.push(mediaAttempt(label, 'blocked', guarded.reason || 'workers_ai_daily_budget_exceeded'));
        if (guarded.reason === 'workers_ai_daily_budget_exceeded' || guarded.reason === 'workers_ai_disabled') break;
        continue;
      }
      const text = extractWorkersAiVisionText(guarded.result);
      attempts?.push(mediaAttempt(label, text ? 'succeeded' : 'failed', text ? null : 'empty_output'));
      if (text && !weakMediaText(text)) return { text: text.slice(0, 12000), weakFallback };
      if (text && !weakFallback) weakFallback = text;
    } catch {
      attempts?.push(mediaAttempt(label, 'failed', 'provider_error'));
    }
  }
  return { text: '', weakFallback };
}

export async function describeMediaWithFreeVision(bytes, media, env, prompt = null, attempts = null, state = null) {
  const defaultPrompt = !prompt
    ? buildTelegramMediaExtractionPrompt(media)
    : (prompt.includes('Read the attached media exactly') || prompt.includes('precise media-understanding'))
      ? prompt
      : `${prompt}\n\n${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
  if (!bytes?.byteLength || typeof fetch !== 'function') return '';
  const sniffed = sniffTelegramMediaMime(bytes);
  const declared = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
  const mimeType = sniffed || (declared && declared !== 'application/octet-stream' ? declared
    : (media.type === 'sticker' ? 'image/webp' : media.type === 'video' || media.type === 'video_note' || media.type === 'animation' ? 'video/mp4' : 'image/jpeg'));
  const geminiMime = normalizeGeminiMimeType(mimeType, media.type);
  const isImageDoc = media.type === 'document' && /^image\//i.test(mimeType);
  const canUseImageVision = media.type === 'photo' || isImageDoc || (media.type === 'sticker' && !media.is_animated && !media.is_video);
  let weakFallback = '';
  if (geminiMime) {
    const gemini = await callGeminiInlineDetailed(env, bytes, geminiMime, defaultPrompt);
    attempts?.push(mediaAttempt('gemini', gemini.status, gemini.reason));
    if (gemini.text && !weakMediaText(gemini.text)) return gemini.text.slice(0, 12000);
    if (gemini.text) weakFallback = gemini.text;
  } else {
    attempts?.push(mediaAttempt('gemini', 'unsupported', 'unsupported_mime'));
  }
  if (env.ZAI_API_KEY && canUseImageVision && geminiMime?.startsWith('image/') && bytes.byteLength <= 14 * 1024 * 1024) {
    try {
      const res = await fetch('https://api.z.ai/api/paas/v4/chat/completions', {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.ZAI_API_KEY}` },
        body: JSON.stringify({
          model: typeof env.ZAI_VISION_MODEL === 'string' && env.ZAI_VISION_MODEL.trim() ? env.ZAI_VISION_MODEL.trim() : 'glm-4.6v-flash',
          messages: [{ role: 'user', content: [{ type: 'text', text: defaultPrompt }, { type: 'image_url', image_url: { url: `data:${geminiMime};base64,${uint8ToBase64(bytes)}` } }] }],
          temperature: 0, max_tokens: 2048,
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (res.ok) {
        const data = await readBoundedJsonBody(res, 1_048_576).catch(() => null);
        const rawContent = data?.choices?.[0]?.message?.content;
        const text = (typeof rawContent === 'string' ? rawContent : Array.isArray(rawContent) ? rawContent.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '').trim();
        attempts?.push(mediaAttempt('zai', text ? 'succeeded' : 'failed', text ? null : 'empty_output'));
        if (text && !weakMediaText(text)) return text.slice(0, 12000);
        if (text && !weakFallback) weakFallback = text;
      } else {
        attempts?.push(mediaAttempt('zai', 'failed', `http_${res.status}`));
        try { await res.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
      }
    } catch (error) {
      attempts?.push(mediaAttempt('zai', 'failed', error?.name === 'TimeoutError' ? 'timeout' : 'network_error'));
    }
  } else if (canUseImageVision) {
    attempts?.push(mediaAttempt('zai', env.ZAI_API_KEY ? 'unsupported' : 'not_configured', env.ZAI_API_KEY ? (bytes.byteLength > 14 * 1024 * 1024 ? 'provider_too_large' : 'unsupported_mime') : 'ZAI_API_KEY_missing'));
  }
  if (env.AI?.run && canUseImageVision && bytes.byteLength <= LLAVA_MAX_IMAGE_BYTES) {
    const workers = await runWorkersAiVision(env, bytes, defaultPrompt, attempts, state, geminiMime || mimeType);
    if (workers.text) return workers.text;
    if (workers.weakFallback && !weakFallback) weakFallback = workers.weakFallback;
  } else if (canUseImageVision) {
    attempts?.push(mediaAttempt('workers-ai-llava', env.AI?.run ? 'unsupported' : 'not_configured', env.AI?.run ? 'over_4MiB' : 'AI_binding_missing'));
  }
  return weakFallback.slice(0, 12000);
}

export async function readBoundedBytes(response, limit) {
  if (!response.ok || response.status >= 300) {
    await response?.body?.cancel?.().catch(() => {});
    return null;
  }
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > limit) {
    await response?.body?.cancel?.().catch(() => {});
    return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}

export async function getTelegramMediaBytes(mediaOrFileId, env, maxMediaBytes = TELEGRAM_EXTRACT_MAX_MEDIA_BYTES) {
  const isMediaObject = mediaOrFileId && typeof mediaOrFileId === 'object';
  const fileId = isMediaObject ? mediaOrFileId.file_id : mediaOrFileId;
  if (!fileId || !env.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') return null;
  const token = String(env.TELEGRAM_BOT_TOKEN);
  const metaUrl = new URL(`https://api.telegram.org/bot${token}/getFile`);
  metaUrl.searchParams.set('file_id', fileId);
  let metaResponse = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { metaResponse = await fetch(metaUrl, { redirect: 'manual', signal: AbortSignal.timeout(10000) }); }
    catch { if (attempt === 0) continue; return null; }
    if (![429, 500, 502, 503, 504].includes(metaResponse.status) || attempt === 1) break;
    try { await metaResponse.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
  }
  let meta = null;
  if (metaResponse.ok && metaResponse.status < 300) {
    meta = await readBoundedJsonBody(metaResponse).catch(() => null);
  } else {
    try { await metaResponse?.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
  }
  const filePath = meta?.result?.file_path;
  const size = Number(meta?.result?.file_size ?? 0);
  const cap = (isMediaObject && TELEGRAM_MEDIA_CAPS[mediaOrFileId.type]) || maxMediaBytes;
  if (typeof filePath !== 'string' || !/^[A-Za-z0-9_./-]{1,256}$/.test(filePath) || filePath.includes('..') || size > cap) return null;
  const fileUrl = new URL(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (fileUrl.origin !== 'https://api.telegram.org') return null;
  let currentUrl = fileUrl.toString();
  let response = null;
  for (let hop = 0; hop <= 3; hop += 1) {
    response = await fetch(currentUrl, { redirect: 'manual', signal: AbortSignal.timeout(25000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    try { await response.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
    if (!location || hop === 3) return null;
    try {
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
    } catch {
      return null;
    }
  }
  if (!response) return null;
  const downloaded = await readBoundedBytes(response, cap);
  return downloaded?.byteLength ? downloaded : null;
}

export function formatStickerDescription(media) {
  const parts = ['Sticker'];
  if (media.emoji) parts.push(`(${media.emoji})`);
  if (media.set_name) parts.push(`from set "${media.set_name}"`);
  if (media.is_animated) parts.push('[animated]');
  else if (media.is_video) parts.push('[video]');
  if (media.sticker_type && media.sticker_type !== 'regular') parts.push(`[${media.sticker_type}]`);
  if (media.custom_emoji_id) parts.push(`custom_emoji_id=${media.custom_emoji_id}`);
  if (media.premium_animation_file_id) parts.push('[premium_animation]');
  return parts.join(' ');
}

export function audioFileName(media = {}) {
  if (media.file_name && /\.(mp3|mp4|mpeg|mpga|m4a|wav|webm|ogg|oga|opus|flac)$/i.test(media.file_name)) return media.file_name;
  const mime = String(media.mime_type ?? '').toLowerCase();
  const ext = mime.includes('ogg') || mime.includes('opus') || media.type === 'voice' ? 'ogg'
    : mime.includes('mpeg') ? 'mp3' : mime.includes('wav') ? 'wav'
      : mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : mime.includes('flac') ? 'flac' : 'ogg';
  return `${media.type || 'audio'}.${ext}`;
}

/**
 * Run Workers AI Whisper using chunked base64 (avoids Array.from(bytes) 8x heap blowup).
 */
export async function runWorkersAiWhisper(env, bytes, attempts = null, state = null) {
  if (!env?.AI?.run || (bytes?.byteLength ?? 0) > WHISPER_MAX_BYTES) {
    attempts?.push(mediaAttempt('workers-ai-whisper', env?.AI?.run ? 'unsupported' : 'not_configured', env?.AI?.run ? 'over_10MiB' : 'AI_binding_missing'));
    return '';
  }
  try {
    const guarded = await runWorkersAiGuarded({
      env,
      model: '@cf/openai/whisper-large-v3-turbo',
      input: {
        audio: bytesToBase64Chunked(bytes),
      },
      state,
    });
    if (guarded.blocked) {
      attempts?.push(mediaAttempt('workers-ai-whisper', 'blocked', guarded.reason || 'workers_ai_daily_budget_exceeded'));
      return '';
    }
    const transcription = guarded.result;
    const transcript = typeof transcription?.text === 'string' ? transcription.text.trim().slice(0, 12000) : '';
    attempts?.push(mediaAttempt('workers-ai-whisper', transcript ? 'succeeded' : 'failed', transcript ? null : 'empty_output'));
    return transcript;
  } catch {
    attempts?.push(mediaAttempt('workers-ai-whisper', 'failed', 'provider_error'));
    return '';
  }
}

export async function transcribeAudioBytes(bytes, media, env, userPrompt = null, from = null, attempts = null, state = null) {
  const arabic = isArabicTelegramUser(from ?? {}, userPrompt || '');
  if (env.GROQ_API_KEY) {
    try {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: media.mime_type || 'audio/ogg' }), audioFileName(media));
      form.append('model', 'whisper-large-v3-turbo');
      form.append('language', arabic ? 'ar' : 'en');
      form.append('response_format', 'json');
      form.append('prompt', arabic ? 'فرّغ الكلام العربي بدقة مع الحفاظ على الأسماء والأرقام والمصطلحات التقنية.' : 'Transcribe accurately, preserving names, numbers, and technical terms.');
      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', redirect: 'manual', headers: { authorization: `Bearer ${env.GROQ_API_KEY}` }, body: form, signal: AbortSignal.timeout(45000) });
      if (res.ok && res.status < 300) {
        const transcript = String((await readBoundedJsonBody(res, 262144).catch(() => ({}))).text ?? '').trim().slice(0, 12000);
        attempts?.push(mediaAttempt('groq-whisper', transcript ? 'succeeded' : 'failed', transcript ? null : 'empty_output'));
        if (transcript) return transcript;
      } else {
        attempts?.push(mediaAttempt('groq-whisper', 'failed', `http_${res.status}`));
        try { await res.body?.cancel?.(); } catch { /* best-effort stream cancel */ }
      }
    } catch (error) {
      attempts?.push(mediaAttempt('groq-whisper', 'failed', error?.name === 'TimeoutError' ? 'timeout' : 'network_error'));
    }
  } else {
    attempts?.push(mediaAttempt('groq-whisper', 'not_configured', 'GROQ_API_KEY_missing'));
  }
  if (env.GEMINI_API_KEY) {
    const audioMime = normalizeGeminiMimeType(sniffTelegramMediaMime(bytes) || media.mime_type, media.type === 'document' ? 'audio' : media.type);
    const audioPrompt = arabic
      ? 'فرّغ هذا الصوت حرفيًا بالعربية مع الحفاظ على الأسماء والأرقام، ثم اذكر طلب المستخدم إن وجد. لا تخترع كلامًا غير مسموع.'
      : 'Transcribe this audio verbatim, preserving names and numbers, then state the user request if any. Do not invent inaudible speech.';
    const gemini = audioMime ? await callGeminiInlineDetailed(env, bytes, audioMime, audioPrompt) : { text: null, status: 'unsupported', reason: 'unsupported_mime' };
    attempts?.push(mediaAttempt('gemini-audio', gemini.status, gemini.reason));
    if (gemini.text) return gemini.text.slice(0, 12000);
  } else {
    attempts?.push(mediaAttempt('gemini-audio', 'not_configured', 'GEMINI_API_KEY_missing'));
  }
  const workersTranscript = await runWorkersAiWhisper(env, bytes, attempts, state);
  return workersTranscript || null;
}

function isPdfWhitespace(ch) {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 0;
}

function isPdfDelimiter(ch) {
  return isPdfWhitespace(ch) || ch === 40 || ch === 41 || ch === 60 || ch === 62
    || ch === 91 || ch === 93 || ch === 123 || ch === 125 || ch === 47 || ch === 37;
}

const WIN1252_C1_NOISE = new Set([
  0x0152, 0x0153, 0x0160, 0x0161, 0x0178, 0x017D, 0x017E, 0x0192,
  0x02C6, 0x02DC, 0x2013, 0x2014, 0x2018, 0x2019, 0x201A, 0x201C,
  0x201D, 0x201E, 0x2020, 0x2021, 0x2022, 0x2026, 0x2030, 0x2039,
  0x203A, 0x20AC, 0x2122,
]);

function isReadableExtractedText(str) {
  const text = String(str ?? '').trim();
  if (!text) return false;
  let bad = 0;
  let highLatin1 = 0;
  let letters = 0;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0xFFFD || (code >= 0x00 && code <= 0x08) || (code >= 0x0E && code <= 0x1F) || code === 0x7F) {
      bad += 1;
    } else if ((code >= 0x80 && code <= 0xFF) || WIN1252_C1_NOISE.has(code)) {
      highLatin1 += 1;
    } else if (
      (code >= 0x41 && code <= 0x5A)
      || (code >= 0x61 && code <= 0x7A)
      || (code >= 0x30 && code <= 0x39)
      || (code >= 0x0600 && code <= 0x06FF)
      || (code >= 0x0750 && code <= 0x077F)
    ) {
      letters += 1;
    }
  }
  if (bad / len > 0.35) return false;
  if ((bad + highLatin1) / len > 0.35 && letters < len * 0.6) return false;
  if (highLatin1 / len > 0.5 && letters < len * 0.25) return false;
  return true;
}

function isHexCharCode(ch) {
  return (ch >= 48 && ch <= 57) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function decodeCmapUtf16Hex(hex) {
  const clean = hex.length % 2 === 0 ? hex : `${hex}0`;
  if (clean.length === 2) return String.fromCharCode(parseInt(clean, 16));
  let out = '';
  for (let i = 0; i + 3 < clean.length; i += 4) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
  }
  return out;
}

function readNextHexToken(str, from, limit) {
  let start = str.indexOf('<', from);
  while (start >= 0 && start < limit) {
    if (start + 1 < limit && str.charCodeAt(start + 1) === 60) {
      start = str.indexOf('<', start + 2);
      continue;
    }
    const end = str.indexOf('>', start + 1);
    if (end < 0 || end >= limit) return null;
    const rawHex = str.slice(start + 1, end);
    let clean = '';
    let valid = true;
    for (let i = 0; i < rawHex.length; i += 1) {
      const ch = rawHex.charCodeAt(i);
      if (isPdfWhitespace(ch)) continue;
      if (!isHexCharCode(ch)) { valid = false; break; }
      clean += rawHex[i];
    }
    if (valid && clean) return { hex: clean, next: end + 1 };
    start = str.indexOf('<', end + 1);
  }
  return null;
}

function parsePdfToUnicodeCmap(str, targetMap) {
  if (!str || !targetMap || targetMap.size >= PDF_CMAP_MAX_ENTRIES) return targetMap;
  let pos = 0;
  while (pos < str.length && targetMap.size < PDF_CMAP_MAX_ENTRIES) {
    const start = str.indexOf('beginbfchar', pos);
    if (start < 0) break;
    const end = str.indexOf('endbfchar', start + 11);
    if (end < 0) break;
    let cur = start + 11;
    while (cur < end && targetMap.size < PDF_CMAP_MAX_ENTRIES) {
      const src = readNextHexToken(str, cur, end);
      if (!src) break;
      const dst = readNextHexToken(str, src.next, end);
      if (!dst) break;
      targetMap.set(parseInt(src.hex, 16), decodeCmapUtf16Hex(dst.hex));
      cur = dst.next;
    }
    pos = end + 9;
  }

  pos = 0;
  while (pos < str.length && targetMap.size < PDF_CMAP_MAX_ENTRIES) {
    const start = str.indexOf('beginbfrange', pos);
    if (start < 0) break;
    const end = str.indexOf('endbfrange', start + 12);
    if (end < 0) break;
    let cur = start + 12;
    while (cur < end && targetMap.size < PDF_CMAP_MAX_ENTRIES) {
      const loTok = readNextHexToken(str, cur, end);
      if (!loTok) break;
      const hiTok = readNextHexToken(str, loTok.next, end);
      if (!hiTok) break;
      const lo = parseInt(loTok.hex, 16);
      const hi = parseInt(hiTok.hex, 16);
      let scan = hiTok.next;
      while (scan < end && isPdfWhitespace(str.charCodeAt(scan))) scan += 1;
      if (scan < end && str.charCodeAt(scan) === 91) {
        const arrEnd = str.indexOf(']', scan + 1);
        if (arrEnd < 0 || arrEnd > end) break;
        let arrCur = scan + 1;
        for (let code = lo; code <= hi && code - lo < PDF_CMAP_MAX_RANGE && targetMap.size < PDF_CMAP_MAX_ENTRIES; code += 1) {
          const item = readNextHexToken(str, arrCur, arrEnd);
          if (!item) break;
          targetMap.set(code, decodeCmapUtf16Hex(item.hex));
          arrCur = item.next;
        }
        cur = arrEnd + 1;
      } else {
        const dstTok = readNextHexToken(str, scan, end);
        if (!dstTok) break;
        const baseStr = decodeCmapUtf16Hex(dstTok.hex);
        if (baseStr.length > 0 && hi >= lo) {
          const lastUnit = baseStr.charCodeAt(baseStr.length - 1);
          const prefix = baseStr.slice(0, -1);
          for (let code = lo; code <= hi && code - lo < PDF_CMAP_MAX_RANGE && targetMap.size < PDF_CMAP_MAX_ENTRIES; code += 1) {
            targetMap.set(code, prefix + String.fromCharCode((lastUnit + (code - lo)) & 0xFFFF));
          }
        }
        cur = dstTok.next;
      }
    }
    pos = end + 10;
  }
  return targetMap;
}

function decodePdfHexString(hex, cmap) {
  const clean = hex.length % 2 === 0 ? hex : `${hex}0`;
  if (!clean) return '';
  if (cmap && cmap.size > 0) {
    let out = '';
    for (let i = 0; i + 3 < clean.length; i += 4) {
      const mapped = cmap.get(parseInt(clean.slice(i, i + 4), 16));
      if (mapped !== undefined) out += mapped;
    }
    return out;
  }
  if (clean.length >= 4 && clean.slice(0, 4).toLowerCase() === 'feff') {
    let out = '';
    for (let i = 4; i + 3 < clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  if (clean.length >= 4) {
    let out = '';
    for (let i = 0; i + 1 < clean.length; i += 2) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
    }
    return isReadableExtractedText(out) ? out : '';
  }
  return '';
}

function extractPdfTokensFromString(raw, maxLen = 12000, cmap = null) {
  const len = raw.length;
  const out = [];
  let totalOutLen = 0;
  const useTightJoin = Boolean(cmap && cmap.size > 0);
  const sepLen = useTightJoin ? 0 : 1;

  let inArray = false;
  let arrayParts = [];
  let arrayChars = 0;
  let arrayLastWasStr = false;
  let i = 0;

  const pushToken = str => {
    if (!str || totalOutLen >= maxLen) return;
    const sep = out.length > 0 ? sepLen : 0;
    const remaining = maxLen - totalOutLen - sep;
    if (remaining <= 0) { totalOutLen = maxLen; return; }
    const clipped = str.length > remaining ? str.slice(0, remaining) : str;
    out.push(clipped);
    totalOutLen += sep + clipped.length;
  };

  while (i < len && totalOutLen < maxLen) {
    const code = raw.charCodeAt(i);

    if (inArray && (code === 45 || (code >= 48 && code <= 57))) {
      const numStart = i;
      i += 1;
      while (i < len) {
        const c = raw.charCodeAt(i);
        if ((c >= 48 && c <= 57) || c === 46) i += 1;
        else break;
      }
      if (arrayLastWasStr) {
        const val = Number(raw.slice(numStart, i));
        if (Number.isFinite(val) && val <= -120 && arrayChars < maxLen) {
          arrayParts.push(' ');
          arrayChars += 1;
        }
        arrayLastWasStr = false;
      }
      continue;
    }

    if (code === 91) {
      inArray = true;
      arrayParts = [];
      arrayChars = 0;
      arrayLastWasStr = false;
      i += 1;
      continue;
    }

    if (code === 93 && inArray) {
      i += 1;
      while (i < len && isPdfWhitespace(raw.charCodeAt(i))) i += 1;
      if (i + 1 < len && raw.charCodeAt(i) === 84 && raw.charCodeAt(i + 1) === 74
        && (i + 2 >= len || isPdfDelimiter(raw.charCodeAt(i + 2)))) {
        i += 2;
        const joined = arrayParts.join('');
        if (joined) pushToken(joined);
      }
      inArray = false;
      arrayParts = [];
      arrayChars = 0;
      arrayLastWasStr = false;
      continue;
    }

    if (code === 60) {
      if (i + 1 < len && raw.charCodeAt(i + 1) === 60) {
        i += 2;
        continue;
      }
      i += 1;
      let hex = '';
      let valid = true;
      const hexCap = maxLen * 4;
      while (i < len) {
        const ch = raw.charCodeAt(i);
        if (ch === 62) { i += 1; break; }
        if (isPdfWhitespace(ch)) { i += 1; continue; }
        if (!isHexCharCode(ch)) { valid = false; break; }
        if (hex.length < hexCap) hex += raw[i];
        i += 1;
      }
      if (valid && hex && i <= len && raw.charCodeAt(i - 1) === 62) {
        const decoded = decodePdfHexString(hex, cmap);
        let k = i;
        while (k < len && isPdfWhitespace(raw.charCodeAt(k))) k += 1;
        const isSingleOp = k < len && raw.charCodeAt(k) === 39;
        const isTjOp = k + 1 < len && raw.charCodeAt(k) === 84 && raw.charCodeAt(k + 1) === 106
          && (k + 2 >= len || isPdfDelimiter(raw.charCodeAt(k + 2)));
        if (isSingleOp || isTjOp) {
          inArray = false;
          arrayParts = [];
          arrayChars = 0;
          arrayLastWasStr = false;
          if (decoded) pushToken(decoded);
          i = k + (isSingleOp ? 1 : 2);
        } else if (inArray && decoded && arrayChars < maxLen) {
          arrayParts.push(decoded);
          arrayChars += decoded.length;
          arrayLastWasStr = true;
        }
      }
      continue;
    }

    if (code === 40) {
      i += 1;
      let depth = 1;
      let buf = '';
      const tokenCap = maxLen * 2;
      while (i < len && depth > 0) {
        const ch = raw.charCodeAt(i);
        if (ch === 92) {
          i += 1;
          if (i >= len) break;
          const esc = raw.charCodeAt(i);
          let decoded = '';
          if (esc === 110) decoded = '\n';
          else if (esc === 114) decoded = '\r';
          else if (esc === 116) decoded = '\t';
          else if (esc === 40 || esc === 41 || esc === 92) decoded = raw[i];
          else if (esc === 13) {
            if (i + 1 < len && raw.charCodeAt(i + 1) === 10) i += 1;
          } else if (esc === 10) {
            // PDF line continuation
          } else if (esc >= 48 && esc <= 55) {
            let oct = raw[i];
            if (i + 1 < len && raw.charCodeAt(i + 1) >= 48 && raw.charCodeAt(i + 1) <= 55) {
              i += 1; oct += raw[i];
              if (i + 1 < len && raw.charCodeAt(i + 1) >= 48 && raw.charCodeAt(i + 1) <= 55) {
                i += 1; oct += raw[i];
              }
            }
            decoded = String.fromCharCode(parseInt(oct, 8));
          } else {
            decoded = raw[i];
          }
          if (decoded && buf.length < tokenCap) buf += decoded;
          i += 1;
        } else if (ch === 40) {
          depth += 1;
          if (buf.length < tokenCap) buf += '(';
          i += 1;
        } else if (ch === 41) {
          depth -= 1;
          if (depth > 0 && buf.length < tokenCap) buf += ')';
          i += 1;
        } else {
          if (buf.length < tokenCap) buf += raw[i];
          i += 1;
        }
      }

      if (depth === 0) {
        let k = i;
        while (k < len && isPdfWhitespace(raw.charCodeAt(k))) k += 1;
        const isSingleOp = k < len && raw.charCodeAt(k) === 39;
        const isTjOp = k + 1 < len && raw.charCodeAt(k) === 84 && raw.charCodeAt(k + 1) === 106
          && (k + 2 >= len || isPdfDelimiter(raw.charCodeAt(k + 2)));
        if (isSingleOp || isTjOp) {
          inArray = false;
          arrayParts = [];
          arrayChars = 0;
          arrayLastWasStr = false;
          pushToken(buf);
          i = k + (isSingleOp ? 1 : 2);
        } else if (inArray && buf && arrayChars < maxLen) {
          arrayParts.push(buf);
          arrayChars += buf.length;
          arrayLastWasStr = true;
        }
      }
      continue;
    }

    i += 1;
  }

  return out.join(useTightJoin ? '' : ' ').slice(0, maxLen);
}

/**
 * Single-pass O(n) linear state-machine PDF literal-string extractor.
 * Slices bytes to 256 KiB before decoding and uses zero backtracking regexes.
 */
export function extractPdfTextFromBytes(bytes, maxLen = 12000) {
  if (!bytes || (bytes.byteLength ?? bytes.length ?? 0) === 0 || maxLen <= 0) return '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sliced = u8.byteLength > PDF_SCAN_MAX_BYTES ? u8.subarray(0, PDF_SCAN_MAX_BYTES) : u8;
  const raw = new TextDecoder('latin1').decode(sliced);
  const extracted = extractPdfTokensFromString(raw, maxLen, null);
  return isReadableExtractedText(extracted) ? extracted : '';
}

async function inflatePdfStreamWithFormat(rawBytes, format, maxBytes, timeoutMs = 2500) {
  if (typeof DecompressionStream !== 'function' || maxBytes <= 0 || !rawBytes?.byteLength) {
    return { bytes: null, overflow: false };
  }
  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const writePromise = writer.write(rawBytes).then(() => writer.close()).catch(() => {});
  const chunks = [];
  let total = 0;
  let overflow = false;
  let timedOut = false;
  let timer = null;
  const budgetMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 2500;
  const deadline = Date.now() + budgetMs;
  let readError = false;
  try {
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        timedOut = true;
        reader.cancel().catch(() => {});
        writer.abort().catch(() => {});
        break;
      }
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          resolve({ timeout: true });
        }, remainingMs);
      });
      let step;
      try {
        step = await Promise.race([
          reader.read().then((res) => ({ timeout: false, res })),
          timeoutPromise,
        ]);
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      }
      if (step.timeout) {
        timedOut = true;
        reader.cancel().catch(() => {});
        writer.abort().catch(() => {});
        break;
      }
      const { done, value } = step.res;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        overflow = true;
        reader.cancel().catch(() => {});
        writer.abort().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  } catch {
    readError = true;
    reader.cancel().catch(() => {});
    writer.abort().catch(() => {});
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
  if (overflow || timedOut) return { bytes: null, overflow: true, ...(timedOut ? { timedOut: true } : {}) };
  let settleTimer = null;
  try {
    await Promise.race([
      writePromise,
      new Promise((resolve) => {
        settleTimer = setTimeout(() => {
          settleTimer = null;
          resolve();
        }, Math.min(500, budgetMs));
      }),
    ]);
  } finally {
    if (settleTimer !== null) clearTimeout(settleTimer);
  }
  if (readError) return { bytes: null, overflow: false };
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: merged, overflow: false };
}

/**
 * Async bounded /FlateDecode PDF text extractor (supports Identity-H ToUnicode CMap).
 * Falls back cleanly to '' on corrupted or oversized streams (zip-bomb safe).
 */
export async function extractPdfTextFromBytesAsync(bytes, maxLen = 12000) {
  const direct = extractPdfTextFromBytes(bytes, maxLen);
  if (direct) return direct;
  if (!bytes || (bytes.byteLength ?? bytes.length ?? 0) === 0 || maxLen <= 0) return '';
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sliced = u8.byteLength > PDF_SCAN_MAX_BYTES ? u8.subarray(0, PDF_SCAN_MAX_BYTES) : u8;
  const raw = new TextDecoder('latin1').decode(sliced);
  const decoder = new TextDecoder('latin1');

  const cmap = new Map();
  const contentStreams = [];
  let idx = 0;
  let streamsScanned = 0;
  let totalInflated = 0;

  while (idx < raw.length && streamsScanned < PDF_MAX_STREAMS && totalInflated < PDF_MAX_INFLATED_BYTES) {
    const st = raw.indexOf('stream', idx);
    if (st < 0) break;
    if (st > 0) {
      const prev = raw.charCodeAt(st - 1);
      if ((prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57)) {
        idx = st + 6;
        continue;
      }
    }
    let dStart = st + 6;
    if (raw.charCodeAt(dStart) === 13 && raw.charCodeAt(dStart + 1) === 10) dStart += 2;
    else if (raw.charCodeAt(dStart) === 10) dStart += 1;
    else {
      idx = st + 6;
      continue;
    }
    const en = raw.indexOf('endstream', dStart);
    if (en < 0) break;
    let dEnd = en;
    if (dEnd > dStart && raw.charCodeAt(dEnd - 1) === 10) dEnd -= 1;
    if (dEnd > dStart && raw.charCodeAt(dEnd - 1) === 13) dEnd -= 1;
    idx = en + 9;

    const header = raw.slice(Math.max(0, st - 256), st);
    if (/\/(?:ObjStm|XRef)\b|\/Subtype\s*\/(?:Image|XML)\b|\/Length1\b/.test(header)) continue;

    streamsScanned += 1;
    const rawStream = sliced.subarray(dStart, dEnd);
    if (!rawStream.byteLength) continue;
    const remainingBudget = PDF_MAX_INFLATED_BYTES - totalInflated;
    let inflated = await inflatePdfStreamWithFormat(rawStream, 'deflate', remainingBudget);
    if (!inflated.bytes && !inflated.overflow) {
      inflated = await inflatePdfStreamWithFormat(rawStream, 'deflate-raw', remainingBudget);
    }
    if (inflated.overflow) break;
    if (!inflated.bytes?.byteLength) continue;
    totalInflated += inflated.bytes.byteLength;

    const streamText = decoder.decode(inflated.bytes);
    if (streamText.includes('begincmap')) {
      parsePdfToUnicodeCmap(streamText, cmap);
    } else if (!streamText.startsWith('<?xpacket')) {
      contentStreams.push(streamText);
    }
  }

  const activeCmap = cmap.size > 0 ? cmap : null;
  const parts = [];
  let totalOutLen = 0;
  for (const streamText of contentStreams) {
    if (totalOutLen >= maxLen) break;
    const remaining = maxLen - totalOutLen - (parts.length > 0 ? 1 : 0);
    if (remaining <= 0) break;
    const chunk = extractPdfTokensFromString(streamText, remaining, activeCmap).trim();
    if (chunk && isReadableExtractedText(chunk)) {
      parts.push(chunk);
      totalOutLen += (parts.length > 1 ? 1 : 0) + chunk.length;
    }
  }
  const joined = parts.join(' ').trim().slice(0, maxLen);
  return isReadableExtractedText(joined) ? joined : '';
}
