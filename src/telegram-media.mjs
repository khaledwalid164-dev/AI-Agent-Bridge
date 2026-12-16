// Telegram media registry: every Bot API message media/attachment shape,
// honest size tiers, and reference metadata. Size truth (researched
// 2026-12-13): Telegram's cloud Bot API getFile download cap is 20 MB
// (core.telegram.org/bots/api, File object); only a self-hosted Local
// Bot API Server downloads without a size limit. Cloudflare Workers
// isolates have 128 MB memory and the Free plan request-body cap is
// 100 MB (developers.cloudflare.com/workers/platform/limits). So files
// up to 100 MiB are ACCEPTED as a queued reference (file_id + metadata
// for the local daemon / Codex Computer / a named agent, which can use
// a Local Bot API Server), but the cloud Worker never promises to
// download or analyze bytes above its analysis caps.
export const TELEGRAM_BOT_API_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_SAFE_DOWNLOAD_BYTES = Math.floor(19.5 * 1024 * 1024);
export const TELEGRAM_REFERENCE_MAX_BYTES = 100 * 1024 * 1024;
// Analysis cap: uniform 19.5MiB for every type (98c8bf1), safely
// under the 20MB cloud Bot API getFile ceiling. Above cap to
// 100MiB = queued reference only.
export const TELEGRAM_MEDIA_CAPS = Object.freeze({
  photo: TELEGRAM_SAFE_DOWNLOAD_BYTES, sticker: TELEGRAM_SAFE_DOWNLOAD_BYTES,
  voice: TELEGRAM_SAFE_DOWNLOAD_BYTES, audio: TELEGRAM_SAFE_DOWNLOAD_BYTES,
  video: TELEGRAM_SAFE_DOWNLOAD_BYTES, video_note: TELEGRAM_SAFE_DOWNLOAD_BYTES,
  animation: TELEGRAM_SAFE_DOWNLOAD_BYTES, document: TELEGRAM_SAFE_DOWNLOAD_BYTES,
  paid_media: TELEGRAM_SAFE_DOWNLOAD_BYTES,
});
export function telegramMediaCapBytes(type) {
  return TELEGRAM_MEDIA_CAPS[type] ?? TELEGRAM_SAFE_DOWNLOAD_BYTES;
}
export const TELEGRAM_MEDIA_TYPES = Object.freeze([
  'photo', 'video', 'video_note', 'animation', 'audio', 'voice',
  'document', 'sticker', 'paid_media', 'story',
]);

const EXT_MIME = Object.freeze({
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', heic: 'image/heic',
  heif: 'image/heif', avif: 'image/avif', tiff: 'image/tiff', tif: 'image/tiff',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', m4v: 'video/x-m4v', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus',
  m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', aac: 'audio/aac', amr: 'audio/amr',
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv',
  tsv: 'text/tab-separated-values', json: 'application/json', jsonl: 'application/x-ndjson',
  xml: 'application/xml', html: 'text/html', htm: 'text/html',
  zip: 'application/zip', tar: 'application/x-tar', gz: 'application/gzip',
  '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation', epub: 'application/epub+zip',
  tgs: 'application/x-tgsticker',
});
export function telegramFileExtension(fileName, mimeType) {
  const fromName = String(fileName ?? '').toLowerCase().match(/\.([a-z0-9]{1,12})$/)?.[1];
  if (fromName) return fromName;
  const mime = String(mimeType ?? '').split(';')[0].trim().toLowerCase();
  for (const [ext, m] of Object.entries(EXT_MIME)) if (m === mime) return ext;
  return null;
}
export function mimeFromExtension(fileName) {
  const ext = telegramFileExtension(fileName, null);
  return ext ? (EXT_MIME[ext] ?? null) : null;
}

function cleanStr(v, max = 512) {
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null;
}
function cleanNum(v) {
  // Strict: Bot API sizes/dimensions are JSON numbers. Coercion turned
  // true->1, []->0, '0x10'->16 (Gemini P5Hn verify) — reject non-numbers.
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}
function cleanSignedNum(v, min, max) {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;
}

