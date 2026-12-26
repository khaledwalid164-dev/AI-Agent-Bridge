// Gated Telegram image/video generation ($0 providers only, honest failure).
// Gate: exact '1' on MEDIA_GEN_ENABLED, IMAGE_GEN_ENABLED, or TELEGRAM_MEDIA_GEN.
// Video synthesis checks for an explicitly configured $0 endpoint; otherwise
// responds honestly in AR/EN that real video synthesis requires a dedicated GPU/API.

import { assertPublicUrl, readBoundedJsonBody } from './security.mjs';
import { buildAnimatedConceptGif } from './telegram-gif-encoder.mjs';
import { runWorkersAiGuarded } from './workers-ai-budget.mjs';

const IMG_AR = /(?:ارسم(?:\s*لي)?(?:\s+صور[ةه])?|(?:[أا]نشئ|ول\u0651?د|صم\u0651?م|اعمل)(?:\s*لي|ي)?\s+صور[ةه]|(?:عايز|عاوز|هات(?:\s*لي)?)\s+صور[ةه]|صور[ةه]\s+(?:لـ|عن))\s*[:\uFF1A-]?\s*([\s\S]*)/;
const IMG_EN = /\b(?:generate|create|make|draw|paint|render)\s+(?:me\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|drawing)\s*(?:of|about|showing|for|:)?\s*([\s\S]*)/i;
const VID_AR = /(?:(?:[أا]نشئ|ول\u0651?د|اعمل|صم\u0651?م|اصنع)(?:\s*لي|ي)?|عايز|عاوز|هات(?:\s*لي)?)\s+فيديو\s*(?:عن|لـ)?\s*[:\uFF1A-]?\s*([\s\S]*)/;
const VID_EN = /\b(?:generate|create|make|render)\s+(?:me\s+)?(?:an?\s+)?(?:video|clip|animation)\s*(?:of|about|showing|for|:)?\s*([\s\S]*)/i;
const MEDIA_NEGATION_RE = /(?:لا\s+(?:ترسم|تصمم|تنشئ|تول\u0651?د|تعمل|تنتج|تنطق|تقرأ)|(?:مش|ما)\s+(?:عايز|عاوز|محتاج)\s+(?:صور[ةه]|فيديو|فويس|صوت|رسال[ةه]\s+صوتي[ةه]|ستيكر)|بلاش\s+(?:ترسم|تصمم|تعمل|صور[ةه]|رسم|فيديو|فويس|صوت|ستيكر)|مترسمش|متعملش\s+صور[ةه]|\b(?:don't|do\s+not|never)\s+(?:draw|generate|create|make|paint|render|speak|read)\b)/i;
const MEDIA_PURE_QUESTION_RE = /(?:(?:^|\s)(?:ازاي|إزاي|كيف|كيفية|كيفيه|طريقة|طريقه)\s+(?:[أاإ]?رسم|[أاإ]?صمم|[أاإ]?عمل|[أاإ]?ولد|[أاإ]?نشئ|رسم|توليد|إنشاء|انشاء|عمل|تصميم)|\bhow\s+(?:to|do\s+(?:i|you|we)|can\s+(?:i|you|we))\s+(?:draw|paint|generate|create|make|render)\b)/i;

function isNegationOrPureQuestion(text) {
  const s = String(text ?? '');
  return MEDIA_NEGATION_RE.test(s) || MEDIA_PURE_QUESTION_RE.test(s);
}
const MAX_PROMPT = 500;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 18 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024;
const WORKERS_AI_IMAGE_MODELS = Object.freeze([
  '@cf/black-forest-labs/flux-1-schnell',
  '@cf/bytedance/stable-diffusion-xl-lightning',
  '@cf/stabilityai/stable-diffusion-xl-base-1.0',
]);
const GEMINI_IMAGE_MODELS = Object.freeze([
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-lite-image',
  'gemini-3-pro-image',
  'gemini-2.5-flash-image',
]);
const GEMINI_IMAGE_RETRY_STATUSES = new Set([400, 404, 429, 500, 502, 503, 504]);
const POLLINATIONS_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DATA_IMAGE_BASE64_PREFIX_RE = /^data:image\/[a-zA-Z0-9.+-]+;base64,/i;

async function readBoundedStream(reader, maxBytes) {
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value instanceof Uint8Array
        ? value
        : value instanceof ArrayBuffer
          ? new Uint8Array(value)
          : ArrayBuffer.isView(value)
            ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
            : null;
      if (!chunk?.byteLength) continue;
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock?.();
  }
  if (!total) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readCappedBytes(res, maxBytes) {
  const lenHeader = res.headers?.get?.('content-length');
  if (lenHeader != null) {
    const contentLength = Number(lenHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try { await res.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
      return null;
    }
  }
  const reader = res?.body?.getReader?.();
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.byteLength && bytes.byteLength <= maxBytes ? bytes : null;
  }
  return readBoundedStream(reader, maxBytes);
}

export async function extractWorkersAiImageBytes(result, maxBytes = MAX_IMAGE_BYTES) {
  if (result == null || maxBytes <= 0) return null;
  if (result instanceof Uint8Array) {
    return result.byteLength > 0 && result.byteLength <= maxBytes ? result.slice() : null;
  }
  if (result instanceof ArrayBuffer) {
    return result.byteLength > 0 && result.byteLength <= maxBytes ? new Uint8Array(result.slice(0)) : null;
  }
  if (ArrayBuffer.isView(result)) {
    return result.byteLength > 0 && result.byteLength <= maxBytes
      ? new Uint8Array(result.buffer, result.byteOffset, result.byteLength).slice()
      : null;
  }
  if (typeof result?.getReader === 'function') {
    return readBoundedStream(result.getReader(), maxBytes);
  }
  if (typeof result?.body?.getReader === 'function') {
    return readCappedBytes(result, maxBytes);
  }
  if (typeof result?.image === 'string' && result.image.length > 0) {
    const maxB64Chars = maxBytes === MAX_IMAGE_BYTES
      ? MAX_IMAGE_BASE64_CHARS
      : Math.ceil(maxBytes / 3) * 4 + 1024;
    if (result.image.length > maxB64Chars + 64) return null;
    const stripped = result.image.replace(DATA_IMAGE_BASE64_PREFIX_RE, '');
    if (!stripped || stripped.length > maxB64Chars) return null;
    return decodeBoundedImageBase64(stripped, maxBytes);
  }
  return null;
}

export function isMediaGenEnabled(env = {}) {
  return env?.MEDIA_GEN_ENABLED === '1'
    || env?.IMAGE_GEN_ENABLED === '1'
    || env?.TELEGRAM_MEDIA_GEN === '1';
}

export function parseMediaGenRequest(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const cmd = /^\/(image|draw|img|video|gif|animate)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(s);
  if (cmd) {
    const rawKind = cmd[1].toLowerCase();
    const kind = (rawKind === 'gif' || rawKind === 'animate')
      ? 'gif'
      : (rawKind === 'draw' || rawKind === 'img' ? 'image' : rawKind);
    return {
      kind,
      prompt: String(cmd[2] ?? '').trim().slice(0, MAX_PROMPT),
      command: true,
    };
  }
  if (s.startsWith('/')) return null;
  if (isNegationOrPureQuestion(s)) return null;
  for (const [kind, res] of [['video', [VID_AR, VID_EN]], ['image', [IMG_AR, IMG_EN]]]) {
    for (const re of res) {
      const m = re.exec(s);
      if (m) {
        return {
          kind,
          prompt: (String(m[1] ?? '').trim() || s).slice(0, MAX_PROMPT),
          command: false,
        };
      }
    }
  }
  return null;
}

export function parseVoiceGenRequest(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const cmd = /^\/(?:voice|tts|say)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(s);
  if (!cmd) return null;
  return {
    text: String(cmd[1] ?? '').trim().slice(0, MAX_PROMPT),
    command: true,
  };
}

function decodeBoundedImageBase64(rawData, maxBytes = MAX_IMAGE_BYTES) {
  const maxB64Chars = maxBytes === MAX_IMAGE_BYTES
    ? MAX_IMAGE_BASE64_CHARS
    : Math.ceil(maxBytes / 3) * 4 + 1024;
  if (typeof rawData !== 'string' || !rawData || rawData.length > maxB64Chars) {
    return null;
  }
  const cleaned = /\s/.test(rawData) ? rawData.replace(/\s+/g, '') : rawData;
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  try {
    const bin = atob(cleaned);
    if (!bin.length || bin.length > maxBytes) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export async function generateGeminiImage({ prompt, env = {}, fetchImpl = fetch } = {}) {
  const apiKey = typeof env?.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : '';
  if (!apiKey) {
    return { ok: false, provider: 'gemini-image', reason: 'not_configured' };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, provider: 'gemini-image', reason: 'no_fetch' };
  }
  const safePrompt = String(prompt ?? '').slice(0, MAX_PROMPT);
  let lastReason = 'failed';
  for (const model of GEMINI_IMAGE_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: safePrompt }] }],
          generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok || res.status >= 300) {
        try { await res?.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
        lastReason = `http_${res.status}`;
        if (GEMINI_IMAGE_RETRY_STATUSES.has(res.status)) continue;
        break;
      }
      let data;
      try {
        data = await readBoundedJsonBody(res, MAX_IMAGE_BASE64_CHARS + 65536);
      } catch (err) {
        lastReason = err?.code === 'PAYLOAD_TOO_LARGE' ? 'too_large' : 'invalid_json';
        continue;
      }
      const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
      let foundOversize = false;
      for (const candidate of candidates) {
        const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        for (const part of parts) {
          const inline = part?.inlineData;
          const mime = typeof inline?.mimeType === 'string' ? inline.mimeType : '';
          if (!/^image\//i.test(mime)) continue;
          const rawData = inline?.data;
          if (typeof rawData === 'string' && rawData.length > MAX_IMAGE_BASE64_CHARS) {
            foundOversize = true;
            continue;
          }
          const bytes = decodeBoundedImageBase64(rawData);
          if (bytes) {
            return {
              ok: true,
              bytes,
              contentType: mime.split(';')[0].trim().toLowerCase(),
              provider: 'gemini-image',
              model,
            };
          }
        }
      }
      lastReason = foundOversize ? 'too_large' : 'missing_image_part';
    } catch {
      lastReason = 'request_failed';
    }
  }
  return { ok: false, provider: 'gemini-image', reason: lastReason };
}

