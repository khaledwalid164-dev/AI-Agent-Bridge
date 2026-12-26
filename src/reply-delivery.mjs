import { MAX_EDGE_SUBREQUESTS, consumeSubrequest, createSubrequestBudget } from './llm-mesh.mjs';
import { assertPublicUrl, hmacSha256Hex, readBoundedJsonBody, redactSensitiveText, safeFetch } from './security.mjs';
import { normalizeArtifacts, requestsTelegramReport, sanitizeArtifactFilename, telegramReplyRestrictions } from './telegram-artifacts.mjs';
import { formatTelegramChunks, renderTelegramReply, sanitizeTelegramText, stripInternalTelegramTags, telegramHtmlToPlain } from './telegram-renderer.mjs';
import { splitTelegramHtml } from './telegram-format.mjs';
import { stripForeignAuthorTags } from './telegram-agents.mjs';
import { enforceNoSubstitution } from './telegram-routing.mjs';
import { consensusAllowedAuthorTags, consensusLaneParticipants } from './dual-consensus.mjs';
import {
  allRequiredPartsSent,
  buildPersistedArtifactEntries,
  computeArtifactsFingerprint,
  mergeArtifactStates,
  parsePersistedOutboxState,
} from './outbox-artifact-store.mjs';
export { formatTelegramChunks, markdownToTelegramHtml, renderTelegramReply, stripInternalTelegramTags } from './telegram-renderer.mjs';

const TELEGRAM_MAX_TRANSIENT_RETRIES = 2;
const TELEGRAM_RETRY_BUDGET_MS = 5000;
const SLACK_MAX_CHARS = 39000;

const MEDIA_METHODS = {
  photo: 'sendPhoto',
  sticker: 'sendSticker',
  voice: 'sendVoice',
  audio: 'sendAudio',
  video: 'sendVideo',
  animation: 'sendAnimation',
  document: 'sendDocument',
};

const MEDIA_MAX_BYTES = {
  photo: 10 * 1024 * 1024,
  sticker: 20 * 1024 * 1024,
  voice: 20 * 1024 * 1024,
  audio: 50 * 1024 * 1024,
  video: 50 * 1024 * 1024,
  animation: 50 * 1024 * 1024,
  document: 50 * 1024 * 1024,
};

function sleep(ms) {
  return ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve();
}

function isTelegramReplyNotFoundError(res, json) {
  return res.status === 400 && /message to be replied not found|replied message not found|reply_to_message_id/i.test(String(json?.description || ''));
}

function isTelegramThreadNotFoundError(res, json) {
  return res.status === 400 && /message thread not found|thread not found|topic_deleted/i.test(String(json?.description || ''));
}

function isTelegramEntityParseError(res, json) {
  return res.status === 400 && /can't parse entities|parse entities|\bentity\b|unsupported start tag|unclosed|byte offset|find end of the entity/i.test(String(json?.description || ''));
}

function parseTelegramRetryAfterMs(res, json) {
  const raw = json?.parameters?.retry_after ?? res.headers?.get?.('retry-after');
  const sec = Number(raw);
  return Number.isFinite(sec) && sec >= 0 ? sec * 1000 : 500;
}

export function extractTelegramRetryAfterSec(response, data, now = Date.now()) {
  const status = Number(response?.status);
  if (status === 429 || (status >= 500 && status <= 599)) {
    let bodySec = 0;
    if (data?.parameters?.retry_after !== undefined && data.parameters.retry_after !== null) {
      const sec = Number(data.parameters.retry_after);
      if (Number.isFinite(sec) && sec > 0) {
        bodySec = Math.ceil(sec);
      }
    }
    let headerSec = 0;
    const h = response?.headers?.get?.('retry-after');
    if (h) {
      const trimmed = String(h).trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const sec = Math.ceil(Number(trimmed));
        if (sec > 0) headerSec = sec;
      } else {
        const ms = Date.parse(trimmed);
        if (Number.isFinite(ms) && ms > now) {
          headerSec = Math.max(1, Math.ceil((ms - now) / 1000));
        }
      }
    }
    const chosen = Math.max(bodySec, headerSec);
    if (chosen > 0) return Math.min(3600, chosen);
  }
  return null;
}

function attachNonEnumerable(target, props) {
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(target, key, { value, enumerable: false, configurable: true });
  }
  return target;
}

function artifactFingerprint(bytes, filename, part) {
  // Deterministic FNV-1a 64-bit hex fingerprint over filename + part + bytes (sync, Worker-safe).
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const header = new TextEncoder().encode(`${part}:${filename}:`);
  for (const b of header) hash = ((hash ^ BigInt(b)) * prime) & mask;
  for (const b of bytes) hash = ((hash ^ BigInt(b)) * prime) & mask;
  return hash.toString(16).padStart(16, '0');
}

function findPriorArtifactState(priorStates, { part, partIndex = null, fingerprint = null, filename = null }) {
  if (!Array.isArray(priorStates) || priorStates.length === 0) return null;
  return priorStates.find(s => {
    if (!s || typeof s !== 'object') return false;
    if (filename && s.filename && s.filename !== filename) return false;
    if (fingerprint && s.fingerprint && s.fingerprint === fingerprint) return true;
    if (s.part === part && (!s.filename || s.filename === filename)) return true;
    if (partIndex != null && s.part_index === partIndex && (!s.filename || s.filename === filename)) return true;
    return false;
  }) || null;
}

export function buildTelegramProgressNotice({ phase = 'working', attempt = 1, maxAttempts = 2, elapsedMs = 0, jobKey = '', arabic = false } = {}) {
  const sec = Math.max(0, Math.round(elapsedMs / 1000));
  const cancelHint = jobKey ? `/cancel ${jobKey}` : '/cancel';
  const text = arabic
    ? `⏳ جارٍ التنفيذ (${phase}) — محاولة ${attempt}/${maxAttempts} · مضى ${sec}ث. هذا إشعار تقدم وليس الرد النهائي. للإلغاء: ${cancelHint}`
    : `⏳ Working (${phase}) — attempt ${attempt}/${maxAttempts} · ${sec}s elapsed. Progress update (not the final answer). Cancel: ${cancelHint}`;
  return { text, is_final: false, phase, attempt, max_attempts: maxAttempts, elapsed_ms: Math.max(0, Number(elapsedMs) || 0), cancel_command: cancelHint };
}

