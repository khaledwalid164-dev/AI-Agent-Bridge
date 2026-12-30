// Extracted from src/ingress.mjs (Wave 36 modularization):
// Telegram media download/understanding, typing heartbeat, multipart upload,
// generation intents, URL excerpts, DO analytics proxy, and consensus dispatch.
// Zero circular dependencies — never imports from ./ingress.mjs.
import { readBoundedJsonBody, redactSensitiveText } from './security.mjs';
import { deliverViaOutbox, envSecrets, recordTelegramReplyDelivery, sendTelegramChatAction, sendTelegramText } from './reply-delivery.mjs';
import { handleGatedMediaGen, handleTelegramStickerImageVoiceIntent } from './telegram-media-gen.mjs';
import { extractTelegramUrlExcerpts as inspectTelegramUrlExcerpts } from './telegram-url-inspector.mjs';
import { handleTelegramCloudFileGen } from './telegram-file-gen.mjs';
import { fetchSafeUrlContent, generateFreeImage, generateFreeSpeech } from './llm-mesh.mjs';
import { renderPersonalAnalyticsReport } from './client-intelligence.mjs';
import { buildTelegramLinkQueueEntry, buildTelegramMediaQueueEntry, classifyTelegramMediaSize, isCredentialFileName, telegramMediaCapBytes, telegramMediaReference } from './telegram-media.mjs';
import { decompressDeflateRaw, extractArchiveSummary, extractLegacyDocumentStrings, extractOfficeDocumentText, xmlToPlainText } from './telegram-archive.mjs';
import { callGeminiInline, callGeminiInlineDetailed, describeMediaWithFreeVision, extractPdfTextFromBytesAsync, formatStickerDescription, getTelegramMediaBytes, mediaAttempt, transcribeAudioBytes } from './telegram-media-extract.mjs';
import { buildConsensusTask, consensusDisplayName, consensusJobId } from './dual-consensus.mjs';
import { TELEGRAM_MEDIA_EXTRACTION_PROMPT } from './telegram-format.mjs';
import { buildTelegramMediaExtractionPrompt, isArabicTelegramUser, normalizeGeminiMimeType, sniffTelegramMediaMime } from './telegram-media-prompt.mjs';
import { doProxyHeader } from './ingress-helpers.mjs';

export async function sendTelegramReply(env, chatId, text, threadId = null, replyToMessageId = null, replyMarkup = null, parseMode = null) {
  const outcome = await sendTelegramText(env, { chatId, text, threadId, replyToMessageId, replyMarkup, parseMode }).catch(() => ({ ok: false }));
  return outcome.ok === true;
}

export const TELEGRAM_MAX_MEDIA_BYTES = Math.floor(19.5 * 1024 * 1024); // 20,447,232 bytes (~19.5MB, safely under Telegram Bot API 20MB limit)

export function startTelegramTypingHeartbeat(env, chatId, threadId = null, maxDurationMs = 25000) {
  let active = true;
  let timerId = null;
  let resolveSleep = null;
  const promise = (async () => {
    const intervalMs = 4500;
    const start = Date.now();
    while (active && (Date.now() - start < maxDurationMs)) {
      await sendTelegramChatAction(env, chatId, 'typing', threadId).catch(() => false);
      if (!active) break;
      await new Promise(resolve => {
        resolveSleep = resolve;
        timerId = setTimeout(resolve, intervalMs);
        if (typeof timerId?.unref === 'function') timerId.unref();
      });
    }
  })();
  return {
    stop() {
      active = false;
      if (timerId) clearTimeout(timerId);
      if (resolveSleep) resolveSleep();
    },
    promise,
  };
}

export async function sendTelegramMultipart(env, method, fields = {}, fileField, bytes, filename, contentType) {
  if (!env?.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function' || !bytes?.byteLength) return false;
  try {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') form.append(key, String(value));
    }
    if (fields.reply_to_message_id && !fields.allow_sending_without_reply) {
      form.append('allow_sending_without_reply', 'true');
    }
    form.append(fileField, new Blob([bytes], { type: contentType || 'application/octet-stream' }), filename);
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(10000),
    });
    return Boolean(response.ok && (await readBoundedJsonBody(response).catch(() => ({}))).ok === true);
  } catch {
    return false;
  }
}

