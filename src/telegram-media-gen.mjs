// Gated Telegram image/video generation ($0 providers only, honest failure).
// Gate: exact '1' on MEDIA_GEN_ENABLED, IMAGE_GEN_ENABLED, or TELEGRAM_MEDIA_GEN.
// Video synthesis checks for an explicitly configured $0 endpoint; otherwise
// responds honestly in AR/EN that real video synthesis requires a dedicated GPU/API.

import { assertPublicUrl } from './security.mjs';

const IMG_AR = /(?:ارسم(?:\s+لي|\s*لي)?|أنشئ(?:\s+لي)?\s+صورة|انشئ(?:\s+لي)?\s+صورة|ولّد(?:\s+لي)?\s+صورة|ولد(?:\s+لي)?\s+صورة|صمم(?:\s+لي)?\s+صورة|اعملي\s+صورة|اعمل(?:\s+لي)?\s+صورة|صورة\s+(?:لـ|عن))\s*[:\uFF1A-]?\s*([\s\S]*)/;
const IMG_EN = /\b(?:generate|create|make|draw|paint|render)\s+(?:me\s+)?(?:an?\s+)?(?:image|picture|photo|illustration|drawing)\s*(?:of|about|showing|for|:)?\s*([\s\S]*)/i;
const VID_AR = /(?:أنشئ(?:\s+لي)?\s+فيديو|انشئ(?:\s+لي)?\s+فيديو|ولّد(?:\s+لي)?\s+فيديو|ولد(?:\s+لي)?\s+فيديو|اعمل(?:\s+لي)?\s+فيديو|اعملي\s+فيديو|صمم(?:\s+لي)?\s+فيديو|اصنع(?:\s+لي)?\s+فيديو)\s*(?:عن|لـ)?\s*[:\uFF1A-]?\s*([\s\S]*)/;
const VID_EN = /\b(?:generate|create|make|render)\s+(?:me\s+)?(?:an?\s+)?(?:video|clip|animation)\s*(?:of|about|showing|for|:)?\s*([\s\S]*)/i;
const MAX_PROMPT = 500;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 18 * 1024 * 1024;
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + 1024;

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
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
      total += value.byteLength;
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

export function isMediaGenEnabled(env = {}) {
  return env?.MEDIA_GEN_ENABLED === '1'
    || env?.IMAGE_GEN_ENABLED === '1'
    || env?.TELEGRAM_MEDIA_GEN === '1';
}

export function parseMediaGenRequest(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const cmd = /^\/(image|video)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(s);
  if (cmd) {
    return {
      kind: cmd[1].toLowerCase(),
      prompt: String(cmd[2] ?? '').trim().slice(0, MAX_PROMPT),
      command: true,
    };
  }
  if (s.startsWith('/')) return null;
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

export async function generatePollinationsImage({ prompt, fetchImpl = fetch } = {}) {
  const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=768&height=768&nologo=true`;
  try {
    const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(25000) });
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

export async function generateMediaImage({ prompt, env = {}, fetchImpl = fetch } = {}) {
  const attempts = [];
  if (env.AI?.run) {
    for (const model of ['@cf/black-forest-labs/flux-1-schnell', '@cf/stabilityai/stable-diffusion-xl-base-1.0']) {
      try {
        const r = await env.AI.run(model, { prompt });
        if (typeof r?.image === 'string' && r.image.length > MAX_IMAGE_BASE64_CHARS) {
          attempts.push({ provider: 'workers-ai', model, status: 'too_large' });
          continue;
        }
        const bytes = r instanceof Uint8Array
          ? r
          : typeof r?.image === 'string' && r.image.length > 0
            ? Uint8Array.from(atob(r.image), (c) => c.charCodeAt(0))
            : null;
        if (bytes?.byteLength && bytes.byteLength <= MAX_IMAGE_BYTES) {
          return { ok: true, bytes, contentType: 'image/png', provider: 'workers-ai', model };
        }
        attempts.push({ provider: 'workers-ai', model, status: 'empty_output' });
      } catch {
        attempts.push({ provider: 'workers-ai', model, status: 'failed' });
      }
    }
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
    return arabic
      ? `اكتب وصف ${kind === 'video' ? 'الفيديو' : 'الصورة'} بعد الأمر /${kind}.`
      : `Add a description after /${kind}.`;
  }
  if (reason === 'gate_off') {
    return arabic
      ? `توليد ${kind === 'video' ? 'الفيديو' : 'الصور'} متوقف حالياً (بوابة MEDIA_GEN_ENABLED غير مفعّلة). لم يتم إرسال أي مهمة.`
      : `Media generation (/${kind}) is currently disabled (MEDIA_GEN_ENABLED gate is off). No task was dispatched.`;
  }
  if (kind === 'video') {
    return arabic
      ? 'توليد الفيديو غير متاح مجاناً ($0) حالياً لأن إنشاء فيديو حقيقي يتطلب خادم GPU مخصص أو واجهة مدفوعة، ولا يوجد مزوّد فيديو مجاني مفعّل. لم يتم إنشاء أي فيديو. يمكنك استخدام /image لتوليد صور مجانية أو إرسال فيديو لتحليله وفهمه حتى 19.5 MiB.'
      : 'Video synthesis is not available at $0 right now: real video generation requires a dedicated GPU or paid video API and no active $0 video backend is configured. No video was created. You can use /image for free image generation, or send a video (up to 19.5 MiB) for analysis.';
  }
  return arabic
    ? 'تعذر توليد الصورة الآن، كل المزودين المجانيين غير متاحين. لم يتم إنشاء أي صورة.'
    : 'Image generation failed: no free provider is available right now. No image was created.';
}

export async function handleGatedMediaGen({
  text,
  env = {},
  chatId,
  threadId = null,
  arabic = false,
  deps = {},
  fetchImpl = fetch,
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
  if (req.kind === 'video') {
    const vid = await generateMediaVideo({ prompt: req.prompt, env, fetchImpl });
    if (!vid.ok) {
      if (env?.LOCAL_AGENT_EXEC_ENABLED === '1') {
        return { handled: false, routeToLocalVideo: true, prompt: req.prompt };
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
  const gen = await generateMediaImage({ prompt: req.prompt, env, fetchImpl });
  if (!gen.ok) {
    return {
      handled: true,
      kind: 'image',
      unavailable: true,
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