function resolveFreeEndpoint(rawUrl, allowLoopback = false) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (allowLoopback && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
      return parsed.toString();
    }
    return assertPublicUrl(trimmed);
  } catch {
    return null;
  }
}

export async function generatePollinationsImage({ prompt, width = 768, height = 768, fetchImpl = fetch } = {}) {
  const safeW = Math.max(256, Math.min(1536, Math.trunc(width) || 768));
  const safeH = Math.max(256, Math.min(1536, Math.trunc(height) || 768));
  const safePrompt = String(prompt ?? '').slice(0, MAX_PROMPT);
  const rawUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(safePrompt)}?width=${safeW}&height=${safeH}&nologo=true`;
  let currentUrl;
  try {
    currentUrl = assertPublicUrl(rawUrl);
  } catch {
    return { ok: false, provider: 'pollinations' };
  }
  try {
    let res = null;
    for (let hop = 0; hop <= 2; hop += 1) {
      res = await fetchImpl(currentUrl, { redirect: 'manual', signal: AbortSignal.timeout(25000) });
      if (!POLLINATIONS_REDIRECT_STATUSES.has(res.status)) break;
      const loc = res.headers?.get?.('location');
      try { await res?.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
      if (!loc || hop === 2) return { ok: false, provider: 'pollinations' };
      try {
        currentUrl = assertPublicUrl(new URL(loc, currentUrl).toString());
      } catch {
        return { ok: false, provider: 'pollinations' };
      }
    }
    if (!res) return { ok: false, provider: 'pollinations' };
    const type = res.headers?.get?.('content-type') || '';
    if (!res.ok || res.status >= 300 || !/^image\//i.test(type)) {
      try { await res?.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
      return { ok: false, provider: 'pollinations' };
    }
    const bytes = await readCappedBytes(res, MAX_IMAGE_BYTES);
    if (!bytes) return { ok: false, provider: 'pollinations' };
    return { ok: true, bytes, contentType: type.split(';')[0], provider: 'pollinations' };
  } catch {
    return { ok: false, provider: 'pollinations' };
  }
}

export async function generateMediaImage({ prompt, env = {}, fetchImpl = fetch, state = null } = {}) {
  const attempts = [];
  if (env.AI?.run) {
    for (const model of WORKERS_AI_IMAGE_MODELS) {
      try {
        const guarded = await runWorkersAiGuarded({ env, model, input: { prompt }, state });
        if (guarded.blocked) {
          attempts.push({ provider: 'workers-ai', model, status: 'blocked', reason: guarded.reason || 'workers_ai_daily_budget_exceeded' });
          if (guarded.reason === 'workers_ai_daily_budget_exceeded' || guarded.reason === 'workers_ai_disabled') break;
          continue;
        }
        const r = guarded.result;
        if (typeof r?.image === 'string' && r.image.length > MAX_IMAGE_BASE64_CHARS + 64) {
          attempts.push({ provider: 'workers-ai', model, status: 'too_large' });
          continue;
        }
        const bytes = await extractWorkersAiImageBytes(r, MAX_IMAGE_BYTES);
        if (bytes?.byteLength) {
          return { ok: true, bytes, contentType: 'image/png', provider: 'workers-ai', model };
        }
        const strippedLen = typeof r?.image === 'string'
          ? r.image.replace(DATA_IMAGE_BASE64_PREFIX_RE, '').length
          : 0;
        attempts.push({
          provider: 'workers-ai',
          model,
          status: strippedLen > MAX_IMAGE_BASE64_CHARS ? 'too_large' : 'empty_output',
        });
      } catch {
        attempts.push({ provider: 'workers-ai', model, status: 'failed' });
      }
    }
  }
  if (String(env?.GEMINI_API_KEY ?? '').trim()) {
    const gem = await generateGeminiImage({ prompt, env, fetchImpl });
    if (gem.ok) return gem;
    attempts.push({ provider: 'gemini-image', status: gem.reason || 'failed' });
  }
  const pol = await generatePollinationsImage({ prompt, fetchImpl });
  if (pol.ok) return pol;
  attempts.push({ provider: 'pollinations', status: 'failed' });

  const customUrl = resolveFreeEndpoint(env.FREE_IMAGE_GEN_URL, env.ALLOW_LOCAL_MEDIA_GEN === '1');
  if (customUrl && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(customUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal: AbortSignal.timeout(20000),
      });
      const type = res.headers?.get?.('content-type') || '';
      if (res.ok && res.status < 300 && /^image\//i.test(type)) {
        const bytes = await readCappedBytes(res, MAX_IMAGE_BYTES);
        if (bytes) {
          return { ok: true, bytes, contentType: type.split(';')[0], provider: 'free-endpoint' };
        }
      } else {
        try { await res?.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
      }
    } catch { /* fall through */ }
  }
  return { ok: false, provider: 'none', attempts };
}

export async function generateMediaVideo({ prompt, env = {}, fetchImpl = fetch } = {}) {
  const endpoint = resolveFreeEndpoint(env.FREE_VIDEO_GEN_URL, env.ALLOW_LOCAL_MEDIA_GEN === '1');
  if (!endpoint || typeof fetchImpl !== 'function') {
    return { ok: false, unavailable: true, reason: 'no_free_video_backend', provider: 'none' };
  }
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt }),
      signal: AbortSignal.timeout(30000),
    });
    const type = res.headers?.get?.('content-type') || '';
    if (!res.ok || res.status >= 300 || !/^video\//i.test(type)) {
      try { await res?.body?.cancel?.(); } catch { /* non-fatal: ignore stream cancel error */ }
      return { ok: false, unavailable: true, reason: 'video_backend_failed', provider: 'free-video-endpoint' };
    }
    const bytes = await readCappedBytes(res, MAX_VIDEO_BYTES);
    if (!bytes) {
      return { ok: false, unavailable: true, reason: 'video_output_invalid', provider: 'free-video-endpoint' };
    }
    return { ok: true, bytes, contentType: type.split(';')[0], provider: 'free-video-endpoint' };
  } catch {
    return { ok: false, unavailable: true, reason: 'video_backend_error', provider: 'free-video-endpoint' };
  }
}

export function mediaGenReply(kind, { arabic = false, reason = 'unavailable' } = {}) {
  if (reason === 'empty') {
    const noun = kind === 'video' ? 'الفيديو' : (kind === 'gif' ? 'الأنيميشن (GIF)' : 'الصورة');
    return arabic
      ? `اكتب وصف ${noun} بعد الأمر /${kind}.`
      : `Add a description after /${kind}.`;
  }
  if (reason === 'gate_off') {
    const noun = kind === 'video' ? 'الفيديو' : (kind === 'gif' ? 'الأنيميشن (GIF)' : 'الصور');
    return arabic
      ? `توليد ${noun} متوقف حالياً (بوابة MEDIA_GEN_ENABLED غير مفعّلة). لم يتم إرسال أي مهمة.`
      : `Media generation (/${kind}) is currently disabled (MEDIA_GEN_ENABLED gate is off). No task was dispatched.`;
  }
  if (kind === 'video') {
    return arabic
      ? 'توليد الفيديو غير متاح مجاناً ($0) حالياً لأن إنشاء فيديو حقيقي يتطلب خادم GPU مخصص أو واجهة مدفوعة، ولا يوجد مزوّد فيديو مجاني مفعّل. لم يتم إنشاء أي فيديو. يمكنك استخدام /image لتوليد صور مجانية أو إرسال فيديو لتحليله وفهمه حتى 19.5 MiB.'
      : 'Video synthesis is not available at $0 right now: real video generation requires a dedicated GPU or paid video API and no active $0 video backend is configured. No video was created. You can use /image for free image generation, or send a video (up to 19.5 MiB) for analysis.';
  }
  if (kind === 'gif') {
    return arabic
      ? 'تعذر إرسال الأنيميشن (GIF) الآن.'
      : 'Could not deliver the animated GIF right now.';
  }
  return arabic
    ? 'تعذر توليد الصورة الآن، كل المزودين المجانيين غير متاحين. لم يتم إنشاء أي صورة.'
    : 'Image generation failed: no free provider is available right now. No image was created.';
}

function isMultipartDelivered(res) {
  return Boolean(res) && res?.ok !== false;
}

export async function handleGatedMediaGen({
  text,
  env = {},
  chatId,
  threadId = null,
  arabic = false,
  daemonsConnected = null,
  deps = {},
  fetchImpl = fetch,
  state = null,
} = {}) {
  if (!isMediaGenEnabled(env)) return { handled: false };
  const req = parseMediaGenRequest(text);
  if (!req) return { handled: false };
  const { sendReply, sendMultipart } = deps;
  if (!req.prompt) {
    return {
      handled: true,
      kind: req.kind,
      delivered: await sendReply(env, chatId, mediaGenReply(req.kind, { arabic, reason: 'empty' }), threadId),
    };
  }
  if (req.kind === 'gif') {
    const gifBytes = buildAnimatedConceptGif({ title: req.prompt, prompt: req.prompt });
    let delivered = false;
    if (typeof sendMultipart === 'function') {
      try {
        delivered = await sendMultipart(
          env,
          'sendAnimation',
          { chat_id: chatId, ...(threadId ? { message_thread_id: Number(threadId) } : {}), caption: req.prompt.slice(0, 200) },
          'animation',
          gifBytes,
          'animation.gif',
          'image/gif',
        );
      } catch {
        delivered = false;
      }
    }
    if (isMultipartDelivered(delivered)) {
      return {
        handled: true,
        kind: 'gif',
        provider: 'gif89a-encoder',
        delivered,
        generated_media: { kind: 'animation', provider: 'gif89a-encoder', content_type: 'image/gif' },
      };
    }
    return {
      handled: true,
      kind: 'gif',
      unavailable: true,
      delivered: await sendReply?.(env, chatId, mediaGenReply('gif', { arabic }), threadId),
    };
  }
  if (req.kind === 'video') {
    const vid = await generateMediaVideo({ prompt: req.prompt, env, fetchImpl });
    if (!vid.ok) {
      if (env?.LOCAL_AGENT_EXEC_ENABLED === '1' && (daemonsConnected === null || daemonsConnected > 0)) {
        return { handled: false, routeToLocalVideo: true, prompt: req.prompt };
      }
      if (typeof sendMultipart === 'function') {
        const gifBytes = buildAnimatedConceptGif({ title: req.prompt, prompt: req.prompt });
        const previewCaption = arabic
          ? `معاينة متحركة سحابية 24/7 لـ: ${req.prompt.slice(0, 120)} (فيديو MP4 كامل الدقة مع الصوت يعمل عند اتصال جهاز اللابتوب).`
          : `24/7 cloud animated preview for: ${req.prompt.slice(0, 120)} (full HD MP4 with audio runs when the laptop daemon is online).`;
        let animDelivered = false;
        try {
          animDelivered = await sendMultipart(
            env,
            'sendAnimation',
            { chat_id: chatId, ...(threadId ? { message_thread_id: Number(threadId) } : {}), caption: previewCaption.slice(0, 200) },
            'animation',
            gifBytes,
            'animation.gif',
            'image/gif',
          );
        } catch {
          animDelivered = false;
        }
        if (isMultipartDelivered(animDelivered)) {
          return {
            handled: true,
            kind: 'video',
            provider: 'cloud-gif-preview',
            preview: true,
            delivered: animDelivered,
            generated_media: { kind: 'animation', provider: 'cloud-gif-preview', content_type: 'image/gif' },
          };
        }
      }
      return {
        handled: true,
        kind: 'video',
        unavailable: true,
        reason: vid.reason,
        delivered: await sendReply(env, chatId, mediaGenReply('video', { arabic }), threadId),
      };
    }
    const ext = /webm/.test(vid.contentType) ? 'webm' : 'mp4';
    const delivered = await sendMultipart(
      env,
      'sendVideo',
      { chat_id: chatId, ...(threadId ? { message_thread_id: Number(threadId) } : {}), caption: req.prompt.slice(0, 200) },
      'video',
      vid.bytes,
      `video.${ext}`,
      vid.contentType,
    );
    return {
      handled: true,
      kind: 'video',
      provider: vid.provider,
      delivered,
      generated_media: { kind: 'video', provider: vid.provider, content_type: vid.contentType },
    };
  }
  const gen = await generateMediaImage({ prompt: req.prompt, env, fetchImpl, state });
  if (!gen.ok) {
    return {
      handled: true,
      kind: 'image',
      unavailable: true,
      attempts: gen.attempts,
      delivered: await sendReply(env, chatId, mediaGenReply('image', { arabic }), threadId),
    };
  }
  const ext = /webp/.test(gen.contentType) ? 'webp' : /png/.test(gen.contentType) ? 'png' : 'jpg';
  const delivered = await sendMultipart(
    env,
    'sendPhoto',
    { chat_id: chatId, ...(threadId ? { message_thread_id: Number(threadId) } : {}), caption: req.prompt.slice(0, 200) },
    'photo',
    gen.bytes,
    `image.${ext}`,
    gen.contentType,
  );
  return {
    handled: true,
    kind: 'image',
    provider: gen.provider,
    delivered,
    generated_media: { kind: 'photo', provider: gen.provider, content_type: gen.contentType },
  };
}

const STICKER_NL_RE = /(?:(?:صم\u0651?م|اصنع|اعمل)(?:\s*لي|ي)?\s+ستيكر|(?:عايز|عاوز|هات(?:\s*لي)?)\s+ستيكر|ستيكر\s+لـ?|make\s+(?:a\s+)?sticker|generate\s+(?:a\s+)?sticker|create\s+(?:a\s+)?sticker)/i;
const IMAGE_NL_RE = /(?:ارسم(?:\s*لي)?(?:\s+صور[ةه])?|(?:[أا]نشئ|ول\u0651?د|صم\u0651?م|اعمل)(?:\s*لي|ي)?\s+صور[ةه]|(?:عايز|عاوز|هات(?:\s*لي)?)\s+صور[ةه]|generate\s+(?:an?\s+)?image|draw\s+(?:an?\s+)?image|create\s+(?:an?\s+)?image)/i;
const VOICE_NL_RE = /(?:(?:[أا]قر[أا]|قول)\s+بصوت|بصوت|رسال[ةه]\s+صوتي[ةه]|حول\s+لصوت|(?:^|\s)فويس(?:\s|$|[:：-])|(?:^|\s)انطق(?:\s|$|[:：-])|voice\s+note|speak\s+this|read\s+aloud|text\s+to\s+speech|\btts\b)/i;
const VOICE_NL_PREFIX_RE = /^(?:(?:[أا]قر[أا]|قول)\s+بصوت|حول\s+لصوت|(?:(?:اعمل(?:\s*لي|ي)?|ابعت(?:\s*لي|ي)?|عايز|عاوز|هات(?:\s*لي)?)\s+)?(?:رسال[ةه]\s+صوتي[ةه]|فويس(?:\s+نوت)?)|انطق|بصوت|voice\s+note|speak\s+this|read\s+aloud|text\s+to\s+speech|\btts\b)\s*[:：-]?\s*/i;

export async function handleTelegramStickerImageVoiceIntent({
  text,
  env = {},
  chatId,
  threadId = null,
  arabic = false,
  deps = {},
  generateFreeImage,
  generateFreeSpeech,
  fetchImpl = fetch,
  state = null,
} = {}) {
  const sample = String(text ?? '').trim();
  if (!sample) return { handled: false };

  const voiceCmd = parseVoiceGenRequest(sample);
  if (!voiceCmd && (sample.startsWith('/') || isNegationOrPureQuestion(sample))) {
    return { handled: false };
  }

  const isSticker = STICKER_NL_RE.test(sample);
  const isImage = !isSticker && IMAGE_NL_RE.test(sample);
  if (isSticker || isImage) {
    const hasFreeImg = Boolean(env.AI?.run || env.ENABLE_AI_HORDE === '1');
    const hasGemini = Boolean(String(env.GEMINI_API_KEY ?? '').trim());
    const width = isSticker ? 512 : 1024;
    const height = isSticker ? 512 : 1024;
    let gen = null;
    if (hasFreeImg && typeof generateFreeImage === 'function') {
      try {
        gen = await generateFreeImage({
          prompt: sample,
          env,
          mode: isSticker ? 'sticker' : 'photo',
          width,
          height,
          fetchImpl,
        });
      } catch {
        gen = null;
      }
    } else if (env.AI?.run) {
      for (const model of WORKERS_AI_IMAGE_MODELS) {
        try {
          const input = model === '@cf/black-forest-labs/flux-1-schnell'
            ? { prompt: sample }
            : { prompt: sample, width, height };
          const guarded = await runWorkersAiGuarded({ env, model, input, state });
          if (guarded.blocked) {
            if (guarded.reason === 'workers_ai_daily_budget_exceeded' || guarded.reason === 'workers_ai_disabled') break;
            continue;
          }
          const bytes = await extractWorkersAiImageBytes(guarded.result, MAX_IMAGE_BYTES);
          if (bytes?.byteLength) {
            gen = { ok: true, bytes, contentType: 'image/png', provider: 'workers-ai', model, kind: isSticker ? 'sticker' : 'photo' };
            break;
          }
        } catch { /* try next */ }
      }
    }
    if ((!gen?.ok || !gen.bytes?.byteLength) && hasGemini) {
      const gem = await generateGeminiImage({ prompt: sample, env, fetchImpl });
      if (gem?.ok && gem.bytes?.byteLength) {
        gen = { ...gem, kind: isSticker ? 'sticker' : 'photo' };
      }
    }
    if ((!gen?.ok || !gen.bytes?.byteLength) && typeof fetchImpl === 'function') {
      const pol = await generatePollinationsImage({ prompt: sample, width, height, fetchImpl });
      if (pol?.ok && pol.bytes?.byteLength) {
        gen = { ...pol, kind: isSticker ? 'sticker' : 'photo' };
      }
    }
    if (!gen?.ok || !gen.bytes?.byteLength) return { handled: false };
    const kind = gen.kind || (isSticker ? 'sticker' : 'photo');
    const ext = gen.contentType?.includes('webp') ? 'webp' : (gen.contentType?.includes('jpeg') || gen.contentType?.includes('jpg') ? 'jpg' : 'png');
    if (kind === 'sticker') {
      let delivered = false;
      try {
        delivered = await deps.sendMultipart(env, 'sendSticker', {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        }, 'sticker', gen.bytes, `sticker.${ext}`, gen.contentType || 'image/webp');
      } catch {
        delivered = false;
      }
      if (isMultipartDelivered(delivered)) {
        return {
          handled: true,
          kind: 'sticker',
          provider: gen.provider,
          delivered,
          generated_media: { kind: 'sticker', provider: gen.provider, content_type: gen.contentType },
        };
      }
      try {
        const photoExt = ext === 'webp' ? 'png' : ext;
        const photoDelivered = await deps.sendMultipart(env, 'sendPhoto', {
          chat_id: chatId,
          ...(threadId ? { message_thread_id: Number(threadId) } : {}),
          caption: sample.slice(0, 200),
        }, 'photo', gen.bytes, `sticker.${photoExt}`, gen.contentType || 'image/png');
        if (isMultipartDelivered(photoDelivered)) {
          return {
            handled: true,
            kind: 'photo',
            stickerFallback: 'sendPhoto',
            provider: gen.provider,
            delivered: photoDelivered,
            generated_media: { kind: 'photo', provider: gen.provider, content_type: gen.contentType },
          };
        }
      } catch {
        return { handled: false };
      }
      return { handled: false };
    }
    try {
      const delivered = await deps.sendMultipart(env, 'sendPhoto', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        caption: sample.slice(0, 200),
      }, 'photo', gen.bytes, `photo.${ext}`, gen.contentType || 'image/png');
      return {
        handled: true,
        kind: 'photo',
        provider: gen.provider,
        delivered,
        generated_media: { kind: 'photo', provider: gen.provider, content_type: gen.contentType },
      };
    } catch {
      return { handled: false };
    }
  }

  const isVoice = Boolean(voiceCmd) || VOICE_NL_RE.test(sample);
  if (isVoice) {
    if ((!env.AI?.run && !env.GROQ_API_KEY && !env.GEMINI_API_KEY) || typeof generateFreeSpeech !== 'function') {
      return { handled: false };
    }
    const cleanSpeech = voiceCmd
      ? voiceCmd.text
      : (sample.replace(VOICE_NL_PREFIX_RE, '').trim() || sample);
    if (!cleanSpeech) return { handled: false };
    try {
      const gen = await generateFreeSpeech({ text: cleanSpeech, lang: arabic ? 'ar' : 'en', env, fetchImpl });
      if (!gen?.ok || !gen.bytes?.byteLength) return { handled: false };
      const contentType = gen.contentType || 'audio/wav';
      const ext = /ogg/i.test(contentType) ? 'ogg' : /(?:mpeg|mp3)/i.test(contentType) ? 'mp3' : 'wav';
      const delivered = await deps.sendMultipart(env, 'sendVoice', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
      }, 'voice', gen.bytes, `voice.${ext}`, contentType);
      return {
        handled: true,
        kind: 'voice',
        provider: gen.provider,
        delivered,
        generated_media: { kind: 'voice', provider: gen.provider, content_type: contentType },
      };
    } catch {
      return { handled: false };
    }
  }

  return { handled: false };
}
