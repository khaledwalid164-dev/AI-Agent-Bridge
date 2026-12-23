// Deterministic, zero-cost, XSS-safe 512x512 SVG sticker & poster generator.
// Supports Arabic (RTL) and English (LTR) with strict XML escaping and zero
// script/event-handler/external-reference injection.

import { commandSuffixAllowed } from './telegram-agents.mjs';

export const STICKER_SIZE = 512;
export const MAX_STICKER_TEXT_LEN = 120;

const ARABIC_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/;

const STICKER_THEMES = Object.freeze([
  Object.freeze({ name: 'aurora', bg1: '#0F172A', bg2: '#1D4ED8', accent: '#38BDF8', ink: '#F8FAFC', sub: '#BAE6FD' }),
  Object.freeze({ name: 'sunset', bg1: '#3B0764', bg2: '#BE123C', accent: '#FBBF24', ink: '#FFFBEB', sub: '#FDE68A' }),
  Object.freeze({ name: 'emerald', bg1: '#064E3B', bg2: '#0F766E', accent: '#34D399', ink: '#ECFDF5', sub: '#A7F3D0' }),
  Object.freeze({ name: 'amber', bg1: '#451A03', bg2: '#B45309', accent: '#FDE047', ink: '#FFFBEB', sub: '#FEF08A' }),
  Object.freeze({ name: 'slate', bg1: '#111827', bg2: '#374151', accent: '#A78BFA', ink: '#F9FAFB', sub: '#DDD6FE' }),
]);

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function deterministicHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function pickTheme(text, requestedTheme = null) {
  if (requestedTheme) {
    const found = STICKER_THEMES.find(t => t.name === String(requestedTheme).toLowerCase());
    if (found) return found;
  }
  return STICKER_THEMES[deterministicHash(text) % STICKER_THEMES.length];
}