export const TELEGRAM_BOT_API_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;

// TELEGRAM_MEDIA_CAPS / telegramMediaCapBytes: single source in
// telegram-media.mjs (the ingress-local copy missed paid_media and
// only the identical fallback value hid the drift). Imported +
// re-exported above; do not re-define here.
function markMediaUnreadable(result, reason) {
  result.media_unreadable = true;
  result.media_unreadable_reason = reason;
  return result;
}

export async function processTelegramMedia(media, env, userPrompt = null, from = null, state = null) {
  const result = { media };
  result.media_reference = telegramMediaReference(media);
  result.media_size_class = classifyTelegramMediaSize(media);
  result.media_status = result.media_size_class.status;
  if (media.type === 'attachment') {
    result.media_status = 'metadata_only';
    result.document_excerpt = `[Telegram ${media.attachment_kind}: ${JSON.stringify(media.attachment ?? {}).slice(0, 4000)}]`;
    return result;
  }
  if (media.type === 'story' || !media.file_id) {
    result.media_status = 'metadata_only';
    markMediaUnreadable(result, 'unsupported_format');
    result.document_excerpt = `[Telegram story reference: story_id=${media.story_id ?? 'unknown'}; Bot API exposes no story file download]`;
    return result;
  }
  if (result.media_size_class.status === 'over_reference_limit') {
    result.media_oversized = true;
    markMediaUnreadable(result, 'over_reference_limit');
    if (media.type === 'sticker') result.image_description = formatStickerDescription(media);
    return result;
  }
  if (media.file_size && media.file_size > telegramMediaCapBytes(media.type)) {
    // >19.5MiB to 100MiB: accepted as queued reference for local
    // daemon/named agent; cloud Bot API cannot download >20MB.
    result.media_oversized = true;
    // Credential files (.env etc.) are refused, never queued.
    const queueEntry = buildTelegramMediaQueueEntry({ media, inlineCapBytes: telegramMediaCapBytes(media.type) });
    if (queueEntry) {
      result.media_reference_queued = true;
      result.media_queued = true;
      result.media_queue_status = 'queued_unread';
      result.media_queue_entry = queueEntry;
      result.media_status = 'reference_queued';
    } else if (isCredentialFileName(media.file_name)) {
      result.document_refused = true;
      result.media_status = 'credential_refused';
    }
    markMediaUnreadable(result, 'oversized');
    if (media.type === 'sticker') result.image_description = formatStickerDescription(media);
    if (media.thumbnail_file_id && queueEntry) {
      const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
      if (thumbBytes) {
        const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, env,
          `Describe this thumbnail only; the full file was not downloaded. ${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`, null, typeof state === 'function' ? state() : state);
        if (desc) result.thumbnail_description = desc.slice(0, 4000);
      }
    }
    return result;
  }
  if (media.type === 'sticker') result.sticker_description = formatStickerDescription(media);
  const bytes = await getTelegramMediaBytes(media, env).catch(() => null);
  if (!bytes) {
    markMediaUnreadable(result, 'download_failed');
    result.media_status = 'unreadable'; // reference retained in media_reference, but no queue entry exists — do not claim queued
    if (media.type === 'sticker') result.image_description = result.sticker_description;
    return result;
  }
  return processTelegramMediaBytes(media, bytes, env, userPrompt, from, result, state);
}