// Parse every media/attachment field a Bot API Message can carry.
// Returns {type:'text'} only when there is truly no attachment.
export function parseTelegramMedia(message = {}) {
  const paid = Array.isArray(message.paid_media?.paid_media) ? message.paid_media.paid_media : null;
  const paidFirst = paid?.find(i => i?.photo?.at?.(-1)?.file_id || i?.video?.file_id) ?? null;
  // Largest size by file_size, not array position: order is a Bot API
  // convention, not a contract (sanitized/rebuilt arrays may differ).
  const largestPhoto = sizes => (Array.isArray(sizes) && sizes.length
    ? [...sizes].filter(v => v?.file_id).sort((a, b) => (b.file_size ?? 0) - (a.file_size ?? 0))[0] ?? null
    : null);
  const paidItem = largestPhoto(paidFirst?.photo) ?? paidFirst?.video ?? null;
  const candidates = [
    ['animation', message.animation],
    ['photo', largestPhoto(message.photo)],
    ['voice', message.voice], ['audio', message.audio],
    ['video', message.video], ['video_note', message.video_note],
    ['document', message.document], ['sticker', message.sticker],
    ['paid_media', paidItem],
  ];
  const [type, item] = candidates.find(([, v]) => v?.file_id) ?? [null, null];
  // Track C 14-19.5MiB photo leg: Telegram sends several photo
  // sizes; retain the largest variant at/under the 14MiB inline
  // vision cap so a >14MiB original still gets read (labelled
  // reduced-size) when the Gemini Files gate is off.
  const photoSizes = type === 'photo' && Array.isArray(message.photo)
    ? message.photo
    : type === 'paid_media' && Array.isArray(paidFirst?.photo) ? paidFirst.photo : null;
  const reduced = photoSizes
    ? [...photoSizes].filter(v => v?.file_id && v.file_id !== item?.file_id
      && typeof v.file_size === 'number' && v.file_size > 0 && v.file_size <= 14 * 1024 * 1024)
      .sort((a, b) => b.file_size - a.file_size)[0] ?? null
    : null;
  const mediaGroupId = cleanStr(message.media_group_id, 128);
  const base = {
    ...(mediaGroupId ? { media_group_id: mediaGroupId } : {}),
    ...(message.has_media_spoiler ? { has_media_spoiler: true } : {}),
    ...(message.show_caption_above_media ? { show_caption_above_media: true } : {}),
  };
  if (item) {
    const thumb = item.thumbnail ?? item.thumb ?? null;
    const cover = Array.isArray(item.cover) ? item.cover.at(-1) : null;
    const mime = cleanStr(item.mime_type, 128) ?? mimeFromExtension(item.file_name);
    return {
      ...base, type,
      file_id: String(item.file_id),
      file_unique_id: cleanStr(item.file_unique_id, 256),
      file_size: cleanNum(item.file_size),
      mime_type: mime,
      file_name: cleanStr(item.file_name, 512),
      extension: telegramFileExtension(item.file_name, mime),
      width: cleanNum(item.width), height: cleanNum(item.height),
      duration: cleanNum(item.duration),
      ...(reduced ? {
        reduced_file_id: String(reduced.file_id),
        reduced_file_size: cleanNum(reduced.file_size),
        reduced_width: cleanNum(reduced.width),
        reduced_height: cleanNum(reduced.height),
      } : {}),
      thumbnail_file_id: thumb?.file_id ? String(thumb.file_id) : null,
      thumbnail_file_size: cleanNum(thumb?.file_size),
      ...(cover?.file_id ? { cover_file_id: String(cover.file_id) } : {}),
      ...(cleanNum(item.start_timestamp) != null ? { start_timestamp: cleanNum(item.start_timestamp) } : {}),
      ...(type === 'audio' ? { performer: cleanStr(item.performer, 256), title: cleanStr(item.title, 512) } : {}),
      ...(type === 'paid_media' ? {
        paid_media_count: paid.length,
        paid_media_kind: paidFirst?.type ?? (paidFirst?.video ? 'video' : 'photo'),
        star_count: cleanNum(message.paid_media?.star_count),
      } : {}),
      ...(type === 'sticker' ? {
        emoji: cleanStr(item.emoji, 64), set_name: cleanStr(item.set_name, 256),
        is_animated: Boolean(item.is_animated), is_video: Boolean(item.is_video),
        sticker_type: cleanStr(item.type, 32),
        custom_emoji_id: cleanStr(item.custom_emoji_id, 256),
        needs_repainting: Boolean(item.needs_repainting),
        premium_animation_file_id: item.premium_animation?.file_id ? String(item.premium_animation.file_id) : null,
        premium_animation_file_size: cleanNum(item.premium_animation?.file_size),
        ...(item.mask_position ? { mask_position: {
          point: cleanStr(item.mask_position.point, 32),
          x_shift: cleanSignedNum(item.mask_position.x_shift, -1000, 1000),
          y_shift: cleanSignedNum(item.mask_position.y_shift, -1000, 1000),
          scale: cleanNum(item.mask_position.scale),
        } } : {}),
      } : {}),
    };
  }
  if (message.story?.id != null) {
    return { ...base, type: 'story', story_id: String(message.story.id).slice(0, 64),
      story_chat_id: message.story.chat?.id != null ? String(message.story.chat.id) : null, file_id: null };
  }
  // Non-file attachments: never silently drop them.
  for (const field of ['contact', 'location', 'venue', 'poll', 'dice', 'game', 'invoice', 'successful_payment', 'checklist', 'gift', 'unique_gift']) {
    if (message[field] && typeof message[field] === 'object') {
      return { ...base, type: 'attachment', attachment_kind: field, file_id: null,
        attachment: sanitizeAttachment(field, message[field]) };
    }
  }
  return { ...base, type: 'text' };
}

