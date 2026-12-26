// Laptop consumer for queued Telegram media/link references
// (src/telegram-media.mjs contract). Runs ONLY on the owner's laptop
// against a self-hosted Local Bot API Server (cloud getFile caps at
// 20MB; the local server lifts it). Streams in bounded chunks with a
// hard 100MiB streamed cap + incremental sha256; the whole file is
// never buffered. The bot token (env TELEGRAM_BOT_TOKEN, name only
// in docs/queue entries) is used solely to build Bot API URLs and is
// never logged, returned, or embedded in errors. Downloading proves
// bytes only — analysis is a separate later step; until both happen
// the reference remains explicit_unread.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TELEGRAM_QUEUE_CHUNK_BYTES, TELEGRAM_REFERENCE_MAX_BYTES,
  buildTelegramLinkQueueEntry, isCredentialFileName,
} from '../src/telegram-media.mjs';
import { assertPublicUrl } from '../src/security.mjs';

export function chunkPlan(totalBytes, chunkBytes = TELEGRAM_QUEUE_CHUNK_BYTES) {
  const total = Number(totalBytes); const chunk = Number(chunkBytes);
  if (!Number.isFinite(total) || total < 0 || total > TELEGRAM_REFERENCE_MAX_BYTES) throw new Error('queue_size_out_of_range');
  if (!Number.isFinite(chunk) || chunk <= 0 || chunk > 16 * 1024 * 1024) throw new Error('queue_chunk_out_of_range');
  const plan = [];
  for (let offset = 0; offset < total; offset += chunk) plan.push({ offset, length: Math.min(chunk, total - offset) });
  return plan;
}

export function validateQueueEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new Error('queue_entry_invalid');
  if (entry.status !== 'queued_unread' || entry.explicit_unread !== true) throw new Error('queue_entry_not_unread');
  if (entry.kind === 'telegram_media_reference') {
    const ref = entry.reference ?? {};
    if (!ref.file_id || typeof ref.file_id !== 'string') throw new Error('queue_file_id_missing');
    if (!Number.isFinite(ref.file_size) || ref.file_size <= 0 || ref.file_size > TELEGRAM_REFERENCE_MAX_BYTES) throw new Error('queue_size_out_of_range');
    if (isCredentialFileName(ref.file_name)) throw new Error('queue_credential_refused');
    return entry;
  }
  if (entry.kind === 'telegram_link_reference') {
    if (!buildTelegramLinkQueueEntry({ url: entry.reference?.url })) throw new Error('queue_link_refused');
    try { assertPublicUrl(entry.reference.url); } catch { throw new Error('queue_link_refused'); }
    return entry;
  }
  throw new Error('queue_kind_unknown');
}

// Local Bot API base: https anywhere credential-free, or http only
// on loopback (the usual http://localhost:8081 local server).
export function assertLocalBotApiBase(baseUrl) {
  let u; try { u = new URL(String(baseUrl ?? '')); } catch { throw new Error('local_bot_api_base_invalid'); }
  if (u.username || u.password) throw new Error('local_bot_api_base_invalid');
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(u.hostname.toLowerCase());
  if (u.protocol === 'https:' || (u.protocol === 'http:' && loopback)) return u.toString().replace(/\/+$/, '');
  throw new Error('local_bot_api_base_invalid');
}

async function streamBody(response, { maxBytes, chunkBytes, sink }) {
  if (!response?.ok || !response.body?.getReader) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error('queue_download_failed');
  }
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response?.body?.cancel?.().catch(() => {});
    throw new Error('queue_stream_over_cap');
  }
  const reader = response.body.getReader();
  const hash = createHash('sha256');
  let total = 0; let pending = new Uint8Array(0);
  const emit = async (bytes) => { hash.update(bytes); await sink(bytes, total); total += bytes.byteLength; };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      if (total + pending.byteLength + value.byteLength > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('queue_stream_over_cap'); }
      let buf = value;
      if (pending.byteLength) { buf = new Uint8Array(pending.byteLength + value.byteLength); buf.set(pending); buf.set(value, pending.byteLength); }
      let at = 0;
      while (buf.byteLength - at >= chunkBytes) { await emit(buf.subarray(at, at + chunkBytes)); at += chunkBytes; }
      pending = buf.slice(at);
    }
    if (pending.byteLength) await emit(pending);
  } finally { reader.releaseLock?.(); }
  return { bytes: total, sha256: hash.digest('hex') };
}

const DEFAULT_FETCH_TIMEOUT_MS = 20_000;