function wrapStickerLines(rawText, maxCharsPerLine = 16, maxLines = 4) {
  const words = String(rawText ?? '').trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = '';
  for (const word of words) {
    const safeWord = word.length > maxCharsPerLine ? word.slice(0, maxCharsPerLine) : word;
    if (!current) {
      current = safeWord;
    } else if (`${current} ${safeWord}`.length <= maxCharsPerLine) {
      current = `${current} ${safeWord}`;
    } else {
      lines.push(current);
      current = safeWord;
      if (lines.length === maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  return lines;
}

function slugifyFilename(text) {
  const ascii = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const hash = deterministicHash(text).toString(16).slice(0, 8);
  return `sticker-${ascii || 'msg'}-${hash}.svg`;
}

export function generateSvgSticker(rawText, { theme = null, badge = 'AI-Agent-Bridge' } = {}) {
  const sanitized = String(rawText ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_STICKER_TEXT_LEN);
  const display = sanitized || 'Hello!';
  const rtl = ARABIC_CHAR_RE.test(display);
  const chosen = pickTheme(display, theme);
  const lines = wrapStickerLines(display, rtl ? 15 : 16, 4);

  const fontSize = lines.length <= 1 ? 56 : lines.length === 2 ? 46 : lines.length === 3 ? 38 : 32;
  const lineHeight = Math.round(fontSize * 1.28);
  const totalHeight = lines.length * lineHeight;
  const startY = Math.round(256 - totalHeight / 2 + fontSize * 0.78);
  const textEls = lines
    .map((line, i) => `<text x="256" y="${startY + i * lineHeight}" text-anchor="middle" dominant-baseline="alphabetic" font-family="system-ui, -apple-system, 'Segoe UI', Tahoma, Arial, sans-serif" font-size="${fontSize}" font-weight="800" fill="${chosen.ink}" direction="${rtl ? 'rtl' : 'ltr'}" unicode-bidi="plaintext">${escapeXml(line)}</text>`)
    .join('\n  ');

  const safeBadge = escapeXml(String(badge ?? '').slice(0, 32));
  const content = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${STICKER_SIZE}" height="${STICKER_SIZE}" viewBox="0 0 ${STICKER_SIZE} ${STICKER_SIZE}" role="img" aria-label="${escapeXml(display.slice(0, 64))}">`,
    '  <defs>',
    '    <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">',
    `      <stop offset="0%" stop-color="${chosen.bg1}"/>`,
    `      <stop offset="100%" stop-color="${chosen.bg2}"/>`,
    '    </linearGradient>',
    '  </defs>',
    '  <rect x="20" y="20" width="472" height="472" rx="64" fill="url(#bg)" stroke="rgba(255,255,255,0.22)" stroke-width="4"/>',
    `  <circle cx="96" cy="96" r="46" fill="${chosen.accent}" opacity="0.18"/>`,
    `  <circle cx="424" cy="412" r="64" fill="${chosen.accent}" opacity="0.14"/>`,
    `  <rect x="196" y="54" width="120" height="8" rx="4" fill="${chosen.accent}"/>`,
    `  ${textEls}`,
    safeBadge
      ? `  <text x="256" y="454" text-anchor="middle" font-family="system-ui, -apple-system, 'Segoe UI', Arial, sans-serif" font-size="16" font-weight="600" letter-spacing="1.2" fill="${chosen.sub}">${safeBadge}</text>`
      : '',
    '</svg>',
  ].filter(Boolean).join('\n');

  const bytes = new TextEncoder().encode(content).byteLength;
  return {
    filename: slugifyFilename(display),
    mime: 'image/svg+xml',
    content,
    width: STICKER_SIZE,
    height: STICKER_SIZE,
    bytes,
    rtl,
    theme: chosen.name,
  };
}

function normalizeStickerInput(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/')
    .trim();
}

export function parseStickerCommand(text, expectedBotUsername) {
  const normalized = normalizeStickerInput(text);
  const slash = normalized.match(/^\/sticker(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (slash) {
    if (!commandSuffixAllowed(slash[1], expectedBotUsername)) return null;
    const stickerText = String(slash[2] ?? '').trim();
    return { command: 'sticker', text: stickerText, needsArg: !stickerText };
  }

  const naturalAr = normalized.match(/^(?:اعمل(?:ي|لي)?|صمم(?:لي)?|انشئ|أنشئ|سوي)\s+(?:استيكر|ستيكر|ملصق)\s*(?:بـ|عن|مكتوب\s+عليه|يقول)?\s*[:\-]?\s*([\s\S]+)$/);
  if (naturalAr && naturalAr[1].trim()) {
    return { command: 'sticker', text: naturalAr[1].trim(), needsArg: false, natural: true };
  }

  const naturalEn = normalized.match(/^(?:make|create|generate)\s+(?:a\s+)?sticker\s*(?:saying|with|for|of)?\s*[:\-]?\s*([\s\S]+)$/i);
  if (naturalEn && naturalEn[1].trim()) {
    return { command: 'sticker', text: naturalEn[1].trim(), needsArg: false, natural: true };
  }

  return null;
}

export function resolveTelegramStickerCommandSync(text, { arabic = false, expectedBotUsername } = {}) {
  const parsed = parseStickerCommand(text, expectedBotUsername);
  if (!parsed) return null;
  if (parsed.needsArg) {
    return {
      handled: true,
      command: 'sticker',
      text: arabic
        ? 'الاستخدام: /sticker <نص الاستيكر> (مثال: /sticker صباح الخير)'
        : 'Usage: /sticker <text> (e.g. /sticker Ship it!)',
    };
  }
  const sticker = generateSvgSticker(parsed.text);
  return {
    handled: true,
    command: 'sticker',
    sticker,
    text: arabic
      ? `تم توليد استيكر SVG جاهز للإرفاق (${sticker.width}x${sticker.height}, ${sticker.theme}): ${sticker.filename}`
      : `Generated attachment-ready SVG sticker (${sticker.width}x${sticker.height}, ${sticker.theme}): ${sticker.filename}`,
  };
}