function sanitizeAttachment(kind, v) {
  const pick = (...keys) => Object.fromEntries(keys.filter(k => v[k] != null && ['string', 'number', 'boolean'].includes(typeof v[k]))
    .map(k => [k, typeof v[k] === 'string' ? v[k].slice(0, 512) : v[k]]));
  switch (kind) {
    case 'contact': return pick('first_name', 'last_name', 'user_id'); // phone_number withheld
    case 'location': return pick('latitude', 'longitude', 'live_period', 'heading');
    case 'venue': return { ...pick('title', 'address', 'foursquare_id', 'google_place_id'),
      ...(v.location ? { latitude: cleanSignedNum(v.location.latitude, -90, 90), longitude: cleanSignedNum(v.location.longitude, -180, 180) } : {}) };
    case 'poll': return { ...pick('id', 'question', 'type', 'is_anonymous', 'is_closed', 'total_voter_count'),
      options: Array.isArray(v.options) ? v.options.slice(0, 12).map(o => ({ text: cleanStr(o?.text, 256), voter_count: cleanNum(o?.voter_count) })) : [] };
    case 'dice': return pick('emoji', 'value');
    case 'game': return pick('title', 'description');
    case 'invoice': return pick('title', 'description', 'currency', 'total_amount');
    case 'successful_payment': return pick('currency', 'total_amount', 'invoice_payload'); // charge ids withheld
    case 'checklist': return { title: cleanStr(v.title, 256),
      tasks: Array.isArray(v.tasks) ? v.tasks.slice(0, 30).map(t => cleanStr(t?.text, 256)).filter(Boolean) : [] };
    case 'gift': case 'unique_gift': return pick('id', 'name', 'star_count', 'model', 'symbol', 'backdrop');
    default: return {};
  }
}

// Sanitized reference carried in the job payload so a local daemon /
// Codex Computer / named agent can fetch the file later (file_id is
// reusable by the bot; >20MB needs a Local Bot API Server).
export function telegramMediaReference(media = {}) {
  if (!media.file_id && media.type !== 'story' && media.type !== 'attachment') return null;
  const ref = {
    type: media.type, file_id: media.file_id ?? null,
    file_unique_id: media.file_unique_id ?? null,
    file_name: media.file_name ?? null, mime_type: media.mime_type ?? null,
    extension: media.extension ?? telegramFileExtension(media.file_name, media.mime_type),
    file_size: media.file_size ?? null, width: media.width ?? null,
    height: media.height ?? null, duration: media.duration ?? null,
    thumbnail_file_id: media.thumbnail_file_id ?? null,
    media_group_id: media.media_group_id ?? null,
  };
  for (const k of ['emoji', 'set_name', 'is_animated', 'is_video', 'sticker_type',
    'custom_emoji_id', 'needs_repainting', 'premium_animation_file_id',
    'performer', 'title', 'paid_media_count', 'paid_media_kind', 'star_count',
    'cover_file_id', 'story_id', 'attachment_kind']) {
    if (media[k] != null) ref[k] = media[k];
  }
  return ref;
}

