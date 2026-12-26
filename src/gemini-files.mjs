// Gemini Files API path for the 14-19.5MiB gap (expand-2102).
//
// Inline generateContent hard-rejects >14MiB in this codebase
// (callGeminiInlineDetailed), while Telegram download/analysis caps
// allow 19.5MiB — so a 15MiB video/PDF/audio downloaded fine and then
// every provider said unsupported. This module is the Files API leg:
// resumable upload start -> upload,finalize -> poll ACTIVE (bounded)
// -> generateContent with fileData -> best-effort delete.
//
// REST shape verified 2026-12-14 against Google Gemini API docs
// (ai.google.dev/gemini-api/docs/files): POST
// /upload/v1beta/files with X-Goog-Upload-Protocol: resumable,
// X-Goog-Upload-Command: start, X-Goog-Upload-Header-Content-Length /
// -Content-Type, body {file:{display_name}}; upload URL returned in
// the x-goog-upload-url response header; bytes POSTed there with
// X-Goog-Upload-Offset: 0 + X-Goog-Upload-Command: upload, finalize;
// response {file:{name,uri,mimeType,state}}; GET /v1beta/{name}
// polls state (PROCESSING -> ACTIVE/FAILED); DELETE /v1beta/{name}
// removes it (files otherwise auto-expire in 48h).
//
// Gate/default-safe: exact-'1' GEMINI_FILES_API_ENABLED only; absent
// = caller keeps the previous provider_too_large verdict byte-for-
// byte. $0: same free-tier GEMINI_API_KEY (name only here; the value
// travels solely in the x-goog-api-key header, never in a URL, log,
// return value, or error). The server-returned upload URL is a
// capability: host-validated, never returned/logged, and the API key
// is NOT sent to it.
import { readBoundedJsonBody } from './security.mjs';
import { normalizeGeminiMimeType } from './telegram-media-prompt.mjs';

export const GEMINI_INLINE_MAX_BYTES = 14 * 1024 * 1024;
// Caller-side ceiling stays the Telegram safe-download cap; the Files
// API itself accepts far more, but this leg must not become a way to
// analyze bytes the bridge never agreed to download.
export const GEMINI_FILES_MAX_BYTES = Math.floor(19.5 * 1024 * 1024);
export const LIVE_GEMINI_VISION_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-3.1-flash-lite-preview',
  'gemini-3-flash-preview',
]);
const ALLOWED_MODELS = new Set(LIVE_GEMINI_VISION_MODELS);
const API_BASE = 'https://generativelanguage.googleapis.com';
const FILE_NAME_RE = /^files\/[A-Za-z0-9._-]{1,128}$/;

export function isGeminiFilesApiEnabled(env = {}) {
  return env?.GEMINI_FILES_API_ENABLED === '1';
}

function fail(status, reason, extra = {}) {
  return { text: null, provider: 'gemini-files', status, reason, ...extra };
}

function validUploadUrl(raw) {
  try {
    const url = new URL(String(raw ?? ''));
    return url.protocol === 'https:'
      && (!url.port || url.port === '443')
      && url.hostname === 'generativelanguage.googleapis.com'
      && !url.username && !url.password ? url.toString() : null;
  } catch { return null; }
}
function validFileUri(raw) {
  try {
    const url = new URL(String(raw ?? ''));
    return url.protocol === 'https:'
      && (!url.port || url.port === '443')
      && url.hostname === 'generativelanguage.googleapis.com'
      && !url.username && !url.password
      && /^\/v1beta\/files\/[A-Za-z0-9._-]{1,128}$/.test(url.pathname)
      ? url.toString() : null;
  } catch { return null; }
}