// Bytes-level understanding shared by Telegram downloads and direct
// HTTPS file links: every extension family is either understood or
// explicitly marked media_unreadable — never silently dropped.
export async function processTelegramMediaBytes(media, bytes, env, userPrompt = null, from = null, result = { media }, state = null) {
  const doInst = typeof state === 'function' ? state() : state;
  if (media.type === 'sticker' && !result.sticker_description) result.sticker_description = formatStickerDescription(media);
  if (bytes.byteLength > telegramMediaCapBytes(media.type)) {
    result.media_oversized = true;
    markMediaUnreadable(result, 'oversized');
    if (media.type === 'sticker') result.image_description = result.sticker_description;
    return result;
  }
  const isArabic = isArabicTelegramUser(from ?? {});
  const effectivePrompt = `${buildTelegramMediaExtractionPrompt(media, userPrompt, from)}

${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
  const attempts = [];
  result.media_understanding_attempts = attempts;
  const sniffedMime = sniffTelegramMediaMime(bytes);
  if (sniffedMime) result.sniffed_mime_type = sniffedMime;
  const isAudio = ['voice', 'audio'].includes(media.type);
  if (isAudio) {
    const transcript = await transcribeAudioBytes(bytes, media, env, userPrompt, from, attempts, doInst);
    if (transcript) result.transcript = transcript;
    else markMediaUnreadable(result, 'transcription_failed');
  } else if (media.type === 'photo' || (media.type === 'paid_media' && media.paid_media_kind !== 'video')) {
    let desc = await describeMediaWithFreeVision(bytes, media, env, effectivePrompt, attempts, doInst);
    if (!desc && bytes.byteLength > 14 * 1024 * 1024 && media.reduced_file_id) {
      // 14-19.5MiB dead zone, Files gate off: read Telegram's own
      // <=14MiB size variant instead of failing vision outright.
      const reducedBytes = await getTelegramMediaBytes({ file_id: media.reduced_file_id, type: 'photo' }, env).catch(() => null);
      if (reducedBytes?.byteLength && reducedBytes.byteLength <= 14 * 1024 * 1024) {
        const reducedDesc = await describeMediaWithFreeVision(
          reducedBytes, { type: 'photo', mime_type: 'image/jpeg' }, env, effectivePrompt, attempts, doInst,
        );
        if (reducedDesc) desc = `[reduced-size copy] ${reducedDesc}`;
      }
    }
    if (desc) result.image_description = desc;
    else markMediaUnreadable(result, 'vision_failed');
  } else if (media.type === 'video' || media.type === 'video_note' || media.type === 'animation' || media.type === 'paid_media') {
    if (env.GEMINI_API_KEY) {
      const declaredVideoMime = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
      const videoMime = normalizeGeminiMimeType(declaredVideoMime === 'application/octet-stream' ? sniffedMime : media.mime_type, media.type) || (sniffedMime ? normalizeGeminiMimeType(sniffedMime, media.type) : null);
      const gemini = videoMime ? await callGeminiInlineDetailed(env, bytes, videoMime, effectivePrompt) : { text: null, status: 'unsupported', reason: 'unsupported_mime' };
      attempts.push(mediaAttempt('gemini-video', gemini.status, gemini.reason));
      if (gemini.text) result.image_description = gemini.text;
    }
    if (!result.image_description && media.thumbnail_file_id) {
      const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
      if (thumbBytes) {
        const geminiCooling = attempts.some(a => a.provider === 'gemini-video' && a.status === 'failed' && /429|quota|cooling/i.test(String(a.reason ?? '')));
        const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, geminiCooling ? { ...env, GEMINI_API_KEY: undefined } : env, effectivePrompt, attempts, doInst);
        if (desc) result.image_description = `[thumbnail only] ${desc}`;
      }
    }
    if (!result.image_description) markMediaUnreadable(result, 'vision_failed');
  } else if (media.type === 'sticker') {
    let visionDesc = '';
    if (media.is_video) {
      // Video sticker (.webm): Gemini video path, never image models.
      const mime = normalizeGeminiMimeType((!media.mime_type || media.mime_type === 'application/octet-stream') && sniffedMime ? sniffedMime : (media.mime_type || 'video/webm'), 'video');
      if (env.GEMINI_API_KEY && mime) visionDesc = await callGeminiInline(env, bytes, mime, effectivePrompt) || '';
    } else if (media.is_animated) {
      // Animated sticker (.tgs = gzipped Lottie JSON): text layers only.
      const json = await decompressDeflateRaw(bytes, 262144, 'gzip').catch(() => null);
      if (json) {
        try {
          const texts = [];
          const walk = (v, depth) => {
            if (depth > 8 || texts.length >= 20 || !v || typeof v !== 'object') return;
            if (typeof v.t === 'string' && v.t.trim()) texts.push(v.t.trim().slice(0, 200));
            for (const child of Object.values(v)) walk(child, depth + 1);
          };
          walk(JSON.parse(json), 0);
          if (texts.length) visionDesc = `animated sticker text: ${[...new Set(texts)].join(' | ')}`.slice(0, 2000);
        } catch { /* non-fatal: ignore malformed TGS JSON */ }
      }
    } else if (!media.mime_type || /webp|png|jpeg|jpg|gif/i.test(media.mime_type)) {
      visionDesc = await describeMediaWithFreeVision(bytes, media, env, effectivePrompt, null, doInst);
    }
    if (!visionDesc) markMediaUnreadable(result, 'vision_failed');
    result.image_description = visionDesc ? `${result.sticker_description} — ${visionDesc}`.slice(0, 4000) : result.sticker_description;
  } else if (media.type === 'document') {
    const declaredType = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
    const type = sniffedMime && (!declaredType || declaredType === 'application/octet-stream' || declaredType.startsWith('text/')) ? sniffedMime : declaredType;
    const fileName = String(media.file_name ?? '').toLowerCase();
    const isCredentialFile = /(^|\/)\.env(\..*)?$/.test(fileName) || /\.env(\..*)?$/.test(fileName)
      || /\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i.test(fileName)
      || /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..*)?$/.test(fileName)
      || /(^|\/)(\.npmrc|\.netrc|\.git-credentials|credentials(\..*)?|secrets?(\..*)?)$/.test(fileName);
    const isTextOrCode = !sniffedMime && (/^(text\/|application\/(json|csv|xml|javascript|x-javascript|x-sh|x-yaml|yaml|toml|x-tex))/.test(type)
      || /\.(txt|json|jsonl|ndjson|csv|tsv|md|markdown|rst|tex|bib|ipynb|py|pyw|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|fish|ps1|bat|cmd|sql|yaml|yml|xml|html|htm|xhtml|css|scss|sass|less|cpp|cxx|cc|c|h|hpp|cs|java|rs|go|php|rb|swift|kt|kts|scala|pl|pm|lua|r|clj|ex|exs|erl|hs|ml|fs|vb|asm|s|cu|glsl|wgsl|proto|graphql|gql|vue|svelte|astro|log|out|err|trace|ini|cfg|conf|properties|toml|gradle|cmake|mk|diff|patch|srt|vtt|ass|ics|vcf|eml|gitignore|dockerignore|editorconfig)$/i.test(fileName)
      || /(^|\/)(dockerfile|makefile|cmakelists\.txt)$/i.test(fileName));
    if (isCredentialFile) {
      result.document_excerpt = '[Credential file refused: contents withheld and not sent to providers. Remove secrets and resend a redacted copy if analysis is needed.]';
      result.document_refused = true;
    } else if (/\.svg$/i.test(fileName) || type === 'image/svg+xml') {
      const svgText = xmlToPlainText(new TextDecoder().decode(bytes.subarray(0, 262144)).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '));
      if (svgText) result.document_excerpt = `[SVG text: ${fileName || 'image.svg'}]\n${svgText}`.slice(0, 12000);
    } else if (isTextOrCode) {
      const decoded = (bytes[0] === 0xff && bytes[1] === 0xfe) ? new TextDecoder('utf-16le').decode(bytes)
        : (bytes[0] === 0xfe && bytes[1] === 0xff) ? new TextDecoder('utf-16be').decode(bytes)
        : new TextDecoder().decode(bytes);
      const controlRatio = decoded.length ? [...decoded.slice(0, 4000)].filter(ch => ch < ' ' && !'\n\r\t'.includes(ch)).length / Math.min(decoded.length, 4000) : 0;
      if (decoded.trim() && controlRatio <= 0.02) result.document_excerpt = redactSensitiveText(decoded.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.rtf$/i.test(fileName) || type === 'application/rtf') {
      const raw = new TextDecoder('latin1').decode(bytes.subarray(0, 524288));
      const plain = raw.replace(/\\'[0-9a-f]{2}/gi, ' ').replace(/\\[a-z]+-?\d* ?/gi, ' ').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
      if (plain.length >= 20) result.document_excerpt = `[RTF: ${fileName || 'document.rtf'}]\n${plain}`.slice(0, 12000);
    } else if (type === 'application/pdf' || /\.pdf$/i.test(fileName)) {
      const pdfPrompt = effectivePrompt;
      const geminiText = env.GEMINI_API_KEY ? await callGeminiInline(env, bytes, 'application/pdf', pdfPrompt) : null;
      if (geminiText) result.document_excerpt = redactSensitiveText(geminiText, envSecrets(env), 12000);
      if (!result.document_excerpt) {
        const pdfText = await extractPdfTextFromBytesAsync(bytes, 12000);
        if (pdfText) result.document_excerpt = redactSensitiveText(pdfText, envSecrets(env), 12000);
      }
    } else if (/\.(docx|docm|xlsx|xlsm|pptx|pptm|odt|ods|odp|epub)$/i.test(fileName) || /wordprocessingml|spreadsheetml|presentationml|opendocument|epub/i.test(type)) {
      const officeText = await extractOfficeDocumentText(bytes, fileName, type, env, effectivePrompt);
      if (officeText) result.document_excerpt = redactSensitiveText(officeText.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.(doc|xls|ppt)$/i.test(fileName) || /msword|ms-excel|ms-powerpoint/i.test(type)) {
      const legacy = extractLegacyDocumentStrings(bytes, fileName);
      if (legacy) result.document_excerpt = redactSensitiveText(legacy, envSecrets(env), 12000);
    } else if (/\.(zip|jar|apk|tar)$/i.test(fileName) || /application\/(zip|x-zip-compressed|x-tar|java-archive)/i.test(type)) {
      const archiveSummary = await extractArchiveSummary(bytes, fileName);
      if (archiveSummary) result.document_excerpt = redactSensitiveText(archiveSummary.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.gz$/i.test(fileName) || type === 'application/gzip') {
      const text = await decompressDeflateRaw(bytes, 12000, 'gzip').catch(() => null);
      if (text && /^[\s\S]*$/.test(text) && !/[\x00-\x08\x0e-\x1f]/.test(text)) {
        result.document_excerpt = redactSensitiveText(text.slice(0, 12000), envSecrets(env), 12000);
      }
    } else if (/^audio\//.test(type) || /\.(mp3|wav|m4a|ogg|oga|opus|flac|aac|wma|amr|aiff?)$/i.test(fileName)) {
      const mime = type.startsWith('audio/') ? type : (/\.mp3$/i.test(fileName) ? 'audio/mpeg' : /\.wav$/i.test(fileName) ? 'audio/wav' : /\.m4a$/i.test(fileName) ? 'audio/mp4' : /\.(ogg|oga|opus)$/i.test(fileName) ? 'audio/ogg' : '');
      const transcript = await transcribeAudioBytes(bytes, { ...media, mime_type: mime || media.mime_type }, env, userPrompt, from, attempts, doInst);
      if (transcript) result.transcript = transcript;
      else markMediaUnreadable(result, 'transcription_failed');
    } else if (/^video\//.test(type) || /\.(mp4|mov|webm|mkv|avi|m4v|3gp|wmv|flv)$/i.test(fileName)) {
      const mime = type.startsWith('video/') ? type : (/\.webm$/i.test(fileName) ? 'video/webm' : /\.mov$/i.test(fileName) ? 'video/quicktime' : /\.mp4|m4v$/i.test(fileName) ? 'video/mp4' : '');
      const geminiMime = (mime ? normalizeGeminiMimeType(mime, 'video') : null) || (sniffedMime ? normalizeGeminiMimeType(sniffedMime, 'video') : null);
      const gv = env.GEMINI_API_KEY && geminiMime ? await callGeminiInlineDetailed(env, bytes, geminiMime, effectivePrompt) : null;
      if (gv) attempts.push(mediaAttempt('gemini-video', gv.status, gv.reason));
      if (gv?.text) result.image_description = gv.text;
      else if (media.thumbnail_file_id) {
        const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
        if (thumbBytes) {
          const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, env, effectivePrompt, attempts, doInst);
          if (desc) result.image_description = `[thumbnail only] ${desc}`;
        }
      }
      if (!result.image_description) markMediaUnreadable(result, 'vision_failed');
    } else if (/^image\//.test(type) || /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(fileName)) {
      const imgMime = type.startsWith('image/') ? type : sniffedMime?.startsWith('image/') ? sniffedMime : (/\.png$/i.test(fileName) ? 'image/png' : /\.webp$/i.test(fileName) ? 'image/webp' : /\.gif$/i.test(fileName) ? 'image/gif' : /\.(jpe?g)$/i.test(fileName) ? 'image/jpeg' : '');
      const desc = imgMime ? await describeMediaWithFreeVision(bytes, { ...media, mime_type: imgMime, type: 'photo' }, env, effectivePrompt, attempts, doInst) : '';
      if (desc) result.image_description = desc;
      else markMediaUnreadable(result, 'vision_failed');
    }
    // 7z/rar and every other unknown binary land here: explicit, honest.
    if (!result.document_refused && !result.document_excerpt && !result.image_description && !result.transcript && !result.media_unreadable) {
      markMediaUnreadable(result, 'document_unreadable');
      result.media_status = 'unreadable'; // no queue entry built for in-cap unreadable docs
    }
  }
  for (const key of ['transcript', 'image_description', 'document_excerpt', 'sticker_description', 'thumbnail_description']) {
    if (typeof result[key] === 'string' && result[key]) {
      result[key] = redactSensitiveText(result[key], envSecrets(env), 12000);
    }
  }
  return result;
}

export async function callDoAnalytics(env, doState, path, method = 'GET', body = null) {
  const authHeaders = doProxyHeader(env);
  if (typeof doState?.fetch !== 'function' || !authHeaders.authorization) return null;
  try {
    const headers = { ...authHeaders, ...(body !== null ? { 'content-type': 'application/json' } : {}) };
    const res = await doState.fetch(new Request(`https://bridge${path}`, { method, headers, ...(body !== null ? { body: JSON.stringify(body) } : {}) }));
    if (!res.ok) {
      console.warn?.('do_analytics_failed', { path, status: res.status });
      return null;
    }
    return await readBoundedJsonBody(res, 262144).catch(() => null); // round8 restore cap
  } catch {
    return null;
  }
}