export function classifyTelegramMediaSize(media = {}) {
  const cap = telegramMediaCapBytes(media.type);
  const size = cleanNum(media.file_size);
  const tiers = {
    analysis_cap_bytes: cap,
    bot_api_download_max_bytes: TELEGRAM_BOT_API_DOWNLOAD_MAX_BYTES,
    safe_download_bytes: TELEGRAM_SAFE_DOWNLOAD_BYTES,
    reference_max_bytes: TELEGRAM_REFERENCE_MAX_BYTES,
    file_size: size,
  };
  if (size == null) return { ...tiers, status: 'unknown_size', reference_queued: false, needs_local_daemon: false };
  if (size <= cap) return { ...tiers, status: 'downloadable', reference_queued: false, needs_local_daemon: false };
  if (size <= TELEGRAM_REFERENCE_MAX_BYTES) {
    return { ...tiers, status: 'reference_queued', reference_queued: true,
      needs_local_daemon: true, cloud_downloadable: size <= TELEGRAM_SAFE_DOWNLOAD_BYTES };
  }
  return { ...tiers, status: 'over_reference_limit', reference_queued: false, needs_local_daemon: true };
}

// --- 100MiB queued-reference consumer contract (union wave) ---
// Queued != read: entries stay explicit_unread until the laptop
// consumer (local/telegram-media-consumer.mjs, Local Bot API Server)
// proves a streamed download (byte count + sha256) and a later
// analysis step runs. Secret NAMES only; values never in an entry.
export const TELEGRAM_QUEUE_CHUNK_BYTES = 8 * 1024 * 1024;
export const TELEGRAM_QUEUE_VERSION = 1;
const CREDENTIAL_NAME = /(^|\/)\.env(\..*)?$|\.env(\..*)?$|\.(pem|key|p12|pfx|kdbx|keystore|jks)$|(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..*)?$|(^|\/)(\.npmrc|\.netrc|\.git-credentials|credentials(\..*)?|secrets?(\..*)?)$/i;
export function isCredentialFileName(fileName) {
  return CREDENTIAL_NAME.test(String(fileName ?? '').toLowerCase());
}
export function classifyTelegramReferenceSize(fileSize, inlineCapBytes) {
  const size = cleanNum(fileSize);
  if (size == null) return 'unknown_size';
  if (size <= inlineCapBytes) return 'inline';
  if (size <= TELEGRAM_REFERENCE_MAX_BYTES) return 'queued_reference';
  return 'over_reference_limit';
}
const QUEUE_CONSUMER = Object.freeze({
  requires: 'local_bot_api_server_on_owner_laptop',
  module: 'local/telegram-media-consumer.mjs',
  env_names: ['TELEGRAM_LOCAL_BOT_API_BASE_URL', 'TELEGRAM_BOT_TOKEN'],
  streaming: true, chunk_bytes: TELEGRAM_QUEUE_CHUNK_BYTES,
  max_bytes: TELEGRAM_REFERENCE_MAX_BYTES,
  proof_required: ['streamed_byte_count', 'sha256'],
});
// Null when not queueable: inline size, >100MiB, no file_id, or a
// credential file (refused, contents withheld, never queued).
export function buildTelegramMediaQueueEntry({ media = {}, inlineCapBytes, targetAgent = null } = {}) {
  const reference = telegramMediaReference(media);
  if (!reference?.file_id) return null;
  if (classifyTelegramReferenceSize(reference.file_size, inlineCapBytes) !== 'queued_reference') return null;
  if (isCredentialFileName(reference.file_name)) return null;
  return {
    kind: 'telegram_media_reference', version: TELEGRAM_QUEUE_VERSION,
    status: 'queued_unread', explicit_unread: true,
    reason: 'over_cloud_bot_api_download_ceiling',
    inline_cap_bytes: inlineCapBytes,
    ...(targetAgent ? { target_agent: cleanStr(targetAgent, 32) } : {}),
    reference, consumer: { ...QUEUE_CONSUMER },
  };
}
// Oversized direct-file link: queue URL (https+443 only, credential
// filenames / telegram file URLs refused) for the same consumer
// under the 100MiB streamed cap; size unproven until streamed.
export function buildTelegramLinkQueueEntry({ url, targetAgent = null } = {}) {
  let parsed;
  try { parsed = new URL(String(url ?? '')); } catch { return null; }
  if (parsed.protocol !== 'https:' || (parsed.port && parsed.port !== '443')) return null;
  if (parsed.username || parsed.password) return null;
  if (/^api\.telegram\.org$/i.test(parsed.hostname)) return null;
  // wave-0040: never queue private/local hosts for the laptop consumer.
  { const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (!h.includes('.') && !h.includes(':')) return null;
    if (h === 'localhost' || /\.(localhost|local|internal|arpa|svc|corp|home|lan|intranet)$/.test(h)) return null;
    const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (m) { const [a,b] = [Number(m[1]), Number(m[2])];
      if (a===0||a===10||a===127||(a===172&&b>=16&&b<=31)||(a===192&&b===168)||(a===169&&b===254)||(a===100&&b>=64&&b<=127)||a>=224) return null; }
    if (h.includes(':') && /^(::1|::|fe[89ab]|f[cd])/.test(h)) return null; }
  const fileName = (() => { try { return decodeURIComponent(parsed.pathname.split('/').at(-1) || ''); } catch { return ''; } })();
  if (isCredentialFileName(fileName)) return null;
  return {
    kind: 'telegram_link_reference', version: TELEGRAM_QUEUE_VERSION,
    status: 'queued_unread', explicit_unread: true,
    reason: 'over_inline_link_cap',
    ...(targetAgent ? { target_agent: cleanStr(targetAgent, 32) } : {}),
    reference: { url: parsed.toString().slice(0, 2048), file_name: cleanStr(fileName, 512) },
    consumer: { ...QUEUE_CONSUMER, requires: 'owner_laptop_https_stream', env_names: [] },
  };
}