export function createSingleFinalGuard() {
  let claimed = false;
  let winner = null;
  return {
    claimFinal(meta = null) {
      if (claimed) return false;
      claimed = true;
      winner = meta;
      return true;
    },
    get finalized() { return claimed; },
    get winner() { return winner; },
  };
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export function computeLatencyPercentiles(samples = []) {
  const groups = { text: [], media: [], local: [] };
  for (const s of samples) {
    if (!s || typeof s !== 'object') continue;
    const kind = groups[s.channel_kind] ? s.channel_kind : 'text';
    groups[kind].push(s);
  }
  const summarize = (items) => {
    const pick = k => items.map(i => Number(i[k])).filter(v => Number.isFinite(v) && v >= 0);
    const q = pick('queue_ms');
    const e = pick('exec_ms');
    const d = pick('delivery_ms');
    return {
      count: items.length,
      queue_ms: { p50: percentile(q, 50), p95: percentile(q, 95), max: q.length ? Math.max(...q) : null },
      exec_ms: { p50: percentile(e, 50), p95: percentile(e, 95), max: e.length ? Math.max(...e) : null },
      delivery_ms: { p50: percentile(d, 50), p95: percentile(d, 95), max: d.length ? Math.max(...d) : null },
    };
  };
  return { text: summarize(groups.text), media: summarize(groups.media), local: summarize(groups.local) };
}

function attachTelegramDeliveryMeta(result, meta) {
  Object.defineProperties(result, {
    chunks_sent: { value: meta.chunks_sent, enumerable: false },
    total_chunks: { value: meta.total_chunks, enumerable: false },
    partial: { value: meta.partial, enumerable: false },
    sent_message_ids: { value: meta.sent_message_ids, enumerable: false },
    unknown_ambiguous_index: { value: meta.unknown_ambiguous_index, enumerable: false },
  });
  return result;
}

// The ONE sendMessage fetch site (Track C union): completion
// delivery, ingress replies and worker digests all route through
// here; do not re-implement a sendMessage ladder elsewhere.
async function fetchTelegramSendMessage(env, payload, timeoutMs = 8000, subrequestBudget = null) {
  if (subrequestBudget && !consumeSubrequest(subrequestBudget, 1)) {
    throw new Error('subrequest_budget_exhausted');
  }
  return fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
}

async function sendTelegramChunkWithFallback(env, basePayload, budget, subrequestBudget = null) {
  const currentPayload = { ...basePayload };
  let transientRetries = 0;

  while (true) {
    let telegramRes;
    try {
      telegramRes = await fetchTelegramSendMessage(env, currentPayload, 8000, subrequestBudget);
    } catch (error) {
      const rawMsg = String(error?.message || 'network_error').replace(/\/bot[^/\s]+/gi, '/bot[REDACTED]');
      const msg = redactSensitiveText(rawMsg, envSecrets(env), 120);
      return {
        ok: false,
        ambiguous: msg !== 'subrequest_budget_exhausted',
        error: msg,
        threadRemoved: false,
      };
    }

    const telegramJson = await readBoundedJsonBody(telegramRes).catch(() => ({}));
    if (telegramRes.ok && telegramJson?.ok === true) {
      return {
        ok: true,
        ambiguous: false,
        messageId: telegramJson?.result?.message_id ?? null,
        threadRemoved: currentPayload.message_thread_id == null && basePayload.message_thread_id != null,
      };
    }

    if (telegramRes.status === 429) {
      const waitMs = parseTelegramRetryAfterMs(telegramRes, telegramJson);
      if (transientRetries < TELEGRAM_MAX_TRANSIENT_RETRIES && waitMs <= budget.remainingMs) {
        budget.remainingMs -= waitMs;
        transientRetries += 1;
        await sleep(waitMs);
        continue;
      }
      return {
        ok: false,
        ambiguous: false,
        error: telegramJson?.description || 'rate_limited',
        threadRemoved: false,
      };
    }

    if (telegramRes.status >= 500 && telegramRes.status <= 599) {
      // N144: 5xx may follow server-side acceptance — ambiguous, no retry.
      return { ok: false, ambiguous: true, error: telegramJson?.description || `http_${telegramRes.status}`, threadRemoved: false };
    }

    // Specific 400 fallback ladder: strip parse_mode ONLY on entity parse errors; preserve message_thread_id strictly unless thread itself is missing.
    if (currentPayload.parse_mode && isTelegramEntityParseError(telegramRes, telegramJson)) {
      delete currentPayload.parse_mode;
      currentPayload.text = telegramHtmlToPlain(currentPayload.text);
      continue;
    }

    if (currentPayload.reply_to_message_id != null && isTelegramReplyNotFoundError(telegramRes, telegramJson)) {
      delete currentPayload.reply_to_message_id;
      delete currentPayload.allow_sending_without_reply;
      continue;
    }

    if (currentPayload.message_thread_id != null && isTelegramThreadNotFoundError(telegramRes, telegramJson)) {
      delete currentPayload.message_thread_id;
      continue;
    }

    return {
      ok: false,
      ambiguous: false,
      error: telegramJson?.description || (telegramRes.ok ? 'delivery_failed' : `http_${telegramRes.status}`),
      threadRemoved: false,
    };
  }
}

// Shared Telegram text sender (Track C union): current ingress
// sendTelegramReply logic moved VERBATIM — default HTML parse mode
// with formatTelegramChunks (RTL/markdown->HTML), explicit-mode path
// via splitTelegramReply, keyboard only on final chunk, reply_to
// only on first chunk, 429 retry_after<=5s once, specific-400 ladder
// (strip parse->plain, strip reply, strip thread; never on
// 429/403/5xx), 8s timeout, bounded JSON body. Ingress keeps a thin
// boolean wrapper; worker digests use this directly.
export async function sendTelegramText(env, { chatId, text, threadId = null, replyToMessageId = null, replyMarkup = null, parseMode = null, shouldContinue = null } = {}) {
  if (!env?.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') return { ok: false, chunks_sent: 0, total_chunks: 0, sent_message_ids: [] };
  let chunksSent = 0;
  let totalChunks = 0;
  const sent_message_ids = [];
  try {
    let markup = replyMarkup;
    let mode = parseMode;
    if (replyMarkup && typeof replyMarkup === 'object' && !Array.isArray(replyMarkup) && !('inline_keyboard' in replyMarkup) && !('keyboard' in replyMarkup)) {
      markup = replyMarkup.reply_markup ?? null;
      mode = replyMarkup.parse_mode ?? parseMode;
    }
    const chunks = mode === 'HTML'
      ? splitTelegramHtml(sanitizeTelegramText(text))
      : mode
        ? splitTelegramReply(sanitizeTelegramText(text))
        : renderTelegramReply(text).htmlChunks;
    totalChunks = chunks.length;
    if (!mode) mode = 'HTML';
    for (let index = 0; index < chunks.length; index += 1) {
      if (shouldContinue && !shouldContinue()) {
        return { ok: false, error: 'stopped', chunks_sent: index, total_chunks: chunks.length, sent_message_ids };
      }
      const currentPayload = {
        chat_id: chatId,
        text: chunks[index],
        disable_web_page_preview: true,
        // Keyboard only on the final chunk (was repeated per chunk).
        ...(markup && index === chunks.length - 1 ? { reply_markup: markup } : {}),
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        ...(index === 0 && replyToMessageId != null ? {
          reply_to_message_id: Number(replyToMessageId),
          allow_sending_without_reply: true,
        } : {}),
        ...(mode ? { parse_mode: mode } : {}),
      };
      // Specific-400 ladder only: never strip thread/reply/parse on
      // 429/403/5xx — a forum reply must not leak into General on a
      // transient failure.
      let rateRetries = 0;
      while (true) {
        const response = await fetchTelegramSendMessage(env, currentPayload);
        const data = await readBoundedJsonBody(response).catch(() => ({}));
        if (response.ok && data?.ok === true) {
          chunksSent += 1;
          if (data?.result?.message_id != null) sent_message_ids.push(data.result.message_id);
          break;
        }
        const desc = String(data?.description || '');
        if (response.status === 429 && rateRetries < 1) {
          const rawZero = data?.parameters?.retry_after === 0 || data?.parameters?.retry_after === '0';
          const retryAfterSec = rawZero ? 0 : extractTelegramRetryAfterSec(response, data);
          if (retryAfterSec !== null && retryAfterSec >= 0 && retryAfterSec <= 5) {
            rateRetries += 1;
            await new Promise(r => setTimeout(r, retryAfterSec * 1000));
            continue;
          }
          return { ok: false, status: response.status, retryAfterSec, error: 'rate_limited', chunks_sent: index, total_chunks: chunks.length, sent_message_ids };
        }
        if (currentPayload.parse_mode && isTelegramEntityParseError(response, data)) {
          delete currentPayload.parse_mode; currentPayload.text = telegramHtmlToPlain(currentPayload.text); continue;
        }
        if (response.status === 400 && currentPayload.reply_to_message_id != null && /message to be replied not found|replied message not found|reply_to_message_id/i.test(desc)) {
          delete currentPayload.reply_to_message_id;
          delete currentPayload.allow_sending_without_reply;
          continue;
        }
        if (response.status === 400 && currentPayload.message_thread_id != null && /message thread not found|thread not found|topic_deleted/i.test(desc)) {
          delete currentPayload.message_thread_id; continue;
        }
        const retryAfterSec = extractTelegramRetryAfterSec(response, data);
        return { ok: false, status: response.status, retryAfterSec, permanent: response.status === 400 || response.status === 403, error: desc || `http_${response.status}`, chunks_sent: index, total_chunks: chunks.length, sent_message_ids };
      }
    }
    return { ok: true, chunks_sent: chunks.length, total_chunks: chunks.length, sent_message_ids };
  } catch { return { ok: false, chunks_sent: chunksSent, total_chunks: totalChunks, sent_message_ids }; }
}

// Shared JSON Bot API call for non-message methods. Method allowlist
// only; validation lives in the wrappers below (ingress verbatim).
export async function sendTelegramApi(env, method, payload, { timeoutMs = 2500 } = {}) {
  if (!env?.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') return false;
  if (!['sendChatAction', 'answerCallbackQuery'].includes(method)) return false;
  try {
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return Boolean(response.ok && (await readBoundedJsonBody(response).catch(() => ({}))).ok === true);
  } catch { return false; }
}

export async function sendTelegramChatAction(env, chatId, action = 'typing', threadId = null) {
  if (!env?.TELEGRAM_BOT_TOKEN || !/^-?\d+$/.test(String(chatId)) || !['typing', 'upload_voice', 'upload_photo'].includes(action) || typeof fetch !== 'function') return false;
  return sendTelegramApi(env, 'sendChatAction', { chat_id: String(chatId), action, ...(threadId ? { message_thread_id: Number(threadId) } : {}) });
}

export async function answerTelegramCallback(env, callbackId, text = '') {
  if (!env?.TELEGRAM_BOT_TOKEN || !callbackId || typeof fetch !== 'function') return false;
  return sendTelegramApi(env, 'answerCallbackQuery', { callback_query_id: String(callbackId).slice(0, 200), ...(text ? { text: String(text).slice(0, 180) } : {}) });
}

export function envSecrets(env) {
  return Object.entries(env ?? {})
    .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY|PIN|PRIVATE_JWK/i.test(name) && typeof value === 'string')
    .map(([, value]) => value);
}

export function validateReplyTarget(replyTarget, env = {}) {
  if (replyTarget === undefined || replyTarget === null || replyTarget === '') return null;
  if (typeof replyTarget !== 'string') throw new Error('reply_target must be a string');
  const trimmed = replyTarget.trim();
  if (/^github:/i.test(trimmed)) throw new Error('github reply_target unsupported; rejected at dispatch (N143)');
  if (/^https:/i.test(trimmed)) {
    const url = assertPublicUrl(trimmed);
    // N143: arbitrary webhook targets require host allowlist when set;
    // without an allowlist, https targets are refused (fail closed).
    const allow = String(env?.REPLY_WEBHOOK_ALLOWLIST || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean);
    if (!allow.length || !allow.includes(new URL(url).hostname.toLowerCase())) throw new Error('reply webhook host not allowlisted');
    return url;
  }
  if (/^http:/i.test(trimmed)) throw new Error('reply_target https required');
  if (/^(slack:[A-Za-z0-9]+(:\d+\.\d+)?|notion:[A-Za-z0-9-]+|linear:[A-Za-z0-9-]+|telegram:-?\d+(?::\d+)?(?::\d+)?|(?:email|outlook|gmail):[^\s@]+@[^\s@]+|\d+\.\d+)$/i.test(trimmed)) {
    return trimmed;
  }
  throw new Error('Invalid reply_target format');
}

export async function deliverEmailDigestWebhook({ env, replyTarget = null, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus = null, secrets = [] }) {
  if (!env.EMAIL_OUTBOUND_WEBHOOK_URL) return { delivered: false, channel: 'email', error: 'missing_webhook_url' };
  let webhookUrl;
  try {
    webhookUrl = assertPublicUrl(env.EMAIL_OUTBOUND_WEBHOOK_URL);
  } catch {
    return { delivered: false, channel: 'email', error: 'invalid_webhook_url' };
  }

  const statusTag = jobStatus === 'retry_wait' ? 'retry scheduled' : ok ? 'succeeded' : 'failed';
  const payload = {
    idempotency_key: idempotencyKey,
    reply_target: replyTarget,
    status: statusTag,
    provider,
    task: redactSensitiveText(taskSummary, secrets.length ? secrets : envSecrets(env), 180),
    summary: redactSensitiveText(resultSummary, secrets.length ? secrets : envSecrets(env), 4000),
    timestamp: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const hmacSecret = env.EMAIL_WEBHOOK_SECRET || env.CF_HMAC_SECRET || '';
  if (!hmacSecret) return { delivered: false, channel: 'email', error: 'missing_hmac_secret' }; // N143 unsigned refused
  const headers = { 'content-type': 'application/json' };
  if (hmacSecret) {
    const signature = await hmacSha256Hex(hmacSecret, `${ts}.${serialized}`);
    headers['x-bridge-timestamp'] = ts;
    headers['x-bridge-signature'] = `sha256=${signature}`; // F13: match verifyBridgeHmac format
  }

  try {
    const res = await safeFetch(webhookUrl, {
      method: 'POST',
      headers,
      body: serialized,
    });
    return { delivered: res.ok, channel: 'email', status: res.status };
  } catch {
    return { delivered: false, channel: 'email' };
  }
}

// trustedAuthorAgent: ONLY from the authenticated job record
// (target_agent), never from caller body. body.author is ignored:
// a completion caller must not impersonate another agent (P0).
const TRUSTED_AUTHOR_DISPLAY = { muse: 'Muse', instinct: 'Instinct', dot: 'dot', chatgpt: 'ChatGPT', gemini: 'Gemini', 'gemini-api': 'Gemini', antigravity: 'Antigravity', 'antigravity-cloud': 'Antigravity', 'workers-ai': 'Workers-AI', 'llm-mesh': 'LLM Mesh', codex: 'Codex' };
export async function deliverReplyTarget({ env, replyTarget, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus = null, body = {}, secrets = [], state = null, trustedAuthorAgent = null, fallback = null, source = null, budget: externalBudget = null }) {
  const statusTag = jobStatus === 'retry_wait' ? 'retry scheduled' : ok ? 'succeeded' : 'failed';
  const subrequestBudget = externalBudget && typeof externalBudget === 'object' ? externalBudget : createSubrequestBudget(MAX_EDGE_SUBREQUESTS);

  if (env.EMAIL_OUTBOUND_WEBHOOK_URL && replyTarget != null && /^(?:email|outlook|gmail):/i.test(replyTarget)) {
    let emailStatus = null;
    try {
      emailStatus = await deliverEmailDigestWebhook({ env, replyTarget, idempotencyKey, taskSummary, resultSummary, ok, provider, jobStatus, secrets: secrets.length ? secrets : envSecrets(env) });
    } catch {
      emailStatus = { delivered: false, channel: 'email', error: 'delivery_failed' };
    }
    if (emailStatus?.delivered || !env.INSTINCT_EMAIL_WEBHOOK) {
      return { ...emailStatus, channel: 'email' };
    }
  }
  
  if (replyTarget && /^https:/i.test(replyTarget)) {
    try {
      validateReplyTarget(replyTarget, env); // N143 allowlist re-checked at delivery
      const serialized = JSON.stringify({ idempotency_key: idempotencyKey, status: statusTag, provider, task: redactSensitiveText(taskSummary, secrets.length ? secrets : envSecrets(env), 180), summary: redactSensitiveText(resultSummary, secrets.length ? secrets : envSecrets(env), 4000) });
      const headers = { 'content-type': 'application/json' };
      const hmacSecret = String(env.REPLY_WEBHOOK_SECRET || env.CF_HMAC_SECRET || '').trim();
      if (!hmacSecret) return { delivered: false, channel: 'webhook', error: 'missing_hmac_secret' };
      const ts = String(Math.floor(Date.now() / 1000));
      headers['x-bridge-timestamp'] = ts;
      headers['x-bridge-signature'] = `sha256=${await hmacSha256Hex(hmacSecret, `${ts}.${serialized}`)}`; // F13
      const res = await safeFetch(replyTarget, { method: 'POST', headers, body: serialized });
      return { delivered: res.ok, channel: 'webhook', status: res.status };
    } catch {
      return { delivered: false, channel: 'webhook', error: 'webhook_rejected' };
    }
  }
  if (/^github:/i.test(replyTarget ?? '')) return { delivered: false, channel: 'github', error: 'unsupported_reply_target' }; // N143 never Slack
  if (/^(?:email|outlook|gmail):/i.test(replyTarget ?? '')) {
    const auditProvider = /outlook/i.test(replyTarget) ? 'outlook' : 'gmail';
    const record = delivered => {
      try { state?.recordHopTelemetry?.(String(idempotencyKey || '').slice(0, 160), 'email_reply_delivery', { agent: auditProvider, status: delivered ? 'delivered' : 'failed', source: 'email', extra: { provider: auditProvider } }); } catch { /* non-fatal: email delivery telemetry failed */ }
    };
    if (!env.INSTINCT_EMAIL_WEBHOOK) { record(false); return { delivered: false, channel: 'email', provider: auditProvider, error: 'unconfigured' }; }
    try {
      const endpoint = assertPublicUrl(env.INSTINCT_EMAIL_WEBHOOK);
      const emailSecrets = secrets.length ? secrets : envSecrets(env);
      const serialized = JSON.stringify({ reply_target: replyTarget.replace(/^(?:email|outlook|gmail):/i, '').slice(0, 256), idempotency_key: String(idempotencyKey || '').slice(0,160), status: statusTag, task: redactSensitiveText(taskSummary, emailSecrets, 180), summary: redactSensitiveText(resultSummary, emailSecrets, 4000), provider: auditProvider });
      const headers = { 'content-type': 'application/json' };
      // N133/N134: sign only with the HMAC-surface secret; the daemon
      // secret is never a signing key and unsigned delivery is refused.
      const hmacSecret = String(env.CF_HMAC_SECRET || '').trim();
      if (!hmacSecret) { record(false); return { delivered: false, channel: 'email', provider: auditProvider, error: 'missing_hmac_secret' }; }
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers['x-bridge-timestamp'] = timestamp;
      headers['x-bridge-signature'] = `sha256=${await hmacSha256Hex(hmacSecret, `${timestamp}.${serialized}`)}`; // F13
      const res = await safeFetch(endpoint, { method: 'POST', headers, body: serialized });
      record(res.ok);
      return { delivered: res.ok, channel: 'email', provider: auditProvider, status: res.status };
    } catch { record(false); return { delivered: false, channel: 'email', provider: auditProvider, error: 'delivery_failed' }; }
  }
  if (replyTarget?.startsWith('notion:')) {
    if (!env.NOTION_TOKEN) return { delivered: false, channel: 'notion', error: 'missing_token' };
    const pageId = replyTarget.slice('notion:'.length);
    try {
      const res = await fetch('https://api.notion.com/v1/comments', {
        method: 'POST',
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { authorization: `Bearer ${env.NOTION_TOKEN}`, 'notion-version': '2022-06-28', 'content-type': 'application/json' },
        body: JSON.stringify({ parent: { page_id: pageId }, rich_text: [{ type: 'text', text: { content: redactSensitiveText(`[Bridge ${statusTag}] ${taskSummary}\n${resultSummary}`, secrets.length ? secrets : envSecrets(env), 1800) } }] }),
      });
      return { delivered: res.ok, channel: 'notion' };
    } catch {
      return { delivered: false, channel: 'notion' };
    }
  }
  if (replyTarget?.startsWith('linear:')) {
    if (!env.LINEAR_API_KEY) return { delivered: false, channel: 'linear', error: 'missing_token' };
    const issueId = replyTarget.slice('linear:'.length);
    try {
      const res = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { authorization: env.LINEAR_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'mutation($issueId:String!,$body:String!){commentCreate(input:{issueId:$issueId,body:$body}){success}}', variables: { issueId, body: redactSensitiveText(`[Bridge ${statusTag}] ${taskSummary}\n\n${resultSummary}`, secrets.length ? secrets : envSecrets(env), 8000) } }),
      });
      const result = res.ok ? await readBoundedJsonBody(res).catch(() => null) : null;
      return { delivered: result?.data?.commentCreate?.success === true && !result.errors?.length, channel: 'linear' };
    } catch {
      return { delivered: false, channel: 'linear' };
    }
  }
  const trimmedTarget = typeof replyTarget === 'string' ? replyTarget.trim() : '';
  if (/^telegram:/i.test(trimmedTarget)) {
    if (!env.TELEGRAM_BOT_TOKEN) return { delivered: false, channel: 'telegram', error: 'missing_token' };
    const effectiveFallback = fallback ?? body?.fallback ?? null;
    const effectiveTarget = trustedAuthorAgent ?? body?.target_agent ?? null;
    if (ok && effectiveTarget && (effectiveFallback === false || source === 'telegram')) {
      const subCheck = enforceNoSubstitution({ target: effectiveTarget, provider, fallback: effectiveFallback, source: source ?? 'telegram' });
      if (!subCheck.ok) {
        return { delivered: false, channel: 'telegram', error: subCheck.reason, substitution_forbidden: true };
      }
    }
    const [, chatId, messagePart, threadPart] = trimmedTarget.match(/^telegram:(-?\d+)(?::(\d+))?(?::(\d+))?$/i) ?? [];
    const messageId = messagePart || null;
    const threadId = threadPart || null;
    if (!chatId || !/^-?\d+$/.test(chatId)) return { delivered: false, channel: 'telegram', error: 'invalid_chat_id' };
    let chunksSent = Number.isInteger(body?.chunks_sent) && body.chunks_sent >= 0 ? body.chunks_sent : 0;
    let totalChunks = 1;
    let artifactsSent = 0;
    const sent_message_ids = Array.isArray(body?.sent_message_ids) ? [...body.sent_message_ids] : [];
    try {
      const consensusLane = consensusLaneParticipants(trustedAuthorAgent) ? trustedAuthorAgent
        : (!trustedAuthorAgent && consensusLaneParticipants(provider)) ? provider : null;
      const consensusTags = consensusLane ? consensusAllowedAuthorTags(consensusLaneParticipants(provider) ? provider : consensusLane) : null;
      const preferences = telegramReplyRestrictions(taskSummary);
      const jsonOnly = body?.telegram_json_only === true || preferences.jsonOnly;
      const exactArithmetic = ok && provider === 'bridge-calculator' && /^(?:[A-Za-z0-9-]{1,24}: )?-?\d+(?:\.\d+)?$/u.test(String(resultSummary));
      const textOnly = jsonOnly || body?.telegram_no_attachments === true || preferences.noAttachments;
      const noLinks = body?.telegram_no_links === true || preferences.noLinks;
      const allowedLinks = new Set(body?.telegram_allowed_links ?? preferences.allowedLinks);
      const preservePlainText = exactArithmetic || (noLinks && allowedLinks.size > 0);
      if (ok && !jsonOnly && body?.media_reply && Boolean(MEDIA_METHODS[body.media_reply.kind])) {
        // Caption is provider text: strip internal tags/reasoning and
        // lead with the trusted author tag (never body.author).
        const authorName = consensusTags ?? TRUSTED_AUTHOR_DISPLAY[trustedAuthorAgent] ?? null;
        const cleanCaption = stripForeignAuthorTags(stripInternalTelegramTags(body.media_reply.caption ?? resultSummary ?? ''), authorName);
        const hasLead = Array.isArray(authorName)
          ? authorName.some(t => new RegExp(`^\\[${t}\\]`, 'i').test(cleanCaption))
          : (authorName && new RegExp(`^\\[${authorName}\\]`, 'i').test(cleanCaption));
        const leadTag = Array.isArray(authorName) ? 'Consensus' : authorName;
        const caption = (leadTag && !hasLead ? `[${leadTag}] ${cleanCaption}` : cleanCaption).slice(0, 900);
        const mediaResult = await sendTelegramMedia(env, chatId, body.media_reply, threadId, messageId, caption);
        if (mediaResult.delivered) return { delivered: true, channel: 'telegram', media: body.media_reply.kind };
        if (mediaResult.ambiguous) return { delivered: false, channel: 'telegram', media: body.media_reply.kind, ambiguous: true, error: 'ambiguous_media_delivery' };
      }
      // B02/B04: Refuse false success when a required artifact was explicitly rejected before upload.
      if (ok && !textOnly && body?.artifact_rejection && body.artifact_rejection.status === 'rejected_oversized') {
        return {
          delivered: false,
          channel: 'telegram',
          error: 'artifact_too_large',
          ambiguous: false,
          partial: false,
          artifacts_sent: 0,
          artifacts_total: 0,
          artifact_states: [],
          artifact_rejection: body.artifact_rejection,
        };
      }
      const artifactStates = [];
      let failedRequiredArtifacts = 0;
      let ambiguousRequiredArtifacts = 0;
      const priorArtifactStates = Array.isArray(body?.artifact_states) ? body.artifact_states : [];
      const rawArtifacts = (!textOnly && Array.isArray(body?.artifacts))
        ? body.artifacts.filter(item => body?.telegram_report_requested === true || requestsTelegramReport(taskSummary)
          || !/^research-report(?:-part\d+)?\.(?:md|html)$/iu.test(String(item?.filename ?? '')))
        : [];
      if (ok && rawArtifacts.length > 0) {
        const hasPlaceholders = rawArtifacts.some(item =>
          item && typeof item === 'object' && (item.missing_payload === true || (item.persisted === false && typeof item.base64 !== 'string')),
        );
        const slotList = hasPlaceholders
          ? rawArtifacts.slice(0, 3).map((raw, idx) => ({
            part: Number.isInteger(raw?.part) && raw.part > 0 ? raw.part : idx + 1,
            partIndex: Number.isInteger(raw?.part_index) && raw.part_index >= 0 ? raw.part_index : idx,
            raw,
            art: typeof raw?.base64 === 'string' ? normalizeArtifacts([raw], { maxFiles: 1 })[0] ?? null : null,
          }))
          : normalizeArtifacts(rawArtifacts).map((art, idx) => ({
            part: idx + 1,
            partIndex: idx,
            raw: rawArtifacts[idx],
            art,
          }));

        for (const { part, partIndex, raw, art } of slotList) {
          const required = raw?.required !== undefined ? raw.required !== false : (art?.required !== false);
          const filename = art?.filename ?? raw?.filename ?? `artifact-${part}.bin`;
          if (!art) {
            const prior = findPriorArtifactState(priorArtifactStates, { part, partIndex, fingerprint: raw?.fingerprint ?? null, filename });
            if (prior?.status === 'sent') {
              artifactsSent += 1;
              artifactStates.push({
                part,
                part_index: partIndex,
                filename,
                fingerprint: raw?.fingerprint ?? prior.fingerprint ?? null,
                required,
                persisted: false,
                status: 'sent',
                message_id: prior.message_id ?? null,
                error: null,
                skipped_already_sent: true,
              });
              continue;
            }
            if (prior?.status === 'ambiguous') {
              if (required) ambiguousRequiredArtifacts += 1;
              artifactStates.push({
                part,
                part_index: partIndex,
                filename,
                fingerprint: raw?.fingerprint ?? prior.fingerprint ?? null,
                required,
                persisted: false,
                status: 'ambiguous',
                message_id: prior.message_id ?? null,
                error: prior.error || 'ambiguous_delivery_requires_verification',
                needs_verification: true,
              });
              continue;
            }
            if (required) failedRequiredArtifacts += 1;
            artifactStates.push({
              part,
              part_index: partIndex,
              filename,
              fingerprint: raw?.fingerprint ?? prior?.fingerprint ?? null,
              required,
              persisted: false,
              status: 'too_large',
              message_id: null,
              error: 'artifact_too_large_for_replay',
            });
            continue;
          }

          const fingerprint = artifactFingerprint(art.bytes, art.filename, part);
          const prior = findPriorArtifactState(priorArtifactStates, { part, partIndex, fingerprint, filename: art.filename });
          if (prior?.status === 'sent') {
            artifactsSent += 1;
            artifactStates.push({
              part,
              part_index: partIndex,
              filename: art.filename,
              fingerprint,
              required,
              status: 'sent',
              message_id: prior.message_id ?? null,
              error: null,
              skipped_already_sent: true,
            });
            continue;
          }
          if (prior?.status === 'ambiguous') {
            if (required) ambiguousRequiredArtifacts += 1;
            artifactStates.push({
              part,
              part_index: partIndex,
              filename: art.filename,
              fingerprint,
              required,
              status: 'ambiguous',
              message_id: prior.message_id ?? null,
              error: prior.error || 'ambiguous_delivery_requires_verification',
              needs_verification: true,
            });
            continue;
          }
          const artCaption = (typeof art.caption === 'string' && art.caption.trim())
            ? art.caption.trim().slice(0, 200)
            : (partIndex === 0 && !String(resultSummary ?? '').trim() ? art.filename : '');
          const artRes = await sendTelegramMedia(env, chatId, {
            kind: art.kind,
            bytes: art.bytes,
            contentType: art.mimeType,
            filename: art.filename,
          }, threadId, partIndex === 0 ? messageId : null, artCaption);
          if (artRes.delivered) {
            artifactsSent += 1;
            artifactStates.push({
              part,
              part_index: partIndex,
              filename: art.filename,
              fingerprint,
              required,
              status: 'sent',
              message_id: artRes.message_id ?? null,
              error: null,
            });
          } else {
            const status = artRes.ambiguous ? 'ambiguous' : 'failed';
            if (required) {
              if (artRes.ambiguous) ambiguousRequiredArtifacts += 1;
              else failedRequiredArtifacts += 1;
            }
            artifactStates.push({
              part,
              part_index: partIndex,
              filename: art.filename,
              fingerprint,
              required,
              status,
              message_id: null,
              error: artRes.error || (artRes.ambiguous ? 'ambiguous_artifact_delivery' : 'artifact_delivery_failed'),
              ...(artRes.ambiguous ? { needs_verification: true } : {}),
            });
          }
        }
      }
      const priorTextSent = body?.text_sent === true;
      const priorSentMessageIds = Array.isArray(body?.sent_message_ids) ? body.sent_message_ids : [];
      const unformatted = String(resultSummary ?? '').trim();
      const permittedSummary = noLinks
        ? unformatted
          .split(/\n\s*\n(?:Sources|Related search references \(unverified\)|المصادر|المراجع)\s*:/iu, 1)[0]
          .replace(/\[([^\]\n]*)\]\(((?:https?:\/\/|www\.)[^\s)]+)\)/giu,
            (_, label, url) => allowedLinks.has(url) ? url : label)
          .replace(/(?:https?:\/\/|www\.)[^\s<>"\]]+/giu, url => allowedLinks.has(url) ? url : '')
          .trim()
        : unformatted;
      const safeSummary = permittedSummary || (ok ? '(Completed with no text output)' : '(Failed with no error details)');
      let jsonText = null;
      if (jsonOnly) {
        // Only remove a recognized sources footer or an enclosing JSON fence.
        // Never pull a guessed substring out of arbitrary provider prose.
        const withoutSources = safeSummary.split(/\n\s*\n(?:Sources|Related search references \(unverified\)|المصادر|المراجع)\s*:/iu, 1)[0].trim();
        const fenced = withoutSources.match(/^\x60{3}(?:json)?\s*\n([\s\S]*?)\n\x60{3}$/i);
        const candidate = fenced?.[1]?.trim() ?? withoutSources;
        try {
          const redacted = redactSensitiveText(candidate, secrets.length ? secrets : envSecrets(env), candidate.length + 128);
          JSON.parse(redacted);
          jsonText = redacted.length <= 4096 ? redacted : '{"error":"json_output_too_long"}';
        } catch {
          jsonText = '{"error":"invalid_json_output"}';
        }
      }
      const explicitParseMode = body?.parse_mode || body?.options?.parse_mode || null;
      const authorDisplay = consensusLane ? 'Consensus' : (TRUSTED_AUTHOR_DISPLAY[trustedAuthorAgent] ?? (['auto', 'llm-mesh'].includes(String(trustedAuthorAgent ?? '').toLowerCase()) ? renderTelegramReply('', { provider }).author : null)); // P0: body.author never trusted
      const strippedSummary = sanitizeTelegramText(safeSummary, { authorDisplay, trustedAuthors: consensusTags });
      const hasPlainLead = consensusTags
        ? consensusTags.some(t => strippedSummary === `[${t}]` || strippedSummary.startsWith(`[${t}] `) || strippedSummary.startsWith(`[${t}]\n`))
        : (authorDisplay && strippedSummary.startsWith(`[${authorDisplay}]`));
      const chunks = jsonOnly ? [jsonText] : preservePlainText ? splitTelegramReply(safeSummary) : explicitParseMode && explicitParseMode !== 'HTML'
        ? splitTelegramReply(authorDisplay && !hasPlainLead
          ? `[${authorDisplay}]\n${strippedSummary}` : strippedSummary)
        : renderTelegramReply(safeSummary, { author: consensusLane ? 'Consensus' : authorDisplay, targetAgent: trustedAuthorAgent, provider }).htmlChunks;
      const total_chunks = chunks.length;
      totalChunks = total_chunks;
      const priorChunksSent = Math.min(total_chunks, Math.max(chunksSent, sent_message_ids.length));
      const alreadyTextSent = priorTextSent || priorChunksSent >= total_chunks;
      chunksSent = alreadyTextSent ? total_chunks : priorChunksSent;
      let effectiveThreadId = threadId;
      const initialParseMode = jsonOnly || preservePlainText ? null : (body?.parse_mode || body?.options?.parse_mode || 'HTML');
      const budget = { remainingMs: TELEGRAM_RETRY_BUDGET_MS };

      if (!alreadyTextSent) for (let index = chunksSent; index < total_chunks; index++) {
        const basePayload = {
          chat_id: chatId,
          text: chunks[index],
          disable_web_page_preview: true,
          ...(effectiveThreadId ? { message_thread_id: Number(effectiveThreadId) } : {}),
          ...(index === 0 && messageId ? {
            reply_to_message_id: Number(messageId),
            allow_sending_without_reply: true,
          } : {}),
          ...(initialParseMode ? { parse_mode: initialParseMode } : {}),
        };

        const outcome = await sendTelegramChunkWithFallback(env, basePayload, budget, subrequestBudget);
        if (outcome.ok) {
          if (outcome.threadRemoved) effectiveThreadId = null;
          chunksSent += 1;
          if (outcome.messageId != null) sent_message_ids.push(outcome.messageId);
          continue;
        }

        if (outcome.ambiguous) {
          return attachNonEnumerable({
            delivered: false,
            channel: 'telegram',
            chunks_sent: chunksSent,
            total_chunks,
            partial: chunksSent > 0 || artifactsSent > 0,
            sent_message_ids,
            unknown_ambiguous_index: index,
            ...(artifactStates.length ? { artifacts_sent: artifactsSent, artifacts_total: artifactStates.length, artifact_states: artifactStates } : {}),
            error: outcome.error || 'ambiguous_delivery_failure',
          }, { text_sent: false });
        }

        let recovery_notice_sent;
        if (chunksSent > 0) {
          recovery_notice_sent = false;
          try {
            const noticeText = `⚠️ وصل ${chunksSent}/${total_chunks} أجزاء من الرد، والباقي فشل في الإرسال. ابعت «كمّل» وأكمل من حيث وقفنا.`;
            const noticePayload = {
              chat_id: chatId,
              text: noticeText,
              disable_web_page_preview: true,
              ...(effectiveThreadId ? { message_thread_id: Number(effectiveThreadId) } : {}),
            };
            const noticeRes = await fetchTelegramSendMessage(env, noticePayload, 5000, subrequestBudget);
            const noticeJson = await readBoundedJsonBody(noticeRes).catch(() => ({}));
            recovery_notice_sent = Boolean(noticeRes.ok && noticeJson?.ok === true);
          } catch {
            recovery_notice_sent = false;
          }
        }

        return attachNonEnumerable({
          delivered: false,
          channel: 'telegram',
          chunks_sent: chunksSent,
          total_chunks,
          partial: chunksSent > 0 || artifactsSent > 0,
          sent_message_ids,
          unknown_ambiguous_index: null,
          ...(artifactStates.length ? { artifacts_sent: artifactsSent, artifacts_total: artifactStates.length, artifact_states: artifactStates } : {}),
          error: outcome.error || 'delivery_failed',
          ...(recovery_notice_sent !== undefined ? { recovery_notice_sent } : {}),
        }, { text_sent: false });
      }

      const textSentDone = alreadyTextSent || chunksSent === total_chunks;
      // B02: Never report delivered=true or outbox='sent' when any required artifact failed or is ambiguous.
      if (failedRequiredArtifacts > 0 || ambiguousRequiredArtifacts > 0) {
        const hasAmbiguous = ambiguousRequiredArtifacts > 0;
        const hasTooLarge = artifactStates.some(s => s && s.required !== false && (s.status === 'too_large' || s.status === 'unpersisted_oversized'));
        const result = {
          delivered: false,
          channel: 'telegram',
          ambiguous: hasAmbiguous,
          partial: artifactsSent > 0 || textSentDone || chunksSent > 0,
          text_delivered: textSentDone,
          artifacts_sent: artifactsSent,
          artifacts_total: artifactStates.length,
          artifact_states: artifactStates,
          error: hasAmbiguous ? 'ambiguous_artifact_delivery' : (hasTooLarge ? 'artifact_too_large_for_replay' : 'artifact_delivery_failed'),
        };
        attachNonEnumerable(result, { text_sent: textSentDone });
        return attachTelegramDeliveryMeta(result, {
          chunks_sent: chunksSent,
          total_chunks,
          partial: result.partial,
          sent_message_ids,
          unknown_ambiguous_index: hasAmbiguous ? artifactStates.findIndex(s => s.status === 'ambiguous') : null,
        });
      }

      return attachNonEnumerable(attachTelegramDeliveryMeta(
        {
          delivered: true,
          channel: 'telegram',
          ...(artifactsSent > 0 ? { artifacts_sent: artifactsSent, artifacts_total: artifactStates.length, artifact_states: artifactStates } : {}),
        },
        {
          chunks_sent: chunksSent,
          total_chunks,
          partial: false,
          sent_message_ids,
          unknown_ambiguous_index: null,
        }
      ), { text_sent: textSentDone });
    } catch {
      return attachNonEnumerable({
        delivered: false,
        channel: 'telegram',
        chunks_sent: chunksSent,
        total_chunks: totalChunks,
        partial: chunksSent > 0 || artifactsSent > 0,
        sent_message_ids,
        unknown_ambiguous_index: chunksSent < totalChunks ? chunksSent : null,
        error: 'delivery_failed',
      }, { text_sent: false });
    }
  }
  const isExplicitSlack = /^slack:/i.test(trimmedTarget) || /^\d+\.\d+$/.test(trimmedTarget);
  if (isExplicitSlack && !env.SLACK_BOT_TOKEN) {
    return { delivered: false, channel: 'slack', error: 'missing_token' };
  }
  if (!trimmedTarget && env.REPLY_DEFAULT_SLACK !== '1') return { delivered: false, channel: null, error: 'no_reply_target' }; // N143
  if (env.SLACK_BOT_TOKEN && (isExplicitSlack || !trimmedTarget)) {
    let channel = env.SLACK_CHANNEL_ID || null; // no hardcoded ID fallback: wrangler vars supply it; staging sentinel fails closed below
    let threadTs;
    if (/^slack:/i.test(trimmedTarget)) {
      const [, ch, ts] = trimmedTarget.split(':');
      if (ch) channel = ch;
      if (ts) threadTs = ts;
    } else if (trimmedTarget && /^\d+\.\d+$/.test(trimmedTarget)) {
      threadTs = trimmedTarget;
    }
    if (!channel || channel === 'STAGING_NOT_CONFIGURED') {
      return { delivered: false, channel: 'slack', error: 'missing_slack_channel' };
    }
    const fullText = ok
      ? `Bridge task: ${taskSummary}\nResult: ${resultSummary}`
      : `[Bridge ${jobStatus === 'retry_wait' ? 'retry scheduled' : 'failed'}] ${taskSummary}\n${resultSummary}`;
    const slackChunks = splitSlackReply(fullText);
    let sentChunks = 0;
    for (let index = 0; index < slackChunks.length; index++) {
      if (!consumeSubrequest(subrequestBudget, 1)) {
        return {
          delivered: false,
          channel: 'slack',
          error: 'subrequest_budget_exhausted',
          ...(sentChunks > 0 ? { partial: true, chunks_sent: sentChunks, total_chunks: slackChunks.length } : {}),
        };
      }
      let slackRes;
      try {
        slackRes = await fetch('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            channel,
            ...(threadTs ? { thread_ts: threadTs } : {}),
            text: slackChunks[index],
          }),
          signal: AbortSignal.timeout(8000),
        });
      } catch {
        return {
          delivered: false,
          channel: 'slack',
          error: 'delivery_failed',
          ambiguous: true,
          ...(sentChunks > 0 ? { partial: true, chunks_sent: sentChunks, total_chunks: slackChunks.length } : {}),
        };
      }
      const slackJson = await readBoundedJsonBody(slackRes).catch(() => ({}));
      if (!slackRes.ok || slackJson?.ok !== true) {
        const is5xx = slackRes.status >= 500 && slackRes.status <= 599;
        const errReason = slackJson?.error || (!slackRes.ok ? `http_${slackRes.status}` : null);
        if (errReason) {
          return {
            delivered: false,
            channel: 'slack',
            error: errReason,
            ...(is5xx ? { ambiguous: true } : {}),
            ...(sentChunks > 0 ? { partial: true, chunks_sent: sentChunks, total_chunks: slackChunks.length } : {}),
          };
        }
        return {
          delivered: false,
          channel: 'slack',
          ...(is5xx ? { ambiguous: true } : {}),
          ...(sentChunks > 0 ? { partial: true, chunks_sent: sentChunks, total_chunks: slackChunks.length } : {}),
        };
      }
      sentChunks += 1;
    }
    return { delivered: true, channel: 'slack' };
  }
  return { delivered: false, channel: null };
}