export function extractTelegramUrlExcerpts(text, env, isOwner = true, entities = [], userPrompt = null, from = null) {
  return inspectTelegramUrlExcerpts(text, env, isOwner, entities, userPrompt, from, {
    fetchSafeUrlContent,
    processTelegramMediaBytes,
    buildTelegramLinkQueueEntry,
    maxMediaBytes: TELEGRAM_MAX_MEDIA_BYTES,
  });
}

export async function handleTelegramGenerationIntent({ text, media = { type: 'text' }, env = {}, doState = {}, userId = '', chatId = '', threadId = null, from = {}, displayName = '', isOwner = false } = {}) {
  const sample = String(text || '').trim();
  if (!sample || (media?.type && media.type !== 'text')) return { handled: false };
  const arabic = isArabicTelegramUser(from, `${displayName} ${sample}`);
  const st = (await Promise.resolve().then(() => doState?.status?.()).catch(() => null)) ?? null;
  const daemonsConnected = typeof st?.daemons_connected === 'number' ? st.daemons_connected : null;
  const deps = { sendReply: sendTelegramReply, sendMultipart: sendTelegramMultipart };
  { const g = await handleGatedMediaGen({ text: sample, env, chatId, threadId, arabic, daemonsConnected, deps, state: doState }); if (g.handled || g.routeToLocalVideo) return g; }
  { const f = await handleTelegramCloudFileGen({ text: sample, env, chatId, threadId, arabic, isOwner, daemonsConnected: daemonsConnected ?? 0, expectedBotUsername: env.TELEGRAM_BOT_USERNAME, deps }); if (f.handled) return f; }
  const isChart = /(?:رسم\s+بياني|مخطط\s+بياني|احصائياتي|إحصائياتي|تقرير\s+مرئي|\bmy\s+chart\b|\banalytics\s+chart\b|\bplot\s+chart\b)/i.test(sample);
  if (isChart) {
    try {
      if (String(chatId) !== String(userId)) {
        const delivered = await sendTelegramReply(env, chatId, arabic ? 'افتح محادثة خاصة مع البوت لعرض تقريرك الشخصي.' : 'Open a private chat with the bot to view your personal report.', threadId);
        return { handled: true, kind: 'chart', delivered, private_only: true };
      }
      const chartOptions = {
        language: arabic ? 'ar' : 'en',
        availableRoutes: { gemini: Boolean(env.GEMINI_API_KEY), zai: Boolean(env.ZAI_API_KEY), groq: Boolean(env.GROQ_API_KEY), 'workers-ai': Boolean(env.AI) },
      };
      let report = null;
      if (typeof doState.getPersonalAnalyticsReport === 'function') {
        report = await doState.getPersonalAnalyticsReport(userId, chatId, chartOptions);
      } else if (typeof doState.getTelegramUserProfile === 'function') {
        const p = await Promise.resolve().then(() => doState.getTelegramUserProfile(userId)).catch(() => null);
        if (p) report = renderPersonalAnalyticsReport(p, [], chartOptions);
      }
      if (!report) {
        report = renderPersonalAnalyticsReport(null, [], chartOptions);
      }
      const svgBytes = new TextEncoder().encode(report.activity_svg || report.svg_chart || '');
      const docDelivered = await sendTelegramMultipart(env, 'sendDocument', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        caption: arabic
          ? `تقريرك التحليلي (المستخدمون: ${report.total_users}، النشطون: ${report.active_users_pct}%)`
          : `Analytics report (Users: ${report.total_users}, Active: ${report.active_users_pct}%)`,
      }, 'document', svgBytes, 'analytics-chart.svg', 'image/svg+xml');
      const msgDelivered = await sendTelegramReply(env, chatId, `${report.accessible_summary}\n\n\`\`\`mermaid\n${report.mermaid_activity_timeline}\n\`\`\``, threadId);
      return { handled: true, kind: 'chart', report, delivered: Boolean(docDelivered || msgDelivered) };
    } catch {
      return { handled: false };
    }
  }

  return handleTelegramStickerImageVoiceIntent({ text: sample, env, chatId, threadId, arabic, deps, generateFreeImage, generateFreeSpeech });
}

