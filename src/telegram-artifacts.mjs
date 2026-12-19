// Telegram file creation, base64 artifact normalization, and report attachment helpers.
// Zero Node-only APIs so this module runs identically in Cloudflare Workers and Node tests.

import { commandSuffixAllowed } from './telegram-agents.mjs';

export const MAX_ARTIFACTS = 3;
export const MAX_ARTIFACT_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB raw per artifact in JSON
export const MAX_ARTIFACT_SEND_BYTES = Math.floor(19.5 * 1024 * 1024); // 19.5 MiB Telegram cap

const FILE_AR_RE = /(?:اكتب(?:\s+لي)?\s+ملف|أنشئ(?:\s+لي)?\s+ملف|انشئ(?:\s+لي)?\s+ملف|اعمل(?:\s+لي)?\s+ملف|صمم(?:\s+لي)?\s+ملف|احفظ(?:\s+لي)?\s+ملف)\s*[:\uFF1A-]?\s*([\s\S]*)/i;
const FILE_EN_RE = /\b(?:create|write|generate|make|build|save)\s+(?:me\s+)?(?:a\s+|an\s+)?(?:(?:python|py|csv|md|markdown|html|json|txt|text|js|ts|yaml|yml|sql)\s+)?file\b\s*[:\uFF1A-]?\s*([\s\S]*)/i;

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
});

export function sanitizeArtifactFilename(rawName, fallback = 'artifact.txt') {
  const base = String(rawName ?? '')
    .split(/[/\\]+/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100) || '';
  if (!base || base === '.' || base === '..') return fallback;
  return base;
}

export function inferArtifactMediaKind(filename = '', mimeType = '') {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const ext = String(filename || '').toLowerCase().split('.').pop() || '';
  if (mime === 'image/gif' || ext === 'gif') return 'animation';
  if ((mime.startsWith('image/') && mime !== 'image/svg+xml') || ['png', 'jpg', 'jpeg', 'webp'].includes(ext)) {
    return 'photo';
  }
  return 'document';
}

export function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function decodeArtifactBase64(base64, maxBytes = MAX_ARTIFACT_JSON_BYTES) {
  if (typeof base64 !== 'string') return null;
  const cleaned = base64.replace(/\s+/g, '');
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
    const bytes = decodeArtifactBase64(item.base64, maxBytes);
    if (!bytes) continue;
    const filename = sanitizeArtifactFilename(item.filename, `artifact-${normalized.length + 1}.txt`);
    const ext = filename.toLowerCase().split('.').pop() || '';
    const fallbackMime = EXT_TO_MIME[ext] || 'application/octet-stream';
    const mimeType = String(item.mimeType || item.mime_type || fallbackMime)
      .split(';')[0]
      .trim()
      .slice(0, 100) || fallbackMime;
    normalized.push({
      filename,
      mimeType,
      bytes,
      kind: inferArtifactMediaKind(filename, mimeType),
    });
  }
  return normalized;
}

export function extractRequestedFilename(spec = '') {
  const s = String(spec ?? '').trim();
  const explicit = s.match(/\b([A-Za-z0-9_-]+\.(?:py|csv|md|html|json|txt|js|mjs|ts|yaml|yml|sql|svg))\b/i);
  if (explicit) return sanitizeArtifactFilename(explicit[1]);
  if (/\b(?:python|py)\b|بايثون/i.test(s)) return 'script.py';
  if (/\bcsv\b/i.test(s)) return 'data.csv';
  if (/\bhtml\b/i.test(s)) return 'page.html';
  if (/\bjson\b|جسون/i.test(s)) return 'data.json';
  if (/\b(?:markdown|md)\b|ماركداون|تقرير/i.test(s)) return 'document.md';
  return 'output.txt';
}

export function parseFileCreationRequest(text, expectedBotUsername) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  if (!normalized) return null;

  const cmd = normalized.match(/^\/(file|doc)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (cmd) {
    if (!commandSuffixAllowed(cmd[2], expectedBotUsername)) return null;
    const spec = String(cmd[3] ?? '').trim();
    return {
      isCommand: true,
      command: cmd[1].toLowerCase(),
      spec,
      requestedFilename: extractRequestedFilename(spec),
    };
  }
  if (normalized.startsWith('/')) return null;

  for (const re of [FILE_AR_RE, FILE_EN_RE]) {
    const m = re.exec(normalized);
    if (m) {
      const spec = String(m[1] ?? '').trim() || normalized;
      return {
        isCommand: false,
        command: 'file',
        spec,
        requestedFilename: extractRequestedFilename(normalized),
      };
    }
  }
  return null;
}

export function maybeBuildResearchReportArtifact(output, { prompt = '', filename = 'research-report.md' } = {}) {
  const text = String(output ?? '').trim();
  if (!text) return null;
  const p = String(prompt ?? '').trim();
  const isDeepOrResearch = /^\/(?:deep|research)\b/i.test(p);
  const asksForFile = /\b(?:report|file|markdown|doc)\b|تقرير|ملف/i.test(p);
  if (!isDeepOrResearch && !asksForFile) return null;
  if (text.length <= 2500 && !asksForFile) return null;
  const base64 = utf8ToBase64(text);
  if (base64.length > Math.floor((MAX_ARTIFACT_JSON_BYTES * 4) / 3)) return null;
  return {
    filename: sanitizeArtifactFilename(filename, 'research-report.md'),
    mimeType: 'text/markdown; charset=utf-8',
    base64,
  };
}