export async function sendTelegramMedia(env, chatId, mediaResult, threadId = null, replyToMessageId = null, caption = '') {
  const kind = mediaResult?.kind;
  const method = MEDIA_METHODS[kind];
  if (!method || !env?.TELEGRAM_BOT_TOKEN || !/^-?\d+$/.test(String(chatId))) return { delivered: false, error: 'invalid_media' };
  const field = kind === 'photo' ? 'photo' : kind;
  const maxBytes = MEDIA_MAX_BYTES[kind] ?? (20 * 1024 * 1024);

  let resolvedBytes = null;
  let resolvedContentType = mediaResult.contentType || 'application/octet-stream';
  let resolvedUrl = null;

  if (mediaResult.bytes instanceof Uint8Array || mediaResult.bytes instanceof ArrayBuffer) {
    const bytes = mediaResult.bytes instanceof Uint8Array ? mediaResult.bytes : new Uint8Array(mediaResult.bytes);
    if (bytes.byteLength > maxBytes) return { delivered: false, error: 'media_too_large' };
    resolvedBytes = bytes;
  } else {
    let url;
    try { url = assertPublicUrl(mediaResult.url); } catch { return { delivered: false, error: 'invalid_media_url' }; }
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'api.telegram.org' || host.endsWith('.telegram.org') || host === 't.me' || host.endsWith('.t.me') || host === 'telegram.me' || host.endsWith('.telegram.me')) return { delivered: false, error: 'invalid_media_url' };
    let current = url;
    let fallbackToValidatedUrl = false;
    try {
      for (let hop = 0; hop <= 3; hop += 1) {
        current = assertPublicUrl(current);
        const mediaResponse = await fetch(current, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8000) });
        if ([301, 302, 303, 307, 308].includes(mediaResponse.status)) {
          const location = mediaResponse.headers.get('location');
          if (!location || hop === 3) return { delivered: false, error: 'invalid_media_url' };
          current = assertPublicUrl(new URL(location, current).toString());
          const rHost = new URL(current).hostname.toLowerCase(); // N144 recheck redirect host
          if (rHost === 'api.telegram.org' || rHost.endsWith('.telegram.org') || rHost === 't.me' || rHost.endsWith('.t.me')) return { delivered: false, error: 'invalid_media_url' };
          continue;
        }
        if (!mediaResponse.ok) return { delivered: false, error: 'media_fetch_failed' };
        const declared = Number(mediaResponse.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) return { delivered: false, error: 'media_too_large' };
        const reader = mediaResponse.body?.getReader?.();
        if (!reader) {
          const arrBytes = new Uint8Array(await mediaResponse.arrayBuffer());
          if (arrBytes.byteLength > maxBytes) return { delivered: false, error: 'media_too_large' };
          resolvedBytes = arrBytes;
        } else {
          const chunks = [];
          let size = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > maxBytes) {
                await reader.cancel('media_too_large').catch(() => {});
                return { delivered: false, error: 'media_too_large' };
              }
              chunks.push(value);
            }
          } finally { reader.releaseLock?.(); }
          const merged = new Uint8Array(size);
          let offset = 0;
          for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
          resolvedBytes = merged;
        }
        resolvedContentType = mediaResponse.headers.get('content-type') || 'application/octet-stream';
        break;
      }
    } catch (e) {
      const msg = String(e?.message || e);
      if (/private|invalid|not allowed|blocked/i.test(msg)) return { delivered: false, error: 'invalid_media_url' };
      return { delivered: false, error: 'media_fetch_failed' }; // N144 no Telegram URL-fetch fallback
    }
    if (!resolvedBytes) return { delivered: false, error: 'invalid_media_url' };
  }

  const ext = kind === 'photo' ? 'jpg' : kind === 'voice' ? 'ogg' : kind === 'audio' ? 'mp3' : kind === 'video' ? 'mp4' : 'bin';
  const urlName = (()=>{try{return decodeURIComponent(new URL(mediaResult.url).pathname.split('/').filter(Boolean).pop()||'')}catch{return ''}})();
  // B27: Preserve Unicode NFC filenames (e.g. Arabic) safely at upload time instead of stripping to underscores.
  const filename = sanitizeArtifactFilename(mediaResult.filename || urlName || `${kind}.${ext}`, `${kind}.${ext}`);

  const buildRequestInit = (useThreadId, useReplyToId) => {
    const payload = {
      chat_id: String(chatId),
      ...(useThreadId != null ? { message_thread_id: Number(useThreadId) } : {}),
      ...(useReplyToId != null ? { reply_to_message_id: Number(useReplyToId), allow_sending_without_reply: true } : {}),
    };
    if (resolvedBytes) {
      const form = new FormData();
      for (const [key, value] of Object.entries(payload)) form.append(key, String(value));
      if (kind !== 'sticker' && caption) form.append('caption', String(caption).slice(0, 900));
      form.append(field, new Blob([resolvedBytes], { type: String(resolvedContentType).slice(0, 100) }), filename);
      return { method: 'POST', body: form, signal: AbortSignal.timeout(15000) };
    }
    const jsonPayload = {
      ...payload,
      [field]: resolvedUrl,
      ...(kind !== 'sticker' && caption ? { caption: String(caption).slice(0, 900) } : {}),
    };
    return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(jsonPayload), signal: AbortSignal.timeout(15000) };
  };

  let useThreadId = threadId != null && threadId !== '' ? Number(threadId) : null;
  let useReplyToId = replyToMessageId != null && replyToMessageId !== '' ? Number(replyToMessageId) : null;
  let transientRetries = 0;
  const budget = { remainingMs: TELEGRAM_RETRY_BUDGET_MS };

  while (true) {
    let response;
    try {
      response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, buildRequestInit(useThreadId, useReplyToId));
    } catch {
      // B02: Transport failure / lost response after Telegram accept is ambiguous, NOT a clean rejection.
      return { delivered: false, ambiguous: true, error: 'delivery_failed' };
    }
    const result = await readBoundedJsonBody(response).catch(() => ({}));
    if (response.ok && result.ok === true) {
      const okRes = { delivered: true };
      const msgId = result?.result?.message_id ?? null;
      return attachNonEnumerable(okRes, { message_id: msgId });
    }

    if (response.status === 429) {
      const waitMs = parseTelegramRetryAfterMs(response, result);
      if (transientRetries < TELEGRAM_MAX_TRANSIENT_RETRIES && waitMs <= budget.remainingMs) {
        budget.remainingMs -= waitMs;
        transientRetries += 1;
        await sleep(waitMs);
        continue;
      }
      return { delivered: false, error: result?.description || 'rate_limited' };
    }

    if (response.status >= 500 && response.status <= 599) {
      return { delivered: false, ambiguous: true, error: result?.description || 'ambiguous_delivery_failure' }; // N144
    }

    if (useReplyToId != null && isTelegramReplyNotFoundError(response, result)) {
      useReplyToId = null;
      continue;
    }

    if (useThreadId != null && isTelegramThreadNotFoundError(response, result)) {
      useThreadId = null;
      continue;
    }

    return { delivered: false, error: result?.description || 'delivery_failed' };
  }
}