// Consensus dispatch: EVERY participant (dual muse+instinct, trio
// +dot, quad +ChatGPT) gets the question at the same time as an
// independent handoff (fallback:false, no mesh impersonation, no
// individual reply_target — only the consensus decision replies).
export async function dispatchDualConsensus(doState, { eventId, question, replyTarget, chatId, userId, message, mediaPayload = null, participants }) {
  await doState.createConsensusSession({ sessionId: eventId, question, replyTarget, participants });
  const results = {};
  const admitted = []; const rejected = [];
  let finalText = null;
  for (const agent of participants) {
    const task = buildConsensusTask({ agent, question, round: 1, participants });
    results[agent] = await doState.dispatchEvent(
      consensusJobId(eventId, agent, 1), 'telegram',
      { task, chat_id: chatId, user_id: userId, message_id: message?.message_id ?? null, target_agent: agent, execution_plane: `${agent}-connector`, consensus: { session_id: eventId, round: 1, participants }, ...(mediaPayload ? { media: mediaPayload } : {}) },
      { mode: 'router', source: 'telegram', task, target_agent: agent, fallback: false, untrusted_source: false },
      { executionPlane: `${agent}-connector` },
    );
    const r = results[agent];
    if (r && !r.blocked && !r.queue_full && !r.conflict) { admitted.push(agent); continue; }
    // Partial admission must not hang the session or be announced as
    // full participation: record the failed vote immediately so the
    // session can still reach an honest terminal decision.
    rejected.push(agent);
    if (typeof doState.recordConsensusVote === 'function') {
      const decision = await doState.recordConsensusVote({ sessionId: eventId, agent, round: 1, ok: false, output: '' });
      if (decision?.action === 'final') finalText = decision.text;
    }
  }
  return { results, admitted, rejected, finalText };
}