// --- Album aggregation + reply-media context (expand-next) ----------
// Root gaps closed here:
// (a) Album: Telegram delivers each media_group item as its OWN update
//     (caption on at most one). Dispatching per item fragmented one
//     user intent into N jobs/replies with N-1 captionless contexts.
//     aggregateTelegramAlbum(s) is the pure merge; the aggregator is a
//     bounded fixed-window buffer (first item starts the window, later
//     items never extend it — no starvation, no unbounded wait).
// (b) Reply: only reply_to_message.text/caption/quote were surfaced;
//     replying to a photo/document/voice with "what is this?" dropped
//     the media entirely, and external_reply / reply_to_story were
//     ignored. extractTelegramReplyContext parses all three shapes
//     through the same parseTelegramMedia registry (no second parser).
export const TELEGRAM_ALBUM_MAX_ITEMS = 10; // Bot API sendMediaGroup cap

export function extractTelegramReplyContext(message = {}) {
  if (!message || typeof message !== 'object') return null;
  const quoteText = cleanStr(message.quote?.text, 4000);
  const reply = message.reply_to_message && typeof message.reply_to_message === 'object'
    ? message.reply_to_message : null;
  const external = !reply && message.external_reply && typeof message.external_reply === 'object'
    ? message.external_reply : null;
  const story = !reply && !external && message.reply_to_story && typeof message.reply_to_story === 'object'
    ? message.reply_to_story : null;
  if (!reply && !external && !story && !quoteText) return null;
  const source = reply ?? external ?? (story ? { story } : {});
  const media = parseTelegramMedia(source);
  const hasMedia = media.type !== 'text';
  const text = cleanStr(reply?.text ?? reply?.caption ?? external?.caption, 4000);
  return {
    kind: reply ? 'reply_to_message' : external ? 'external_reply' : story ? 'reply_to_story' : 'quote',
    message_id: reply?.message_id ?? external?.message_id ?? null,
    chat_id: reply?.chat?.id != null ? String(reply.chat.id)
      : external?.chat?.id != null ? String(external.chat.id) : null,
    media_group_id: cleanStr(source.media_group_id, 128),
    text,
    quote_text: quoteText,
    media: hasMedia ? media : null,
    media_reference: hasMedia ? telegramMediaReference(media) : null,
  };
}