// env: {GEMINI_API_KEY, GEMINI_FILES_API_ENABLED, GEMINI_VISION_MODEL?}
// opts: {fetchImpl, models, sleep, pollAttempts, pollDelayMs,
//        timeoutMs} — injectable for mock-fetch tests; live proof is a
// post-deploy synthetic 15MiB canary (not claimed here).
export async function callGeminiFilesDetailed(env = {}, bytes, mimeType, prompt, opts = {}) {
  if (!isGeminiFilesApiEnabled(env)) return fail('not_configured', 'GEMINI_FILES_API_ENABLED_missing');
  if (!env.GEMINI_API_KEY) return fail('not_configured', 'GEMINI_API_KEY_missing');
  if (!bytes?.byteLength) return fail('failed', 'empty_bytes');
  if (bytes.byteLength <= GEMINI_INLINE_MAX_BYTES) return fail('unsupported', 'use_inline_path');
  if (bytes.byteLength > GEMINI_FILES_MAX_BYTES) return fail('unsupported', 'provider_too_large');
  const cleanMime = normalizeGeminiMimeType(mimeType);
  if (!cleanMime) return fail('unsupported', 'unsupported_mime');
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return fail('failed', 'fetch_unavailable');
  const sleep = opts.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const timeoutMs = Math.max(1000, Math.min(120_000, Math.trunc(opts.timeoutMs) || 60_000));
  const pollAttempts = Math.max(1, Math.min(12, Math.trunc(opts.pollAttempts) || 6));
  const pollDelayMs = Math.max(0, Math.min(10_000, Math.trunc(opts.pollDelayMs ?? 2000)));
  const headers = { 'x-goog-api-key': env.GEMINI_API_KEY };
  const deleteReserveMs = Math.min(10_000, Math.max(500, Math.floor(timeoutMs * 0.2)));
  const workDeadlineMs = Date.now() + Math.max(250, timeoutMs - deleteReserveMs);
  const remainingMs = () => workDeadlineMs - Date.now();
  const stepSignal = () => {
    const rem = remainingMs();
    return rem > 0 ? AbortSignal.timeout(rem) : null;
  };
  let fileName = null;
  try {
    // 1) Resumable-upload session start (metadata only).
    const startSig = stepSignal();
    if (!startSig) return fail('failed', 'timeout');
    const start = await fetchImpl(`${API_BASE}/upload/v1beta/files`, {
      method: 'POST', redirect: 'manual', signal: startSig,
      headers: {
        ...headers, 'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(bytes.byteLength),
        'x-goog-upload-header-content-type': cleanMime,
      },
      body: JSON.stringify({ file: { display_name: 'bridge-telegram-media' } }),
    }).catch(() => null);
    if (!start?.ok || start.status >= 300) {
      try { await start?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
      return fail('failed', start ? `files_upload_start_http_${start.status}` : (remainingMs() <= 0 ? 'timeout' : 'files_upload_start_network'));
    }
    const uploadUrl = validUploadUrl(start.headers?.get?.('x-goog-upload-url'));
    try { await start.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
    if (!uploadUrl) return fail('failed', 'files_upload_url_invalid');

    // 2) Upload + finalize the bytes (no API key on this request).
    const uploadSig = stepSignal();
    if (!uploadSig) return fail('failed', 'timeout');
    const uploaded = await fetchImpl(uploadUrl, {
      method: 'POST', redirect: 'manual', signal: uploadSig,
      headers: {
        'content-length': String(bytes.byteLength),
        'x-goog-upload-offset': '0',
        'x-goog-upload-command': 'upload, finalize',
      },
      body: bytes,
    }).catch(() => null);
    if (!uploaded?.ok || uploaded.status >= 300) {
      try { await uploaded?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
      return fail('failed', uploaded ? `files_upload_http_${uploaded.status}` : (remainingMs() <= 0 ? 'timeout' : 'files_upload_network'));
    }
    let file = (await readBoundedJsonBody(uploaded, 262_144).catch(() => null))?.file ?? null;
    if (file && FILE_NAME_RE.test(String(file.name ?? ''))) {
      fileName = file.name;
    }
    if (!file || !fileName || !validFileUri(file.uri)) {
      return fail('failed', 'files_upload_response_invalid');
    }

    // 3) Bounded ACTIVE poll (video/PDF processing is async).
    for (let attempt = 0; file.state !== 'ACTIVE'; attempt += 1) {
      if (file.state === 'FAILED') return fail('failed', 'files_processing_failed');
      if (remainingMs() <= 0) return fail('failed', 'timeout');
      if (attempt >= pollAttempts) return fail('failed', 'files_processing_timeout');
      if (pollDelayMs) {
        const waitMs = Math.min(pollDelayMs, remainingMs());
        if (waitMs <= 0) return fail('failed', 'timeout');
        await sleep(waitMs);
      }
      const pollSig = stepSignal();
      if (!pollSig) return fail('failed', 'timeout');
      const polled = await fetchImpl(`${API_BASE}/v1beta/${fileName}`, {
        method: 'GET', redirect: 'manual', signal: pollSig, headers,
      }).catch(() => null);
      if (!polled?.ok || polled.status >= 300) {
        try { await polled?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
        return fail('failed', polled ? `files_poll_http_${polled.status}` : (remainingMs() <= 0 ? 'timeout' : 'files_poll_network'));
      }
      file = await readBoundedJsonBody(polled, 262_144).catch(() => null);
      if (!file || !FILE_NAME_RE.test(String(file.name ?? '')) || !validFileUri(file.uri)) {
        return fail('failed', 'files_poll_response_invalid');
      }
    }

    // 4) generateContent referencing the uploaded file; model
    // fallback contract (400/404/429/503 -> next model).
    const rawConfigured = typeof env.GEMINI_VISION_MODEL === 'string'
      ? env.GEMINI_VISION_MODEL.trim() : null;
    const configured = rawConfigured && ALLOWED_MODELS.has(rawConfigured) ? rawConfigured : null;
    const requestedModels = Array.isArray(opts.models) && opts.models.length
      ? opts.models.map(m => String(m ?? '').trim()).filter(m => ALLOWED_MODELS.has(m))
      : [configured, ...LIVE_GEMINI_VISION_MODELS].filter(Boolean);
    const models = [...new Set(requestedModels)];
    if (!models.length) return fail('failed', 'no_allowed_model');
    let lastReason = 'request_failed';
    for (const model of models) {
      const genSig = stepSignal();
      if (!genSig) return fail('failed', 'timeout');
      const res = await fetchImpl(`${API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', redirect: 'manual', signal: genSig,
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [
            { text: String(prompt ?? '') },
            { fileData: { mimeType: cleanMime, fileUri: file.uri } },
          ] }],
          generationConfig: { temperature: 0, maxOutputTokens: 4096 },
        }),
      }).catch(() => null);
      if (!res?.ok || res.status >= 300) {
        lastReason = res ? `http_${res.status}` : (remainingMs() <= 0 ? 'timeout' : 'network_error');
        try { await res?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
        if (!res && remainingMs() <= 0) return fail('failed', 'timeout', { model });
        if (res && [400, 404, 429, 503].includes(res.status)) continue;
        return fail('failed', lastReason, { model });
      }
      const json = await readBoundedJsonBody(res, 1_048_576).catch(() => null);
      const text = String(json?.candidates?.[0]?.content?.parts
        ?.map(part => part?.text).filter(Boolean).join('\n') ?? '').trim().slice(0, 12000);
      if (text) return { text, provider: 'gemini-files', model, status: 'succeeded' };
      lastReason = json?.promptFeedback?.blockReason ? 'blocked' : 'empty_output';
    }
    return fail('failed', lastReason);
  } catch (error) {
    return fail('failed', error?.name === 'TimeoutError' ? 'timeout' : 'network_error');
  } finally {
    // Best-effort delete: uploaded user media must not linger for the
    // 48h auto-expire when we can remove it now. Failure is silent —
    // it must never mask the analysis verdict.
    if (fileName) {
      try {
        const res = await fetchImpl(`${API_BASE}/v1beta/${fileName}`, {
          method: 'DELETE', redirect: 'manual', headers,
          signal: AbortSignal.timeout(Math.max(1000, deleteReserveMs)),
        });
        try { await res?.body?.cancel?.(); } catch { /* non-fatal: stream cancel cleanup */ }
      } catch { /* non-fatal: best-effort temporary Gemini file deletion */ }
    }
  }
}
