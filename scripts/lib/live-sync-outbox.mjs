// Extracted from scripts/agent-live-sync.mjs (Wave 35 modularization):
// Edge Chat Outbox, Cursor, Backoff, Quarantine, Secret Redaction & Replay Engine.
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withFileMutex } from './live-sync-mutex.mjs';
import { readVaultSecret } from './vault-secret.mjs';
import { readBoundedJsonBody } from '../../src/security.mjs';

export const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const DEFAULT_DPAPI_VAULT_PATH = 'E:\\AI-Workspace\\secrets\\master-keys.dpapi';
export const DEFAULT_STATE_DIR = process.env.BRIDGE_STATE_DIR ?? 'E:\\AI-Workspace\\state';
export const WORKSPACE_HEADER_RE = /^[A-Za-z0-9_-]{1,48}$/;
export const MAX_CURSOR_SCOPES = 50;
export const MAX_SEEN_EPOCHS = 32;
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const outboxTransientStreaks = new Map();
let cachedDpapiEdgeToken = null;
let cachedDpapiEdgeAttempted = false;
let cachedDpapiEdgeUrl = null;
let cachedDpapiEdgeUrlAttempted = false;

export async function safeReadText(filePath, fallback = '', { maxBytes = 1_048_576, fromTail = false } = {}) {
  try {
    const { open, stat } = await import('node:fs/promises');
    const info = await stat(filePath);
    if (info.size <= maxBytes) return await readFile(filePath, 'utf8');
    const fh = await open(filePath, 'r');
    try {
      const len = Math.min(maxBytes, info.size);
      const buf = Buffer.alloc(len);
      const pos = fromTail ? info.size - len : 0;
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await fh.close().catch(() => {});
    }
  } catch {
    return fallback;
  }
}

export async function atomicWriteAndRename(target, content, { renameFile = rename, platform = process.platform, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, 'utf8');
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFile(tmp, target);
      return;
    } catch (err) {
      if (platform !== 'win32' || !RENAME_RETRY_CODES.has(err?.code) || attempt >= 5) {
        await unlink(tmp).catch(() => {});
        throw err;
      }
      await wait(15 * (attempt + 1));
    }
  }
}

const graphemeSegmenter = typeof Intl?.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

export function truncateUnicodeSafe(raw, maxLen = 800) {
  const safe = String(raw ?? '').toWellFormed();
  const limit = Math.max(0, Math.floor(Number(maxLen) || 0));
  if (safe.length <= limit) return { text: safe, truncated: false };
  const segments = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(safe), s => s.segment)
    : Array.from(safe);
  let out = '';
  for (const seg of segments) {
    if (out.length + seg.length > limit) {
      return { text: out, truncated: true };
    }
    out += seg;
  }
  return { text: out, truncated: false };
}