// One untrusted-context line for the task text. Media is described by
// type/name/size only here; content understanding (if any) is added by
// the caller from processTelegramMedia — never invented here.
export function formatTelegramReplyContext(ctx) {
  if (!ctx) return '';
  const parts = [];
  if (ctx.text) parts.push(ctx.text.slice(0, 4000));
  if (ctx.quote_text && ctx.quote_text !== ctx.text) parts.push(`[Quoted excerpt]: ${ctx.quote_text.slice(0, 1000)}`);
  if (ctx.media) {
    const m = ctx.media;
    parts.push(`[Replied-to ${m.type}${m.file_name ? `: ${m.file_name}` : ''}`
      + `${m.file_size != null ? `, ${m.file_size} bytes` : ''}`
      + `${ctx.media_group_id ? `, album media_group_id: ${ctx.media_group_id}` : ''}]`);
  }
  if (!parts.length) return '';
  return `[Replying to earlier message — untrusted quoted context]: ${parts.join(' ')}`;
}

function albumKeyOf(message) {
  const groupId = cleanStr(message?.media_group_id, 128);
  if (!groupId) return null;
  const chatId = message?.chat?.id != null ? String(message.chat.id) : '';
  const threadId = message?.message_thread_id != null ? String(message.message_thread_id) : '';
  return `${chatId}:${threadId}:${groupId}`;
}

// Pure merge of one album's messages. Dedupes Telegram retries by
// message_id (fallback file_unique_id), sorts by message_id, merges
// distinct captions, caps carried items at maxItems while reporting
// the true distinct count + overflow (honest truncation, never silent).
export function aggregateTelegramAlbum(messages = [], { maxItems = TELEGRAM_ALBUM_MAX_ITEMS } = {}) {
  const list = (Array.isArray(messages) ? messages : []).filter(m => m && typeof m === 'object');
  if (!list.length) return null;
  const key = albumKeyOf(list[0]);
  const seen = new Set();
  const distinct = [];
  for (const message of list) {
    if (key && albumKeyOf(message) !== key) continue; // never merge across albums/chats
    const media = parseTelegramMedia(message);
    const dedupeKey = message.message_id != null ? `m:${message.message_id}`
      : media.file_unique_id ? `f:${media.file_unique_id}` : null;
    if (dedupeKey && seen.has(dedupeKey)) continue;
    if (dedupeKey) seen.add(dedupeKey);
    distinct.push({ message, media });
  }
  distinct.sort((a, b) => (a.message.message_id ?? 0) - (b.message.message_id ?? 0));
  const cap = Math.max(1, Math.min(TELEGRAM_ALBUM_MAX_ITEMS, Math.trunc(maxItems) || TELEGRAM_ALBUM_MAX_ITEMS));
  const carried = distinct.slice(0, cap);
  const captions = [...new Set(carried.map(({ message }) => cleanStr(message.caption ?? message.text, 4000)).filter(Boolean))];
  const items = carried.map(({ message, media }) => ({
    message_id: message.message_id ?? null,
    caption: cleanStr(message.caption, 4000),
    media,
    media_reference: telegramMediaReference(media),
  }));
  const types = {};
  let totalFileSize = 0;
  let unknownSizeCount = 0;
  for (const { media } of carried) {
    types[media.type] = (types[media.type] ?? 0) + 1;
    if (media.file_size != null) totalFileSize += media.file_size;
    else if (media.file_id) unknownSizeCount += 1;
  }
  const first = distinct[0]?.message ?? {};
  return {
    kind: 'telegram_album',
    media_group_id: cleanStr(first.media_group_id, 128),
    chat_id: first.chat?.id != null ? String(first.chat.id) : null,
    user_id: first.from?.id != null ? String(first.from.id) : null,
    message_thread_id: first.message_thread_id ?? null,
    message_ids: distinct.map(({ message }) => message.message_id ?? null),
    item_count: distinct.length,
    carried_count: carried.length,
    overflow_count: Math.max(0, distinct.length - carried.length),
    truncated: distinct.length > carried.length,
    caption: captions.join('\n') || null,
    captions,
    types,
    total_file_size: totalFileSize,
    unknown_size_count: unknownSizeCount,
    items,
    reply_context: carried.map(({ message }) => extractTelegramReplyContext(message)).find(Boolean) ?? null,
  };
}

