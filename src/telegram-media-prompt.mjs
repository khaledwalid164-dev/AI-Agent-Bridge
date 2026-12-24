// Expand-2051 A monolith extraction: Telegram media prompt/mime/sniff
// helpers moved verbatim out of src/ingress.mjs (3291 lines).
// ingress.mjs re-exports the public names; behaviour unchanged.
import { TELEGRAM_MEDIA_EXTRACTION_PROMPT } from './telegram-format.mjs';

export function isArabicTelegramUser(from = {}, sample = '') {
  return String(from?.language_code ?? '').toLowerCase().startsWith('ar') || /[\u0600-\u06ff]/u.test(String(sample || ''));
}

export function naturalMediaPrompt(mediaType, displayName, from) {
  const arabic = isArabicTelegramUser(from, displayName);
  return `${arabic ? `أجب ${displayName} بالمصرية بناءً على ${mediaType} المرفق وسياق المحادثة.` : `Help ${displayName} using the attached ${mediaType} and conversation context.`} ${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
}


// Non-file Telegram payloads (contact/location/venue/poll/dice/game/
// checklist) carry real user intent; surface them as structured text
// instead of dispatching an empty task. Phone numbers are withheld.
export function telegramStructuredText(message) {
  if (!message || typeof message !== 'object') return '';
  const parts = [];
  if (message.contact && !(message.contact.user_id != null && message.from?.id != null && String(message.contact.user_id) === String(message.from.id))) {
    const name = [message.contact.first_name, message.contact.last_name].filter(v => typeof v === 'string' && v.trim()).join(' ');
    parts.push(`[Shared contact: ${name || 'unnamed'}${message.contact.vcard ? ' (vCard attached, contents withheld)' : ''}; phone number withheld]`);
  }
  if (message.location && Number.isFinite(message.location.latitude) && Number.isFinite(message.location.longitude)) {
    parts.push(`[Shared location: ${message.location.latitude}, ${message.location.longitude}${message.location.live_period ? ' (live)' : ''}]`);
  }
  if (message.venue) parts.push(`[Shared venue: ${String(message.venue.title ?? '').slice(0, 200)} — ${String(message.venue.address ?? '').slice(0, 300)}]`);
  if (message.poll) {
    const opts = Array.isArray(message.poll.options) ? message.poll.options.map(o => String(o?.text ?? '').slice(0, 200)).filter(Boolean) : [];
    parts.push(`[Poll: ${String(message.poll.question ?? '').slice(0, 500)}${opts.length ? ` | options: ${opts.join(' / ')}` : ''}]`);
  }
  if (message.dice) parts.push(`[Dice ${String(message.dice.emoji ?? '').slice(0, 8)}: ${message.dice.value ?? '?'}]`);
  if (message.game) parts.push(`[Game: ${String(message.game.title ?? '').slice(0, 200)}]`);
  if (message.checklist && Array.isArray(message.checklist.tasks)) {
    parts.push(`[Checklist: ${String(message.checklist.title ?? '').slice(0, 200)} | ${message.checklist.tasks.map(t => String(t?.text ?? '').slice(0, 200)).filter(Boolean).join(' / ')}]`);
  }
  if (message.story?.id != null) parts.push(`[Telegram story reference: story_id=${String(message.story.id).slice(0, 64)}; Bot API exposes no story file download]`);
  if (message.invoice) parts.push(`[Invoice: ${String(message.invoice.title ?? '').slice(0, 200)} ${message.invoice.total_amount ?? ''} ${String(message.invoice.currency ?? '').slice(0, 8)}]`);
  if (message.successful_payment) parts.push(`[Successful payment: ${message.successful_payment.total_amount ?? ''} ${String(message.successful_payment.currency ?? '').slice(0, 8)}; charge ids withheld]`);
  if (message.gift || message.unique_gift) { const g = message.unique_gift ?? message.gift; parts.push(`[Gift: ${String(g.name ?? g.id ?? '').slice(0, 200)}]`); }
  return parts.join('\n');
}

export const GEMINI_INLINE_MIME_TYPES = Object.freeze(new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm', 'audio/flac', 'audio/amr',
  'application/pdf',
]));

const GEMINI_MIME_ALIASES = Object.freeze({
  'image/jpg': 'image/jpeg',
  'image/x-ms-bmp': 'image/bmp',
  'audio/x-flac': 'audio/flac',
  'audio/mp3': 'audio/mpeg',
});

export function normalizeGeminiMimeType(mimeType, mediaType = 'photo') {
  const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
  const mapped = GEMINI_MIME_ALIASES[clean] || clean;
  if (GEMINI_INLINE_MIME_TYPES.has(mapped)) return mapped;
  // Present but unsupported MIME (image/heic, ...):
  // return null so the caller skips the provider instead of mislabeling
  // the bytes as jpeg/mp4/pdf — wrong MIME passthrough corrupts analysis.
  if (clean) return null;
  // Absent MIME: Telegram photo/video_note items carry none; use the
  // type's canonical format.
  if (mediaType === 'photo') return 'image/jpeg';
  if (mediaType === 'sticker') return 'image/webp';
  if (mediaType === 'video' || mediaType === 'video_note' || mediaType === 'animation') return 'video/mp4';
  if (mediaType === 'voice') return 'audio/ogg';
  if (mediaType === 'audio') return 'audio/mpeg';
  if (mediaType === 'document') return 'application/pdf';
  return null;
}

export function buildTelegramMediaExtractionPrompt(media = {}, userPrompt = null, from = null) {
  const arabic = isArabicTelegramUser(from ?? {}, userPrompt || '');
  const request = String(userPrompt ?? '').trim().slice(0, 4000);
  const kind = media.type || 'file';
  if (arabic) return [
    `أنت محرك فهم وسائط دقيق. حلّل ${kind} المرفق نفسه، لا تخمّن من اسم الملف.`,
    request ? `طلب المستخدم الحرفي: ${request}` : 'المستخدم لم يكتب طلبًا؛ اشرح المحتوى المفيد مباشرة.',
    'استخرج أولًا كل النصوص والأرقام والتواريخ والعملات والعناوين وأسماء الحقول والجداول الظاهرة حرفيًا كما هي، مع ربط كل رقم بمعناه. في الفيديو اذكر الأحداث والحوار بتسلسل زمني تقريبي. في المستند اذكر العناوين والبنود والأرقام المهمة.',
    'بعد الاستخراج أجب طلب المستخدم بناءً على الأدلة المستخرجة فقط. ميّز صراحة بين الظاهر والمستنتج وغير المقروء، ولا تخترع رقمًا أو نصًا. لا تكتفِ بوصف عام مثل «لوحة تحكم» دون القيم الظاهرة.',
  ].join('\n');
  return [
    `You are a precise media-understanding engine. Analyze the attached ${kind} itself; do not guess from its filename.`,
    request ? `User's exact request: ${request}` : 'The user gave no caption; explain the useful content directly.',
    'First extract every visible text, number, date, currency, label, field name, and table value verbatim in its original language, tying each number to its meaning. For video, report events/dialogue in approximate time order. For documents, report headings, clauses, and important figures.',
    'Then answer the user from that extracted evidence only. Explicitly separate visible, inferred, and unreadable content; never invent a number or text. A generic description without visible values is a failure.',
  ].join('\n');
}

export function sniffTelegramMediaMime(bytes) {
  if (!bytes?.byteLength) return null;
  const b = bytes;
  const ascii = (start, len) => String.fromCharCode(...b.subarray(start, start + len));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && ascii(1, 3) === 'PNG') return 'image/png';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  if (b.length >= 6 && ['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (b.length >= 5 && ascii(0, 5) === '%PDF-') return 'application/pdf';
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && [0x03,0x05,0x07].includes(b[2])) return 'application/zip';
  if (b.length >= 12 && ascii(4, 4) === 'ftyp') {
    const brand = ascii(8, 4).toLowerCase();
    return brand.startsWith('m4a') ? 'audio/mp4' : 'video/mp4';
  }
  if (b.length >= 4 && ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (b.length >= 3 && (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0))) return 'audio/mpeg';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return 'audio/wav';
  if (b.length >= 4 && ascii(0, 4) === '\x1aE\xdf\xa3') return 'video/webm';
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return 'application/gzip';
  return null;
}