export function isSafeTelegramFilePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return false;
  if (/[\0\\?#]/.test(rawPath)) return false;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return false;
  }
  if (/[\0\\]/.test(decoded)) return false;
  for (const candidate of [rawPath, decoded]) {
    const trimmed = candidate.replace(/^\/+/, '');
    if (!trimmed) return false;
    const segments = trimmed.split('/');
    if (segments.some(seg => seg === '..' || seg === '.')) return false;
    const normalized = path.posix.normalize(trimmed);
    if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
      return false;
    }
  }
  return true;
}

export async function downloadQueuedTelegramMedia({ entry, baseUrl, token, fetchImpl = fetch, sink, chunkBytes = TELEGRAM_QUEUE_CHUNK_BYTES, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  validateQueueEntry(entry);
  if (entry.kind !== 'telegram_media_reference') throw new Error('queue_kind_unknown');
  if (!token || typeof token !== 'string') throw new Error('telegram_bot_token_missing');
  if (typeof sink !== 'function') throw new Error('queue_sink_missing');
  chunkPlan(entry.reference.file_size, chunkBytes);
  const base = assertLocalBotApiBase(baseUrl);
  const metaRes = await fetchImpl(`${base}/bot${token}/getFile?file_id=${encodeURIComponent(entry.reference.file_id)}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  let meta = null;
  if (metaRes?.ok) {
    meta = await metaRes.json().catch(() => null);
  } else {
    await metaRes?.body?.cancel?.().catch(() => {});
  }
  const filePath = meta?.result?.file_path;
  if (!meta?.ok || !isSafeTelegramFilePath(filePath)) throw new Error('queue_getfile_failed');
  const res = await fetchImpl(`${base}/file/bot${token}/${filePath.replace(/^\/+/, '')}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
  const proof = await streamBody(res, { maxBytes: TELEGRAM_REFERENCE_MAX_BYTES, chunkBytes, sink });
  if (proof.bytes !== entry.reference.file_size) throw new Error('queue_size_mismatch');
  return { ...proof, status: 'downloaded_unread', explicit_unread: true };
}

export async function downloadQueuedTelegramLink({ entry, fetchImpl = fetch, sink, chunkBytes = TELEGRAM_QUEUE_CHUNK_BYTES, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS } = {}) {
  validateQueueEntry(entry);
  if (entry.kind !== 'telegram_link_reference') throw new Error('queue_kind_unknown');
  if (typeof sink !== 'function') throw new Error('queue_sink_missing');
  let current = entry.reference.url;
  for (let hop = 0; hop <= 3; hop += 1) {
    if (!buildTelegramLinkQueueEntry({ url: current })) throw new Error('queue_link_refused');
    // wave-0040: SSRF-check EVERY hop, not only the initial URL — a
    // public URL redirecting to 127.0.0.1/localhost must be refused
    // before fetch, or queued links read laptop-local services.
    try { current = assertPublicUrl(current); } catch { throw new Error('queue_link_refused'); }
    const res = await fetchImpl(current, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }).catch(() => null);
    if (res && [301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers?.get?.('location');
      await res?.body?.cancel?.().catch(() => {});
      if (!location || hop === 3) throw new Error('queue_redirect_limit');
      current = new URL(location, current).toString();
      continue;
    }
    const proof = await streamBody(res, { maxBytes: TELEGRAM_REFERENCE_MAX_BYTES, chunkBytes, sink });
    return { ...proof, status: 'downloaded_unread', explicit_unread: true };
  }
  throw new Error('queue_redirect_limit');
}

// CLI (laptop only): node local/telegram-media-consumer.mjs <queue.json> <out-file>
// Env names: TELEGRAM_LOCAL_BOT_API_BASE_URL, TELEGRAM_BOT_TOKEN.
async function main(argv) {
  const [queuePath, outPath] = argv;
  if (!queuePath || !outPath) throw new Error('usage: telegram-media-consumer.mjs <queue.json> <out-file>');
  if (isCredentialFileName(outPath.split(/[\\/]/).at(-1))) throw new Error('queue_credential_refused');
  const entry = validateQueueEntry(JSON.parse(await readFile(queuePath, 'utf8')));
  const out = createWriteStream(outPath, { flags: 'wx' });
  const sink = (bytes) => new Promise((resolve, reject) => out.write(bytes, (e) => (e ? reject(e) : resolve())));
  try {
    const proof = entry.kind === 'telegram_media_reference'
      ? await downloadQueuedTelegramMedia({ entry, baseUrl: process.env.TELEGRAM_LOCAL_BOT_API_BASE_URL, token: process.env.TELEGRAM_BOT_TOKEN, sink })
      : await downloadQueuedTelegramLink({ entry, sink });
    await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
    console.log(JSON.stringify(proof));
  } catch (error) { out.destroy(); throw error; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => { console.error(String(error?.message || error)); process.exitCode = 1; });
}