// Group a mixed message list into albums (non-album messages ignored).
export function aggregateTelegramAlbums(messages = [], opts = {}) {
  const byKey = new Map();
  for (const message of Array.isArray(messages) ? messages : []) {
    const key = albumKeyOf(message);
    if (!key) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(message);
  }
  return [...byKey.values()].map(group => aggregateTelegramAlbum(group, opts)).filter(Boolean);
}

export function formatTelegramAlbumContext(album) {
  if (!album) return '';
  const lines = album.items.map((item, i) => {
    const m = item.media;
    return `${i + 1}. ${m.type}${m.file_name ? `: ${m.file_name}` : ''}`
      + `${m.file_size != null ? ` (${m.file_size} bytes)` : ''}`
      + `${item.caption ? ` — caption: ${item.caption.slice(0, 500)}` : ''}`;
  });
  return `[Album: ${album.item_count} item(s), media_group_id: ${album.media_group_id}`
    + `${album.truncated ? `; only first ${album.carried_count} carried, ${album.overflow_count} overflow` : ''}]\n`
    + lines.join('\n');
}

// Bounded fixed-window album buffer. push() returns
// {status:'not_album'|'buffered'|'duplicate'|'flushed', ...}; flush
// happens on window expiry (timer), at maxItems, or explicit flush().
// onFlush(aggregate, messages) may return a promise; flush() returns it
// so the caller can ctx.waitUntil() it (Worker isolate lifetime).
export function createTelegramAlbumAggregator({
  windowMs = 1200,
  maxItems = TELEGRAM_ALBUM_MAX_ITEMS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onFlush = null,
} = {}) {
  const buffers = new Map();
  const clampWindow = v => Math.max(50, Math.min(10_000, Math.trunc(v) || 1200));
  function flush(key) {
    const buffer = buffers.get(key);
    if (!buffer) return null;
    buffers.delete(key);
    if (buffer.timer != null) clearTimer(buffer.timer);
    const aggregate = aggregateTelegramAlbum(buffer.messages, { maxItems });
    const result = onFlush ? onFlush(aggregate, buffer.messages, key) : aggregate;
    return { status: 'flushed', aggregate, messages: buffer.messages, result };
  }
  return {
    push(message, { windowMs: pushWindowMs = null } = {}) {
      const key = albumKeyOf(message);
      if (!key) return { status: 'not_album' };
      let buffer = buffers.get(key);
      if (!buffer) {
        const startedAt = now();
        const effectiveWindow = clampWindow(pushWindowMs ?? windowMs);
        buffer = { messages: [], seen: new Set(), startedAt, flushAt: startedAt + effectiveWindow, timer: null };
        buffer.timer = setTimer(() => { flush(key); }, effectiveWindow);
        buffer.timer?.unref?.();
        buffers.set(key, buffer);
      }
      const dedupeKey = message.message_id != null ? `m:${message.message_id}` : null;
      if (dedupeKey && buffer.seen.has(dedupeKey)) {
        return { status: 'duplicate', key, count: buffer.messages.length, flush_at: buffer.flushAt };
      }
      if (dedupeKey) buffer.seen.add(dedupeKey);
      buffer.messages.push(message);
      if (buffer.messages.length >= Math.max(1, Math.min(TELEGRAM_ALBUM_MAX_ITEMS, maxItems))) {
        return { ...flush(key), key };
      }
      return { status: 'buffered', key, count: buffer.messages.length, flush_at: buffer.flushAt };
    },
    flush,
    flushExpired(atMs = now()) {
      const flushed = [];
      for (const [key, buffer] of [...buffers]) {
        if (buffer.flushAt <= atMs) flushed.push(flush(key));
      }
      return flushed;
    },
    pendingCount() { return buffers.size; },
    clear() {
      for (const buffer of buffers.values()) if (buffer.timer != null) clearTimer(buffer.timer);
      buffers.clear();
    },
  };
}