export function redactSecrets(raw) {
  return String(raw ?? '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|nvapi-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|cpat_[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._-]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/gi, '[REDACTED]')
    .replace(/("(?:api[_-]?key|token|secret|password|pin)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .replace(/\b((?:[A-Za-z0-9_]+_)?(?:api[_-]?key|token|secret|password|pin)\s*=\s*)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s,;]+)/gi, '$1[REDACTED]');
}

export function sanitizeChatText(raw, maxLen = 800) {
  const cleaned = redactSecrets(
    String(raw ?? '')
      .toWellFormed()
      .replace(/[\x00-\x1F\x7F]+/g, ' ')
      .replace(/`/g, "'"),
  ).trim();
  return truncateUnicodeSafe(cleaned, maxLen).text;
}

export const VALID_CHAT_STATUSES = new Set(['open', 'discuss', 'propose', 'agree', 'fixed', 'resolved']);
export const CHAT_ENTRY_LINE_RE = /^\s*-\s+\[(\d{4}-\d{2}-\d{2}T[^\]]+)\]\s+\[([^\]]+)\]/;
const MAX_OUTBOX_RETRIES = 50;
const PERMANENT_OUTBOX_STATUSES = new Set([400, 404, 409, 410, 422]);

function isTransientOutboxStatus(status) {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export function resolveOutboxDestination(edge, env = process.env) {
  const serviceUrl = String(edge?.baseUrl || '').trim();
  let serviceOrigin = '';
  if (serviceUrl) {
    try { serviceOrigin = new URL(serviceUrl).origin; } catch {}
  }
  const workspace = String(env?.BRIDGE_WORKSPACE_ID || '').trim();
  const streamId = `${serviceUrl}\0${workspace || 'project'}`;
  return { serviceOrigin, serviceUrl, workspace, streamId };
}

export function extractPinnedOutboxDestination(payload) {
  const d = payload?._outbox_dest;
  if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
  const serviceOrigin = typeof d.serviceOrigin === 'string' ? d.serviceOrigin.trim() : '';
  const serviceUrl = typeof d.serviceUrl === 'string' ? d.serviceUrl.trim() : serviceOrigin;
  const workspace = typeof d.workspace === 'string' ? d.workspace.trim() : '';
  const streamId = typeof d.streamId === 'string' ? d.streamId : `${serviceUrl}\0${workspace || 'project'}`;
  const messageId = typeof d.messageId === 'string' ? d.messageId : (payload?.id ? String(payload.id) : '');
  if (!serviceOrigin && !serviceUrl) return null;
  return { serviceOrigin, serviceUrl, workspace, streamId, messageId };
}

export function isMatchingOutboxDestination(pinned, current) {
  if (!pinned || !current) return false;
  if (pinned.serviceOrigin && current.serviceOrigin && pinned.serviceOrigin !== current.serviceOrigin) return false;
  if (pinned.serviceUrl && current.serviceUrl && pinned.serviceUrl !== current.serviceUrl) return false;
  if (pinned.workspace !== current.workspace) return false;
  if (pinned.streamId !== current.streamId) return false;
  return true;
}

export function buildEdgeChatHeaders(edge, env = process.env, contentTypeJson = false) {
  const headers = {
    authorization: `Bearer ${edge.token}`,
    ...(contentTypeJson ? { 'content-type': 'application/json' } : {}),
  };
  const explicitWorkspaceId = String(env?.BRIDGE_WORKSPACE_ID || '').trim();
  if (explicitWorkspaceId && WORKSPACE_HEADER_RE.test(explicitWorkspaceId)) {
    headers['x-bridge-workspace'] = explicitWorkspaceId;
  }
  return headers;
}

export function parseRetryAfterMs(headerVal, nowMs = Date.now()) {
  if (headerVal === null || headerVal === undefined) return null;
  const raw = String(headerVal).trim();
  if (!raw) return null;
  let ms = null;
  if (/^\d+$/.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    const parsedAt = Date.parse(raw);
    if (Number.isFinite(parsedAt)) ms = parsedAt - Number(nowMs);
  }
  if (ms === null || !Number.isFinite(ms)) return null;
  return Math.min(3_600_000, Math.max(1_000, Math.trunc(ms)));
}

export async function verifyChatSyncAck(res, expectedId = null) {
  if (!res?.ok) {
    return { ok: false, status: Number(res?.status) || 0, reason: `http_${Number(res?.status) || 0}` };
  }
  let data = null;
  try {
    data = await readBoundedJsonBody(res, 16_384);
  } catch {
    return { ok: false, status: Number(res?.status) || 200, reason: 'invalid_ack_json' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_payload' };
  }
  if (data.ok === false || Boolean(data.error)) {
    return { ok: false, status: Number(res.status) || 200, reason: String(data.error || 'ack_rejected').slice(0, 120) };
  }
  const expected = expectedId === null || expectedId === undefined ? '' : String(expectedId).trim();
  if (!expected) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'missing_expected_id' };
  }
  const ackId = data.id !== undefined && data.id !== null ? String(data.id).trim() : '';
  if (!ackId) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'missing_ack_id' };
  }
  if (ackId !== expected) {
    return { ok: false, status: Number(res?.status) || 200, reason: 'ack_id_mismatch' };
  }
  const validSeq = Number.isSafeInteger(data.seq) && data.seq >= 1;
  if (data.ok === true) {
    if (!validSeq) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_seq' };
    }
  } else {
    const legacyCompat = data.ok === undefined
      && typeof data.created_at === 'number'
      && typeof data.harness === 'string';
    if (!legacyCompat) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_contract' };
    }
    if (!validSeq) {
      return { ok: false, status: Number(res.status) || 200, reason: 'invalid_ack_seq' };
    }
  }
  return { ok: true, id: ackId, seq: data.seq };
}

export async function readCursorWithBackup(cursorPath) {
  let raw = '';
  let exists = true;
  try {
    raw = await readFile(cursorPath, 'utf8');
  } catch (err) {
    if (err?.code === 'EISDIR') throw err;
    exists = false;
  }
  if (exists && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { cursor: parsed, corrupt: false, restored: false, warning: '' };
      }
    } catch {}
    // Primary cursor file exists but is corrupt; restore last-known-good snapshot if available.
    try {
      const bakRaw = await readFile(`${cursorPath}.bak`, 'utf8');
      const bakParsed = JSON.parse(bakRaw);
      if (bakParsed && typeof bakParsed === 'object' && !Array.isArray(bakParsed)) {
        return { cursor: bakParsed, corrupt: true, restored: true, warning: 'cursor_corrupt_restored' };
      }
    } catch {}
    return { cursor: null, corrupt: true, restored: false, warning: 'cursor_corrupt_no_backup' };
  }

  // Primary cursor is missing or empty; restore from .bak if present.
  let bakRaw = '';
  let bakExists = true;
  try {
    bakRaw = await readFile(`${cursorPath}.bak`, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') bakExists = true;
    else bakExists = false;
  }
  if (bakExists) {
    try {
      const bakParsed = JSON.parse(bakRaw);
      if (bakParsed && typeof bakParsed === 'object' && !Array.isArray(bakParsed)) {
        return {
          cursor: bakParsed,
          corrupt: true,
          restored: true,
          warning: exists ? 'cursor_empty_restored' : 'cursor_missing_restored',
        };
      }
    } catch {}
    return {
      cursor: null,
      corrupt: true,
      restored: false,
      warning: exists ? 'cursor_empty_corrupt_backup' : 'cursor_missing_corrupt_backup',
    };
  }
  if (exists) {
    return { cursor: null, corrupt: true, restored: false, warning: 'cursor_empty_no_backup' };
  }
  return { cursor: null, corrupt: false, restored: false, warning: '' };
}

async function writeQuarantineAtomic(outboxPath, entries) {
  if (!entries.length) return;
  const qPath = `${outboxPath}.quarantine.jsonl`;
  await mkdir(path.dirname(qPath), { recursive: true });
  let existing = '';
  try {
    existing = await readFile(qPath, 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  await atomicWriteAndRename(qPath, `${existing}${prefix}${entries.join('\n')}\n`);
}

function getRetryAfterHeader(res) {
  const headers = res?.headers;
  if (typeof headers?.get === 'function') return headers.get('retry-after');
  if (headers && typeof headers === 'object') return headers['retry-after'] ?? headers['Retry-After'] ?? null;
  return null;
}

function legacyProofMatches(bindLegacyDest, currentDest) {
  if (!bindLegacyDest || typeof bindLegacyDest !== 'object' || Array.isArray(bindLegacyDest)) return false;
  if (typeof bindLegacyDest.serviceOrigin !== 'string' || typeof bindLegacyDest.workspace !== 'string') return false;
  return bindLegacyDest.serviceOrigin.trim() === String(currentDest?.serviceOrigin || '').trim()
    && bindLegacyDest.workspace.trim() === String(currentDest?.workspace || '').trim();
}

async function readBackoffMap(outboxPath) {
  const backoffPath = `${outboxPath}.backoff.json`;
  try {
    const raw = await readFile(backoffPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const entries = {};
    for (const [lane, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const nextAttemptAt = Number(value.next_attempt_at);
      if (!Number.isFinite(nextAttemptAt)) continue;
      entries[lane] = {
        next_attempt_at: nextAttemptAt,
        status: Number.isFinite(Number(value.status)) ? Number(value.status) : 0,
      };
    }
    return entries;
  } catch (err) {
    // Missing or corrupt backoff metadata falls back to an empty schedule.
    if (err?.code === 'ENOENT') return {};
    return {};
  }
}

async function writeBackoffMap(outboxPath, map) {
  const backoffPath = `${outboxPath}.backoff.json`;
  const entries = Object.entries(map || {}).filter(([, value]) => (
    value && Number.isFinite(Number(value.next_attempt_at))
  ));
  if (entries.length === 0) {
    try {
      await unlink(backoffPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return;
  }
  await mkdir(path.dirname(backoffPath), { recursive: true });
  await atomicWriteAndRename(backoffPath, `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`);
}

async function readLegacyMigrationLines(migrationPath) {
  try {
    const raw = await readFile(migrationPath, 'utf8');
    const seen = new Set();
    const lines = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line && line !== '0') continue;
      if (!line.trim() || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
    return lines;
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function writeLegacyMigrationLines(migrationPath, lines) {
  const unique = [];
  const seen = new Set();
  for (const line of lines) {
    if (typeof line !== 'string' || seen.has(line)) continue;
    seen.add(line);
    unique.push(line);
  }
  if (unique.length === 0) {
    try {
      await unlink(migrationPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    return;
  }
  await mkdir(path.dirname(migrationPath), { recursive: true });
  await atomicWriteAndRename(migrationPath, `${unique.join('\n')}\n`);
}

export function clearEdgeChatSyncCache() {
  cachedDpapiEdgeToken = null;
  cachedDpapiEdgeAttempted = false;
  cachedDpapiEdgeUrl = null;
  cachedDpapiEdgeUrlAttempted = false;
}

export function resolveLiveSyncOutboxPath(repoRoot, env = process.env) {
  if (env.BRIDGE_LIVE_SYNC_OUTBOX && String(env.BRIDGE_LIVE_SYNC_OUTBOX).trim()) {
    return path.resolve(env.BRIDGE_LIVE_SYNC_OUTBOX);
  }
  if (process.platform === 'win32' && path.resolve(repoRoot) === path.resolve(DEFAULT_ROOT)) {
    return path.join(DEFAULT_STATE_DIR, 'live-sync-outbox.jsonl');
  }
  return path.join(repoRoot, '.agents', 'live-sync-outbox.jsonl');
}

function readDpapiVaultValue(keyName, { env, vaultExists, activePlatform, autoDpapi, allowWhenExplicitUrl, readSecretImpl, cacheKey }) {
  if (activePlatform !== 'win32' || !vaultExists || env?.BRIDGE_AUTO_DPAPI === '0' || !(autoDpapi || allowWhenExplicitUrl)) {
    return '';
  }
  if (typeof readSecretImpl === 'function') {
    try {
      return String(readSecretImpl(keyName, { env }) || '').trim();
    } catch {
      return '';
    }
  }
  if (cacheKey === 'token') {
    if (!cachedDpapiEdgeAttempted) {
      cachedDpapiEdgeAttempted = true;
      try {
        cachedDpapiEdgeToken = String(readVaultSecret(keyName, { env }) || '').trim() || null;
      } catch {
        cachedDpapiEdgeToken = null;
      }
    }
    return cachedDpapiEdgeToken || '';
  }
  if (!cachedDpapiEdgeUrlAttempted) {
    cachedDpapiEdgeUrlAttempted = true;
    try {
      cachedDpapiEdgeUrl = String(readVaultSecret(keyName, { env }) || '').trim() || null;
    } catch {
      cachedDpapiEdgeUrl = null;
    }
  }
  return cachedDpapiEdgeUrl || '';
}

export function resolveEdgeChatSyncConfig(env = process.env, options = {}) {
  const explicitUrl = String(env?.BRIDGE_URL || env?.BRIDGE_WORKER_URL || '').trim().replace(/\/+$/, '');
  const autoDpapi = env?.BRIDGE_AUTO_DPAPI === '1';
  const vaultPath = String(options.vaultPath || env?.BRIDGE_DPAPI_VAULT || DEFAULT_DPAPI_VAULT_PATH);
  const vaultExists = typeof options.existsSyncImpl === 'function'
    ? options.existsSyncImpl(vaultPath)
    : existsSync(vaultPath);
  const activePlatform = options.platform ?? process.platform;
  // B07: never fall back to a hardcoded owner Workers URL; require explicit
  // BRIDGE_URL / BRIDGE_WORKER_URL in env or the owner's local DPAPI vault.
  let baseUrl = explicitUrl;
  if (!baseUrl && autoDpapi && vaultExists) {
    const vaultUrl = readDpapiVaultValue('BRIDGE_WORKER_URL', {
      env,
      vaultExists,
      activePlatform,
      autoDpapi,
      allowWhenExplicitUrl: false,
      readSecretImpl: options.readSecretImpl,
      cacheKey: 'url',
    });
    baseUrl = vaultUrl.replace(/\/+$/, '');
  }
  if (!baseUrl) return null;

  // Validate URL before reading/returning tokens so malformed vault entries fail closed.
  let normalizedBaseUrl = '';
  try {
    const parsed = new URL(baseUrl);
    if (parsed.username || parsed.password) return null;
    const isLoopbackHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !isLoopbackHttp) return null;
    normalizedBaseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }

  // N125: /chat/sync is master-only; the shared secret is daemon/internal
  // only and must never be presented as an external credential.
  let token = String(env?.BRIDGE_MASTER_TOKEN || '').trim();
  if (!token) {
    token = readDpapiVaultValue('BRIDGE_MASTER_TOKEN', {
      env,
      vaultExists,
      activePlatform,
      autoDpapi,
      allowWhenExplicitUrl: Boolean(explicitUrl),
      readSecretImpl: options.readSecretImpl,
      cacheKey: 'token',
    });
  }
  if (!token) return null;
  return { baseUrl: normalizedBaseUrl, token };
}

export function resolveChatFileRepo(activeRepo, primaryRepo) {
  const activeChat = path.join(activeRepo, '.agents', 'LIVE_CHAT.md');
  if (existsSync(activeChat)) return activeRepo;
  if (primaryRepo && primaryRepo !== activeRepo && existsSync(path.join(primaryRepo, '.agents', 'LIVE_CHAT.md'))) {
    return primaryRepo;
  }
  return activeRepo;
}

export function extractChatLineAuthorAndTs(line) {
  const m = CHAT_ENTRY_LINE_RE.exec(line);
  return m ? { ts: m[1], author: m[2].toLowerCase() } : { ts: '', author: '' };
}

export function normalizeSeenEpochs(list, excludeEpoch = null) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (!trimmed || trimmed === excludeEpoch || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.slice(-MAX_SEEN_EPOCHS);
}

export function readCursorScopeState(cursor, workspaceScope) {
  if (!cursor || typeof cursor !== 'object') {
    return { lastEdgeSeq: -1, cursorEpoch: null, seenEdgeIds: [], seenEpochs: [], hasScopeEntry: false };
  }
  const scopes = cursor.scopes && typeof cursor.scopes === 'object' ? cursor.scopes : null;
  if (scopes && Object.hasOwn(scopes, workspaceScope) && scopes[workspaceScope] && typeof scopes[workspaceScope] === 'object') {
    const entry = scopes[workspaceScope];
    return {
      lastEdgeSeq: Number.isFinite(entry.last_edge_seq) && entry.last_edge_seq >= 0 ? entry.last_edge_seq : -1,
      cursorEpoch: typeof entry.stream_epoch === 'string' && entry.stream_epoch.trim() ? entry.stream_epoch.trim() : null,
      seenEdgeIds: Array.isArray(entry.seen_edge_ids) ? entry.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0) : [],
      seenEpochs: normalizeSeenEpochs(entry.seen_epochs),
      hasScopeEntry: true,
    };
  }
  // Legacy single-scope cursor file compatibility.
  if (!cursor.workspace_scope || cursor.workspace_scope === workspaceScope) {
    return {
      lastEdgeSeq: Number.isFinite(cursor.last_edge_seq) && cursor.last_edge_seq >= 0 ? cursor.last_edge_seq : -1,
      cursorEpoch: typeof cursor.stream_epoch === 'string' && cursor.stream_epoch.trim() ? cursor.stream_epoch.trim() : null,
      seenEdgeIds: Array.isArray(cursor.seen_edge_ids) ? cursor.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0) : [],
      seenEpochs: normalizeSeenEpochs(cursor.seen_epochs),
      hasScopeEntry: Boolean(cursor.workspace_scope === workspaceScope),
    };
  }
  return { lastEdgeSeq: -1, cursorEpoch: null, seenEdgeIds: [], seenEpochs: [], hasScopeEntry: false };
}

export async function writeSyncCursorFast(agentsDir, harness, lastEntry, nowDate = new Date(), extra = {}) {
  const cursorPath = path.join(agentsDir, `.sync-cursor-${harness}.json`);
  const existingStat = await stat(cursorPath).catch(() => null);
  if (existingStat?.isDirectory()) {
    throw Object.assign(new Error(`Cursor path is a directory: ${path.basename(cursorPath)}`), { code: 'EISDIR' });
  }

  let payload = {};
  const loaded = await readCursorWithBackup(cursorPath);
  if (loaded.cursor) payload = loaded.cursor;
  let scopesEvicted = 0;

  const nowIso = nowDate.toISOString();
  if (lastEntry) {
    const { ts } = extractChatLineAuthorAndTs(lastEntry);
    payload.updated_at = nowIso;
    payload.last_entry = lastEntry;
    payload.last_ts = ts;
  }

  if (Number.isInteger(extra.entry_count) && extra.entry_count >= 0) {
    payload.entry_count = extra.entry_count;
  }

  const scopeKey = typeof extra.workspace_scope === 'string' && extra.workspace_scope.trim()
    ? extra.workspace_scope.trim()
    : '';
  const hasEdgeUpdate = Number.isFinite(extra.last_edge_seq)
    || (typeof extra.stream_epoch === 'string' && extra.stream_epoch.trim())
    || Array.isArray(extra.seen_edge_ids)
    || Array.isArray(extra.seen_epochs)
    || Boolean(extra.reset_epoch);

  if (hasEdgeUpdate) {
    const scopes = payload.scopes && typeof payload.scopes === 'object' ? { ...payload.scopes } : {};
    // Preserve any legacy top-level scope before updating a different scope.
    if (typeof payload.workspace_scope === 'string' && payload.workspace_scope.trim() && !Object.hasOwn(scopes, payload.workspace_scope)) {
      const legacySeenEpochs = normalizeSeenEpochs(payload.seen_epochs);
      scopes[payload.workspace_scope] = {
        ...(Number.isFinite(payload.last_edge_seq) && payload.last_edge_seq >= 0 ? { last_edge_seq: payload.last_edge_seq } : {}),
        ...(typeof payload.stream_epoch === 'string' && payload.stream_epoch.trim() ? { stream_epoch: payload.stream_epoch.trim() } : {}),
        ...(Array.isArray(payload.seen_edge_ids) ? { seen_edge_ids: payload.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0).slice(-200) } : {}),
        ...(legacySeenEpochs.length > 0 ? { seen_epochs: legacySeenEpochs } : {}),
        updated_at: typeof payload.updated_at === 'string' ? payload.updated_at : nowIso,
      };
    }

    const prevScope = scopeKey && Object.hasOwn(scopes, scopeKey)
      ? scopes[scopeKey]
      : (!scopeKey || !payload.workspace_scope || payload.workspace_scope === scopeKey ? payload : {});
    const prevEpoch = typeof prevScope?.stream_epoch === 'string' && prevScope.stream_epoch.trim() ? prevScope.stream_epoch.trim() : null;
    const prevSeq = Number.isFinite(prevScope?.last_edge_seq) && prevScope.last_edge_seq >= 0 ? prevScope.last_edge_seq : -1;
    const prevSeenEpochs = normalizeSeenEpochs(prevScope?.seen_epochs);
    const nextEpoch = typeof extra.stream_epoch === 'string' && extra.stream_epoch.trim() ? extra.stream_epoch.trim() : prevEpoch;
    // Reject late/replayed writes attempting to revert to a superseded epoch.
    if (prevEpoch && nextEpoch && nextEpoch !== prevEpoch && prevSeenEpochs.includes(nextEpoch)) {
      return { persisted: false, stale_epoch_ignored: true, path: cursorPath };
    }
    const epochChanged = Boolean(extra.reset_epoch) || Boolean(nextEpoch && prevEpoch && nextEpoch !== prevEpoch);
    const nextSeenEpochs = normalizeSeenEpochs([
      ...prevSeenEpochs,
      ...(Array.isArray(extra.seen_epochs) ? extra.seen_epochs : []),
      ...(prevEpoch && nextEpoch && nextEpoch !== prevEpoch ? [prevEpoch] : []),
    ], nextEpoch);

    let nextSeq = epochChanged ? 0 : Math.max(0, prevSeq);
    if (Number.isFinite(extra.last_edge_seq) && extra.last_edge_seq >= 0) {
      // Strictly monotonic within the same stream_epoch; reset only when stream_epoch changed.
      nextSeq = epochChanged ? extra.last_edge_seq : Math.max(prevSeq >= 0 ? prevSeq : 0, extra.last_edge_seq);
    }

    const nextSeen = Array.isArray(extra.seen_edge_ids)
      ? extra.seen_edge_ids.filter(v => typeof v === 'string' && v.length > 0).slice(-200)
      : (epochChanged ? [] : (Array.isArray(prevScope?.seen_edge_ids) ? prevScope.seen_edge_ids.slice(-200) : []));

    if (scopeKey) {
      scopes[scopeKey] = {
        last_edge_seq: nextSeq,
        ...(nextEpoch ? { stream_epoch: nextEpoch } : {}),
        seen_edge_ids: nextSeen,
        ...(nextSeenEpochs.length > 0 ? { seen_epochs: nextSeenEpochs } : {}),
        updated_at: nowIso,
      };
      const entries = Object.entries(scopes);
      if (entries.length > MAX_CURSOR_SCOPES) {
        const indexed = entries.map((entry, idx) => ({ entry, idx }));
        indexed.sort((a, b) => {
          const cmp = String(b.entry[1]?.updated_at || '').localeCompare(String(a.entry[1]?.updated_at || ''));
          return cmp !== 0 ? cmp : b.idx - a.idx;
        });
        scopesEvicted = entries.length - MAX_CURSOR_SCOPES;
        payload.scopes = Object.fromEntries(indexed.slice(0, MAX_CURSOR_SCOPES).map(x => x.entry));
        payload.scopes_capped = true;
        payload.evicted_scopes_count = (Number(payload.evicted_scopes_count) || 0) + scopesEvicted;
      } else {
        payload.scopes = scopes;
      }
      payload.workspace_scope = scopeKey;
    }

    payload.last_edge_seq = nextSeq;
    if (nextEpoch) payload.stream_epoch = nextEpoch;
    else if (epochChanged) delete payload.stream_epoch;
    payload.seen_edge_ids = nextSeen;
    if (nextSeenEpochs.length > 0) payload.seen_epochs = nextSeenEpochs;
    else delete payload.seen_epochs;
    payload.updated_at = nowIso;
  }

  await mkdir(agentsDir, { recursive: true });
  const serialized = `${JSON.stringify(payload)}\n`;
  await atomicWriteAndRename(cursorPath, serialized);
  await atomicWriteAndRename(`${cursorPath}.bak`, serialized).catch(() => {});
  return { persisted: true, path: cursorPath, ...(scopesEvicted > 0 ? { scopes_evicted: scopesEvicted } : {}) };
}

export async function replayLiveSyncOutbox(repoRoot, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  maxReplay = 25,
  bindLegacyDest = null,
  now = null,
  nowMs = null,
} = {}) {
  const outboxPath = resolveLiveSyncOutboxPath(repoRoot, env);
  const lockPath = `${outboxPath}.lock`;
  const migrationPath = `${outboxPath}.legacy-migration.jsonl`;
  const readNow = () => {
    if (nowMs !== null && nowMs !== undefined && Number.isFinite(Number(nowMs))) return Number(nowMs);
    if (typeof now === 'function') {
      const value = Number(now());
      if (Number.isFinite(value)) return value;
    } else if (now !== null && now !== undefined && Number.isFinite(Number(now))) {
      return Number(now);
    }
    return Date.now();
  };

  let replayed = 0;
  let remaining = 0;
  let dropped = 0;
  let quarantined = 0;
  let quarantineFailed = false;
  let quarantineError = '';
  let destinationMismatch = 0;
  let legacyPendingCount = 0;
  let legacyMigrationFailed = false;
  let legacyMigrationError = '';
  let backoffError = '';
  let replayError = '';
  let edgeSynced = false;

  try {
    await withFileMutex(lockPath, async () => {
      const outboxExists = existsSync(outboxPath);
      const raw = outboxExists ? await safeReadText(outboxPath, '') : '';
      const lines = raw.split(/\r?\n/).filter(line => line.trim());
      const migrationInitial = await readLegacyMigrationLines(migrationPath);
      const edge = resolveEdgeChatSyncConfig(env);
      if (!edge || !fetchImpl) {
        remaining = lines.length;
        legacyPendingCount = migrationInitial.length;
        return;
      }
      if (!outboxExists && lines.length === 0 && migrationInitial.length === 0) return;

      const currentDest = resolveOutboxDestination(edge, env);
      const headers = buildEdgeChatHeaders(edge, env, true);
      const proofMatches = legacyProofMatches(bindLegacyDest, currentDest);
      const haltedLanes = new Set();
      const keptEntries = [];
      const newMigrationEntries = [];
      const keptMigrationLines = proofMatches ? [] : [...migrationInitial];
      const backoff = await readBackoffMap(outboxPath);
      let attempted = 0;

      const items = [];
      if (proofMatches) {
        for (const line of migrationInitial) {
          items.push({ source: 'migration', idx: -1, line });
        }
      }
      for (let idx = 0; idx < lines.length; idx += 1) {
        items.push({ source: 'outbox', idx, line: lines[idx] });
      }

      const keepItem = (item, line = item.line) => {
        if (item.source === 'migration') keptMigrationLines.push(line);
        else keptEntries.push({ idx: item.idx, line });
      };

      for (const item of items) {
        const line = item.line;
        let payload;
        try {
          payload = JSON.parse(line);
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('outbox_row_not_object');
          }
        } catch {
          if (item.source === 'migration' || !proofMatches) {
            // Preserve unparseable legacy bytes for explicit manual recovery.
            if (item.source === 'migration') keptMigrationLines.push(line);
            else newMigrationEntries.push({ idx: item.idx, line });
            continue;
          }
          const quarantineLine = JSON.stringify({ reason: 'corrupt_jsonl', raw: line.slice(0, 500), at: new Date().toISOString() });
          try {
            await writeQuarantineAtomic(outboxPath, [quarantineLine]);
            quarantined += 1;
          } catch (err) {
            quarantineFailed = true;
            quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
            haltedLanes.add('legacy');
            keptEntries.push({ idx: item.idx, line });
          }
          continue;
        }

        const pinnedDest = extractPinnedOutboxDestination(payload);
        if (!pinnedDest && !proofMatches) {
          if (item.source === 'migration') {
            keptMigrationLines.push(line);
          } else {
            newMigrationEntries.push({ idx: item.idx, line });
          }
          continue;
        }
        if (pinnedDest && !isMatchingOutboxDestination(pinnedDest, currentDest)) {
          destinationMismatch += 1;
          keepItem(item);
          continue;
        }

        const lane = pinnedDest ? `pinned:${pinnedDest.streamId}` : 'legacy';
        const laneBackoff = backoff[lane];
        if (laneBackoff && readNow() < Number(laneBackoff.next_attempt_at)) {
          keepItem(item);
          continue;
        }
        if (haltedLanes.has(lane) || attempted >= maxReplay) {
          keepItem(item);
          continue;
        }

        attempted += 1;
        const { _outbox_attempts, _outbox_dest, ...wirePayload } = payload;
        if (pinnedDest?.messageId && wirePayload?.id && String(pinnedDest.messageId) !== String(wirePayload.id)) {
          const quarantineLine = JSON.stringify({
            reason: 'pinned_message_id_mismatch',
            id: wirePayload?.id ?? null,
            pinned_id: pinnedDest.messageId,
            at: new Date().toISOString(),
            payload: wirePayload,
          });
          try {
            await writeQuarantineAtomic(outboxPath, [quarantineLine]);
            quarantined += 1;
          } catch (err) {
            quarantineFailed = true;
            quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
            haltedLanes.add(lane);
            keepItem(item);
          }
          continue;
        }

        const prevAttempts = Number(_outbox_attempts) || 0;
        try {
          const res = await fetchImpl(`${edge.baseUrl}/chat/sync`, {
            method: 'POST',
            headers,
            body: JSON.stringify(wirePayload),
            signal: AbortSignal.timeout(3000),
          });
          const ack = await verifyChatSyncAck(res, wirePayload?.id ?? null);
          if (ack.ok) {
            replayed += 1;
            outboxTransientStreaks.delete(`${outboxPath}\0${lane}`);
            if (backoff[lane]) {
              delete backoff[lane];
              try {
                await writeBackoffMap(outboxPath, backoff);
              } catch (err) {
                backoffError = String(err?.code || err?.message || 'backoff_write_failed').slice(0, 160);
              }
            }
            continue;
          }
          const status = Number(res?.status) || 0;
          if (status === 429 || status === 503) {
            const attemptedAt = readNow();
            const streakKey = `${outboxPath}\0${lane}`;
            const prevTransient = outboxTransientStreaks.get(streakKey) || 0;
            const retryAfterMs = parseRetryAfterMs(getRetryAfterHeader(res), attemptedAt);
            const backoffMs = retryAfterMs !== null
              ? retryAfterMs
              : Math.min(300_000, 1000 * 2 ** Math.min(8, prevTransient));
            backoff[lane] = { next_attempt_at: attemptedAt + backoffMs, status };
            outboxTransientStreaks.set(streakKey, prevTransient + 1);
            haltedLanes.add(lane);
            try {
              await writeBackoffMap(outboxPath, backoff);
            } catch (err) {
              backoffError = String(err?.code || err?.message || 'backoff_write_failed').slice(0, 160);
            }
            keepItem(item);
            continue;
          }
          const transient = isTransientOutboxStatus(status);
          const nextAttempts = transient ? prevAttempts : prevAttempts + 1;
          if (PERMANENT_OUTBOX_STATUSES.has(status) || (!transient && nextAttempts >= MAX_OUTBOX_RETRIES)) {
            const quarantineLine = JSON.stringify({
              reason: PERMANENT_OUTBOX_STATUSES.has(status) ? `permanent_http_${status}` : `max_retries_${nextAttempts}`,
              id: wirePayload?.id ?? null,
              ack_reason: ack.reason,
              at: new Date().toISOString(),
              payload: wirePayload,
            });
            try {
              await writeQuarantineAtomic(outboxPath, [quarantineLine]);
              quarantined += 1;
            } catch (err) {
              quarantineFailed = true;
              quarantineError = String(err?.code || err?.message || 'quarantine_write_failed').slice(0, 160);
              haltedLanes.add(lane);
              keepItem(item);
            }
            continue;
          }
          haltedLanes.add(lane);
          if (item.source === 'migration') {
            keepItem(item);
          } else {
            const nextRow = transient
              ? payload
              : { ...payload, _outbox_attempts: nextAttempts };
            keptEntries.push({ idx: item.idx, line: JSON.stringify(nextRow) });
          }
        } catch {
          // Network/timeout outage: preserve item without burning permanent retry budget, and halt lane FIFO.
          haltedLanes.add(lane);
          keepItem(item);
        }
      }

      const finalMigrationLines = [];
      const migrationSeen = new Set();
      for (const line of proofMatches
        ? keptMigrationLines
        : [...keptMigrationLines, ...newMigrationEntries.map(entry => entry.line)]) {
        if (migrationSeen.has(line)) continue;
        migrationSeen.add(line);
        finalMigrationLines.push(line);
      }
      const migrationChanged = finalMigrationLines.length !== migrationInitial.length
        || finalMigrationLines.some((line, idx) => line !== migrationInitial[idx]);
      if (migrationChanged) {
        try {
          await writeLegacyMigrationLines(migrationPath, finalMigrationLines);
        } catch (err) {
          legacyMigrationFailed = true;
          legacyMigrationError = String(err?.code || err?.message || 'legacy_migration_write_failed').slice(0, 160);
          for (const entry of newMigrationEntries) {
            keptEntries.push({ idx: entry.idx, line: entry.line });
          }
        }
      }
      legacyPendingCount = (legacyMigrationFailed ? migrationInitial : finalMigrationLines).length;

      keptEntries.sort((a, b) => a.idx - b.idx);
      const nextLines = keptEntries.map(e => e.line);
      edgeSynced = replayed > 0;

      // Never silently drop the oldest queued instructions; report overflow explicitly.
      const totalRemaining = nextLines.length;
      const boundedRemaining = nextLines.slice(0, 200);
      dropped = Math.max(0, totalRemaining - boundedRemaining.length);

      if (boundedRemaining.length === 0) {
        if (existsSync(outboxPath)) await unlink(outboxPath).catch(() => {});
      } else {
        await mkdir(path.dirname(outboxPath), { recursive: true });
        await atomicWriteAndRename(outboxPath, boundedRemaining.join('\n') + '\n');
      }

      remaining = boundedRemaining.length;
    });
  } catch (err) {
    replayError = String(err?.code || err?.message || 'replay_failed').slice(0, 160);
  }

  const hasIsolatedFailure = quarantined > 0 || dropped > 0 || quarantineFailed
    || destinationMismatch > 0 || legacyPendingCount > 0 || legacyMigrationFailed;
  return {
    replayed,
    remaining,
    ...(dropped > 0 ? { dropped } : {}),
    ...(quarantined > 0 ? { quarantined } : {}),
    ...(destinationMismatch > 0 ? { destination_mismatch: destinationMismatch } : {}),
    ...(legacyPendingCount > 0 ? { legacy_pending_count: legacyPendingCount } : {}),
    ...(quarantineFailed ? { quarantine_failed: true, error: quarantineError } : {}),
    ...(legacyMigrationFailed ? { legacy_migration_failed: true, legacy_migration_error: legacyMigrationError } : {}),
    ...(backoffError ? { backoff_error: backoffError } : {}),
    ...(hasIsolatedFailure ? { partial: replayed > 0, outbound_complete: false } : {}),
    ...(replayError ? { error: replayError } : {}),
    edge_synced: edgeSynced,
  };
}

