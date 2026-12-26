// Telegram file creation, base64 artifact normalization, and report attachment helpers.
// Zero Node-only APIs so this module runs identically in Cloudflare Workers and Node tests.

import { commandSuffixAllowed } from './telegram-agents.mjs';
import { buildOrganizedHtmlDocument, shouldAutoDeliverDocument } from './telegram-report-builder.mjs';

export const MAX_ARTIFACTS = 3;
export const MAX_ARTIFACT_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB raw per artifact in JSON
export const MAX_ARTIFACT_SEND_BYTES = Math.floor(19.5 * 1024 * 1024); // 19.5 MiB Telegram cap

const FILE_AR_RE = /(?:(?:اكتب|أنشئ|انشئ|اعمل|صمم|احفظ)(?:\s*لي|ي)?\s+ملف)\s*[:\uFF1A-]?\s*([\s\S]*)/iu;
const FILE_EN_RE = /\b(?:create|write|generate|make|build|save)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:(?:python|py|csv|md|markdown|html|json|txt|text|js|ts|yaml|yml|sql)\s+)?file\b\s*[:\uFF1A-]?\s*([\s\S]*)/i;

// B18: Negation, quote-only mention, and question/explanation detection (AR + EN).
const NEGATION_EN_RE = /\b(?:do\s+not|don['’]?t|dont|never|avoid|skip|refuse\s+to|stop|no\s+need\s+to|not\s+to|should\s+not|shouldn['’]?t|won['’]?t|cannot|can['’]?t|would\s+rather\s+not|instead\s+of|without)\s+(?:actually\s+)?(?:creat(?:e|ing)|writ(?:e|ing)|generat(?:e|ing)|mak(?:e|ing)|build(?:ing)?|sav(?:e|ing))\b|\bno\s+(?:file|files)\b|\bjust\s+explain\b|\bonly\s+explain\b|\bnot\s+a\s+file\b/i;
const NEGATION_AR_RE = /(?:^|[\s،,.;:!?()\[\]"'«»])(?:(?:لا|ما|مش|بلاش|عدم|بدون|من\s+غير|بلا|بدل)\s+(?:تنشئ|تُنشئ|تنشئش|تكتب|تكتبش|تعمل|تعملش|تصمم|تصممش|تحفظ|تحفظش|تولد|تولّد|تضع|انشاء|إنشاء|كتابة|عمل|تصميم|حفظ|ملف|ملفات)|(?:ماتعملش|متعملش|ماتكتبش|متكتبش|ماتنشئش|متنشئش)|(?:مش\s+عايز|مش\s+عاوز|مش\s+محتاج|مش\s+طالب|لا\s+أريد|لا\s+اريد|لا\s+حاجة\s+ل).{0,24}ملف|(?:فقط|بس)\s+(?:اشرح|فهمني|وضح)|(?:اشرح|وضح|فهمني).{0,20}(?:فقط|بس))/iu;
const QUESTION_EN_RE = /^(?:how|what|why|when|where|which|should|could|would|can|do|does|did|is|are|will)\b.{0,120}(?:file|\?)|[?]\s*$/i;
const QUESTION_AR_RE = /^(?:هل|كيف|إزاي|ازاي|ليه|لماذا|ما\s+معنى|ماذا|متى|أين|اين|ممكن\s+تشرح)\b|[؟]\s*$/iu;
const QUOTED_SPAN_RE = /"[^"]*"|'[^']*'|«[^»]*»|`[^`]*`|\u201c[^\u201d]*\u201d|\u2018[^\u2019]*\u2019/g;

const EXT_TO_MIME = Object.freeze({
  md: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  py: 'text/x-python; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  sql: 'application/sql; charset=utf-8',
  gif: 'image/gif',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  pdf: 'application/pdf',
});

function stripBidiControls(value) {
  return String(value ?? '').replace(/[\x00-\x1f\x7f\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
}

function truncatePreservingExt(name, maxLen = 100) {
  if (name.length <= maxLen) return name;
  const dot = name.lastIndexOf('.');
  if (dot > 0 && name.length - dot <= 16) {
    const ext = name.slice(dot);
    let stem = name.slice(0, maxLen - ext.length);
    if (stem.length > 0 && /[\uD800-\uDBFF]/.test(stem[stem.length - 1])) stem = stem.slice(0, -1);
    return `${stem || 'file'}${ext}`;
  }
  let cut = name.slice(0, maxLen);
  if (cut.length > 0 && /[\uD800-\uDBFF]/.test(cut[cut.length - 1])) cut = cut.slice(0, -1);
  return cut;
}

const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i;

export function sanitizeArtifactFilename(rawName, fallback = 'artifact.txt') {
  const leaf = stripBidiControls(rawName)
    .normalize('NFC')
    .split(/[/\\]+/)
    .pop() || '';
  const cleaned = leaf
    .replace(/[^\p{L}\p{M}\p{N}._-]/gu, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .replace(/_+/g, '_')
    .trim();
  const dot = cleaned.indexOf('.');
  const stem = dot === -1 ? cleaned : cleaned.slice(0, dot);
  const guarded = WIN_RESERVED_NAME_RE.test(stem) ? `_${cleaned}` : cleaned;
  const base = truncatePreservingExt(guarded, 100);
  if (!base || base === '.' || base === '..' || !/[\p{L}\p{N}]/u.test(base)) return fallback;
  return base;
}

export function deduplicateArtifactFilenames(artifacts = []) {
  const used = new Set();
  return artifacts.map(art => {
    const rawName = (art.filename || 'artifact.txt').normalize('NFC');
    let candidate = truncatePreservingExt(rawName, 100);
    let candidateKey = candidate.toLowerCase();
    let suffix = 1;
    while (used.has(candidateKey)) {
      suffix += 1;
      const tag = `-${suffix}`;
      const dot = rawName.lastIndexOf('.');
      if (dot > 0 && rawName.length - dot <= 16) {
        const ext = rawName.slice(dot);
        const maxStem = Math.max(1, 100 - ext.length - tag.length);
        let stem = rawName.slice(0, Math.min(dot, maxStem));
        if (stem.length > 0 && /[\uD800-\uDBFF]/.test(stem[stem.length - 1])) stem = stem.slice(0, -1);
        candidate = `${stem || 'file'}${tag}${ext}`;
      } else {
        const maxBase = Math.max(1, 100 - tag.length);
        let base = rawName.slice(0, maxBase);
        if (base.length > 0 && /[\uD800-\uDBFF]/.test(base[base.length - 1])) base = base.slice(0, -1);
        candidate = `${base || 'file'}${tag}`;
      }
      candidateKey = candidate.toLowerCase();
    }
    used.add(candidateKey);
    return { ...art, filename: candidate };
  });
}

function verifyMagicBytes(bytes, expectedKind) {
  if (!bytes || !(bytes instanceof Uint8Array) || bytes.length < 4) return false;
  // PNG: 89 50 4E 47
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) return expectedKind === 'photo';
  // JPEG: FF D8 FF
  if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return expectedKind === 'photo';
  // GIF: 47 49 46 38
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return expectedKind === 'animation';
  // WEBP: RIFF ... WEBP
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return expectedKind === 'photo';
  return false;
}

const NON_IMAGE_TEXT_EXT_RE = /^(?:txt|md|markdown|json|csv|html|htm|css|js|mjs|ts|py|ya?ml|sql|xml|svg|log|env|ini|toml|cfg|conf|properties|sh|bat|ps1|pem|key)$/;

export function inferArtifactMediaKind(filename = '', mimeType = '', decodedBytes = null) {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const ext = String(filename || '').toLowerCase().split('.').pop() || '';
  if (mime && mime !== 'application/octet-stream' && !/^image\/(?:png|jpeg|jpg|gif|webp)$/i.test(mime)) {
    return 'document';
  }
  const isImageMime = /^image\/(?:png|jpeg|jpg|gif|webp)$/i.test(mime);
  const isImageExt = ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext);
  if (!isImageMime && !isImageExt) return 'document';
  const targetKind = (mime === 'image/gif' || ext === 'gif') ? 'animation' : 'photo';
  if (decodedBytes && decodedBytes instanceof Uint8Array) {
    if (verifyMagicBytes(decodedBytes, targetKind)) return targetKind;
    return 'document'; // fallback on magic byte mismatch
  }
  if (NON_IMAGE_TEXT_EXT_RE.test(ext)) return 'document';
  return targetKind;
}

function encodeBytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  return encodeBytesToBase64(bytes);
}

export function decodeArtifactBase64(base64, maxBytes = MAX_ARTIFACT_JSON_BYTES) {
  if (typeof base64 !== 'string' || !base64) return null;
  const maxCleanedLen = Math.ceil(((maxBytes + 3) * 4) / 3);
  const hasWs = /\s/.test(base64);
  if (!hasWs && base64.length > maxCleanedLen) return null;
  if (hasWs && base64.length > maxBytes * 4) {
    let nonWs = 0;
    for (let i = 0; i < base64.length; i += 1) {
      if (base64.charCodeAt(i) > 32) {
        nonWs += 1;
        if (nonWs > maxCleanedLen) return null;
      }
    }
  }
  const cleaned = hasWs ? base64.replace(/\s+/g, '') : base64;
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > maxBytes + 3) return null;
  try {
    const bin = atob(cleaned);
    if (!bin.length || bin.length > maxBytes) return null;
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function normalizeArtifacts(rawArtifacts, { maxFiles = MAX_ARTIFACTS, maxBytes = MAX_ARTIFACT_JSON_BYTES } = {}) {
  if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
  const normalized = [];
  for (const item of rawArtifacts.slice(0, maxFiles)) {
    if (!item || typeof item !== 'object') continue;
    const rawBase64 = typeof item.base64 === 'string' && item.base64 ? item.base64 : item.bytes_base64;
    const bytes = decodeArtifactBase64(rawBase64, maxBytes);
    if (!bytes) continue;
    const filename = sanitizeArtifactFilename(item.filename, `artifact-${normalized.length + 1}.txt`);
    const ext = filename.toLowerCase().split('.').pop() || '';
    const fallbackMime = EXT_TO_MIME[ext] || 'application/octet-stream';
    const mimeType = String(item.mimeType || item.mime_type || item.content_type || fallbackMime)
      .split(';')[0]
      .trim()
      .slice(0, 100) || fallbackMime;
    const caption = typeof item.caption === 'string' && item.caption.trim() ? item.caption.trim().slice(0, 200) : '';
    normalized.push({
      filename,
      displayFilename: item.filename ? sanitizeArtifactFilename(item.filename, filename) : filename,
      mimeType,
      bytes,
      kind: inferArtifactMediaKind(filename, mimeType, bytes),
      ...(caption ? { caption } : {}),
      ...(item.required === false ? { required: false } : { required: true }),
    });
  }
  return deduplicateArtifactFilenames(normalized);
}

export function extractRequestedFilename(spec = '') {
  const s = String(spec ?? '').normalize('NFC').trim();
  const explicit = s.match(/(?:^|[\s:"'«`(\[,])([\p{L}\p{M}\p{N}_-]+\.(?:py|csv|md|html|json|txt|js|mjs|ts|yaml|yml|sql|svg|pdf))(?=$|[\s"'»`),\].,;:!?؟،؛])/iu);
  if (explicit) return sanitizeArtifactFilename(explicit[1]);
  if (/\b(?:python|py)\b|بايثون/i.test(s)) return 'script.py';
  if (/\bcsv\b/i.test(s)) return 'data.csv';
  if (/\bpdf\b/i.test(s)) return 'document.pdf';
  if (/\bhtml\b/i.test(s)) return 'page.html';
  if (/\bjson\b|جسون/i.test(s)) return 'data.json';
  if (/\b(?:markdown|md)\b|ماركداون|تقرير/i.test(s)) return 'document.md';
  return 'output.txt';
}

export function parseFileCreationRequest(text, expectedBotUsername) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .normalize('NFC')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  if (!normalized) return null;

  const cmd = normalized.match(/^\/(file|doc|pdf|html)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (cmd) {
    if (!commandSuffixAllowed(cmd[2], expectedBotUsername)) return null;
    const command = cmd[1].toLowerCase();
    const spec = String(cmd[3] ?? '').trim();
    let requestedFilename = extractRequestedFilename(spec);
    if (command === 'pdf' && !requestedFilename.toLowerCase().endsWith('.pdf')) {
      requestedFilename = 'document.pdf';
    } else if (command === 'html' && !requestedFilename.toLowerCase().endsWith('.html')) {
      requestedFilename = 'page.html';
    }
    return {
      isCommand: true,
      command,
      spec,
      requestedFilename,
    };
  }
  if (normalized.startsWith('/')) return null;

  // B18: Never auto-transition negated, quoted-only, or question/explanation utterances to file mode.
  const unquoted = normalized.replace(QUOTED_SPAN_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!unquoted) return null;
  if (NEGATION_EN_RE.test(unquoted) || NEGATION_AR_RE.test(unquoted)) return null;
  if (QUESTION_EN_RE.test(unquoted) || QUESTION_AR_RE.test(unquoted)) return null;

  for (const re of [FILE_AR_RE, FILE_EN_RE]) {
    const m = re.exec(unquoted);
    if (m) {
      const spec = String(m[1] ?? '').trim() || unquoted;
      return {
        isCommand: false,
        command: 'file',
        spec,
        requestedFilename: extractRequestedFilename(unquoted),
      };
    }
  }
  return null;
}

export function declinesTelegramAttachments(prompt) {
  return /(?:\b(?:no|without)\s+(?:a\s+|any\s+)?(?:reports?|attachments?|files?)\b|\b(?:do not|don['’]t)\s+(?:send|attach|create|generate|include)\s+(?:me\s+)?(?:a\s+|any\s+)?(?:reports?|attachments?|files?)\b|(?:دون|بدون|بلا|من غير)\s+(?:(?:أي|إرفاق|إنشاء)\s+)*(?:تقرير|مرفق|ملف)|لا\s+(?:ترسل|ترفق|تنشئ|تعمل)\s+(?:أي\s+)?(?:تقرير|مرفق|ملف))/iu.test(String(prompt ?? ''));
}

export function requestsTelegramJsonOnly(prompt) {
  return /\b(?:json\s+only|only\s+(?:valid\s+|raw\s+)?json)\b|(?:JSON\s*فقط|فقط\s*JSON)/iu.test(String(prompt ?? ''));
}

export function telegramReplyRestrictions(prompt) {
  const text = String(prompt ?? '').split(/\r?\n/u)
    .filter(line => !/^\s*>/.test(line))
    .join('\n');
  const arabicProhibitions = [...text.matchAll(/(?:بلا|بدون|دون|من غير)\s+((?:أي\s+)?(?:بحث|ملف|تقرير|مرفق(?:ات)?|روابط)(?:\s*(?:أو|و)\s*(?:بحث|ملف|تقرير|مرفق(?:ات)?|روابط))*)/gu)]
    .map(match => match[1]).join(' ');
  const keepSuppliedLink = /(?:الرابط التالي كما هو|(?:repeat|return|include|copy)\s+(?:only\s+)?(?:the\s+)?(?:following|supplied|provided)\s+(?:url|link))/iu.test(text);
  const allowedLinks = keepSuppliedLink
    ? [...new Set(text.match(/https?:\/\/[^\s<>"\[\]«»]+/giu) ?? [])].slice(0, 4)
    : [];
  return {
    noSearch: keepSuppliedLink || /\b(?:(?:no|without)\s+(?:web\s+)?(?:search|research|browsing)|(?:do not|don['’]t)\s+(?:search|browse|research)|only\s+from\s+(?:this|the attached)\s+(?:image|file|document))\b|لا\s+تبحث|من\s+(?:الملف|الصورة|المرفق)\s+فقط/iu.test(text) || arabicProhibitions.includes('بحث'),
    noLinks: keepSuppliedLink || /\b(?:(?:no|without)\s+(?:any\s+)?(?:links?|urls?)|(?:do not|don['’]t)\s+(?:include|add|send)\s+(?:any\s+)?(?:links?|urls?))\b|لا\s+(?:تضف|ترسل)\s+روابط/iu.test(text) || arabicProhibitions.includes('روابط'),
    noAttachments: declinesTelegramAttachments(text) || /ملف|تقرير|مرفق/u.test(arabicProhibitions),
    jsonOnly: requestsTelegramJsonOnly(text),
    allowedLinks,
  };
}

export function requestsTelegramReport(prompt) {
  const text = String(prompt ?? '').split(/\r?\n/u).filter(line => !/^\s*>/.test(line)).join('\n').trim();
  return !declinesTelegramAttachments(text) && (
    /^\/(?:deep|research|file|doc)\b/iu.test(text)
    || /\b(?:create|write|export|attach|send|save|generate)\s+(?:(?:me|a|an|the|as|this)\s+)*(?:report|file|markdown|document|pdf|html)\b|(?:أنشئ|اكتب|أرسل|صدّر)\s+(?:لي\s+)?(?:تقرير|ملف)/iu.test(text)
  );
}

export function maybeBuildResearchReportArtifact(output, {
  prompt = '',
  filename = 'research-report.md',
  depthMode = 'balanced',
  sources = [],
  images = [],
  arabic = false,
} = {}) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  if (depthMode === 'exact') return null;
  const p = String(prompt ?? '').trim();
  if (declinesTelegramAttachments(p.split('\n\n', 1)[0])) return null;
  const isDeepOrResearch = /^\/(?:deep|research)\b/i.test(p);
  const asksForMarkdown = /\.(?:md|markdown)\b|\bmarkdown\b/i.test(p);
  const asksForHtmlOrPdf = /\b(?:pdf|html)\b|ملف\s*(?:pdf|html)/i.test(p);
  const asksForFile = /\b(?:report|file|markdown\s+file|doc(?:ument)?\s+file|export|attach|download)\b|\b(?:create|write|generate|make|build|save)\b[\s\S]{0,40}\b(?:md|markdown|doc(?:ument)?|file|report)\b|تقرير|ملف/i.test(p);

  if (isDeepOrResearch || (asksForFile && asksForMarkdown) || (asksForFile && !asksForHtmlOrPdf && text.length < 2800 && depthMode !== 'document')) {
    if (text.length <= 2500 && !asksForFile && !isDeepOrResearch) return null;
    if (text.length > MAX_ARTIFACT_JSON_BYTES) return null;
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_ARTIFACT_JSON_BYTES) return null;
    return {
      filename: sanitizeArtifactFilename(filename, 'research-report.md'),
      mimeType: 'text/markdown; charset=utf-8',
      base64: encodeBytesToBase64(bytes),
    };
  }

  if (!asksForMarkdown && (asksForHtmlOrPdf || depthMode === 'document' || depthMode === 'deep' || text.length >= 6000) && shouldAutoDeliverDocument({ prompt: p, replyText: text, depthMode })) {
    const htmlTitle = p.replace(/^\/\w+\s*/, '').trim().slice(0, 100) || (arabic ? 'تقرير منسق' : 'Organized Guide');
    const html = buildOrganizedHtmlDocument({
      title: htmlTitle,
      markdownBody: text,
      sources,
      images,
      arabic,
    });
    const bytes = new TextEncoder().encode(html);
    if (bytes.byteLength > MAX_ARTIFACT_JSON_BYTES) return null;
    const targetName = filename && filename !== 'research-report.md' ? filename : 'guide.html';
    return {
      filename: sanitizeArtifactFilename(targetName, 'guide.html'),
      mimeType: 'text/html; charset=utf-8',
      base64: encodeBytesToBase64(bytes),
    };
  }

  return null;
}
