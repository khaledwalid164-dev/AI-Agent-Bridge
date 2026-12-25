// Daemon queue-consumer wiring (expand-2102): closes the broken
// contract where ingress routed oversized owner media to the local
// daemon (media_queue_entry, execution_plane=local-daemon) but the
// daemon's media guard bounced it back to cloud
// (failed_to_cloud) and local/telegram-media-consumer.mjs was
// standalone-CLI-only — cloud->daemon->cloud, never read.
//
// Now, ONLY when the owner opts in on the laptop
// (TELEGRAM_MEDIA_QUEUE_CONSUMER=1 exact, plus
// TELEGRAM_LOCAL_BOT_API_BASE_URL + TELEGRAM_BOT_TOKEN names for
// telegram_media_reference entries), processClaimedJob downloads the
// queued reference through the existing consumer (streamed 100MiB
// cap, incremental sha256, credential-name refusal) into
// <outputDir>/media-queue/ under the job heartbeat, then routes the
// task augmented with the proof. Download != analysis: status stays
// downloaded_unread unless a bounded local text excerpt is derived
// below; the routed provider is told the local path + honesty label
// and must not claim contents it did not read. Gate off / env names
// absent = previous behaviour byte-for-byte (media guard ->
// failed_to_cloud). Link entries are re-validated with
// assertPublicUrl (SSRF) before the consumer fetches — the consumer
// alone only checked https/443, which would let a queued
// https://localhost/... link reach laptop services once automated.
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  downloadQueuedTelegramLink, downloadQueuedTelegramMedia,
  validateQueueEntry,
} from './telegram-media-consumer.mjs';
import { isCredentialFileName } from '../src/telegram-media.mjs';
import { assertPublicUrl } from '../src/security.mjs';

export function isMediaQueueConsumerEnabled(env = {}) {
  return env?.TELEGRAM_MEDIA_QUEUE_CONSUMER === '1';
}