export function splitSlackReply(text, maxChars = SLACK_MAX_CHARS, maxChunks = 6) {
  return splitTelegramReply(text, Math.min(maxChars, 40000), maxChunks);
}

function adjustSurrogateBoundary(str, boundary, allowAdvance = false) {
  if (boundary > 0 && boundary < str.length && /[\uD800-\uDBFF]/.test(str[boundary - 1]) && /[\uDC00-\uDFFF]/.test(str[boundary])) {
    if (boundary > 1) return boundary - 1;
    return allowAdvance ? boundary + 1 : 0;
  }
  return boundary;
}

export function splitTelegramReply(text, maxChars = 3500, maxChunks = 6) {
  let remaining = String(text ?? '').replace(/\r\n?/g, '\n');
  if (remaining.length <= maxChars) return [remaining];

  const chunks = [];
  let inCodeBlock = false;
  let codeBlockFence = '```';

  while (remaining.length > maxChars && chunks.length < maxChunks - 1) {
    const room = Math.max(1, maxChars - 8); // N144 reserve fence-closure room
    const newline = remaining.lastIndexOf('\n', room - 1);
    const space = remaining.lastIndexOf(' ', room - 1);
    let boundary = newline > 0 ? newline + 1 : (space > 0 ? space + 1 : room);
    boundary = adjustSurrogateBoundary(remaining, boundary, true); // no surrogate split
    let chunk = remaining.slice(0, boundary);
    remaining = remaining.slice(boundary);

    const codeBlockMatches = chunk.match(/```[a-zA-Z0-9_-]*/g) || [];
    for (const match of codeBlockMatches) {
      inCodeBlock = !inCodeBlock;
      if (inCodeBlock && match.length > 3) codeBlockFence = match;
      else if (!inCodeBlock) codeBlockFence = '```';
    }

    if (inCodeBlock) {
      chunk = `${chunk}\n\`\`\``;
      remaining = `${codeBlockFence}\n${remaining}`;
    }

    chunks.push(chunk);
  }
  if (remaining.length > maxChars) {
    const limit = Math.max(1, maxChars - 1);
    const newline = remaining.lastIndexOf('\n', limit - 1);
    const space = remaining.lastIndexOf(' ', limit - 1);
    let boundary = newline > 0 ? newline + 1 : (space > 0 ? space + 1 : limit);
    boundary = adjustSurrogateBoundary(remaining, boundary, false); // no surrogate split on truncation
    chunks.push(`${remaining.slice(0, boundary).trimEnd()}…`);
  } else if (remaining) chunks.push(remaining);
  return chunks;
}