export async function settleConsensusCallback(doState, env, secrets, consensusRef, decision2) {
  if (decision2.action === 'escalate') {
    for (const agent of decision2.participants) {
      const task2 = buildConsensusTask({
        agent, question: decision2.question, round: 2, participants: decision2.participants,
        ownAnswer: decision2.answers?.[agent] ?? null,
        peerAnswers: decision2.answers ?? {},
      });
      const r2 = await doState.dispatchEvent(
        consensusJobId(consensusRef.sessionId, agent, 2), 'telegram',
        {
          task: task2,
          ...(decision2.chat_id != null ? { chat_id: decision2.chat_id } : {}),
          ...(decision2.user_id != null ? { user_id: decision2.user_id } : {}),
          ...(decision2.message_id != null ? { message_id: decision2.message_id } : {}),
          ...(decision2.media ? { media: decision2.media } : {}),
          target_agent: agent, execution_plane: `${agent}-connector`,
          consensus: { session_id: consensusRef.sessionId, round: 2, participants: decision2.participants },
        },
        { mode: 'router', source: 'telegram', task: task2, target_agent: agent, fallback: false, untrusted_source: false },
        { executionPlane: `${agent}-connector` },
      );
      if (!r2 || r2.blocked || r2.queue_full || r2.load_shed || r2.conflict) {
        const fb = await doState.recordConsensusVote({ sessionId: consensusRef.sessionId, agent, round: 2, ok: false, output: '' });
        if (fb?.action === 'final') { decision2 = fb; break; }
      }
    }
  }
  let replyStatus = { delivered: false, channel: 'telegram', reason: `consensus_${decision2.action}` };
  if (decision2.action === 'final') {
    replyStatus = await deliverViaOutbox({
      state: doState, enqueue: decision2.reply_target ? { jobKey: consensusRef.sessionId, replyTarget: decision2.reply_target, output: decision2.text } : null,
      env, replyTarget: decision2.reply_target ?? null, idempotencyKey: consensusRef.sessionId, taskSummary: 'consensus',
      resultSummary: redactSensitiveText(decision2.text, secrets, 16000), ok: true, trustedAuthorAgent: 'consensus', provider: (decision2.participants ?? []).join('+'), jobStatus: 'succeeded', body: {}, secrets,
    });
    await recordTelegramReplyDelivery(doState, consensusRef.sessionId, decision2.reply_target ?? null, replyStatus, (decision2.participants ?? []).join('+'));
    if (replyStatus?.delivered === true && !replyStatus?.partial && replyStatus?.unknown_ambiguous_index == null) await doState.markConsensusFinalDelivered?.(consensusRef.sessionId, Date.now());
  }
  return { decision2, replyStatus };
}

export function consensusAdmissionText({ admitted, rejected, finalText }, participants, note = '') {
  if (finalText) return finalText;
  const names = list => list.map(consensusDisplayName).join(' و');
  const roster = `${participants.length}: ${participants.join('+')}`;
  if (!admitted.length) return `مقدرتش أبعت السؤال لأي حد من ${names(participants)} (${roster}) دلوقتي (الطابور/التحكم رفض الإرسال)، فمفيش إجابة هتتخترع باسمهم. جرّب تاني بعد شوية.`;
  return `${names(admitted)} (${roster}) بيجاوبوا بالتوازي دلوقتي وبيتفقوا قبل الرد…`
    + (rejected.length ? ` ملحوظة: ${names(rejected)} مقدرش يستلم السؤال أصلًا (رفض إرسال)، فالنتيجة هتتسمى باسمه غايب مش مشارك.` : '')
    + (note ? `\n${note}` : '');
}