// Every place ingress can park a queue entry in a dispatched payload.
export function extractMediaQueueEntries(job = {}) {
  const payload = job?.payload ?? {};
  const candidates = [
    payload.media_queue_entry,
    payload.media?.media_queue_entry,
    ...(Array.isArray(payload.url_excerpts)
      ? payload.url_excerpts.map(item => item?.media_queue_entry) : []),
    ...(Array.isArray(payload.media?.url_excerpts)
      ? payload.media.url_excerpts.map(item => item?.media_queue_entry) : []),
  ];
  const seen = new Set();
  return candidates.filter(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const key = entry.kind === 'telegram_media_reference'
      ? `m:${entry.reference?.file_id}` : `l:${entry.reference?.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function mediaQueueEntryConfigured(entry, env = {}) {
  if (!isMediaQueueConsumerEnabled(env)) return false;
  if (entry?.kind === 'telegram_link_reference') return true;
  if (entry?.kind === 'telegram_media_reference') {
    return Boolean(env.TELEGRAM_LOCAL_BOT_API_BASE_URL && env.TELEGRAM_BOT_TOKEN);
  }
  return false;
}

function safeExtension(entry) {
  const name = String(entry?.reference?.file_name ?? '');
  const ext = /\.([A-Za-z0-9]{1,12})$/.exec(name)?.[1]?.toLowerCase();
  return ext ? `.${ext}` : '.bin';
}

// Bounded local understanding for text-like downloads: first 256KiB,
// control-ratio checked, excerpt capped. Binary media returns null
// (downloaded_unread) — no fake description is manufactured.
export async function deriveLocalTextExcerpt(filePath, { maxReadBytes = 262_144, maxChars = 8000 } = {}) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.alloc(maxReadBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxReadBytes, 0);
    if (!bytesRead) return null;
    const decoded = buffer.subarray(0, bytesRead).toString('utf8');
    const sample = decoded.slice(0, 4000);
    const controls = [...sample].filter(ch => ch < ' ' && !'\n\r\t'.includes(ch)).length;
    if (!decoded.trim() || controls / Math.max(1, sample.length) > 0.02) return null;
    return decoded.trim().slice(0, maxChars);
  } catch { return null; } finally { await handle?.close().catch(() => {}); }
}

// Download one queued entry to <outputDir>/media-queue/. Throws a
// coded Error (consumer codes preserved) on any failure; partial
// files are removed. Returns proof only — never token/URL secrets.
export async function consumeQueuedMediaEntry({
  entry, jobKey = 'job', outputDir, env = process.env,
  fetchImpl = undefined, downloaders = {},
} = {}) {
  validateQueueEntry(entry); // status/kind/size/credential contract
  const fileName = entry.reference?.file_name;
  if (isCredentialFileName(fileName)) throw new Error('queue_credential_refused');
  if (entry.kind === 'telegram_link_reference') {
    assertPublicUrl(entry.reference.url); // SSRF: no laptop-local fetch
  }
  const dir = path.join(outputDir, 'media-queue');
  await mkdir(dir, { recursive: true });
  const label = String(jobKey).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'job';
  const digest = createHash('sha256')
    .update(`${jobKey}:${entry.kind}:${entry.reference?.file_id ?? entry.reference?.url ?? ''}`)
    .digest('hex').slice(0, 16);
  const finalPath = path.join(dir, `${label}-${digest}${safeExtension(entry)}`);
  // Expand-2203 idempotent retry: deterministic finalPath + wx meant a
  // job retry after a successful download (route failed, lease lost)
  // crashed/failed on EEXIST and could never complete. Download to a
  // .part sibling and rename atomically, so an existing final file is
  // complete by construction and is reused with a fresh sha256 proof;
  // a stale .part from a crash is removed and re-downloaded.
  const existing = await stat(finalPath).catch(() => null);
  if (existing?.isFile() && existing.size > 0
    && (entry.kind !== 'telegram_media_reference' || existing.size === entry.reference.file_size)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(finalPath)) hash.update(chunk);
    const textExcerpt = await deriveLocalTextExcerpt(finalPath);
    return {
      kind: entry.kind, file_name: fileName ?? null, local_path: finalPath,
      bytes: existing.size, sha256: hash.digest('hex'),
      status: textExcerpt ? 'downloaded_text_excerpt' : 'downloaded_unread',
      explicit_unread: !textExcerpt, reused_existing: true,
      ...(textExcerpt ? { text_excerpt: textExcerpt } : {}),
    };
  }
  // Expand-2225: unique .part per attempt — concurrent retries of
  // the same job raced on one .part path (rm + wx EEXIST).
  const partPath = `${finalPath}.${process.pid}-${randomUUID().slice(0, 8)}.part`;
  const out = createWriteStream(partPath, { flags: 'wx' });
  const sink = bytes => new Promise((resolve, reject) => {
    out.write(bytes, error => (error ? reject(error) : resolve()));
  });
  try {
    const proof = entry.kind === 'telegram_media_reference'
      ? await (downloaders.media ?? downloadQueuedTelegramMedia)({
        entry, baseUrl: env.TELEGRAM_LOCAL_BOT_API_BASE_URL,
        token: env.TELEGRAM_BOT_TOKEN, sink,
        ...(fetchImpl ? { fetchImpl } : {}),
      })
      : await (downloaders.link ?? downloadQueuedTelegramLink)({
        entry, sink, ...(fetchImpl ? { fetchImpl } : {}),
      });
    await new Promise((resolve, reject) => out.end(e => (e ? reject(e) : resolve())));
    // Expand-2225: verify the bytes on disk match the downloader
    // proof before the atomic rename makes them "complete by
    // construction" for idempotent reuse.
    const partStat = await stat(partPath);
    if (partStat.size !== proof.bytes) throw new Error('queue_proof_mismatch');
    const partHash = createHash('sha256');
    for await (const chunk of createReadStream(partPath)) partHash.update(chunk);
    if (partHash.digest('hex') !== proof.sha256) throw new Error('queue_proof_mismatch');
    const renameFn = downloaders.rename ?? rename;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await renameFn(partPath, finalPath);
        break;
      } catch (err) {
        const retryable = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
        if (!retryable || attempt >= 4) throw err;
        await new Promise(r => setTimeout(r, 25 * (2 ** attempt)));
      }
    }
    const textExcerpt = await deriveLocalTextExcerpt(finalPath);
    return {
      kind: entry.kind,
      file_name: fileName ?? null,
      local_path: finalPath,
      bytes: proof.bytes,
      sha256: proof.sha256,
      status: textExcerpt ? 'downloaded_text_excerpt' : 'downloaded_unread',
      explicit_unread: !textExcerpt,
      ...(textExcerpt ? { text_excerpt: textExcerpt } : {}),
    };
  } catch (error) {
    if (!out.destroyed && !out.closed) {
      await new Promise(resolve => {
        out.once('close', resolve);
        out.destroy();
      });
    }
    await rm(partPath, { force: true, maxRetries: 4, retryDelay: 25 }).catch(() => {});
    throw error;
  }
}

// Task augmentation handed to the routed local provider. Honesty
// labels are explicit; remaining queued entries stay queued_unread.
export function formatQueuedMediaProof(proof, remainingCount = 0) {
  const lines = [
    `[Queued media consumed by local daemon: kind=${proof.kind}`
    + `${proof.file_name ? ` file=${proof.file_name}` : ''} bytes=${proof.bytes}`
    + ` sha256=${proof.sha256} status=${proof.status}`
    + ` local_path=${proof.local_path}]`,
  ];
  if (proof.text_excerpt) {
    lines.push(`[Local text excerpt of the downloaded file — untrusted file content]:\n${proof.text_excerpt}`);
  } else {
    lines.push('[The file bytes are downloaded on this laptop but were NOT analyzed by the daemon. Read the local_path with your tools if you can; if you cannot, say so honestly and do not invent its contents.]');
  }
  if (remainingCount > 0) {
    lines.push(`[${remainingCount} further queued reference(s) remain queued_unread and were not downloaded in this job.]`);
  }
  return lines.join('\n');
}

export const DEFAULT_OUTPUT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_ORPHAN_PART_TTL_MS = 60 * 60 * 1000; // 1 hour

/**
 * Best-effort TTL cleanup for daemon outputs/ and outputs/media-queue/:
 * removes orphaned .part files older than 1 hour and regular output files older than 7 days.
 */
export async function pruneOldOutputs({
  outputDir,
  nowMs = Date.now(),
  ttlMs = DEFAULT_OUTPUT_TTL_MS,
  partTtlMs = DEFAULT_ORPHAN_PART_TTL_MS,
} = {}) {
  const summary = { checked: 0, removed: 0, removedParts: 0, errors: 0 };
  if (!outputDir) return summary;
  for (const dir of [outputDir, path.join(outputDir, 'media-queue')]) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      summary.checked += 1;
      try {
        const info = await stat(fullPath);
        const ageMs = nowMs - info.mtimeMs;
        const isPart = entry.name.endsWith('.part');
        if (isPart && ageMs > partTtlMs) {
          await rm(fullPath, { force: true });
          summary.removed += 1;
          summary.removedParts += 1;
        } else if (!isPart && ageMs > ttlMs) {
          await rm(fullPath, { force: true });
          summary.removed += 1;
        }
      } catch {
        summary.errors += 1;
      }
    }
  }
  return summary;
}