export function completionReplySummary(body, replyTarget, secrets, jobStatus = null) {
  const retrying = jobStatus === 'retry_wait';
  const isTelegram = /^telegram:/i.test(replyTarget ?? '');
  const answer = redactSensitiveText(String(retrying
    ? `This attempt failed and the job will be retried. ${body.error ?? ''}`
    : body.ok ? (body.output ?? '') : (body.error ?? '')), secrets, isTelegram ? 16000 : 500);
  // Preserve the answer's formatting for Telegram and do not include its echoed prompt header.
  const cleanAnswer = isTelegram ? answer.replace(/^\s*\[Cloud fallback:[^\]]*\]\s*/gim, '').trim() : answer;
  return isTelegram ? cleanAnswer : cleanAnswer.replace(/[\r\n]+/g, ' ').slice(0, 240);
}

export async function recordTelegramReplyDelivery(doState, jobKey, replyTarget, replyStatus, provider, timing = null) {
  if (!replyTarget || !/^telegram:/i.test(replyTarget)) return;
  const hasTiming = Boolean(timing && typeof timing === 'object' && Object.keys(timing).length > 0);
  const channelKind = hasTiming
    ? (timing.channelKind
      || (timing.executionPlane === 'local-daemon' ? 'local' : null)
      || ((replyStatus?.media || (replyStatus?.artifacts_sent ?? 0) > 0 || (replyStatus?.artifacts_total ?? 0) > 0) ? 'media' : 'text'))
    : null;
  const toMs = (v) => (v !== undefined && v !== null && Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v)) : null);
  await doState.recordHopTelemetry?.(jobKey, 'telegram_reply_delivery', {
    agent: 'telegram',
    status: replyStatus?.delivered === true ? 'delivered' : (replyStatus?.ambiguous ? 'ambiguous' : 'failed'),
    source: 'telegram',
    extra: {
      provider: provider ?? null,
      // N124: failure reason telemetry (names/codes only, redacted upstream)
      failure_reason: replyStatus?.delivered === true ? null
        : String(replyStatus?.reason ?? replyStatus?.error ?? replyStatus?.status ?? 'unknown').slice(0, 200),
      ...(hasTiming ? {
        channel_kind: channelKind,
        queue_ms: toMs(timing.queueMs ?? timing.queue_ms),
        exec_ms: toMs(timing.execMs ?? timing.exec_ms),
        delivery_ms: toMs(timing.deliveryMs ?? timing.delivery_ms ?? replyStatus?.delivery_ms),
        attempt: Number.isFinite(timing.attempt) ? timing.attempt : null,
      } : {}),
      ...(replyStatus?.partial ? { partial: true } : {}),
      ...(replyStatus?.ambiguous ? { ambiguous: true } : {}),
    },
  });
}

export function workerVersionMetadata(env = {}) {
  const value = env.CF_VERSION_METADATA;
  if (!value || typeof value !== 'object') return null;
  const metadata = {};
  for (const key of ['id', 'tag', 'timestamp']) {
    if (typeof value[key] === 'string' && value[key].length <= 160) metadata[key] = value[key];
  }
  return Object.keys(metadata).length ? metadata : null;
}

// Delivery-outbox gate for EVERY completion delivery path (Claude/
// queue #2 residual): claim the durable intent before sending, mark
// sent/ambiguous/failed after; sent/ambiguous intents are never
// resent. Falls back to direct delivery only when the caller has no
// intent or the state lacks outbox methods (legacy test doubles).
// intent may be an object, or null with enqueue={jobKey,replyTarget,
// output} to create it here (consensus final: no job completion txn).
export async function deliverViaOutbox({ state, intent = null, enqueue = null, ...delivery }) {
  let row = intent;
  if (!row && enqueue && typeof state?.enqueueDeliveryIntent === 'function') {
    row = await state.enqueueDeliveryIntent(enqueue.jobKey, enqueue.replyTarget, enqueue.output);
  }
  if (!row || typeof state?.claimDeliveryIntent !== 'function') {
    return deliverReplyTarget({ ...delivery, state });
  }
  const fullRow = (typeof state?.getDeliveryOutboxRow === 'function' ? await state.getDeliveryOutboxRow(row.id) : null) ?? row;
  const persisted = parsePersistedOutboxState(fullRow);
  const incomingArtifacts = Array.isArray(delivery.body?.artifacts) ? delivery.body.artifacts : null;
  const incomingFp = incomingArtifacts && incomingArtifacts.length > 0 ? computeArtifactsFingerprint(incomingArtifacts) : null;
  // B14 defense-in-depth: detect file-only / filename-only replay conflict even before ingress passes artifacts to completeJob.
  if (persisted.artifactsFingerprint && incomingFp !== persisted.artifactsFingerprint && (incomingFp !== null || persisted.artifactStates.length > 0)) {
    return {
      delivered: false,
      channel: fullRow.channel,
      output_mismatch: true,
      conflict: true,
      error: 'output_mismatch',
      outbox_id: fullRow.id,
      outbox_status: fullRow.status,
    };
  }
  const claimed = await state.claimDeliveryIntent(fullRow.id);
  if (!claimed) {
    return { delivered: fullRow.status === 'sent', channel: fullRow.channel,
      reason: `outbox_${fullRow.status}`, outbox_id: fullRow.id, outbox_status: fullRow.status };
  }
  // B02: Reconstruct delivery state from durable outbox columns (never discard per-part progress).
  const baseEntries = buildPersistedArtifactEntries(
    incomingArtifacts && incomingArtifacts.length > 0 ? incomingArtifacts : persisted.artifacts,
    { secrets: delivery.secrets ?? [], priorEntries: persisted.artifactStates },
  );
  const mergedArtifacts = incomingArtifacts && incomingArtifacts.length > 0 ? incomingArtifacts : persisted.artifacts;
  const persistedChunksSent = Math.max(
    Number.isInteger(delivery.body?.chunks_sent) && delivery.body.chunks_sent >= 0 ? delivery.body.chunks_sent : 0,
    persisted.textMessageIds.length,
  );
  const effectiveBody = {
    ...(delivery.body && typeof delivery.body === 'object' ? delivery.body : {}),
    ...(mergedArtifacts.length > 0 ? { artifacts: mergedArtifacts } : {}),
    ...(persisted.artifactStates.length > 0 ? { artifact_states: persisted.artifactStates } : {}),
    text_sent: persisted.textSent,
    chunks_sent: persistedChunksSent,
    sent_message_ids: persisted.textMessageIds,
  };
  const deliveryStartedAt = Date.now();
  const replyStatus = await deliverReplyTarget({ ...delivery, body: effectiveBody, state });
  const deliveryMs = Math.max(0, Date.now() - deliveryStartedAt);
  const mergedStates = mergeArtifactStates(baseEntries, replyStatus?.artifact_states ?? []);
  const nextTextSent = Boolean(persisted.textSent || replyStatus?.text_sent === true || replyStatus?.text_delivered === true || replyStatus?.delivered === true);
  const nextTextMessageIds = Array.isArray(replyStatus?.sent_message_ids) && replyStatus.sent_message_ids.length > 0
    ? replyStatus.sent_message_ids
    : persisted.textMessageIds;
  const hasAmbiguousPart = mergedStates.some(s => s && s.required !== false && s.status === 'ambiguous');
  const allSent = replyStatus?.delivered === true && allRequiredPartsSent(mergedStates, nextTextSent);
  const mark = allSent ? 'sent' : (replyStatus?.ambiguous || hasAmbiguousPart) ? 'ambiguous' : 'failed';
  if (typeof state?.saveDeliveryProgress === 'function') {
    await state.saveDeliveryProgress(fullRow.id, {
      status: mark,
      error: mark === 'sent' ? null : (replyStatus?.error ?? null),
      artifactStates: mergedStates,
      artifactsFingerprint: persisted.artifactsFingerprint ?? incomingFp,
      textSent: nextTextSent,
      textMessageIds: nextTextMessageIds,
    });
  } else {
    await state.markDeliveryIntent?.(fullRow.id, mark, replyStatus.error ?? null);
  }
  const out = { ...replyStatus, outbox_id: fullRow.id, outbox_status: mark, delivery_ms: deliveryMs };
  if (replyStatus?.sent_message_ids !== undefined) {
    for (const [key, value] of Object.entries({
      chunks_sent: replyStatus.chunks_sent,
      total_chunks: replyStatus.total_chunks,
      partial: replyStatus.partial,
      sent_message_ids: replyStatus.sent_message_ids,
      unknown_ambiguous_index: replyStatus.unknown_ambiguous_index,
    })) {
      if (!Object.prototype.propertyIsEnumerable.call(out, key) && value !== undefined) {
        Object.defineProperty(out, key, { value, enumerable: false, configurable: true });
      }
    }
  }
  return attachNonEnumerable(out, { text_sent: nextTextSent });
}
