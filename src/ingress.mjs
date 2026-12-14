import { verifySlackEvent } from './slack-ingress.mjs';
import { assertPublicUrl, hmacSha256Hex, readBoundedJsonBody, redactSensitiveText, safeFetch, signAgentCard, timingSafeEqual, verifyBridgeHmac, verifyNotionSignature, verifySlackSignature } from './security.mjs';
import { buildWwwAuthenticateHeader, EXPOSE_HEADERS, handleOAuthRequest, hasRequiredScope, sha256Hex, verifyBearerOrOAuthToken } from './oauth-mcp.mjs';
import { approvalFingerprintInput, approvalScopeCardLines, approvalScopeIsValid, approvalScopeRecord } from './approval-fingerprint.mjs';
import { handleMcpRequest, scheduleCloudExecutionIfEligible } from './mcp.mjs';
import { answerTelegramCallback, completionReplySummary, deliverReplyTarget, deliverViaOutbox, envSecrets, recordTelegramReplyDelivery, sendTelegramChatAction, sendTelegramText, splitTelegramReply, validateReplyTarget, workerVersionMetadata } from './reply-delivery.mjs';
import { handleOpenClawChatCompletions, handleOpenClawHookAgent } from './openclaw-adapter.mjs';
import { fetchSafeUrlContent, generateFreeImage, generateFreeSpeech } from './llm-mesh.mjs';
import { renderClientAnalyticsReport, renderPersonalAnalyticsReport, sanitizeExtractedMemory } from './client-intelligence.mjs';
import { CLOUD_ONLY_TARGET_AGENTS } from './cloud-executor.mjs';
import { AUTHOR_AGENTS, BOTH_AGENTS, TELEGRAM_AGENTS, formatCoordinationClaim, isExternalHandoffAgent, isTelegramAgentEnabled, labelAgentReply, commandSuffixAllowed, parseTelegramAgentCommand, parseTelegramAgentsCommand, parseTelegramBothCommand, telegramAgentStatus } from './telegram-agents.mjs';
import { buildTelegramLinkQueueEntry, buildTelegramMediaQueueEntry, classifyTelegramMediaSize, isCredentialFileName, parseTelegramMedia, telegramMediaReference } from './telegram-media.mjs';
import { CONSENSUS_MODES, buildConsensusTask, consensusDisplayName, consensusJobId, consensusParticipants, isConsensusModeEnabled, isDualConsensusEnabled, parseConsensusCommand, parseConsensusJobId } from './dual-consensus.mjs';
import { buildTelegramFastPathReply, classifyTelegramFastPath } from './telegram-fast-path.mjs';
import { TELEGRAM_MEDIA_EXTRACTION_PROMPT, TELEGRAM_QUALITY_INSTRUCTION } from './telegram-format.mjs';
import { PURPOSE_TOKENS, authorizePurpose, purposeTokenStatus, resolvePurposeToken, verifyBearerPurpose } from './scoped-tokens.mjs';
import { MESH_AUTHOR_TOKEN_ENV, createMeshSeenSet, decideMeshRelay, isMeshProtocolEnabled, meshDigest, selectRelayPeers, validateMeshEnvelope, verifyMeshEnvelope } from './mesh-protocol.mjs';
export { TELEGRAM_REFERENCE_MAX_BYTES, classifyTelegramMediaSize, parseTelegramMedia, telegramMediaReference } from './telegram-media.mjs';
export { completionReplySummary, deliverReplyTarget, envSecrets, recordTelegramReplyDelivery, sendTelegramReply, splitTelegramReply, validateReplyTarget, workerVersionMetadata };

const maxBytes = 32768;
const completionMaxBytes = 262144;
const validModes = new Set(['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline']);
const validTargetAgents = new Set(['auto', 'codex', 'dsh', 'claude', 'claude-code', 'goose', 'chatgpt', ...CLOUD_ONLY_TARGET_AGENTS]);
const inboxModeMap = Object.freeze({
  solo: 'solo',
  router: 'router',
  code: 'router',
  ops: 'router',
  linear: 'router',
  review: 'builder-reviewer',
  'builder-reviewer': 'builder-reviewer',
  research: 'parallel-research',
  'parallel-research': 'parallel-research',
  council: 'council',
  'autonomous-pipeline': 'autonomous-pipeline',
});
const PRIVILEGED_MODES = new Set(['builder-reviewer', 'autonomous-pipeline']);

function getWebhookHmacSecret(env) {
  const hmac = typeof env.CF_HMAC_SECRET === 'string' ? env.CF_HMAC_SECRET.trim() : '';
  const daemon = typeof env.CF_WEBHOOK_SHARED_SECRET === 'string' ? env.CF_WEBHOOK_SHARED_SECRET.trim() : '';
  if (!hmac) return null;
  if (daemon && timingSafeEqual(hmac, daemon)) return null;
  if (!daemon) {
    // Legacy shared secret may be retired only in strict mode with every
    // legacy-shared purpose token issued; otherwise its absence is a
    // misconfiguration (a legacy surface would silently lose its credential).
    const strict = String(env.SCOPED_TOKENS_STRICT || '').trim() === '1';
    const allIssued = Object.values(PURPOSE_TOKENS).filter(s => s.legacyShared)
      .every(s => typeof env[s.envName] === 'string' && env[s.envName].trim());
    if (!strict || !allIssued) return null;
  }
  // Scoped tokens: the HMAC surface secret must also differ from every
  // configured per-purpose token, or one value unlocks two surfaces.
  for (const spec of Object.values(PURPOSE_TOKENS)) {
    const value = typeof env[spec.envName] === 'string' ? env[spec.envName].trim() : '';
    if (value && timingSafeEqual(hmac, value)) return null;
  }
  return hmac;
}

function authMisconfiguredResponse() {
  return Response.json({ error: 'auth_misconfigured' }, { status: 503 });
}

function resolveValidMode(explicitMode, prefixMode) {
  if (explicitMode !== undefined && explicitMode !== null && explicitMode !== '') {
    if (typeof explicitMode !== 'string' || !validModes.has(explicitMode)) {
      throw new Error(`Invalid mode: ${explicitMode}`);
    }
    return explicitMode;
  }
  if (prefixMode) return inboxModeMap[prefixMode.toLowerCase()] ?? 'router';
  return 'router';
}

function resolveUntrustedMode(prefixMode) {
  const mapped = resolveValidMode(null, prefixMode);
  if (PRIVILEGED_MODES.has(mapped) || prefixMode === 'code' || prefixMode === 'review') {
    return { mode: 'router', downgraded: true };
  }
  return { mode: mapped, downgraded: false };
}

function isEmailSenderAuthorized(payload, env) {
  const allowedSenders = String(env?.ALLOWED_EMAIL_SENDERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const allowedDomains = String(env?.ALLOWED_EMAIL_DOMAINS || '').split(',').map(s => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  if (allowedSenders.length === 0 && allowedDomains.length === 0) {
    return { configured: false, authorized: false, sender: null };
  }
  const candidate = payload?.original_sender
    || payload?.from
    || (typeof payload?.sender === 'string' && payload.sender.includes('@') ? payload.sender : '')
    || '';
  const rawInput = String(candidate).trim();
  if (!rawInput || /[\r\n]/.test(rawInput)) {
    return { configured: true, authorized: false, sender: null };
  }
  const rfcMatch = /^(?:[^<>@]*<([^<>\s@]+@[^<>\s@]+)>|([^<>\s@]+@[^<>\s@]+))$/.exec(rawInput);
  const rawSender = (rfcMatch?.[1] || rfcMatch?.[2] || '').trim().toLowerCase();
  const atParts = rawSender.split('@');
  if (!rawSender || atParts.length !== 2 || !atParts[0] || !atParts[1]) {
    return { configured: true, authorized: false, sender: rawSender || null };
  }
  const domain = atParts[1];
  const ok = allowedSenders.includes(rawSender) || allowedDomains.includes(domain);
  return { configured: true, authorized: ok, sender: rawSender };
}

function doProxyHeader(env) {
  // N110 + scoped tokens: internal DO calls carry only the
  // internal-do purpose token (legacy shared secret until
  // BRIDGE_INTERNAL_DO_TOKEN is issued), never master/daemon tokens.
  const { token } = resolvePurposeToken(env, 'internal-do');
  return token ? { authorization: `Bearer ${token}` } : {};
}

function truncateUtf8(value, maxByteLength = maxBytes) {
  const text = String(value ?? '');
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxByteLength) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encoder.encode(text.slice(0, mid)).byteLength <= maxByteLength) low = mid;
    else high = mid - 1;
  }
  let sliced = text.slice(0, low);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) sliced = sliced.slice(0, -1);
  return sliced;
}

function escapeSlackMrkdwn(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, "'");
}

function hasMuseBacking(env) {
  // N68: muse is default-OFF. Generic cloud/mesh backing must not admit
  // muse jobs that then strand waiting_external_connector; only an
  // explicit operator opt-in (MUSE_ENABLED=1) enables the target.
  return isTelegramAgentEnabled('muse', env);
}

function validateTargetAgent(targetAgent, env = null) {
  if (targetAgent === undefined || targetAgent === null || targetAgent === '') return null;
  if (targetAgent === 'antigravity') throw new Error('Invalid target_agent: antigravity; the local CLI has no enforced read-only sandbox');
  if (typeof targetAgent !== 'string' || !validTargetAgents.has(targetAgent.trim())) {
    throw new Error(`Invalid target_agent: ${targetAgent}`);
  }
  const normalized = targetAgent.trim();
  if (isExternalHandoffAgent(normalized) && env !== null && !isTelegramAgentEnabled(normalized, env)) {
    throw new Error(`Invalid target_agent: ${normalized}`);
  }
  // ChatGPT is trio/consensus-only with its own exact-'1' gate; a
  // plain dispatch must not bypass CHATGPT_ENABLED (it previously
  // queued/cloud-substituted with the gate off).
  if (normalized === 'chatgpt' && env !== null && env.CHATGPT_ENABLED !== '1') {
    throw new Error('Invalid target_agent: chatgpt');
  }
  return normalized;
}

function validateTaskSize(task) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task must be a non-empty string');
  if (new TextEncoder().encode(task).byteLength > maxBytes) throw new Error('task exceeds 32 KiB limit');
}

function extractCommandPrefix(text) {
  const normalized = String(text || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/^(?:\s*(?:<@[A-Z0-9]+>[\s,:-]*))+/i, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  return normalized.match(/^\/(code|review|research|council|ops|linear|solo|router|builder-reviewer|parallel-research|autonomous-pipeline)\b/i)?.[1]?.toLowerCase() ?? null;
}

async function readBoundedBody(request, limit = maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > limit) throw new Error('Request exceeds size limit');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readJsonBounded(request, limit = maxBytes) {
  let raw;
  try {
    raw = await readBoundedBody(request, limit);
  } catch (err) {
    if (err instanceof TypeError) return { status: 400, error: 'Invalid UTF-8 body' };
    return { status: 413, error: 'Payload too large' };
  }
  try {
    return { ok: true, raw, data: JSON.parse(raw || '{}') };
  } catch {
    return { status: 400, error: 'Invalid JSON' };
  }
}

async function readRawBodySafely(request, limit = maxBytes) {
  try {
    return { ok: true, raw: await readBoundedBody(request, limit) };
  } catch (err) {
    if (err instanceof TypeError) return { ok: false, response: new Response('Invalid UTF-8 body', { status: 400 }) };
    return { ok: false, response: new Response('Payload too large', { status: 413 }) };
  }
}

function maskTelegramHandle(username) {
  if (typeof username !== 'string' || !username) return 'unknown';
  return `user****${username.slice(-2)}`;
}

function telegramDisplayName(from = {}) {
  const name = [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim();
  if (name) return name.slice(0, 160);
  if (typeof from.username === 'string' && from.username.trim()) return `@${from.username.replace(/^@/, '').slice(0, 64)}`;
  return String(from.id ?? 'unknown').slice(0, 128);
}

function telegramPromptName(from = {}) {
  return [from.first_name, from.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim() || 'the user';
}

function sharedTelegramPhone(message, chatId, userId) {
  const contact = message.contact;
  if (typeof contact?.phone_number !== 'string' || !contact.phone_number.trim()) return null;
  const sharedWithSender = contact.user_id != null && String(contact.user_id) === userId;
  const sharedInPrivateChat = contact.user_id == null && String(chatId) === userId;
  return sharedWithSender || sharedInPrivateChat ? contact.phone_number.trim().slice(0, 64) : null;
}

// Thin wrapper over the shared sender in reply-delivery.mjs
// (Track C union: ingress logic moved verbatim there). Exported
// signature and boolean return preserved for all callers/tests.
async function sendTelegramReply(env, chatId, text, threadId = null, replyToMessageId = null, replyMarkup = null, parseMode = null) {
  const outcome = await sendTelegramText(env, { chatId, text, threadId, replyToMessageId, replyMarkup, parseMode }).catch(() => ({ ok: false }));
  return outcome.ok === true;
}

export const TELEGRAM_MAX_MEDIA_BYTES = Math.floor(19.5 * 1024 * 1024); // 20,447,232 bytes (~19.5MB, safely under Telegram Bot API 20MB limit)

export function startTelegramTypingHeartbeat(env, chatId, threadId = null, maxDurationMs = 25000) {
  let active = true;
  let timerId = null;
  let resolveSleep = null;
  const promise = (async () => {
    const intervalMs = 4500;
    const start = Date.now();
    while (active && (Date.now() - start < maxDurationMs)) {
      await sendTelegramChatAction(env, chatId, 'typing', threadId).catch(() => false);
      if (!active) break;
      await new Promise(resolve => {
        resolveSleep = resolve;
        timerId = setTimeout(resolve, intervalMs);
        if (typeof timerId?.unref === 'function') timerId.unref();
      });
    }
  })();
  return {
    stop() {
      active = false;
      if (timerId) clearTimeout(timerId);
      if (resolveSleep) resolveSleep();
    },
    promise,
  };
}

export function parseTelegramAllowlist(env) {
  const combined = [
    env?.TELEGRAM_ALLOWED_CHAT_IDS,
    env?.TELEGRAM_ALLOWED_CHAT_ID,
    env?.TELEGRAM_OWNER_CHAT_ID,
    env?.TELEGRAM_OWNER_ID,
  ].filter(Boolean).map(v => String(v).trim()).filter(Boolean).join(',');
  return combined.split(',').map(v => v.trim()).filter(Boolean);
}

export function isTelegramOwner(userId, chatId, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  const uid = String(userId ?? '').trim();
  const cid = String(chatId ?? '').trim();
  if (uid && allowlist.includes(uid)) return true;
  // N137: group/supergroup chat (negative id) membership is not ownership;
  // chat-id allowlist only counts for private chats (cid === uid shape).
  return Boolean(cid && !cid.startsWith('-') && allowlist.includes(cid));
}

export { sendTelegramChatAction };

function telegramWelcomeKeyboard() {
  return { inline_keyboard: [
    [{ text: 'العربية', callback_data: 'lang:ar' }, { text: 'English', callback_data: 'lang:en' }],
    [{ text: '✨ Recommendations', callback_data: 'rec:run' }],
  ] };
}

function isArabicTelegramUser(from = {}, sample = '') {
  return String(from?.language_code ?? '').toLowerCase().startsWith('ar') || /[\u0600-\u06ff]/u.test(String(sample || ''));
}

async function sendTelegramMultipart(env, method, fields = {}, fileField, bytes, filename, contentType) {
  if (!env?.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function' || !bytes?.byteLength) return false;
  try {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') form.append(key, String(value));
    }
    if (fields.reply_to_message_id && !fields.allow_sending_without_reply) {
      form.append('allow_sending_without_reply', 'true');
    }
    form.append(fileField, new Blob([bytes], { type: contentType || 'application/octet-stream' }), filename);
    const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(10000),
    });
    return Boolean(response.ok && (await readBoundedJsonBody(response).catch(() => ({}))).ok === true);
  } catch {
    return false;
  }
}

function telegramContactSavedReply(from, displayName) {
  const arabic = isArabicTelegramUser(from, displayName);
  return arabic
    ? `شكراً يا ${displayName}! تم حفظ رقمك واسمك بدون أي تسجيل دخول — أرسل رسالتك أو ملفك أو صوتك الآن.`
    : `Thanks, ${displayName}! Your name and number are saved with no login needed — send a message, voice note, photo, or file anytime.`;
}

function telegramWelcome(from, displayName, { hasRealName = true } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  if (arabic) {
    const nameHint = hasRealName ? '' : ' لإضافة اسمك المفضل في ملفك الشخصي، أرسل لي: "اسمي ...".';
    return `أهلاً ${displayName}! لا تحتاج إلى تسجيل دخول — يتم حفظ معرّف تيليجرام واسمك تلقائياً في ملفك الشخصي لتخصيص التوصيات والمهام المجدولة لك.${nameHint} أرسل نصاً أو رسالة صوتية أو صورة أو فيديو أو ملفاً في أي وقت، وسأساعدك.`;
  }
  const nameHint = hasRealName ? '' : ' To set your preferred name, just reply with "my name is ...".';
  return `Welcome, ${displayName}! No login is needed — your Telegram ID/number and name are saved automatically in your personal profile to customize recommendations and scheduled plans.${nameHint} Send me text, a voice note, photo, video, or file anytime, and I’ll help.`;
}

function telegramFirstUseNotice(from, displayName, { hasRealName = true } = {}) {
  const arabic = isArabicTelegramUser(from, displayName);
  if (arabic) {
    const namePrompt = hasRealName ? '' : ' ويمكنك إخباري باسمك المفضل عبر إرسال "اسمي ...".';
    return `مرحباً ${displayName}! تم إنشاء ملفك الشخصي تلقائياً باستخدام معرّف تيليجرام واسمك بدون تسجيل دخول أو كلمة مرور لتخصيص التوصيات والمهام لك.${namePrompt}`;
  }
  const namePrompt = hasRealName ? '' : ' You can also reply with "my name is ..." anytime to set your preferred name.';
  return `Hi ${displayName}! Your personal profile was created automatically using your Telegram ID/number and name (no login or password needed) to personalize recommendations and tasks.${namePrompt}`;
}

export const TELEGRAM_CHANNEL_INSTRUCTION = 'Telegram channel context: The user is messaging from mobile (Android/iOS) or desktop. Never ask for or mention local PC filesystem paths (C:, E:, /home, or server drives). Fully OS-agnostic. All media/file/sticker types are accepted up to 19.5MB (the cloud Telegram Bot API download ceiling is 20MB; larger files such as 100MB cannot be downloaded by a cloud bot at all). If attached media is unreadable (media_unreadable marker), a link is unreadable (link_unreadable marker), or a file exceeds 19.5MB (accepted up to 100MiB as a queued reference for the local daemon/named agent, not yet read), tell the user honestly in their language, or ask for a compressed copy/direct HTTPS link for immediate analysis; never invent media or link contents you could not read. Keep replies fast, natural, concise, and tailored to the user’s language (Arabic/English) and interests. ' + TELEGRAM_QUALITY_INSTRUCTION;

function naturalMediaPrompt(mediaType, displayName, from) {
  const arabic = isArabicTelegramUser(from, displayName);
  return `${arabic ? `أجب ${displayName} بالمصرية بناءً على ${mediaType} المرفق وسياق المحادثة.` : `Help ${displayName} using the attached ${mediaType} and conversation context.`} ${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
}

const telegramMedia = parseTelegramMedia;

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

export function uint8ToBase64(bytes) {
  if (!bytes || bytes.byteLength === 0) return '';
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x4000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

export async function extractZipEntries(bytes, maxEntries = 50) {
  if (!bytes || bytes.byteLength < 30) return [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = [];
  // N150: parse central directory (handles data-descriptor entries).
  let eocd = -1;
  for (let i = bytes.byteLength - 22; i >= Math.max(0, bytes.byteLength - 22 - 65536); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd >= 0) {
    const count = view.getUint16(eocd + 10, true);
    let off = view.getUint32(eocd + 16, true);
    for (let n = 0; n < count && entries.length < maxEntries && off + 46 <= bytes.byteLength; n++) {
      if (view.getUint32(off, true) !== 0x02014b50) break;
      const method = view.getUint16(off + 10, true);
      const compressedSize = view.getUint32(off + 20, true);
      const uncompressedSize = view.getUint32(off + 24, true);
      const nameLen = view.getUint16(off + 28, true);
      const extraLen = view.getUint16(off + 30, true);
      const commentLen = view.getUint16(off + 32, true);
      const localOff = view.getUint32(off + 42, true);
      if (off + 46 + nameLen > bytes.byteLength) break;
      const fileName = new TextDecoder().decode(bytes.subarray(off + 46, off + 46 + nameLen));
      // Resolve data via local header at localOff.
      if (localOff + 30 <= bytes.byteLength && view.getUint32(localOff, true) === 0x04034b50) {
        const lName = view.getUint16(localOff + 26, true);
        const lExtra = view.getUint16(localOff + 28, true);
        const dataStart = localOff + 30 + lName + lExtra;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd <= bytes.byteLength) {
          entries.push({ fileName, method, compressedSize, uncompressedSize, data: bytes.subarray(dataStart, dataEnd) });
        }
      }
      off += 46 + nameLen + extraLen + commentLen;
    }
    if (entries.length) return entries;
  }
  // Fallback: local-header scan (legacy zips without central directory).
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && entries.length < maxEntries) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const flags = view.getUint16(offset + 6, true);
    const method = view.getUint16(offset + 8, true);
    const compressedSize = view.getUint32(offset + 18, true);
    const uncompressedSize = view.getUint32(offset + 22, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    if (flags & 0x08) break; // data descriptor: sizes unknown locally
    if (offset + 30 + nameLen + extraLen > bytes.byteLength) break;
    const fileName = new TextDecoder().decode(bytes.subarray(offset + 30, offset + 30 + nameLen));
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) break;
    entries.push({ fileName, method, compressedSize, uncompressedSize, data: bytes.subarray(dataStart, dataEnd) });
    offset = dataEnd;
  }
  return entries;
}
export async function decompressDeflateRaw(compressedBytes, limit = 65536, format = 'deflate-raw') {
  if (!compressedBytes || compressedBytes.byteLength === 0) return '';
  try {
    if (typeof DecompressionStream === 'function') {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      writer.write(compressedBytes).catch(() => {});
      writer.close().catch(() => {});
      const reader = ds.readable.getReader();
      const parts = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        parts.push(total > limit ? value.subarray(0, value.byteLength - (total - limit)) : value); // N150 exact cap
        if (total >= limit) { total = Math.min(total, limit);
          await reader.cancel().catch(() => {});
          break;
        }
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return new TextDecoder().decode(out);
    }
  } catch {}
  return null;
}

export function xmlToPlainText(xml) {
  if (!xml || typeof xml !== 'string') return '';
  return xml
    .replace(/<w:p(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<row(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<a:p(?:\s+[^>]*)?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Office part cap: parity across deflated/stored and docx/xlsx/pptx/odf/
// epub (was silent 65536 for deflated office parts). Truncation is ALWAYS
// marked explicitly — never a silent cut presented as a full read.
export const OFFICE_PART_MAX_BYTES = 262144;
const TRUNC_MARK = `\n[truncated: part exceeded ${OFFICE_PART_MAX_BYTES} bytes]`;

async function readZipEntryText(entry) {
  if (!entry) return { text: '', truncated: false };
  const truncated = Number(entry.uncompressedSize) > OFFICE_PART_MAX_BYTES
    || (entry.method !== 8 && entry.data.byteLength > OFFICE_PART_MAX_BYTES);
  const text = entry.method === 8
    ? await decompressDeflateRaw(entry.data, OFFICE_PART_MAX_BYTES)
    : new TextDecoder().decode(entry.data.subarray(0, OFFICE_PART_MAX_BYTES));
  return { text: text ?? '', truncated };
}
function withTruncMark(plain, truncated) {
  return truncated && plain ? `${plain}${TRUNC_MARK}` : plain;
}
function decodeXmlEntities(s) {
  return String(s ?? '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}
function xmlAttr(tag, name) {
  const m = String(tag).match(new RegExp(`\\b${name}="([^"]*)"`));
  return m ? decodeXmlEntities(m[1]) : null;
}
// All <t> run texts inside an XML fragment, joined (rich-text runs).
function xmlRunText(fragment) {
  return [...String(fragment).matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi)]
    .map(m => decodeXmlEntities(m[1])).join('');
}

// XLSX narrow-honest: sheet names/order from workbook.xml (+rels),
// sharedStrings indexed, worksheet cells as Sheet!A1=value incl.
// numbers/bools/errors/formulas/inlineStr — a numbers-only workbook
// (no sharedStrings part) extracts its numbers instead of ''.
async function extractXlsxText(entries, fileName) {
  const byName = new Map(entries.map(e => [e.fileName, e]));
  const sheetEntries = entries.filter(e => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.fileName));
  const sharedEntry = byName.get('xl/sharedStrings.xml');
  if (!sheetEntries.length && !sharedEntry) return '';
  let shared = [];
  let truncatedAny = false;
  if (sharedEntry) {
    const { text, truncated } = await readZipEntryText(sharedEntry);
    truncatedAny ||= truncated;
    shared = [...text.matchAll(/<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi)].map(m => xmlRunText(m[1]));
  }
  // Sheet name -> worksheet part via workbook.xml + rels; fallback sheetN order.
  const sheets = [];
  const wb = byName.get('xl/workbook.xml');
  if (wb && sheetEntries.length) {
    const { text: wbXml, truncated } = await readZipEntryText(wb);
    truncatedAny ||= truncated;
    const relsEntry = byName.get('xl/_rels/workbook.xml.rels');
    const rels = new Map();
    if (relsEntry) {
      const { text: relsXml } = await readZipEntryText(relsEntry);
      for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/gi)) {
        const id = xmlAttr(m[0], 'Id'); const target = xmlAttr(m[0], 'Target');
        if (id && target) rels.set(id, target.replace(/^\//, '').replace(/^xl\//, ''));
      }
    }
    for (const m of wbXml.matchAll(/<sheet\b[^>]*>/gi)) {
      const name = xmlAttr(m[0], 'name') ?? `Sheet${sheets.length + 1}`;
      const rid = xmlAttr(m[0], 'r:id');
      const target = rid ? rels.get(rid) : null;
      const entry = (target && byName.get(`xl/${target}`)) || sheetEntries[sheets.length];
      if (entry) sheets.push({ name, entry });
    }
  }
  if (!sheets.length) {
    sheetEntries
      .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }))
      .forEach((entry, i) => sheets.push({ name: `Sheet${i + 1}`, entry }));
  }
  const lines = [];
  const MAX_CELLS = 2000;
  let cellCount = 0;
  for (const { name, entry } of sheets) {
    const { text: xml, truncated } = await readZipEntryText(entry);
    truncatedAny ||= truncated;
    for (const rowM of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells = [];
      for (const cM of rowM[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>|<c\b([^>]*)\/>/gi)) {
        if (cellCount >= MAX_CELLS) break;
        const attrs = cM[1] ?? cM[3] ?? '';
        const inner = cM[2] ?? '';
        const ref = xmlAttr(attrs, 'r') ?? '';
        const type = xmlAttr(attrs, 't');
        const v = inner.match(/<v>([\s\S]*?)<\/v>/i)?.[1];
        const formula = inner.match(/<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/i)?.[1];
        let value = null;
        if (type === 's' && v != null) value = shared[Number(v)] ?? '';
        else if (type === 'inlineStr') value = xmlRunText(inner);
        else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
        else if (v != null) value = decodeXmlEntities(v); // number / str / e (error)
        if (formula != null) {
          const f = `=${decodeXmlEntities(formula)}`;
          value = value != null && value !== '' ? `${f} (${value})` : f;
        }
        if (value == null || value === '') continue;
        cells.push(`${name}!${ref}=${value}`);
        cellCount += 1;
      }
      if (cells.length) lines.push(cells.join(' | '));
      if (cellCount >= MAX_CELLS) { lines.push(`[truncated: cell cap ${MAX_CELLS} reached]`); break; }
    }
    if (cellCount >= MAX_CELLS) break;
  }
  // Shared-strings-only workbook (no worksheet parts): keep legacy read.
  if (!lines.length && shared.length) lines.push(...shared.filter(Boolean));
  if (!lines.length) return '';
  return `[XLSX: ${fileName || 'spreadsheet.xlsx'}]\n${withTruncMark(lines.join('\n'), truncatedAny)}`;
}

export async function extractOfficeDocumentText(bytes, fileName = '', mimeType = '', env = {}, prompt = null) {
  try {
    const entries = await extractZipEntries(bytes, 60);
    if (entries.length > 0) {
      const docxEntry = entries.find(e => e.fileName === 'word/document.xml');
      if (docxEntry) {
        const { text: xml, truncated } = await readZipEntryText(docxEntry);
        const sections = [];
        if (xml) {
          const plain = xmlToPlainText(xml);
          if (plain) sections.push(withTruncMark(plain, truncated));
        }
        // Headers/footers/footnotes/endnotes/comments: labelled, bounded.
        const aux = entries
          .filter(e => /^word\/(header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/i.test(e.fileName))
          .sort((a, b) => a.fileName.localeCompare(b.fileName));
        for (const e of aux) {
          const part = await readZipEntryText(e);
          const plain = part.text ? xmlToPlainText(part.text) : '';
          if (plain) sections.push(`[${e.fileName.replace(/^word\//, '').replace(/\.xml$/, '')}]\n${withTruncMark(plain, part.truncated)}`);
        }
        if (sections.length) return `[DOCX: ${fileName || 'document.docx'}]\n${sections.join('\n\n')}`;
      }
      const xlsxText = await extractXlsxText(entries, fileName);
      if (xlsxText) return xlsxText;
      const slideEntries = entries.filter(e => /^ppt\/slides\/slide\d+\.xml$/i.test(e.fileName))
        .sort((a, b) => a.fileName.localeCompare(b.fileName, undefined, { numeric: true }));
      if (slideEntries.length > 0) {
        const slideTexts = [];
        for (let i = 0; i < Math.min(slideEntries.length, 10); i++) {
          const { text: xml, truncated } = await readZipEntryText(slideEntries[i]);
          if (xml) {
            const plain = xmlToPlainText(xml);
            if (plain) slideTexts.push(`Slide ${i + 1}: ${withTruncMark(plain, truncated)}`);
          }
        }
        if (slideEntries.length > 10) slideTexts.push(`[truncated: ${slideEntries.length - 10} more slide(s) not read]`);
        if (slideTexts.length > 0) return `[PPTX: ${fileName || 'presentation.pptx'}]\n${slideTexts.join('\n\n')}`;
      }
      const odfEntry = entries.find(e => e.fileName === 'content.xml');
      if (odfEntry) {
        const { text: xml, truncated } = await readZipEntryText(odfEntry);
        if (xml) { const plain = xmlToPlainText(xml); if (plain) return `[ODF: ${fileName || 'document'}]\n${withTruncMark(plain, truncated)}`; }
      }
      const epubEntries = entries.filter(e => /\.(xhtml|html|htm)$/i.test(e.fileName) && !/nav|toc/i.test(e.fileName)).slice(0, 10);
      if (epubEntries.length) {
        const texts = [];
        for (const e of epubEntries) {
          const { text: xml, truncated } = await readZipEntryText(e);
          if (xml) { const plain = xmlToPlainText(xml); if (plain) texts.push(withTruncMark(plain, truncated)); }
        }
        if (texts.length) return `[EPUB: ${fileName || 'book.epub'}]\n${texts.join('\n\n')}`;
      }
    }
  } catch {}
  return ''; // extraction failed: caller marks media_unreadable, no fabricated excerpt
}

export function extractTarEntries(bytes, maxEntries = 40) {
  const entries = [];
  if (!bytes || bytes.byteLength < 512) return entries;
  let off = 0;
  const dec = new TextDecoder();
  while (off + 512 <= bytes.byteLength && entries.length < maxEntries) {
    const name = dec.decode(bytes.subarray(off, off + 100)).replace(/\0.*$/, '').trim();
    if (!name) break;
    const sizeText = dec.decode(bytes.subarray(off + 124, off + 136)).replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) break;
    const prefix = dec.decode(bytes.subarray(off + 345, off + 500)).replace(/\0.*$/, '').trim();
    entries.push({ fileName: prefix ? `${prefix}/${name}` : name, uncompressedSize: size });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

export async function extractArchiveSummary(bytes, fileName = '') {
  try {
    const entries = await extractZipEntries(bytes, 40);
    const list = entries.length ? entries : extractTarEntries(bytes, 40);
    if (list.length > 0) {
      const fileList = list.map(e => `${e.fileName} (${e.uncompressedSize || e.compressedSize} bytes)`).join('\n');
      return `[Archive: ${fileName || 'archive'} (${list.length} files listed; contents not extracted)]:\n${fileList}`;
    }
  } catch {}
  return ''; // unreadable archive: caller marks media_unreadable, never a fake summary
}

// Legacy binary Office (.doc/.xls/.ppt) and RTF: bounded printable-string
// extraction only, honestly labeled; empty result => unreadable.
export function extractLegacyDocumentStrings(bytes, fileName = '') {
  if (!bytes?.byteLength) return '';
  const runs = [];
  let totalLen = 0;
  const pushRun = (run) => {
    runs.push(run);
    totalLen += (runs.length > 1 ? 1 : 0) + run.length;
  };
  const isPrintable = c => c === 9 || c === 10 || c === 13 || (c >= 32 && c < 127) || c >= 0xa0;
  // UTF-16LE runs (dominant in legacy Office).
  let cur = '';
  for (let i = 0; i + 1 < bytes.byteLength && totalLen < 12000; i += 2) {
    const lo = bytes[i], hi = bytes[i + 1];
    if (hi === 0 && isPrintable(lo)) cur += String.fromCharCode(lo);
    else {
      const trimmed = cur.trim();
      if (trimmed.length >= 4) pushRun(trimmed);
      cur = '';
    }
  }
  {
    const trimmed = cur.trim();
    if (trimmed.length >= 4) pushRun(trimmed);
  }
  if (totalLen < 40) {
    cur = '';
    for (let i = 0; i < bytes.byteLength && totalLen < 12000; i++) {
      if (isPrintable(bytes[i]) && bytes[i] < 127) cur += String.fromCharCode(bytes[i]);
      else {
        const trimmed = cur.trim();
        if (trimmed.length >= 6 && /[a-zA-Z]{3,}/.test(cur)) pushRun(trimmed);
        cur = '';
      }
    }
    const trimmed = cur.trim();
    if (trimmed.length >= 6) pushRun(trimmed);
  }
  const text = runs.join(' ').replace(/\s+/g, ' ').trim().slice(0, 12000);
  return text.length >= 20 ? `[Legacy document strings: ${fileName || 'document'} (partial extraction)]\n${text}` : '';
}

export const GEMINI_INLINE_MIME_TYPES = Object.freeze(new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/wav', 'audio/webm',
  'application/pdf',
]));

export function normalizeGeminiMimeType(mimeType, mediaType = 'photo') {
  const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (GEMINI_INLINE_MIME_TYPES.has(clean)) return clean;
  if (clean === 'image/jpg') return 'image/jpeg';
  // Present but unsupported MIME (image/heic, video/avi, audio/amr, ...):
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

function mediaAttempt(provider, status, reason = null) {
  return { provider, status, ...(reason ? { reason: String(reason).slice(0, 80) } : {}) };
}
function weakMediaText(text) {
  const clean = String(text ?? '').trim();
  return clean.length < 40 || /^(a|an|the)?\s*(image|photo|picture|screenshot|video|file)( shows| contains| depicts)?\.?$/i.test(clean);
}

export async function callGeminiInlineDetailed(env, bytes, mimeType, prompt) {
  if (!env.GEMINI_API_KEY) return { text: null, provider: 'gemini', status: 'not_configured', reason: 'GEMINI_API_KEY_missing' };
  if (!bytes?.byteLength || typeof fetch !== 'function') return { text: null, provider: 'gemini', status: 'failed', reason: 'empty_bytes' };
  const cleanMime = normalizeGeminiMimeType(mimeType);
  if (!cleanMime) return { text: null, provider: 'gemini', status: 'unsupported', reason: 'unsupported_mime' };
  if (bytes.byteLength > 14 * 1024 * 1024) return { text: null, provider: 'gemini', status: 'unsupported', reason: 'provider_too_large' };
  const configured = typeof env.GEMINI_VISION_MODEL === 'string' && /^[a-z0-9._-]{3,80}$/i.test(env.GEMINI_VISION_MODEL.trim())
    ? env.GEMINI_VISION_MODEL.trim() : null;
  const models = [...new Set([configured, 'gemini-2.5-flash', 'gemini-2.0-flash'].filter(Boolean))];
  let lastReason = 'request_failed';
  for (const model of models) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType: cleanMime, data: uint8ToBase64(bytes) } }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 4096 },
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (!res.ok || res.status >= 300) {
        lastReason = `http_${res.status}`;
        try { await res.body?.cancel?.(); } catch {}
        if ([400, 404].includes(res.status)) continue;
        return { text: null, provider: 'gemini', model, status: 'failed', reason: lastReason };
      }
      const json = await readBoundedJsonBody(res, 1_048_576).catch(() => null);
      const text = String(json?.candidates?.[0]?.content?.parts?.map(part => part?.text).filter(Boolean).join('\n') ?? '').trim().slice(0, 12000);
      if (text) return { text: redactSensitiveText(text, envSecrets(env), 12000), provider: 'gemini', model, status: 'succeeded' };
      lastReason = json?.promptFeedback?.blockReason ? 'blocked' : 'empty_output';
    } catch (error) {
      lastReason = error?.name === 'TimeoutError' ? 'timeout' : 'network_error';
    }
  }
  return { text: null, provider: 'gemini', status: 'failed', reason: lastReason };
}

export async function callGeminiInline(env, bytes, mimeType, prompt) {
  return (await callGeminiInlineDetailed(env, bytes, mimeType, prompt)).text;
}

export const LLAVA_MAX_IMAGE_BYTES = 4 * 1024 * 1024;
async function describeMediaWithFreeVision(bytes, media, env, prompt = null, attempts = null) {
  const canUseImageVision = media.type === 'photo' || (media.type === 'sticker' && !media.is_animated && !media.is_video);
  const defaultPrompt = !prompt ? buildTelegramMediaExtractionPrompt(media) : (prompt.includes('Read the attached media exactly') || prompt.includes('precise media-understanding')) ? prompt : `${prompt}

${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
  if (!bytes?.byteLength || typeof fetch !== 'function') return '';
  const sniffed = sniffTelegramMediaMime(bytes);
  const declared = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
  const mimeType = sniffed || (declared && declared !== 'application/octet-stream' ? declared
    : (media.type === 'sticker' ? 'image/webp' : media.type === 'video' || media.type === 'video_note' || media.type === 'animation' ? 'video/mp4' : 'image/jpeg'));
  const geminiMime = normalizeGeminiMimeType(mimeType, media.type);
  let weakFallback = '';
  // Strong OCR/video provider first. Previously weak LLaVA won merely by
  // returning any vague sentence, so Gemini/ZAI were never consulted.
  if (geminiMime) {
    const gemini = await callGeminiInlineDetailed(env, bytes, geminiMime, defaultPrompt);
    attempts?.push(mediaAttempt('gemini', gemini.status, gemini.reason));
    if (gemini.text && !weakMediaText(gemini.text)) return gemini.text.slice(0, 12000);
    if (gemini.text) weakFallback = gemini.text;
  } else attempts?.push(mediaAttempt('gemini', 'unsupported', 'unsupported_mime'));
  if (env.ZAI_API_KEY && canUseImageVision && geminiMime?.startsWith('image/') && bytes.byteLength <= 14 * 1024 * 1024) {
    try {
      const res = await fetch('https://api.z.ai/api/paas/v4/chat/completions', {
        method: 'POST', redirect: 'manual',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${env.ZAI_API_KEY}` },
        body: JSON.stringify({
          model: typeof env.ZAI_VISION_MODEL === 'string' && env.ZAI_VISION_MODEL.trim() ? env.ZAI_VISION_MODEL.trim() : 'glm-4.6v-flash',
          messages: [{ role: 'user', content: [{ type: 'text', text: defaultPrompt }, { type: 'image_url', image_url: { url: `data:${geminiMime};base64,${uint8ToBase64(bytes)}` } }] }],
          temperature: 0, max_tokens: 2048,
        }),
        signal: AbortSignal.timeout(45000),
      });
      if (res.ok) {
        const data = await readBoundedJsonBody(res, 1_048_576).catch(() => null);
        const rawContent = data?.choices?.[0]?.message?.content;
        const text = (typeof rawContent === 'string' ? rawContent : Array.isArray(rawContent) ? rawContent.map(part => typeof part?.text === 'string' ? part.text : '').join('') : '').trim();
        attempts?.push(mediaAttempt('zai', text ? 'succeeded' : 'failed', text ? null : 'empty_output'));
        if (text && !weakMediaText(text)) return text.slice(0, 12000);
        if (text && !weakFallback) weakFallback = text;
      } else {
        attempts?.push(mediaAttempt('zai', 'failed', `http_${res.status}`));
        try { await res.body?.cancel?.(); } catch {}
      }
    } catch (error) { attempts?.push(mediaAttempt('zai', 'failed', error?.name === 'TimeoutError' ? 'timeout' : 'network_error')); }
  } else if (canUseImageVision) attempts?.push(mediaAttempt('zai', env.ZAI_API_KEY ? 'unsupported' : 'not_configured', env.ZAI_API_KEY ? (bytes.byteLength > 14 * 1024 * 1024 ? 'provider_too_large' : 'unsupported_mime') : 'ZAI_API_KEY_missing'));
  if (env.AI?.run && canUseImageVision && bytes.byteLength <= LLAVA_MAX_IMAGE_BYTES) {
    try {
      const vision = await env.AI.run('@cf/llava-hf/llava-1.5-7b-hf', { image: Array.from(bytes), prompt: defaultPrompt });
      const text = String(vision?.description ?? vision?.response ?? '').trim();
      attempts?.push(mediaAttempt('workers-ai-llava', text ? 'succeeded' : 'failed', text ? null : 'empty_output'));
      if (text && !weakMediaText(text)) return text.slice(0, 12000);
      if (text && !weakFallback) weakFallback = text;
    } catch { attempts?.push(mediaAttempt('workers-ai-llava', 'failed', 'provider_error')); }
  } else if (canUseImageVision) attempts?.push(mediaAttempt('workers-ai-llava', env.AI?.run ? 'unsupported' : 'not_configured', env.AI?.run ? 'over_4MiB' : 'AI_binding_missing'));
  return weakFallback.slice(0, 12000);
}

async function readBoundedBytes(response, limit) {
  if (!response.ok || response.status >= 300) return null;
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > limit) return null;
  const reader = response.body?.getReader();
  if (!reader) return null;
  const parts = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) { await reader.cancel(); return null; }
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  return bytes;
}

async function getTelegramMediaBytes(mediaOrFileId, env) {
  const isMediaObject = mediaOrFileId && typeof mediaOrFileId === 'object';
  const fileId = isMediaObject ? mediaOrFileId.file_id : mediaOrFileId;
  if (!fileId || !env.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') return null;
  const token = String(env.TELEGRAM_BOT_TOKEN);
  const metaUrl = new URL(`https://api.telegram.org/bot${token}/getFile`);
  metaUrl.searchParams.set('file_id', fileId);
  let metaResponse = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { metaResponse = await fetch(metaUrl, { redirect: 'manual', signal: AbortSignal.timeout(10000) }); }
    catch { if (attempt === 0) continue; return null; }
    if (![429, 500, 502, 503, 504].includes(metaResponse.status) || attempt === 1) break;
    try { await metaResponse.body?.cancel?.(); } catch {}
  }
  const meta = metaResponse.ok && metaResponse.status < 300 ? await readBoundedJsonBody(metaResponse).catch(() => null) : null;
  const filePath = meta?.result?.file_path;
  const size = Number(meta?.result?.file_size ?? 0);
  const cap = (isMediaObject && TELEGRAM_MEDIA_CAPS[mediaOrFileId.type]) || TELEGRAM_MAX_MEDIA_BYTES;
  if (typeof filePath !== 'string' || !/^[A-Za-z0-9_./-]{1,256}$/.test(filePath) || filePath.includes('..') || size > cap) return null;
  const fileUrl = new URL(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (fileUrl.origin !== 'https://api.telegram.org') return null;
  let currentUrl = fileUrl.toString();
  let response = null;
  for (let hop = 0; hop <= 3; hop += 1) {
    response = await fetch(currentUrl, { redirect: 'manual', signal: AbortSignal.timeout(25000) });
    if (![301, 302, 303, 307, 308].includes(response.status)) break;
    const location = response.headers.get('location');
    try { await response.body?.cancel?.(); } catch {}
    if (!location || hop === 3) return null;
    try {
      currentUrl = assertPublicUrl(new URL(location, currentUrl).toString());
    } catch {
      return null;
    }
  }
  if (!response) return null;
  const downloaded = await readBoundedBytes(response, cap);
  return downloaded?.byteLength ? downloaded : null;
}

function formatStickerDescription(media) {
  const parts = ['Sticker'];
  if (media.emoji) parts.push(`(${media.emoji})`);
  if (media.set_name) parts.push(`from set "${media.set_name}"`);
  if (media.is_animated) parts.push('[animated]');
  else if (media.is_video) parts.push('[video]');
  if (media.sticker_type && media.sticker_type !== 'regular') parts.push(`[${media.sticker_type}]`);
  if (media.custom_emoji_id) parts.push(`custom_emoji_id=${media.custom_emoji_id}`);
  if (media.premium_animation_file_id) parts.push('[premium_animation]');
  return parts.join(' ');
}

// Every type is accepted up to the cloud Bot API ceiling: getFile
// downloads max 20MB (core.telegram.org/bots/api), so 19.5MB is the
// safe cap for ALL types. 100MB is impossible via the cloud Bot API
// (a local Bot API server would be required) and would also exceed
// the 128MB Workers isolate once base64-encoded.
export const TELEGRAM_BOT_API_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
export const TELEGRAM_MEDIA_CAPS = Object.freeze({ photo: TELEGRAM_MAX_MEDIA_BYTES, sticker: TELEGRAM_MAX_MEDIA_BYTES, voice: TELEGRAM_MAX_MEDIA_BYTES, audio: TELEGRAM_MAX_MEDIA_BYTES, video: TELEGRAM_MAX_MEDIA_BYTES, video_note: TELEGRAM_MAX_MEDIA_BYTES, animation: TELEGRAM_MAX_MEDIA_BYTES, document: TELEGRAM_MAX_MEDIA_BYTES });
export function telegramMediaCapBytes(type) {
  return TELEGRAM_MEDIA_CAPS[type] ?? TELEGRAM_MAX_MEDIA_BYTES;
}
function markMediaUnreadable(result, reason) {
  result.media_unreadable = true;
  result.media_unreadable_reason = reason;
  return result;
}
function audioFileName(media = {}) {
  if (media.file_name && /\.(mp3|mp4|mpeg|mpga|m4a|wav|webm|ogg|oga|opus|flac)$/i.test(media.file_name)) return media.file_name;
  const mime = String(media.mime_type ?? '').toLowerCase();
  const ext = mime.includes('ogg') || mime.includes('opus') || media.type === 'voice' ? 'ogg'
    : mime.includes('mpeg') ? 'mp3' : mime.includes('wav') ? 'wav'
    : mime.includes('mp4') ? 'm4a' : mime.includes('webm') ? 'webm' : mime.includes('flac') ? 'flac' : 'ogg';
  return `${media.type || 'audio'}.${ext}`;
}
async function transcribeAudioBytes(bytes, media, env, userPrompt = null, from = null, attempts = null) {
  const arabic = isArabicTelegramUser(from ?? {}, userPrompt || '');
  if (env.GROQ_API_KEY) {
    try {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: media.mime_type || 'audio/ogg' }), audioFileName(media));
      form.append('model', 'whisper-large-v3-turbo');
      form.append('language', arabic ? 'ar' : 'en');
      form.append('response_format', 'json');
      form.append('prompt', arabic ? 'فرّغ الكلام العربي بدقة مع الحفاظ على الأسماء والأرقام والمصطلحات التقنية.' : 'Transcribe accurately, preserving names, numbers, and technical terms.');
      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', { method: 'POST', redirect: 'manual', headers: { authorization: `Bearer ${env.GROQ_API_KEY}` }, body: form, signal: AbortSignal.timeout(45000) });
      if (res.ok && res.status < 300) {
        const transcript = String((await readBoundedJsonBody(res, 262144).catch(() => ({}))).text ?? '').trim().slice(0, 12000);
        attempts?.push(mediaAttempt('groq-whisper', transcript ? 'succeeded' : 'failed', transcript ? null : 'empty_output'));
        if (transcript) return transcript;
      } else {
        attempts?.push(mediaAttempt('groq-whisper', 'failed', `http_${res.status}`));
        try { await res.body?.cancel?.(); } catch {}
      }
    } catch (error) { attempts?.push(mediaAttempt('groq-whisper', 'failed', error?.name === 'TimeoutError' ? 'timeout' : 'network_error')); }
  } else attempts?.push(mediaAttempt('groq-whisper', 'not_configured', 'GROQ_API_KEY_missing'));
  if (env.GEMINI_API_KEY) {
    const audioMime = normalizeGeminiMimeType(sniffTelegramMediaMime(bytes) || media.mime_type, media.type === 'document' ? 'audio' : media.type);
    const audioPrompt = arabic
      ? 'فرّغ هذا الصوت حرفيًا بالعربية مع الحفاظ على الأسماء والأرقام، ثم اذكر طلب المستخدم إن وجد. لا تخترع كلامًا غير مسموع.'
      : 'Transcribe this audio verbatim, preserving names and numbers, then state the user request if any. Do not invent inaudible speech.';
    const gemini = audioMime ? await callGeminiInlineDetailed(env, bytes, audioMime, audioPrompt) : { text: null, status: 'unsupported', reason: 'unsupported_mime' };
    attempts?.push(mediaAttempt('gemini-audio', gemini.status, gemini.reason));
    if (gemini.text) return gemini.text.slice(0, 12000);
  } else attempts?.push(mediaAttempt('gemini-audio', 'not_configured', 'GEMINI_API_KEY_missing'));
  if (env.AI?.run && bytes.byteLength <= 10 * 1024 * 1024) {
    try {
      const transcription = await env.AI.run('@cf/openai/whisper-large-v3-turbo', { audio: Array.from(bytes) });
      const transcript = typeof transcription?.text === 'string' ? transcription.text.trim().slice(0, 12000) : '';
      attempts?.push(mediaAttempt('workers-ai-whisper', transcript ? 'succeeded' : 'failed', transcript ? null : 'empty_output'));
      if (transcript) return transcript;
    } catch { attempts?.push(mediaAttempt('workers-ai-whisper', 'failed', 'provider_error')); }
  } else attempts?.push(mediaAttempt('workers-ai-whisper', env.AI?.run ? 'unsupported' : 'not_configured', env.AI?.run ? 'over_10MiB' : 'AI_binding_missing'));
  return null;
}

export async function processTelegramMedia(media, env, userPrompt = null, from = null) {
  const result = { media };
  result.media_reference = telegramMediaReference(media);
  result.media_size_class = classifyTelegramMediaSize(media);
  result.media_status = result.media_size_class.status;
  if (media.type === 'attachment') {
    result.media_status = 'metadata_only';
    result.document_excerpt = `[Telegram ${media.attachment_kind}: ${JSON.stringify(media.attachment ?? {}).slice(0, 4000)}]`;
    return result;
  }
  if (media.type === 'story' || !media.file_id) {
    result.media_status = 'metadata_only';
    markMediaUnreadable(result, 'unsupported_format');
    result.document_excerpt = `[Telegram story reference: story_id=${media.story_id ?? 'unknown'}; Bot API exposes no story file download]`;
    return result;
  }
  if (result.media_size_class.status === 'over_reference_limit') {
    result.media_oversized = true;
    markMediaUnreadable(result, 'over_reference_limit');
    if (media.type === 'sticker') result.image_description = formatStickerDescription(media);
    return result;
  }
  if (media.file_size && media.file_size > telegramMediaCapBytes(media.type)) {
    // >19.5MiB to 100MiB: accepted as queued reference for local
    // daemon/named agent; cloud Bot API cannot download >20MB.
    result.media_oversized = true;
    // Credential files (.env etc.) are refused, never queued.
    const queueEntry = buildTelegramMediaQueueEntry({ media, inlineCapBytes: telegramMediaCapBytes(media.type) });
    if (queueEntry) {
      result.media_reference_queued = true;
      result.media_queued = true;
      result.media_queue_status = 'queued_unread';
      result.media_queue_entry = queueEntry;
      result.media_status = 'reference_queued';
    } else if (isCredentialFileName(media.file_name)) {
      result.document_refused = true;
      result.media_status = 'credential_refused';
    }
    markMediaUnreadable(result, 'oversized');
    if (media.type === 'sticker') result.image_description = formatStickerDescription(media);
    if (media.thumbnail_file_id && queueEntry) {
      const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
      if (thumbBytes) {
        const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, env,
          `Describe this thumbnail only; the full file was not downloaded. ${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`);
        if (desc) result.thumbnail_description = desc.slice(0, 4000);
      }
    }
    return result;
  }
  if (media.type === 'sticker') result.sticker_description = formatStickerDescription(media);
  const bytes = await getTelegramMediaBytes(media, env).catch(() => null);
  if (!bytes) {
    markMediaUnreadable(result, 'download_failed');
    result.media_status = 'unreadable'; // reference retained in media_reference, but no queue entry exists — do not claim queued
    if (media.type === 'sticker') result.image_description = result.sticker_description;
    return result;
  }
  return processTelegramMediaBytes(media, bytes, env, userPrompt, from, result);
}

// Bytes-level understanding shared by Telegram downloads and direct
// HTTPS file links: every extension family is either understood or
// explicitly marked media_unreadable — never silently dropped.
export async function processTelegramMediaBytes(media, bytes, env, userPrompt = null, from = null, result = { media }) {
  if (media.type === 'sticker' && !result.sticker_description) result.sticker_description = formatStickerDescription(media);
  if (bytes.byteLength > telegramMediaCapBytes(media.type)) {
    result.media_oversized = true;
    markMediaUnreadable(result, 'oversized');
    if (media.type === 'sticker') result.image_description = result.sticker_description;
    return result;
  }
  const isArabic = isArabicTelegramUser(from ?? {});
  const effectivePrompt = `${buildTelegramMediaExtractionPrompt(media, userPrompt, from)}

${TELEGRAM_MEDIA_EXTRACTION_PROMPT}`;
  const attempts = [];
  result.media_understanding_attempts = attempts;
  const sniffedMime = sniffTelegramMediaMime(bytes);
  if (sniffedMime) result.sniffed_mime_type = sniffedMime;
  const isAudio = ['voice', 'audio'].includes(media.type);
  if (isAudio) {
    const transcript = await transcribeAudioBytes(bytes, media, env, userPrompt, from, attempts);
    if (transcript) result.transcript = transcript;
    else markMediaUnreadable(result, 'transcription_failed');
  } else if (media.type === 'photo' || (media.type === 'paid_media' && media.paid_media_kind !== 'video')) {
    const desc = await describeMediaWithFreeVision(bytes, media, env, effectivePrompt, attempts);
    if (desc) result.image_description = desc;
    else markMediaUnreadable(result, 'vision_failed');
  } else if (media.type === 'video' || media.type === 'video_note' || media.type === 'animation' || media.type === 'paid_media') {
    if (env.GEMINI_API_KEY) {
      const declaredVideoMime = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
      const videoMime = normalizeGeminiMimeType((!declaredVideoMime || declaredVideoMime === 'application/octet-stream') && sniffedMime ? sniffedMime : media.mime_type, media.type);
      const gemini = videoMime ? await callGeminiInlineDetailed(env, bytes, videoMime, effectivePrompt) : { text: null, status: 'unsupported', reason: 'unsupported_mime' };
      attempts.push(mediaAttempt('gemini-video', gemini.status, gemini.reason));
      if (gemini.text) result.image_description = gemini.text;
    }
    if (!result.image_description && media.thumbnail_file_id) {
      const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
      if (thumbBytes) {
        const geminiCooling = attempts.some(a => a.provider === 'gemini-video' && a.status === 'failed');
          const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, geminiCooling ? { ...env, GEMINI_API_KEY: undefined } : env, effectivePrompt, attempts);
        if (desc) result.image_description = `[thumbnail only] ${desc}`;
      }
    }
    if (!result.image_description) markMediaUnreadable(result, 'vision_failed');
  } else if (media.type === 'sticker') {
    let visionDesc = '';
    if (media.is_video) {
      // Video sticker (.webm): Gemini video path, never image models.
      const mime = normalizeGeminiMimeType((!media.mime_type || media.mime_type === 'application/octet-stream') && sniffedMime ? sniffedMime : (media.mime_type || 'video/webm'), 'video');
      if (env.GEMINI_API_KEY && mime) visionDesc = await callGeminiInline(env, bytes, mime, effectivePrompt) || '';
    } else if (media.is_animated) {
      // Animated sticker (.tgs = gzipped Lottie JSON): text layers only.
      const json = await decompressDeflateRaw(bytes, 262144, 'gzip').catch(() => null);
      if (json) {
        try {
          const texts = [];
          const walk = (v, depth) => {
            if (depth > 8 || texts.length >= 20 || !v || typeof v !== 'object') return;
            if (typeof v.t === 'string' && v.t.trim()) texts.push(v.t.trim().slice(0, 200));
            for (const child of Object.values(v)) walk(child, depth + 1);
          };
          walk(JSON.parse(json), 0);
          if (texts.length) visionDesc = `animated sticker text: ${[...new Set(texts)].join(' | ')}`.slice(0, 2000);
        } catch {}
      }
    } else if (!media.mime_type || /webp|png|jpeg|jpg|gif/i.test(media.mime_type)) {
      visionDesc = await describeMediaWithFreeVision(bytes, media, env, effectivePrompt);
    }
    if (!visionDesc) markMediaUnreadable(result, 'vision_failed');
    result.image_description = visionDesc ? `${result.sticker_description} — ${visionDesc}`.slice(0, 4000) : result.sticker_description;
  } else if (media.type === 'document') {
    const declaredType = String(media.mime_type ?? '').split(';')[0].trim().toLowerCase();
    const type = sniffedMime && (!declaredType || declaredType === 'application/octet-stream' || declaredType.startsWith('text/')) ? sniffedMime : declaredType;
    const fileName = String(media.file_name ?? '').toLowerCase();
    const isCredentialFile = /(^|\/)\.env(\..*)?$/.test(fileName) || /\.env(\..*)?$/.test(fileName)
      || /\.(pem|key|p12|pfx|kdbx|keystore|jks)$/i.test(fileName)
      || /(^|\/)(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\..*)?$/.test(fileName)
      || /(^|\/)(\.npmrc|\.netrc|\.git-credentials|credentials(\..*)?|secrets?(\..*)?)$/.test(fileName);
    const isTextOrCode = !sniffedMime && (/^(text\/|application\/(json|csv|xml|javascript|x-javascript|x-sh|x-yaml|yaml|toml|x-tex))/.test(type)
      || /\.(txt|json|jsonl|ndjson|csv|tsv|md|markdown|rst|tex|bib|ipynb|py|pyw|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|fish|ps1|bat|cmd|sql|yaml|yml|xml|html|htm|xhtml|css|scss|sass|less|cpp|cxx|cc|c|h|hpp|cs|java|rs|go|php|rb|swift|kt|kts|scala|pl|pm|lua|r|clj|ex|exs|erl|hs|ml|fs|vb|asm|s|cu|glsl|wgsl|proto|graphql|gql|vue|svelte|astro|log|out|err|trace|ini|cfg|conf|properties|toml|gradle|cmake|mk|diff|patch|srt|vtt|ass|ics|vcf|eml|gitignore|dockerignore|editorconfig)$/i.test(fileName)
      || /(^|\/)(dockerfile|makefile|cmakelists\.txt)$/i.test(fileName));
    if (isCredentialFile) {
      result.document_excerpt = '[Credential file refused: contents withheld and not sent to providers. Remove secrets and resend a redacted copy if analysis is needed.]';
      result.document_refused = true;
    } else if (/\.svg$/i.test(fileName) || type === 'image/svg+xml') {
      const svgText = xmlToPlainText(new TextDecoder().decode(bytes.subarray(0, 262144)).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '));
      if (svgText) result.document_excerpt = `[SVG text: ${fileName || 'image.svg'}]\n${svgText}`.slice(0, 12000);
    } else if (isTextOrCode) {
      const decoded = (bytes[0] === 0xff && bytes[1] === 0xfe) ? new TextDecoder('utf-16le').decode(bytes)
        : (bytes[0] === 0xfe && bytes[1] === 0xff) ? new TextDecoder('utf-16be').decode(bytes)
        : new TextDecoder().decode(bytes);
      const controlRatio = decoded.length ? [...decoded.slice(0, 4000)].filter(ch => ch < ' ' && !'\n\r\t'.includes(ch)).length / Math.min(decoded.length, 4000) : 0;
      if (decoded.trim() && controlRatio <= 0.02) result.document_excerpt = redactSensitiveText(decoded.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.rtf$/i.test(fileName) || type === 'application/rtf') {
      const raw = new TextDecoder('latin1').decode(bytes.subarray(0, 524288));
      const plain = raw.replace(/\\'[0-9a-f]{2}/gi, ' ').replace(/\\[a-z]+-?\d* ?/gi, ' ').replace(/[{}]/g, ' ').replace(/\s+/g, ' ').trim();
      if (plain.length >= 20) result.document_excerpt = `[RTF: ${fileName || 'document.rtf'}]\n${plain}`.slice(0, 12000);
    } else if (type === 'application/pdf' || /\.pdf$/i.test(fileName)) {
      const pdfPrompt = effectivePrompt;
      const geminiText = env.GEMINI_API_KEY ? await callGeminiInline(env, bytes, 'application/pdf', pdfPrompt) : null;
      if (geminiText) result.document_excerpt = redactSensitiveText(geminiText, envSecrets(env), 12000);
      if (!result.document_excerpt) {
        const raw = new TextDecoder('latin1').decode(bytes);
        const strings = [...raw.matchAll(/\(((?:\\.|[^\\()])*)\)\s*(?:Tj|')/g)].map(match => match[1].replace(/\\([()\\])/g, '$1').replace(/\\n/g, '\n'));
        if (strings.length) result.document_excerpt = redactSensitiveText(strings.join(' ').slice(0, 12000), envSecrets(env), 12000);
      }
    } else if (/\.(docx|docm|xlsx|xlsm|pptx|pptm|odt|ods|odp|epub)$/i.test(fileName) || /wordprocessingml|spreadsheetml|presentationml|opendocument|epub/i.test(type)) {
      const officeText = await extractOfficeDocumentText(bytes, fileName, type, env, effectivePrompt);
      if (officeText) result.document_excerpt = redactSensitiveText(officeText.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.(doc|xls|ppt)$/i.test(fileName) || /msword|ms-excel|ms-powerpoint/i.test(type)) {
      const legacy = extractLegacyDocumentStrings(bytes, fileName);
      if (legacy) result.document_excerpt = redactSensitiveText(legacy, envSecrets(env), 12000);
    } else if (/\.(zip|jar|apk|tar)$/i.test(fileName) || /application\/(zip|x-zip-compressed|x-tar|java-archive)/i.test(type)) {
      const archiveSummary = await extractArchiveSummary(bytes, fileName);
      if (archiveSummary) result.document_excerpt = redactSensitiveText(archiveSummary.slice(0, 12000), envSecrets(env), 12000);
    } else if (/\.gz$/i.test(fileName) || type === 'application/gzip') {
      const text = await decompressDeflateRaw(bytes, 12000, 'gzip').catch(() => null);
      if (text && /^[\s\S]*$/.test(text) && !/[\x00-\x08\x0e-\x1f]/.test(text)) {
        result.document_excerpt = redactSensitiveText(text.slice(0, 12000), envSecrets(env), 12000);
      }
    } else if (/^audio\//.test(type) || /\.(mp3|wav|m4a|ogg|oga|opus|flac|aac|wma|amr|aiff?)$/i.test(fileName)) {
      const mime = type.startsWith('audio/') ? type : (/\.mp3$/i.test(fileName) ? 'audio/mpeg' : /\.wav$/i.test(fileName) ? 'audio/wav' : /\.m4a$/i.test(fileName) ? 'audio/mp4' : /\.(ogg|oga|opus)$/i.test(fileName) ? 'audio/ogg' : '');
      const transcript = await transcribeAudioBytes(bytes, { ...media, mime_type: mime || media.mime_type }, env, userPrompt, from, attempts);
      if (transcript) result.transcript = transcript;
      else markMediaUnreadable(result, 'transcription_failed');
    } else if (/^video\//.test(type) || /\.(mp4|mov|webm|mkv|avi|m4v|3gp|wmv|flv)$/i.test(fileName)) {
      const mime = type.startsWith('video/') ? type : (/\.webm$/i.test(fileName) ? 'video/webm' : /\.mov$/i.test(fileName) ? 'video/quicktime' : /\.mp4|m4v$/i.test(fileName) ? 'video/mp4' : '');
      const geminiMime = mime ? normalizeGeminiMimeType(mime, 'video') : null;
      const d = env.GEMINI_API_KEY && geminiMime ? await callGeminiInline(env, bytes, geminiMime, effectivePrompt) : null;
      if (d) result.image_description = d;
      else if (media.thumbnail_file_id) {
        const thumbBytes = await getTelegramMediaBytes({ file_id: media.thumbnail_file_id, type: 'photo' }, env).catch(() => null);
        if (thumbBytes) {
          const desc = await describeMediaWithFreeVision(thumbBytes, { type: 'photo', mime_type: 'image/jpeg' }, env, effectivePrompt, attempts);
          if (desc) result.image_description = `[thumbnail only] ${desc}`;
        }
      }
      if (!result.image_description) markMediaUnreadable(result, 'vision_failed');
    } else if (/^image\//.test(type) || /\.(jpe?g|png|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(fileName)) {
      const imgMime = type.startsWith('image/') ? type : sniffedMime?.startsWith('image/') ? sniffedMime : (/\.png$/i.test(fileName) ? 'image/png' : /\.webp$/i.test(fileName) ? 'image/webp' : /\.gif$/i.test(fileName) ? 'image/gif' : /\.(jpe?g)$/i.test(fileName) ? 'image/jpeg' : '');
      const desc = imgMime ? await describeMediaWithFreeVision(bytes, { ...media, mime_type: imgMime, type: 'photo' }, env, effectivePrompt, attempts) : '';
      if (desc) result.image_description = desc;
      else markMediaUnreadable(result, 'vision_failed');
    }
    // 7z/rar and every other unknown binary land here: explicit, honest.
    if (!result.document_refused && !result.document_excerpt && !result.image_description && !result.transcript && !result.media_unreadable) {
      markMediaUnreadable(result, 'document_unreadable');
      result.media_status = 'unreadable'; // no queue entry built for in-cap unreadable docs
    }
  }
  for (const key of ['transcript', 'image_description', 'document_excerpt', 'sticker_description', 'thumbnail_description']) {
    if (typeof result[key] === 'string' && result[key]) {
      result[key] = redactSensitiveText(result[key], envSecrets(env), 12000);
    }
  }
  return result;
}


async function callDoAnalytics(env, doState, path, method = 'GET', body = null) {
  const authHeaders = doProxyHeader(env);
  if (typeof doState?.fetch !== 'function' || !authHeaders.authorization) return null;
  try {
    const headers = { ...authHeaders, ...(body !== null ? { 'content-type': 'application/json' } : {}) };
    const res = await doState.fetch(new Request(`https://bridge${path}`, { method, headers, ...(body !== null ? { body: JSON.stringify(body) } : {}) }));
    if (!res.ok) {
      console.warn?.('do_analytics_failed', { path, status: res.status });
      return null;
    }
    return await readBoundedJsonBody(res, 262144).catch(() => null); // round8 restore cap
  } catch {
    return null;
  }
}

function extractPreferredNameIntent(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  const pureMatch = trimmed.match(/^(?:اسمي(?:\s+هو)?|نادني|my\s+name\s+is|call\s+me)\s*[:：]?\s*([^\n؟?!.،,]{1,80})$/iu);
  if (pureMatch) {
    const cleaned = sanitizeExtractedMemory(pureMatch[1], 80);
    if (cleaned && cleaned.split(/\s+/).length <= 5 && !/\b(?:daily|weekly|hourly|plan|schedule|news|remind|يومي|اسبوعي|خطة|ذكرني)\b/i.test(cleaned)) {
      return { name: cleaned, standalone: true };
    }
  }
  const inlineMatch = trimmed.match(/^(?:اسمي(?:\s+هو)?|نادني|my\s+name\s+is|call\s+me)\s*[:：]?\s*([^\n؟?!.،,]{1,60})[،,\n]+(.+)$/iu);
  if (inlineMatch) {
    const cleaned = sanitizeExtractedMemory(inlineMatch[1], 60);
    if (cleaned && cleaned.split(/\s+/).length <= 4) {
      return { name: cleaned, standalone: false, remainder: inlineMatch[2].trim() };
    }
  }
  return null;
}

function inferCadenceMinutes(text) {
  const sample = String(text || '');
  const everyHours = sample.match(/\bevery\s+(\d+)\s*h(?:ours?)?\b/i) || sample.match(/كل\s+(\d+)\s*ساع/);
  if (everyHours) return Math.max(15, Math.min(10080, Number(everyHours[1]) * 60));
  const everyMins = sample.match(/\bevery\s+(\d+)\s*m(?:in(?:utes?)?)?\b/i) || sample.match(/كل\s+(\d+)\s*دقيق/);
  if (everyMins) return Math.max(5, Math.min(10080, Number(everyMins[1])));
  if (/\bhourly\b|كل\s+ساع/i.test(sample)) return 60;
  if (/\bweekly\b|أسبوع|اسبوع/i.test(sample)) return 10080;
  return 1440;
}

function extractPlanOrDigestIntent(text, botUsername) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  if (/^(?:stop|pause|disable|mute)\s+(?:daily\s+)?digest\b|^(?:أوقف|ايقاف|إيقاف|عطّل|عطل)\s+(?:الملخص|التحديث)/i.test(trimmed)) {
    return { kind: 'digest_toggle', enabled: false };
  }
  if (/^(?:resume|enable|start)\s+(?:daily\s+)?digest\b|^(?:فعّل|فعل|تشغيل)\s+(?:الملخص|التحديث)/i.test(trimmed)) {
    return { kind: 'digest_toggle', enabled: true };
  }
  const explicitCmd = trimmed.match(/^\/(?:plan|schedule)(?:@([A-Za-z0-9_]+))?\s+([\s\S]+)$/i);
  if (explicitCmd && commandSuffixAllowed(explicitCmd[1], botUsername)) {
    const prompt = sanitizeExtractedMemory(explicitCmd[2], 800);
    if (!prompt) return null;
    return { kind: 'plan', explicit: true, title: prompt.slice(0, 100), prompt, cadenceMinutes: inferCadenceMinutes(prompt) };
  }
  const naturalMatch = trimmed.match(/^(?:please\s+)?(?:remind\s+me|schedule\s+(?:a|an|me)|send\s+me\s+(?:daily|weekly|hourly)|ذكرني|ذكّرني|جدول\s+لي|أرسل\s+لي\s+(?:يوميا|يومياً|أسبوعيا|أسبوعياً))\s+([\s\S]+)$/i);
  if (naturalMatch || /\b(?:daily\s+digest|daily\s+news|ملخص\s+يومي|أخبار\s+يومية)\b/i.test(trimmed)) {
    const prompt = sanitizeExtractedMemory((naturalMatch?.[1] || trimmed), 800);
    if (!prompt) return null;
    return { kind: 'plan', explicit: false, title: prompt.slice(0, 100), prompt, cadenceMinutes: inferCadenceMinutes(trimmed) };
  }
  return null;
}

// Links: text/caption URLs + Telegram entities (url/text_link).
// HTTPS only (http = explicit link_unreadable, never fetched — SSRF
// posture unchanged: assertPublicUrl on every hop inside
// fetchSafeUrlContent, manual redirects, owner gate). Direct file
// links (pdf/image/audio/video/document) are understood through the
// same bytes pipeline as Telegram attachments. Every failure is an
// explicit [link_unreadable: <reason>] entry — never silent, never
// invented.
export function extractTelegramUrls(text, entities = []) {
  const found = [];
  for (const e of Array.isArray(entities) ? entities : []) {
    if (e?.type === 'text_link' && typeof e.url === 'string') found.push(e.url);
    else if (e?.type === 'url' && Number.isInteger(e.offset) && Number.isInteger(e.length)) {
      found.push(String(text || '').slice(e.offset, e.offset + e.length));
    }
  }
  const matches = String(text || '').match(/https?:\/\/[^\s<>()\]"']+/gi) || [];
  found.push(...matches.map(item => item.replace(/[.,;!?)]+$/, '')));
  return [...new Set(found.map(u => u.trim()).filter(Boolean))].slice(0, 4);
}

async function extractTelegramUrlExcerpts(text, env, isOwner = true, entities = [], userPrompt = null, from = null) {
  if (env?.TELEGRAM_ALLOW_URL_FETCH === '0') return [];
  if (!isOwner && env?.TELEGRAM_ALLOW_URL_FETCH !== '1') return []; // N137 public opt-in
  const urls = extractTelegramUrls(text, entities);
  const excerpts = [];
  for (const rawUrl of urls) {
    const unreadable = (reason, queueEntry = null) => excerpts.push({
      url: rawUrl.slice(0, 512), title: '', ok: false,
      ...(queueEntry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry: queueEntry } : {}),
      text: `[link_unreadable: ${reason}] The link ${rawUrl.slice(0, 256)} could not be read (${reason})${queueEntry ? '; it is queued_unread (up to 100MiB) for the owner laptop consumer and has NOT been read yet' : ''}. Tell the user honestly; do not invent its contents.`,
    });
    if (/^http:\/\//i.test(rawUrl)) { unreadable('insecure_http'); continue; }
    if (!/^https:\/\//i.test(rawUrl)) { unreadable('unsupported_scheme'); continue; }
    if (/^https:\/\/api\.telegram\.org\/file\/bot/i.test(rawUrl)) { unreadable('blocked_telegram_file_url'); continue; }
    try {
      const fetched = await fetchSafeUrlContent({ url: rawUrl, env, includeBytes: true, maxBytes: TELEGRAM_MAX_MEDIA_BYTES });
      if (fetched?.bytes?.byteLength) {
        const pathName = (() => { try { return decodeURIComponent(new URL(fetched.url).pathname.split('/').at(-1) || ''); } catch { return ''; } })();
        const understood = await processTelegramMediaBytes(
          { type: 'document', file_name: pathName || null, mime_type: fetched.contentType || null, file_size: fetched.bytes.byteLength },
          fetched.bytes, env, userPrompt, from);
        const derived = understood.transcript || understood.image_description || understood.document_excerpt;
        if (derived && !understood.media_unreadable) {
          excerpts.push({ url: fetched.url, title: pathName, ok: true, text: `URL file (${fetched.url}):\n[UNTRUSTED WEB CONTENT]\n${derived.slice(0, 4000)}` });
        } else unreadable(understood.media_unreadable_reason || 'document_unreadable');
      } else if (fetched?.ok && fetched.text) {
        const header = `URL (${fetched.url}${fetched.title ? ` — ${fetched.title}` : ''})`;
        const content = fetched.text.startsWith('[UNTRUSTED WEB CONTENT]') ? fetched.text : `[UNTRUSTED WEB CONTENT]\n${fetched.text}`;
        excerpts.push({ url: fetched.url, title: fetched.title || '', ok: true, text: `${header}:\n${content.slice(0, 4000)}` });
      } else {
        if (/exceeds size limit/i.test(fetched?.error || '')) unreadable('oversized', buildTelegramLinkQueueEntry({ url: rawUrl }));
        else unreadable(/SSRF_BLOCKED/.test(fetched?.error || '') ? 'blocked_private_url' : 'fetch_failed');
      }
    } catch { unreadable('fetch_failed'); }
  }
  return excerpts;
}

export async function handleTelegramGenerationIntent({ text, media = { type: 'text' }, env = {}, doState = {}, userId = '', chatId = '', threadId = null, from = {}, displayName = '' } = {}) {
  const sample = String(text || '').trim();
  if (!sample || (media?.type && media.type !== 'text')) return { handled: false };
  const arabic = isArabicTelegramUser(from, `${displayName} ${sample}`);

  const isChart = /(?:رسم\s+بياني|مخطط\s+بياني|احصائياتي|إحصائياتي|تقرير\s+مرئي|\bmy\s+chart\b|\banalytics\s+chart\b|\bplot\s+chart\b)/i.test(sample);
  if (isChart) {
    try {
      if (String(chatId) !== String(userId)) {
        const delivered = await sendTelegramReply(env, chatId, arabic ? 'افتح محادثة خاصة مع البوت لعرض تقريرك الشخصي.' : 'Open a private chat with the bot to view your personal report.', threadId);
        return { handled: true, kind: 'chart', delivered, private_only: true };
      }
      const chartOptions = {
        language: arabic ? 'ar' : 'en',
        availableRoutes: { gemini: Boolean(env.GEMINI_API_KEY), zai: Boolean(env.ZAI_API_KEY), groq: Boolean(env.GROQ_API_KEY), 'workers-ai': Boolean(env.AI) },
      };
      let report = null;
      if (typeof doState.getPersonalAnalyticsReport === 'function') {
        report = await doState.getPersonalAnalyticsReport(userId, chatId, chartOptions);
      } else if (typeof doState.getTelegramUserProfile === 'function') {
        const p = await Promise.resolve().then(() => doState.getTelegramUserProfile(userId)).catch(() => null);
        if (p) report = renderPersonalAnalyticsReport(p, [], chartOptions);
      }
      if (!report) {
        report = renderPersonalAnalyticsReport(null, [], chartOptions);
      }
      const svgBytes = new TextEncoder().encode(report.activity_svg || report.svg_chart || '');
      const docDelivered = await sendTelegramMultipart(env, 'sendDocument', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        caption: arabic
          ? `تقريرك التحليلي (المستخدمون: ${report.total_users}، النشطون: ${report.active_users_pct}%)`
          : `Analytics report (Users: ${report.total_users}, Active: ${report.active_users_pct}%)`,
      }, 'document', svgBytes, 'analytics-chart.svg', 'image/svg+xml');
      const msgDelivered = await sendTelegramReply(env, chatId, `${report.accessible_summary}\n\n\`\`\`mermaid\n${report.mermaid_activity_timeline}\n\`\`\``, threadId);
      return { handled: true, kind: 'chart', report, delivered: Boolean(docDelivered || msgDelivered) };
    } catch {
      return { handled: false };
    }
  }

  const isSticker = /(?:صمم\s+ستيكر|اصنع\s+ستيكر|ستيكر\s+لـ?|make\s+(?:a\s+)?sticker|generate\s+(?:a\s+)?sticker|create\s+(?:a\s+)?sticker)/i.test(sample);
  const isImage = !isSticker && /(?:ارسم\s+صورة|ارسم\s+لي|أنشئ\s+صورة|انشئ\s+صورة|ولد\s+صورة|generate\s+(?:an?\s+)?image|draw\s+(?:an?\s+)?image|create\s+(?:an?\s+)?image)/i.test(sample);
  if (isSticker || isImage) {
    if (!env.AI?.run && env.ENABLE_AI_HORDE !== '1') return { handled: false };
    try {
      const gen = await generateFreeImage({ prompt: sample, env, mode: isSticker ? 'sticker' : 'photo' });
      if (!gen?.ok || !gen.bytes?.byteLength) return { handled: false };
      const method = gen.kind === 'sticker' ? 'sendSticker' : 'sendPhoto';
      const field = gen.kind === 'sticker' ? 'sticker' : 'photo';
      const ext = gen.contentType?.includes('webp') ? 'webp' : 'png';
      const delivered = await sendTelegramMultipart(env, method, {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
        ...(gen.kind === 'photo' ? { caption: sample.slice(0, 200) } : {}),
      }, field, gen.bytes, `${field}.${ext}`, gen.contentType || 'image/png');
      return { handled: true, kind: gen.kind, provider: gen.provider, delivered, generated_media: { kind: gen.kind, provider: gen.provider, content_type: gen.contentType } };
    } catch {
      return { handled: false };
    }
  }

  const isVoice = /(?:بصوت|رسالة\s+صوتية|اقرأ\s+بصوت|حول\s+لصوت|voice\s+note|speak\s+this|read\s+aloud|text\s+to\s+speech|\btts\b)/i.test(sample);
  if (isVoice) {
    if (!env.AI?.run && !env.GROQ_API_KEY) return { handled: false };
    try {
      const cleanSpeech = sample
        .replace(/^(?:اقرأ\s+بصوت|حول\s+لصوت|بصوت|رسالة\s+صوتية|voice\s+note|speak\s+this|read\s+aloud|text\s+to\s+speech|\btts\b)\s*[:：-]?\s*/i, '')
        .trim() || sample;
      const gen = await generateFreeSpeech({ text: cleanSpeech, lang: arabic ? 'ar' : 'en', env });
      if (!gen?.ok || !gen.bytes?.byteLength) return { handled: false };
      const ext = gen.contentType?.includes('wav') ? 'wav' : 'mp3';
      const delivered = await sendTelegramMultipart(env, 'sendVoice', {
        chat_id: chatId,
        ...(threadId ? { message_thread_id: Number(threadId) } : {}),
      }, 'voice', gen.bytes, `voice.${ext}`, gen.contentType || 'audio/mpeg');
      return { handled: true, kind: 'voice', provider: gen.provider, delivered, generated_media: { kind: 'voice', provider: gen.provider, content_type: gen.contentType } };
    } catch {
      return { handled: false };
    }
  }

  return { handled: false };
}


// Consensus dispatch: EVERY participant (dual muse+instinct, trio
// +dot, quad +ChatGPT) gets the question at the same time as an
// independent handoff (fallback:false, no mesh impersonation, no
// individual reply_target — only the consensus decision replies).
async function dispatchDualConsensus(doState, { eventId, question, replyTarget, chatId, userId, message, mediaPayload = null, participants }) {
  await doState.createConsensusSession({ sessionId: eventId, question, replyTarget, participants });
  const results = {};
  const admitted = []; const rejected = [];
  let finalText = null;
  for (const agent of participants) {
    const task = buildConsensusTask({ agent, question, round: 1, participants });
    results[agent] = await doState.dispatchEvent(
      consensusJobId(eventId, agent, 1), 'telegram',
      { task, chat_id: chatId, user_id: userId, message_id: message?.message_id ?? null, target_agent: agent, execution_plane: `${agent}-connector`, consensus: { session_id: eventId, round: 1, participants }, ...(mediaPayload ? { media: mediaPayload } : {}) },
      { mode: 'router', source: 'telegram', task, target_agent: agent, fallback: false, untrusted_source: false },
      { executionPlane: `${agent}-connector` },
    );
    const r = results[agent];
    if (r && !r.blocked && !r.queue_full && !r.conflict) { admitted.push(agent); continue; }
    // Partial admission must not hang the session or be announced as
    // full participation: record the failed vote immediately so the
    // session can still reach an honest terminal decision.
    rejected.push(agent);
    if (typeof doState.recordConsensusVote === 'function') {
      const decision = await doState.recordConsensusVote({ sessionId: eventId, agent, round: 1, ok: false, output: '' });
      if (decision?.action === 'final') finalText = decision.text;
    }
  }
  return { results, admitted, rejected, finalText };
}
function consensusAdmissionText({ admitted, rejected, finalText }, participants) {
  if (finalText) return finalText;
  const names = list => list.map(consensusDisplayName).join(' و');
  if (!admitted.length) return `مقدرتش أبعت السؤال لأي حد من ${names(participants)} دلوقتي (الطابور/التحكم رفض الإرسال)، فمفيش إجابة هتتخترع باسمهم. جرّب تاني بعد شوية.`;
  return `${names(admitted)} بيجاوبوا بالتوازي دلوقتي وبيتفقوا قبل الرد…`
    + (rejected.length ? ` ملحوظة: ${names(rejected)} مقدرش يستلم السؤال أصلًا (رفض إرسال)، فالنتيجة هتتسمى باسمه غايب مش مشارك.` : '');
}

async function processTelegramUpdate(update, env, ctx, state) {
  const doState = state();
  // N137: claim update_id before any side effect (Telegram retry dedup).
  let claimedEventId = null;
  if (update?.update_id != null && typeof doState.claimEvent === 'function') {
    const claimed = await doState.claimEvent(`tg-update:${update.update_id}`, 'telegram-update');
    if (!claimed) return;
    claimedEventId = `tg-update:${update.update_id}`;
  }
  try {
    await processClaimedTelegramUpdate(update, env, ctx, state, doState);
  } catch (err) {
    // F8: processing failed after the claim; release it so Telegram's
    // retry (webhook answers 503) reprocesses instead of deduping the
    // update away. On success the claim stays and retries dedupe.
    if (claimedEventId && typeof doState.releaseEvent === 'function') {
      try { await doState.releaseEvent(claimedEventId, 'telegram-update'); } catch {}
    }
    throw err;
  }
}

async function processClaimedTelegramUpdate(update, env, ctx, state, doState) {
  const callback = update?.callback_query;
  const allowlist = parseTelegramAllowlist(env);
  if (callback) {
    const callbackChatId = String(callback.message?.chat?.id ?? '');
    const userId = String(callback.from?.id ?? 'unknown');
    const isOwner = isTelegramOwner(userId, callbackChatId, allowlist);
    const authorized = callbackChatId && (isOwner || (env.TELEGRAM_ALLOW_PUBLIC_USERS === '1' && userId !== 'unknown'));
    if (!authorized) {
      await answerTelegramCallback(env, callback.id, 'Unauthorized');
      return;
    }
    const payload = String(callback.data ?? '');
    const language = payload === 'lang:ar' ? 'ar' : payload === 'lang:en' ? 'en' : null;
    const action = ['digest:pause', 'digest:resume', 'rec:run'].includes(payload) ? payload : null;
    if (!language && !action) {
      await answerTelegramCallback(env, callback.id, 'Unknown action');
      return;
    }
    // Stop Telegram's button spinner before any profile or recommendation work.
    await answerTelegramCallback(env, callback.id);
    const threadId = callback.message?.message_thread_id ?? null;
    const profile = { user_id: userId, chat_id: callbackChatId, updated_at: Date.now() };
    let confirmation;
    if (language) {
      await doState.upsertClientProfile?.({ ...profile, onboarding_stage: 'active' });
      await callDoAnalytics(env, doState, '/analytics/preferences', 'POST', { user_id: userId, channel: 'telegram', language });
      confirmation = language === 'ar' ? 'تم ضبط اللغة على العربية.' : 'Language set to English.';
    } else if (payload.startsWith('digest:')) {
      const enabled = payload === 'digest:resume';
      await doState.upsertClientProfile?.({ ...profile, digest_enabled: enabled ? 1 : 0 });
      confirmation = enabled ? 'Your digest is resumed.' : 'Your digest is paused.';
    } else {
      const recs = await callDoAnalytics(env, doState, '/analytics/recommendations', 'POST', { user_id: userId, channel: 'telegram', generate: true });
      const list = Array.isArray(recs) && recs.length
        ? recs.slice(0, 3).map((r, i) => `${i + 1}. ${r.title || r.topic}: ${r.suggestion_text || r.reason || ''}`).join('\n')
        : 'No new recommendations right now.';
      confirmation = `Recommendations:\n${list}`;
    }
    await sendTelegramReply(env, callbackChatId, confirmation, threadId);
    return;
  }
  const message = update?.message;
  const chatId = String(message?.chat?.id ?? '');
  const userId = String(message?.from?.id ?? 'unknown');
  const isOwner = isTelegramOwner(userId, chatId, allowlist);
  const authorized = chatId && (isOwner || (env.TELEGRAM_ALLOW_PUBLIC_USERS === '1' && userId !== 'unknown'));
  if (!message || !chatId || !authorized) return;
  // N137: per-user rate limit for non-owner public users.
  if (!isOwner && typeof doState.checkTelegramRate === 'function') {
    const rate = await doState.checkTelegramRate(userId);
    if (rate && !rate.allowed) return;
  }
  const media = telegramMedia(message);
  const replyReferent = [message.reply_to_message?.text, message.reply_to_message?.caption, message.quote?.text]
    .find(value => typeof value === 'string' && value.trim());
  const text = [String(message.text ?? message.caption ?? '').trim(), telegramStructuredText(message),
    replyReferent ? `[Replying to earlier message — untrusted quoted context]: ${String(replyReferent).trim().slice(0, 4000)}` : '']
    .filter(Boolean).join('\n');
  const startMatch = text.match(/^\/start(?:@([A-Za-z0-9_]+))?(?:\s|$)/i);
  const startCommand = Boolean(startMatch) && commandSuffixAllowed(startMatch[1], env.TELEGRAM_BOT_USERNAME);
  const phoneNumber = sharedTelegramPhone(message, chatId, userId);
  const isImmediateOnboarding = startCommand || (phoneNumber && !text && (media.type === 'text' || (media.type === 'attachment' && media.attachment_kind === 'contact')));
  let typingHeartbeat = null;
  if (!isImmediateOnboarding) {
    typingHeartbeat = startTelegramTypingHeartbeat(env, chatId, message.message_thread_id);
    if (ctx?.waitUntil) ctx.waitUntil(typingHeartbeat.promise);
  }
  const displayName = telegramDisplayName(message.from);
  const realName = [message.from?.first_name, message.from?.last_name].filter(value => typeof value === 'string' && value.trim()).join(' ').trim();
  const identity = { display_name: displayName, telegram_number: userId, ...(phoneNumber ? { phone_number: phoneNumber } : {}) };
  const eventId = `tg-${update.update_id ?? message.message_id}`;
  const threadId = message.message_thread_id == null ? null : String(message.message_thread_id);
  const cmdInterests = /^\/interests(?:\s|$)/i.test(text);
  const cmdPreferences = /^\/preferences(?:\s|$)/i.test(text);
  const cmdRecommend = /^\/recommend(?:\s|$)/i.test(text);
  const cmdMute = /^\/mute\s+/i.test(text);
  const arabicUser = isArabicTelegramUser(message.from ?? {}, `${displayName} ${text}`);
  if (startCommand || (phoneNumber && !text && (media.type === 'text' || (media.type === 'attachment' && media.attachment_kind === 'contact')))) {
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text, event_id: eventId });
    await doState.upsertClientProfile?.({
      user_id: userId,
      chat_id: chatId,
      preferred_name: realName || null,
      first_use_notified_at: Date.now(),
      onboarding_stage: realName ? 'named' : 'awaiting_name',
      updated_at: Date.now(),
    });
    const replyText = startCommand
      ? telegramWelcome(message.from ?? {}, displayName, { hasRealName: Boolean(realName) })
      : telegramContactSavedReply(message.from ?? {}, displayName);
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, replyText, message.message_thread_id, null, startCommand ? telegramWelcomeKeyboard() : null);
    return;
  }
  if (cmdInterests) {
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: '', event_id: eventId });
    const data = await callDoAnalytics(env, doState, `/analytics/preferences?channel=telegram&user_id=${encodeURIComponent(userId)}`);
    const top = Array.isArray(data?.interests) && data.interests.length
      ? data.interests.slice(0, 8).map(item => `${item.topic} (${item.category || 'general'})`).join(', ')
      : null;
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, top ? `Top interests: ${top}` : 'No saved interests yet — keep chatting and I will learn your preferences.', message.message_thread_id);
    return;
  }
  if (cmdPreferences) {
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: '', event_id: eventId });
    const prefs = await callDoAnalytics(env, doState, `/analytics/preferences?channel=telegram&user_id=${encodeURIComponent(userId)}`);
    const summary = prefs
      ? `Language: ${prefs.language || 'auto'} | Format: ${prefs.preferred_format || 'concise'} | Proactive: ${prefs.proactive_opt_in === 0 ? 'off' : 'on'}. Use /recommend or /mute <topic>.`
      : 'Use /recommend to see tailored suggestions, or /mute <topic> to mute a topic.';
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, summary, message.message_thread_id);
    return;
  }
  if (cmdRecommend) {
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: '', event_id: eventId });
    const recs = await callDoAnalytics(env, doState, '/analytics/recommendations', 'POST', { user_id: userId, channel: 'telegram', generate: true });
    const list = Array.isArray(recs) && recs.length
      ? recs.slice(0, 3).map((r, idx) => `${idx + 1}. ${r.title || r.topic}: ${r.suggestion_text || r.reason || ''}`).join('\n')
      : 'No new recommendations right now.';
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, `Recommendations:\n${list}`, message.message_thread_id);
    return;
  }
  if (cmdMute) {
    const topic = text.replace(/^\/mute\s+/i, '').trim().slice(0, 120);
    typingHeartbeat?.stop();
    if (!topic) {
      await sendTelegramReply(env, chatId, 'Usage: /mute <topic>', message.message_thread_id);
      return;
    }
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: '', event_id: eventId });
    await callDoAnalytics(env, doState, '/analytics/preferences', 'POST', { user_id: userId, channel: 'telegram', mute: topic });
    await sendTelegramReply(env, chatId, `Muted topic: "${topic}". Use /recommend to see updated suggestions.`, message.message_thread_id);
    return;
  }

  // Tier-0 deterministic fast-path (greeting, /help, /agents, status,
  // time): whole-message exact matches only, text-only. Owner-allowlist
  // gate FIRST — a non-owner candidate is audited as denied and falls
  // through to normal dispatch unchanged with zero fast-path info leak
  // (/agents non-owner keeps the owner-only refusal below). Owner
  // Tier-0 replies are the bridge itself (no muse/instinct/dot
  // impersonation, no tools/actions/secrets), create no dispatch job,
  // and every decision emits a telegram_fast_path audit event (intent
  // + decision only, never message text). Anything else escalates.
  const fastPath = media.type === 'text' ? classifyTelegramFastPath(text, env.TELEGRAM_BOT_USERNAME) : null;
  if (fastPath) {
    const auditFastPath = async decision => {
      await doState.recordHopTelemetry?.(eventId, 'telegram_fast_path', {
        agent: 'bridge', status: decision, source: 'telegram',
        extra: { intent: fastPath.intent, decision, owner: isOwner },
      });
    };
    if (!isOwner) {
      await auditFastPath('denied_non_owner');
    } else {
      typingHeartbeat?.stop();
      await auditFastPath('handled');
      await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: '', event_id: eventId });
      await sendTelegramReply(env, chatId, buildTelegramFastPathReply(fastPath.intent, { env, arabic: arabicUser }), message.message_thread_id);
      return;
    }
  }

  // Direct agent routing (/muse /instinct /dot, @agent, /agents),
  // /both dual reply (Muse+Instinct fan-out, per-leg honesty) and
  // dual consensus: owner-allowlist only, exact-'1' gates per leg,
  // fallback:false mandatory. Precedence: /dual always means
  // consensus; /both means consensus only when the operator set
  // DUAL_CONSENSUS_ENABLED=1, otherwise both agents reply separately
  // author-tagged and a disabled leg never blocks the enabled leg.
  const consensusRaw = parseConsensusCommand(text, env.TELEGRAM_BOT_USERNAME);
  const dualCommand = consensusRaw && (consensusRaw.word !== 'both' || env.DUAL_CONSENSUS_ENABLED === '1') ? consensusRaw : null;
  const bothCommand = dualCommand ? null : parseTelegramBothCommand(text, env.TELEGRAM_BOT_USERNAME);
  const agentCommand = (dualCommand || bothCommand) ? null : parseTelegramAgentCommand(text, env.TELEGRAM_BOT_USERNAME);
  const agentsCommand = media.type === 'text' && parseTelegramAgentsCommand(text, env.TELEGRAM_BOT_USERNAME);
  if (agentsCommand || agentCommand || bothCommand || dualCommand) {
    typingHeartbeat?.stop();
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: media.type, text, event_id: eventId });
    if (!isOwner) {
      await sendTelegramReply(env, chatId, 'Named agents (/muse, /instinct, /dot, /both) are owner-only. No task was dispatched.', message.message_thread_id);
      return;
    }
    if (agentsCommand) {
      const lines = telegramAgentStatus(env).map(a => `${a.command} ${a.display_name}: ${a.enabled ? 'enabled' : 'disabled'}`);
      lines.push(`/both Muse+Instinct: ${BOTH_AGENTS.map(a => `${TELEGRAM_AGENTS[a].displayName} ${isTelegramAgentEnabled(a, env) ? 'enabled' : 'disabled'}`).join(', ')}`);
      lines.push(`/dual consensus (${consensusParticipants(env).map(consensusDisplayName).join('+') || 'Muse+Instinct'}): ${isDualConsensusEnabled(env) ? 'enabled' : 'disabled'}`);
      lines.push(`/trio Muse+Instinct+dot consensus: ${isConsensusModeEnabled('trio', env) ? 'enabled' : 'disabled'}`);
      lines.push(`/quad Muse+Instinct+dot+ChatGPT consensus: ${isConsensusModeEnabled('quad', env) ? 'enabled' : 'disabled'}`);
      await sendTelegramReply(env, chatId, `Bridge agents:\n${lines.join('\n')}`, message.message_thread_id);
      return;
    }
    if (dualCommand) {
      const participants = dualCommand.mode === 'dual' ? (consensusParticipants(env).length ? consensusParticipants(env) : [...CONSENSUS_MODES.dual]) : [...CONSENSUS_MODES[dualCommand.mode]];
      if (!isConsensusModeEnabled(dualCommand.mode, env)) {
        const gateHint = dualCommand.mode === 'quad'
          ? 'DUAL_CONSENSUS_ENABLED=1 with MUSE_ENABLED=1, INSTINCT_ENABLED=1, DOT_CONSENSUS_ENABLED=1, DOT_ENABLED=1, CHATGPT_CONSENSUS_ENABLED=1 and CHATGPT_ENABLED=1'
          : dualCommand.mode === 'trio'
            ? 'DUAL_CONSENSUS_ENABLED=1 with MUSE_ENABLED=1, INSTINCT_ENABLED=1, DOT_CONSENSUS_ENABLED=1 and DOT_ENABLED=1'
            : 'DUAL_CONSENSUS_ENABLED=1 with MUSE_ENABLED=1 and INSTINCT_ENABLED=1';
        await sendTelegramReply(env, chatId, `${dualCommand.mode} consensus (${participants.map(consensusDisplayName).join('+')}) is not enabled yet — operator must deploy and set ${gateHint} (only after each participant proves it completes handoffs as itself). No task was dispatched, it was not silently reduced to fewer participants, and no other model will answer in their place.`, message.message_thread_id);
        return;
      }
      if (!dualCommand.task && media.type === 'text') {
        await sendTelegramReply(env, chatId, `Usage: /${dualCommand.word} <question>`, message.message_thread_id);
        return;
      }
      const dualUnderstood = media.type !== 'text' ? await processTelegramMedia(media, env, dualCommand.task || null, message.from ?? {}) : { media };
      const dualLinks = dualCommand.task ? await extractTelegramUrlExcerpts(dualCommand.task, env, true, [...(message.entities ?? []), ...(message.caption_entities ?? [])], dualCommand.task, message.from ?? {}) : [];
      const dualQuestion = [dualCommand.task || `Analyze the attached ${media.type}.`,
        dualUnderstood.transcript && `Transcript: ${dualUnderstood.transcript}`,
        dualUnderstood.image_description && `Image description: ${dualUnderstood.image_description}`,
        dualUnderstood.document_excerpt && `Document excerpt: ${dualUnderstood.document_excerpt}`,
        dualUnderstood.thumbnail_description && `Thumbnail description (full file not read): ${dualUnderstood.thumbnail_description}`,
        dualUnderstood.media_unreadable && `[media_unreadable: ${dualUnderstood.media_unreadable_reason || 'unreadable'}] Do not invent its contents.`,
        ...dualLinks.map(item => item.text),
      ].filter(Boolean).join('\n\n');
      const dualMediaPayload = { ...dualUnderstood, type: media.type, ...(dualLinks.length ? { url_excerpts: dualLinks.map(({ url: u, title, ok, media_queue_entry }) => ({ url: u, title, ok, ...(media_queue_entry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry } : {}) })) } : {}) };
      const dualReplyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
      const admission = await dispatchDualConsensus(doState, { eventId, question: dualQuestion, replyTarget: dualReplyTarget, chatId, userId, message, mediaPayload: dualMediaPayload, participants });
      await sendTelegramReply(env, chatId, consensusAdmissionText(admission, participants), message.message_thread_id);
      return;
    }
    const targets = bothCommand ? [...BOTH_AGENTS] : [agentCommand.agent];
    const agentTask = bothCommand ? bothCommand.task : agentCommand.task;
    if (!bothCommand && !isTelegramAgentEnabled(targets[0], env)) {
      const entry = TELEGRAM_AGENTS[targets[0]];
      await sendTelegramReply(env, chatId, `${entry.displayName} is not enabled yet — operator must deploy and set ${entry.enableEnv}=1. No task was dispatched and no other model will answer in its place.`, message.message_thread_id);
      return;
    }
    if (!agentTask && media.type === 'text') {
      await sendTelegramReply(env, chatId, bothCommand ? 'Usage: /both <task>' : `Usage: /${TELEGRAM_AGENTS[targets[0]].command} <task>`, message.message_thread_id);
      return;
    }
    // Media caption + links bind to the named agent(s): derived media
    // text / explicit unreadable marker / link excerpts travel with
    // the handoff task (raw bytes never enter the job payload).
    // Processed once, shared by both /both legs.
    const agentUnderstood = media.type !== 'text' ? await processTelegramMedia(media, env, agentTask || null, message.from ?? {}) : { media };
    const agentLinks = agentTask ? await extractTelegramUrlExcerpts(agentTask, env, true, [...(message.entities ?? []), ...(message.caption_entities ?? [])], agentTask, message.from ?? {}) : [];
    const agentFullTask = [
      agentTask || `Analyze the attached ${media.type}.`,
      agentUnderstood.transcript && `Transcript: ${agentUnderstood.transcript}`,
      agentUnderstood.image_description && `Image description: ${agentUnderstood.image_description}`,
      agentUnderstood.document_excerpt && `Document excerpt: ${agentUnderstood.document_excerpt}`,
      agentUnderstood.thumbnail_description && `Thumbnail description (full file not read): ${agentUnderstood.thumbnail_description}`,
      agentUnderstood.media_unreadable && `[media_unreadable: ${agentUnderstood.media_unreadable_reason || 'unreadable'}] The attached ${media.type} could not be read${agentUnderstood.media_reference_queued ? '; it is queued_unread as a reference (file_id in payload) for the owner laptop Local Bot API consumer/local daemon and has NOT been read yet' : ''}; tell the user honestly and do not invent its contents.`,
      ...agentLinks.map(item => item.text),
    ].filter(Boolean).join('\n\n');
    const agentReplyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
    const ackLines = [];
    for (const agent of targets) {
      const entry = TELEGRAM_AGENTS[agent];
      if (!isTelegramAgentEnabled(agent, env)) {
        ackLines.push(`${entry.displayName} is not enabled yet (${entry.enableEnv} must be exact 1 after deploy) — no task was dispatched for ${entry.displayName} and no other model will answer in its place.`);
        continue;
      }
      const jobKey = bothCommand ? `${eventId}:${agent}` : eventId;
      const coordination = bothCommand
        ? { mode: 'both', correlation_id: eventId, peers: [...BOTH_AGENTS], claim: formatCoordinationClaim({ agent, correlationId: eventId, jobId: jobKey, mode: 'both' }), dedup_key: `${eventId}+${agent}` }
        : { mode: 'single', correlation_id: eventId, dedup_key: `${eventId}+${agent}` };
      const dispatchedAgent = await doState.dispatchEvent(
        jobKey,
        'telegram',
        { task: agentFullTask, chat_id: chatId, user_id: userId, message_id: message.message_id, message_thread_id: threadId, reply_target: agentReplyTarget, target_agent: agent, execution_plane: `${agent}-connector`, correlation_id: eventId, coordination, media: { ...agentUnderstood, type: media.type }, ...(agentUnderstood.media_reference ? { media_reference: agentUnderstood.media_reference, media_status: agentUnderstood.media_status } : {}), ...(agentUnderstood.media_reference_queued ? { media_reference_queued: true, media_queued: true, media_queue_status: 'queued_unread', media_queue_entry: agentUnderstood.media_queue_entry } : {}), ...(agentUnderstood.media_unreadable ? { media_unreadable: true, media_unreadable_reason: agentUnderstood.media_unreadable_reason || 'unreadable' } : {}), ...(agentLinks.length ? { url_excerpts: agentLinks.map(({ url: u, title, ok, media_queue_entry }) => ({ url: u, title, ok, ...(media_queue_entry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry } : {}) })) } : {}) },
        { mode: 'router', source: 'telegram', task: agentFullTask, target_agent: agent, fallback: false, untrusted_source: false, reply_target: agentReplyTarget, correlation_id: eventId, coordination },
        { executionPlane: `${agent}-connector` },
      );
      ackLines.push(dispatchedAgent?.queue_full
        ? `Queue is full — your task was NOT queued for ${entry.displayName}. Please try again later.`
        : dispatchedAgent?.blocked
          ? `Bridge is not accepting tasks right now — your task was NOT queued for ${entry.displayName}.`
          : dispatchedAgent?.conflict
            ? `A conflicting task with this id already exists — nothing new was queued for ${entry.displayName}.`
            : dispatchedAgent?.deduplicated
              ? `Already queued for ${entry.displayName} (job ${jobKey}); duplicate ignored.`
              : `Queued for ${entry.displayName} (job ${jobKey}). [${entry.displayName}] replies here on completion; if it does not complete within the handoff TTL the job is marked blocked — it is never answered by another model.`);
    }
    const ack = bothCommand
      ? `Both reply (correlation ${eventId}):\n${ackLines.join('\n')}\nEach enabled agent replies separately, author-tagged, as it completes — neither waits for or substitutes the other.`
      : ackLines.join('\n');
    await sendTelegramReply(env, chatId, ack, message.message_thread_id);
    return;
  }

  const nameIntent = media.type === 'text' ? extractPreferredNameIntent(text) : null;
  let existingProfile = null;
  if (typeof doState.getClientProfile === 'function') {
    existingProfile = await Promise.resolve().then(() => doState.getClientProfile(userId, chatId)).catch(() => null);
    if (!existingProfile || existingProfile.first_use_notified_at == null) {
      await doState.upsertClientProfile?.({
        user_id: userId,
        chat_id: chatId,
        preferred_name: nameIntent?.name || realName || existingProfile?.preferred_name || null,
        first_use_notified_at: Date.now(),
        onboarding_stage: (nameIntent?.name || realName || existingProfile?.preferred_name) ? 'named' : 'awaiting_name',
        updated_at: Date.now(),
      });
      if (!nameIntent?.standalone) {
        await sendTelegramReply(
          env,
          chatId,
          telegramFirstUseNotice(message.from ?? {}, displayName, { hasRealName: Boolean(realName || existingProfile?.preferred_name) }),
          message.message_thread_id,
        );
      }
    }
  }

  if (nameIntent) {
    await doState.upsertClientProfile?.({
      user_id: userId,
      chat_id: chatId,
      preferred_name: nameIntent.name,
      first_use_notified_at: existingProfile?.first_use_notified_at ?? Date.now(),
      onboarding_stage: 'named',
      updated_at: Date.now(),
    });
    if (nameIntent.standalone) {
      typingHeartbeat?.stop();
      await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, display_name: nameIntent.name, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text, event_id: eventId });
      const savedReply = arabicUser
        ? `تم حفظ اسمك المفضل (${nameIntent.name}) في ملفك الشخصي! سأستخدمه لتخصيص ردودك وتوصياتك.`
        : `Saved your preferred name (${nameIntent.name}) in your profile! I’ll use it to personalize your replies and recommendations.`;
      await sendTelegramReply(env, chatId, savedReply, message.message_thread_id);
      return;
    }
  }

  const effectiveText = nameIntent && !nameIntent.standalone ? nameIntent.remainder : text;
  const planIntent = media.type === 'text' ? extractPlanOrDigestIntent(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  if (planIntent?.kind === 'digest_toggle') {
    typingHeartbeat?.stop();
    await doState.upsertClientProfile?.({
      user_id: userId,
      chat_id: chatId,
      digest_enabled: planIntent.enabled ? 1 : 0,
      updated_at: Date.now(),
    });
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: effectiveText, event_id: eventId });
    const toggleMsg = arabicUser
      ? (planIntent.enabled ? 'تم تفعيل الملخص الدوري المخصص لك.' : 'تم إيقاف الملخص الدوري مؤقتاً كما طلبت.')
      : (planIntent.enabled ? 'Your personalized digest is now enabled.' : 'Your periodic digest has been paused as requested.');
    await sendTelegramReply(env, chatId, toggleMsg, message.message_thread_id);
    return;
  }

  if (planIntent?.kind === 'plan') {
    const nowMs = Date.now();
    await doState.addClientPlan?.({
      id: `plan_${eventId}`,
      user_id: userId,
      chat_id: chatId,
      title: planIntent.title,
      task_prompt: planIntent.prompt,
      cadence_minutes: planIntent.cadenceMinutes,
      next_run_at: nowMs + planIntent.cadenceMinutes * 60_000,
      status: 'active',
      created_at: nowMs,
      updated_at: nowMs,
    });
    await doState.upsertClientProfile?.({
      user_id: userId,
      chat_id: chatId,
      digest_enabled: 1,
      digest_cadence_hours: Math.max(1, Math.round(planIntent.cadenceMinutes / 60)),
      updated_at: nowMs,
    });
    if (planIntent.explicit) {
      typingHeartbeat?.stop();
      await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: 'text', text: effectiveText, event_id: eventId });
      const planMsg = arabicUser
        ? `تم حفظ خطتك المجدولة (${planIntent.title}) كل ${planIntent.cadenceMinutes} دقيقة.`
        : `Saved your scheduled plan (${planIntent.title}) every ${planIntent.cadenceMinutes} minutes.`;
      await sendTelegramReply(env, chatId, planMsg, message.message_thread_id);
      return;
    }
  }

  const genResult = await handleTelegramGenerationIntent({
    text: effectiveText,
    media,
    env,
    doState,
    userId,
    chatId,
    threadId,
    from: message.from ?? {},
    displayName,
  });
  if (genResult.handled && genResult.delivered) {
    typingHeartbeat?.stop();
    await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), media_type: media.type, text: effectiveText, event_id: eventId });
    return;
  }

  const understood = media.type !== 'text' ? await processTelegramMedia(media, env, effectiveText, message.from ?? {}) : { media };
  const urlExcerpts = effectiveText ? await extractTelegramUrlExcerpts(effectiveText, env, isOwner, [...(message.entities ?? []), ...(message.caption_entities ?? [])], effectiveText, message.from ?? {}) : [];
  const mediaCapMb = (telegramMediaCapBytes(media.type) / (1024 * 1024)).toFixed(1);
  const oversizeNotice = understood.media_unreadable_reason === 'over_reference_limit'
    ? `[media_unreadable: over_reference_limit] [Note: The attached ${media.type} exceeds the 100MiB reference-acceptance limit. It was not downloaded or read. Ask the user to split or compress it. Do not invent its contents.]`
    : understood.media_oversized
    ? (arabicUser
        ? `[media_unreadable: oversized] [ملاحظة: حجم الملف المرفق يتجاوز حد ${mediaCapMb} ميغابايت — وهو سقف تنزيل Telegram Bot API السحابي (20 ميغابايت)، فلا يمكن للبوت تنزيل ملفات أكبر مثل 100 ميغابايت أصلاً. يرجى ضغطه/تقسيمه أو إرسال رابط HTTPS مباشر. لا تخترع محتواه.]`
        : `[media_unreadable: oversized] [Note: The attached ${media.type} exceeds the ${mediaCapMb}MB limit — the cloud Telegram Bot API download ceiling is 20MB, so larger files cannot be downloaded by the cloud bot at all; this file (up to 100MiB) is accepted and queued as a reference for the local daemon/named agent and has not been read yet. Tell the user honestly, or ask for a compressed copy/direct HTTPS link for immediate analysis. Do not invent its contents.]`)
    : (understood.media_unreadable && media.type !== 'text'
        ? (arabicUser
            ? `[media_unreadable: ${understood.media_unreadable_reason || 'unreadable'}] [ملاحظة: تعذّرت قراءة الملف المرفق (${media.type}). أخبر المستخدم بصراحة واطلب إعادة إرساله عبر تيليجرام مباشرة. لا تصف أو تخترع محتواه.]`
            : `[media_unreadable: ${understood.media_unreadable_reason || 'unreadable'}] [Note: The attached ${media.type} could not be read. Tell the user honestly and ask them to re-send it directly in Telegram. Do not describe or invent its contents.]`)
        : null);

  const isAudio = ['voice', 'audio'].includes(media.type);
  const voiceDirectPrompt = isAudio && understood.transcript ? (arabicUser
    ? `[رسالة صوتية من المستخدم: "${understood.transcript}"]\nهام جداً: أجب عن سؤال أو طلب المستخدم المذكور في الرسالة الصوتية أعلاه مباشرة وبشكل كامل ومفيد، ولا تكتفِ بتكرار التفريغ الصوتي فقط.`
    : `[Voice message from user: "${understood.transcript}"]\nCRITICAL: Directly answer the question, request, or topic spoken by the user above thoroughly and intelligently. Do NOT just repeat or echo the transcript back to the user without answering their request.`) : null;

  const rawTask = [
    !effectiveText && media.type !== 'text' && naturalMediaPrompt(media.type, telegramPromptName(message.from ?? {}), message.from ?? {}),
    effectiveText,
    voiceDirectPrompt,
    understood.transcript && !voiceDirectPrompt && `Transcript: ${understood.transcript}`,
    understood.image_description && `Image description: ${understood.image_description}`,
    understood.document_excerpt && `Document excerpt: ${understood.document_excerpt}`,
    understood.thumbnail_description && `Thumbnail description (full file not read): ${understood.thumbnail_description}`,
    oversizeNotice,
    TELEGRAM_CHANNEL_INSTRUCTION,
    ...urlExcerpts.map(item => item.text),
  ].filter(Boolean).join('\n\n') || `Telegram ${media.type} received`;
  const task = truncateUtf8(rawTask, maxBytes);
  const prefix = extractCommandPrefix(task);
  const modeResolution = resolveUntrustedMode(prefix);

  const replyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
  const safePromptDisplayName = nameIntent?.name || existingProfile?.preferred_name || (realName ? realName.slice(0, 160) : (message.from?.username ? maskTelegramHandle(message.from.username) : userId.slice(0, 128)));
  const languageCode = typeof message.from?.language_code === 'string' && message.from.language_code.trim() ? message.from.language_code.trim().slice(0, 16) : null;
  const isMultimodal = media.type !== 'text';
  const isExplicitLocalTask = !isMultimodal && isOwner && (
    ['code', 'ops', 'review', 'builder-reviewer'].includes(modeResolution.mode) ||
    ['code', 'ops', 'review'].includes(prefix) ||
    (/\b(run|execute|edit|write|read|open|check|fix|commit|push|pull|deploy|شغّل|شغل|نفّذ|نفذ|عدّل|عدل|اصلح|إصلاح)\b/i.test(effectiveText)
      && /\b(git|repo|repository|commit|branch|worktree|worktrees|stash|daemon|localhost|powershell|bash|terminal|run command|run tests|npm test|cargo test|edit file|write file|read file|local files)\b/i.test(effectiveText)
      && !/^\s*(what|why|how|explain|define|يعني|اشرح|ما\s|ليه|ازاي|إزاي)\b/i.test(effectiveText))
  );
  const referenceQueuedForDaemon = Boolean(isOwner && understood.media_reference_queued && understood.media_oversized);
  const executionPlane = (isExplicitLocalTask || referenceQueuedForDaemon) ? 'local-daemon' : 'cloudflare-edge';
  const targetAgent = referenceQueuedForDaemon ? 'auto' : isMultimodal
    ? 'multimodal'
    : (isExplicitLocalTask ? 'auto' : 'llm-mesh');

  const mediaPayload = {
    ...understood,
    type: media.type,
    ...(media.media_group_id ? { media_group_id: media.media_group_id } : {}),
    display_name: safePromptDisplayName,
    telegram_number: userId.slice(0, 128),
    ...(languageCode ? { language_code: languageCode } : {}),
    user_id: userId,
    chat_id: chatId,
    handle_masked: maskTelegramHandle(message.from?.username),
    message_thread_id: threadId,
    channel_instruction: TELEGRAM_CHANNEL_INSTRUCTION,
  };

  const user_text = [
    text && (media.type !== 'text' ? `[Caption/Message]: ${text}` : text),
    media.type !== 'text' && `[Attached ${media.type}${media.file_name ? `: ${media.file_name}` : ''}${media.media_group_id ? ` (media_group_id: ${media.media_group_id})` : ''}]`,
    understood.transcript && `[Transcript]: ${understood.transcript}`,
    understood.image_description && `[Image Description]: ${understood.image_description}`,
    understood.document_excerpt && `[Document Excerpt]: ${understood.document_excerpt}`,
  ].filter(Boolean).join('\n') || (media.type !== 'text' ? `[Attached ${media.type}]` : '');

  await doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: mediaPayload.handle_masked, media_type: media.type, language_code: languageCode, text: user_text, event_id: eventId });
  await doState.recordCrossChannelActivity?.({
    source: 'telegram',
    user_id: userId,
    chat_id: chatId,
    media_type: media.type,
    text: user_text,
    language_code: languageCode,
    event_id: eventId,
  });
  // Khaled's dual system: every owner bot question goes to Muse AND
  // Instinct in real time when the consensus gates are on. Explicit
  // local/daemon tasks and queued media references keep their routes.
  if (isOwner && isDualConsensusEnabled(env) && !isExplicitLocalTask && !referenceQueuedForDaemon) {
    typingHeartbeat?.stop();
    const participants = consensusParticipants(env);
    const admission = await dispatchDualConsensus(doState, { eventId, question: task, replyTarget, chatId, userId, message, mediaPayload, participants });
    await sendTelegramReply(env, chatId, consensusAdmissionText(admission, participants), message.message_thread_id);
    return;
  }
  const decision = {
    mode: modeResolution.mode,
    source: 'telegram',
    task,
    untrusted_source: !isOwner,
    fallback: !referenceQueuedForDaemon,
    target_agent: targetAgent,
    execution_plane: executionPlane,
    ...(modeResolution.downgraded ? { privilege_downgraded: true } : {}),
    reply_target: replyTarget,
  };
  const dispatched = await doState.dispatchEvent(
    eventId,
    'telegram',
    {
      task,
      chat_id: chatId,
      user_id: userId,
      message_id: message.message_id,
      message_thread_id: threadId,
      media: mediaPayload,
      ...(understood.transcript ? { transcript: understood.transcript } : {}),
      ...(understood.image_description ? { image_description: understood.image_description } : {}),
      ...(understood.document_excerpt ? { document_excerpt: understood.document_excerpt } : {}),
      ...(understood.media_unreadable ? { media_unreadable: true, media_unreadable_reason: understood.media_unreadable_reason || 'unreadable' } : {}),
      ...(understood.media_reference ? { media_reference: understood.media_reference } : {}),
      ...(understood.media_status ? { media_status: understood.media_status } : {}),
      ...(understood.media_reference_queued ? { media_reference_queued: true, media_queued: true, media_queue_status: 'queued_unread', media_queue_entry: understood.media_queue_entry } : {}),
      ...(understood.thumbnail_description ? { thumbnail_description: understood.thumbnail_description } : {}),
      ...(urlExcerpts.length ? { url_excerpts: urlExcerpts.map(({ url: u, title, ok, media_queue_entry }) => ({ url: u, title, ok, ...(media_queue_entry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry } : {}) })) } : {}),
      ...(genResult.generated_media ? { generated_media: genResult.generated_media } : {}),
      reply_target: replyTarget,
      target_agent: targetAgent,
      execution_plane: executionPlane,
    },
    decision,
    { executionPlane },
  );
  const pendingTelegram = scheduleCloudExecutionIfEligible({ env, ctx, state, key: eventId, decision, dispatchResult: dispatched });
  if (pendingTelegram) {
    if (ctx?.waitUntil) {
      ctx.waitUntil(pendingTelegram.finally(() => typingHeartbeat?.stop()));
    } else {
      await pendingTelegram.finally(() => typingHeartbeat?.stop());
    }
  } else {
    typingHeartbeat?.stop();
  }
}

export async function handleIngress(request, env, ctx = null) {
  const url = new URL(request.url);
  const path = url.pathname;
  const state = () => env.BRIDGE_STATE.getByName('project');
  const oauthState = () => (env.OAUTH_STATE ? env.OAUTH_STATE.getByName('oauth') : state());
  // Scoped per-purpose tokens: BRIDGE_DAEMON_TOKEN / BRIDGE_JOB_CALLBACK_TOKEN
  // when configured replace the legacy shared secret for that purpose only.
  const daemonAuthorized = (purpose = 'daemon') => {
    if (authorizePurpose(env, request.headers.get('authorization') || '', purpose)) return true;
    // /ws/daemon only: Node WebSocket cannot set Authorization, so the
    // daemon presents bridge-daemon-auth.<base64url> subprotocol.
    if (purpose !== 'daemon' || path !== '/ws/daemon') return false;
    const protocols = String(request.headers.get('sec-websocket-protocol') || '').split(',').map(s => s.trim());
    const presented = protocols.find(p => p.startsWith('bridge-daemon-auth.'));
    if (!presented) return false;
    try {
      const encoded = presented.slice('bridge-daemon-auth.'.length).replace(/-/g, '+').replace(/_/g, '/');
      const decoded = new TextDecoder().decode(Uint8Array.from(atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=')), c => c.charCodeAt(0)));
      return authorizePurpose(env, `Bearer ${decoded}`, purpose);
    } catch { return false; }
  };
  const jobCallbackAuthorized = () => authorizePurpose(env, request.headers.get('authorization') || '', 'job-callback');
  // N125 (OMEGA-14): one secret per surface, consistent with N110 /
  // OpenClaw tightening (e548730). The routes below (/chat/sync,
  // /analytics/report, /clients/profile, /clients/plans,
  // /provider-health, /analytics/*) are the external operator surface:
  // their external callers (agent-live-sync, broadcast-milestone, edge
  // gossip) present BRIDGE_MASTER_TOKEN, so the master token is the
  // ONLY accepted credential here. CF_WEBHOOK_SHARED_SECRET is the
  // daemon/internal credential (daemonAuthorized routes + DO
  // internalAuth) and is never an external API credential. Internal
  // MCP/DO calls bypass ingress entirely (callBridgeState/proxyHeaders
  // carry the shared secret straight to the DO), so they are unaffected.
  const masterAuthorized = () => verifyBearerPurpose(env, 'operator', request.headers.get('authorization') || '').authorized;
  const proxyHeaders = () => doProxyHeader(env);

  if (path === '/v1/chat/completions') {
    return handleOpenClawChatCompletions(request, env, ctx, state);
  }
  if (path === '/hooks/agent') {
    const res = await handleOpenClawHookAgent(request, env, ctx, state);
    if (res.status === 202) {
      const data = await readBoundedJsonBody(res.clone()).catch(() => null); // round8 restore cap
      if (data?.idempotency_key && data?.result) {
        const key = `openclaw:${data.idempotency_key}`;
        const decision = { mode: data.mode || 'router', source: 'openclaw', target_agent: 'llm-mesh', fallback: true };
        const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: data.result });
        if (!ctx?.waitUntil) await pending;
      }
    }
    return res;
  }
  if (path === '/mesh/relay') {
    // Decentralized mesh protocol decision endpoint (gate default-off,
    // exact '1'). Stateless by design: peers own their seen-sets and
    // relay claims and present them bounded; this route validates +
    // signature-verifies the envelope and returns the relay decision.
    // It dispatches nothing and sends nothing externally.
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (!isMeshProtocolEnabled(env)) return Response.json({ error: 'mesh_protocol_disabled' }, { status: 403 });
    const relayAuth = verifyBearerPurpose(env, 'mesh-relay', request.headers.get('authorization') || '');
    if (relayAuth.reason === 'purpose_unconfigured' || relayAuth.reason === 'purpose_token_not_distinct') return authMisconfiguredResponse();
    if (!relayAuth.authorized) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const envelope = parsed.data?.envelope;
    const check = validateMeshEnvelope(envelope);
    if (!check.ok) return Response.json({ error: 'invalid_mesh_envelope', issues: check.issues }, { status: 400 });
    const authorTokenFor = (agent) => {
      const name = MESH_AUTHOR_TOKEN_ENV[agent];
      return name && typeof env[name] === 'string' ? env[name].trim() : '';
    };
    const authorToken = authorTokenFor(envelope.author);
    const relayToken = resolvePurposeToken(env, 'mesh-relay').token;
    // Author forgery via relay token: the relay purpose token proves
    // surface access only. No per-author token = fail closed; an
    // author token equal to the relay token or to another author's
    // token is a misconfiguration, never a shared-secret fallback.
    if (!authorToken) return authMisconfiguredResponse();
    if (timingSafeEqual(authorToken, relayToken)) return authMisconfiguredResponse();
    for (const [agent] of Object.entries(MESH_AUTHOR_TOKEN_ENV)) {
      if (agent === envelope.author) continue;
      const other = authorTokenFor(agent);
      if (other && timingSafeEqual(authorToken, other)) return authMisconfiguredResponse();
    }
    const verified = await verifyMeshEnvelope(envelope, authorTokenFor, authorTokenFor);
    if (!verified.ok) return Response.json({ error: 'mesh_signature_invalid', issues: verified.issues }, { status: 401 });
    const seenIds = Array.isArray(parsed.data?.seen_ids)
      ? parsed.data.seen_ids.filter(v => typeof v === 'string' && v.length <= 400).slice(0, 1000) : [];
    const seen = createMeshSeenSet(1000);
    for (const key of seenIds) seen.add(key);
    const claims = Array.isArray(parsed.data?.claims)
      ? parsed.data.claims.filter(c => c && typeof c === 'object'
        && typeof c.correlation_id === 'string' && typeof c.agent === 'string'
        && typeof c.expires_at === 'number').slice(0, 64) : [];
    const decision = decideMeshRelay({ envelope, seen, self: 'bridge-relay', claims });
    const digest = await meshDigest([...seenIds, ...(decision.dedup_key ? [decision.dedup_key] : [])]);
    return Response.json({
      accepted: decision.action !== 'drop_invalid',
      action: decision.action,
      ...(decision.reason ? { reason: decision.reason } : {}),
      ...(decision.claimed_by ? { claimed_by: decision.claimed_by } : {}),
      ...(decision.takeover_from ? { takeover_from: decision.takeover_from } : {}),
      dedup_key: decision.dedup_key,
      author_attribution: 'per-author-token',
      ...(decision.action === 'deliver_and_relay'
        ? { relay_to: selectRelayPeers({ envelope }), relay_envelope: decision.relay_envelope, relay_envelope_requires_attestation: true, claim: decision.claim }
        : {}),
      digest: { count: digest.count, hash: digest.hash },
    });
  }
  if (path.startsWith('/mesh/')) {
    // Decentralized mesh consensus operator surface: master token only
    // (N125, like /chat/sync); the DO additionally enforces the
    // exact-'1' MESH_CONSENSUS_ENABLED gate and per-origin HMAC.
    if (!['/mesh/envelope', '/mesh/digest', '/mesh/anti-entropy', '/mesh/claim', '/mesh/status'].includes(path)) {
      return Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    if (typeof doState.fetch !== 'function') return Response.json({ error: 'mesh_unavailable' }, { status: 503 });
    let raw = null;
    if (request.method === 'POST') {
      const parsed = await readJsonBounded(request);
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
      raw = parsed.raw;
    } else if (request.method !== 'GET') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    }
    return doState.fetch(new Request(request.url, {
      method: request.method,
      headers: { ...proxyHeaders(), ...(raw != null ? { 'content-type': 'application/json' } : {}) },
      ...(raw != null ? { body: raw } : {}),
    }));
  }
  if (path === '/chat/sync') {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    let parsedPost = null;
    if (request.method === 'POST') {
      parsedPost = await readJsonBounded(request);
      if (!parsedPost.ok) return Response.json({ error: parsedPost.error }, { status: parsedPost.status });
    }
    if (typeof doState.fetch === 'function') {
      const proxyReq = new Request(request.url, {
        method: request.method,
        headers: { ...proxyHeaders(), ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(request.method === 'POST' ? { body: parsedPost.raw } : {}),
      });
      const proxyRes = await doState.fetch(proxyReq);
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    if (request.method === 'POST') {
      if (typeof doState.postLiveChat !== 'function') return Response.json({ error: 'chat_sync_unavailable' }, { status: 503 });
      return Response.json(await doState.postLiveChat(parsedPost.data));
    }
    if (typeof doState.getLiveChat === 'function') {
      const sinceSeq = Number(url.searchParams.get('since_seq') ?? url.searchParams.get('sinceSeq') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const topic = url.searchParams.get('topic') || null;
      return Response.json(await doState.getLiveChat({ sinceSeq, limit, topic }));
    }
    return Response.json({ messages: [] });
  }
  if (path === '/analytics/report') {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    const format = String(url.searchParams.get('format') || 'json').toLowerCase();
    if (typeof doState.fetch === 'function') {
      const proxyRes = await doState.fetch(new Request(request.url, { method: 'GET', headers: proxyHeaders() }));
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    const activity_status = url.searchParams.get('activity_status') || null;
    const topic = url.searchParams.get('topic') || null;
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 100;
    const userId = url.searchParams.get('user_id') || null;
    let report = typeof doState.getAnalyticsReport === 'function'
      ? await doState.getAnalyticsReport({ format, activity_status, topic, limit, user_id: userId })
      : null;
    if (!report) {
      const rows = userId && typeof doState.getTelegramUserProfile === 'function'
        ? [await doState.getTelegramUserProfile(userId)].filter(Boolean)
        : (await doState.getTelegramUserAnalytics?.({ activity_status, topic, limit }) ?? []);
      report = renderClientAnalyticsReport(rows);
    }
    if (report instanceof Response) return report;
    if (format === 'svg') {
      const svg = typeof report === 'string' ? report : (report?.svg_chart || '');
      return new Response(svg, {
        status: 200,
        headers: {
          'content-type': 'image/svg+xml; charset=utf-8',
          'content-security-policy': "default-src 'none'; sandbox",
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        },
      });
    }
    if (format === 'mermaid') {
      const mermaid = typeof report === 'string' ? report : [report?.mermaid_pie, report?.mermaid_activity_bar].filter(Boolean).join('\n\n');
      return new Response(mermaid, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
    }
    return Response.json(report, { headers: { 'cache-control': 'no-store' } });
  }
  if (path === '/clients/profile') {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    let parsedPost = null;
    if (request.method === 'POST') {
      parsedPost = await readJsonBounded(request);
      if (!parsedPost.ok) return Response.json({ error: parsedPost.error }, { status: parsedPost.status });
    }
    if (typeof doState.fetch === 'function') {
      const proxyReq = new Request(request.url, {
        method: request.method,
        headers: { ...proxyHeaders(), ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(request.method === 'POST' ? { body: parsedPost.raw } : {}),
      });
      const proxyRes = await doState.fetch(proxyReq);
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    if (request.method === 'POST') {
      if (typeof doState.upsertClientProfile !== 'function') return Response.json({ error: 'client_profile_unavailable' }, { status: 503 });
      try {
        return Response.json(await doState.upsertClientProfile(parsedPost.data));
      } catch (err) {
        return Response.json({ error: err?.message || 'invalid_client_profile' }, { status: 400 });
      }
    }
    const userId = url.searchParams.get('user_id');
    const chatId = url.searchParams.get('chat_id');
    if (!userId) return Response.json({ error: 'user_id is required' }, { status: 400 });
    const profile = await doState.getClientProfile?.(userId, chatId);
    return profile ? Response.json(profile) : Response.json({ error: 'not_found' }, { status: 404 });
  }
  if (path === '/clients/plans') {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    let parsedPost = null;
    if (request.method === 'POST') {
      parsedPost = await readJsonBounded(request);
      if (!parsedPost.ok) return Response.json({ error: parsedPost.error }, { status: parsedPost.status });
    }
    if (typeof doState.fetch === 'function') {
      const proxyReq = new Request(request.url, {
        method: request.method,
        headers: { ...proxyHeaders(), ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(request.method === 'POST' ? { body: parsedPost.raw } : {}),
      });
      const proxyRes = await doState.fetch(proxyReq);
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    if (request.method === 'POST') {
      if (typeof doState.addClientPlan !== 'function') return Response.json({ error: 'client_plans_unavailable' }, { status: 503 });
      try {
        return Response.json(await doState.addClientPlan(parsedPost.data), { status: 201 });
      } catch (err) {
        return Response.json({ error: err?.message || 'invalid_client_plan' }, { status: 400 });
      }
    }
    const userId = url.searchParams.get('user_id') || null;
    const chatId = url.searchParams.get('chat_id') || null;
    const status = url.searchParams.get('status') || null;
    const limit = url.searchParams.get('limit') ? Number(url.searchParams.get('limit')) : 50;
    const plans = await doState.listClientPlans?.({ user_id: userId, chat_id: chatId, status, limit }) ?? [];
    return Response.json(Array.isArray(plans) ? { plans } : plans);
  }
  if (path === '/provider-health') {
    if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const doState = state();
    let parsedPost = null;
    if (request.method === 'POST') {
      parsedPost = await readJsonBounded(request);
      if (!parsedPost.ok) return Response.json({ error: parsedPost.error }, { status: parsedPost.status });
    }
    if (typeof doState.fetch === 'function') {
      const proxyReq = new Request(request.url, {
        method: request.method,
        headers: { ...proxyHeaders(), ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        ...(request.method === 'POST' ? { body: parsedPost.raw } : {}),
      });
      const proxyRes = await doState.fetch(proxyReq);
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    if (request.method === 'POST') {
      return Response.json(await doState.recordProviderHealth?.(parsedPost.data) ?? { ok: true });
    }
    return Response.json(await doState.getProviderHealth?.() ?? { providers: [] });
  }

  if (path === '/analytics/users' || path.startsWith('/analytics/users/') || path === '/analytics/preferences' || path === '/analytics/recommendations' || path === '/analytics/cross-channel') {
    const allowedMethod = (path.startsWith('/analytics/users') ? request.method === 'GET' : ['GET', 'POST'].includes(request.method));
    if (!allowedMethod) return new Response(null, { status: 405, headers: { Allow: path.startsWith('/analytics/users') ? 'GET' : 'GET, POST' } });
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 });
    const authHeaders = proxyHeaders();
    const analyticsAuth = authHeaders.authorization || (request.headers.get('authorization') || '');
    let analyticsBody = null; // round5/6: streaming cap, was full-buffer then length check
    if (request.method === 'POST') { try { analyticsBody = await readBoundedBody(request, 32768); } catch { return Response.json({ error: 'payload_too_large' }, { status: 413 }); } }
    return state().fetch(new Request(request.url, { method: request.method, headers: { authorization: analyticsAuth, ...(request.headers.get('content-type') ? { 'content-type': request.headers.get('content-type') } : {}) }, ...(analyticsBody ? { body: analyticsBody } : {}) }));
  }

  const oauthResponse = await handleOAuthRequest(request, env, oauthState);
  if (oauthResponse) return oauthResponse;

  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/health') {
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    return Response.json({ ok: true, budget: '$0', a2a: 'v1.0', modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'] });
  }
  if (request.method === 'GET' && path === '/ws/daemon') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    return state().fetch(request);
  }
  if (request.method === 'GET' && path === '/.well-known/jwks.json') {
    if (!env.A2A_JWS_PUBLIC_JWK) return Response.json({ error: 'A2A signing is not configured' }, { status: 503 });
    let jwk;
    try { jwk = JSON.parse(env.A2A_JWS_PUBLIC_JWK); } catch { return Response.json({ error: 'A2A signing misconfigured' }, { status: 503 }); }
    // N149: allowlist public fields only.
    const publicJwk = Object.fromEntries(['kty','crv','x','y','kid','use','alg','n','e'].filter(k => typeof jwk?.[k] === 'string').map(k => [k, jwk[k]]));
    return Response.json({ keys: [publicJwk] });
  }
  if (request.method === 'GET' && path === '/.well-known/agent-card.json') {
    const card = {
      name: 'AI-Agent-Bridge',
      description: 'Authenticated event-driven agent bridge.',
      version: '1.0.0',
      supportedInterfaces: [{ url: `${url.origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      provider: { organization: 'AI-Agent-Bridge', url: 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge' },
      capabilities: { streaming: false, pushNotifications: false, extensions: [] },
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      securityRequirements: [{ bearerAuth: [] }],
      defaultInputModes: ['application/json'],
      defaultOutputModes: ['application/json'],
      skills: [{ id: 'route_event', name: 'Route Bridge Event', description: 'Routes authenticated bridge events.', tags: ['webhooks', 'routing'], examples: [], inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [{ bearerAuth: [] }] }],
    };
    if (env.A2A_JWS_PRIVATE_JWK && env.A2A_JWS_PUBLIC_JWK) {
      card.signatures = [await signAgentCard(card, env.A2A_JWS_PRIVATE_JWK, env.A2A_JWS_PUBLIC_JWK)];
    }
    return Response.json(card);
  }
  if (request.method === 'GET' && path === '/status') {
    const workerVersion = workerVersionMetadata(env);
    if (daemonAuthorized()) {
      // F16: daemon secret gets an operational subset only — no
      // recent_audits details, email provider rows, or audit window.
      // N125 preserved: master token does not unlock this surface;
      // full status is MCP bridge_status (bridge:control).
      const full = await state().status();
      const { control_mode, daemons_connected, jobs, dead_letter, health } = full;
      return Response.json({ control_mode, daemons_connected, jobs, dead_letter, purpose_tokens: purposeTokenStatus(env), mesh_protocol_enabled: isMeshProtocolEnabled(env), ...(health ? { health } : {}), ...(workerVersion ? { worker_version: workerVersion } : {}) });
    }
    // N121: unauthenticated /status exposes nothing beyond liveness
    // (also avoids a 500-row analytics scan per anonymous poll).
    return Response.json({ ok: true, budget: '$0', ...(workerVersion ? { worker_version: workerVersion } : {}) });
  }
  if (request.method === 'GET' && path === '/admin/audits') {
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 }); // N134 operator surface
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const eventType = url.searchParams.get('event_type') || null;
    const doState = state();
    if (typeof doState.listAudits !== 'function') {
      return Response.json({ audits: [], total: 0, limit: 50, offset: 0, has_more: false });
    }
    const page = await doState.listAudits({ limit, offset, eventType });
    // ?verify=1: operator-triggered audit hash-chain verification over
    // the retained window (master-only surface; never on status polls).
    if (url.searchParams.get('verify') === '1' && typeof doState.verifyAuditWindow === 'function') {
      return Response.json({ ...page, chain_verification: await doState.verifyAuditWindow() });
    }
    return Response.json(page);
  }
  if (request.method === 'POST' && path === '/admin/purge-jobs') {
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 }); // N134 operator surface
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const d = parsed.data ?? {};
    const statuses = d.statuses ?? (d.status !== undefined ? [d.status] : undefined);
    const prefixes = d.prefixes ?? (d.prefix !== undefined ? [d.prefix] : undefined);
    const olderThanMs = d.older_than_ms ?? (d.older_than_seconds !== undefined ? Number(d.older_than_seconds) * 1000 : null);
    const hasFilter = statuses !== undefined || prefixes !== undefined || olderThanMs !== null || Boolean(d.older_than ?? d.before) || d.confirm_all === true;
    if (!hasFilter) {
      return Response.json({ error: 'purge-jobs requires an explicit filter or confirm_all=true' }, { status: 400 });
    }
    return Response.json(await state().purgeJobs({
      statuses,
      prefixes,
      olderThan: d.older_than ?? d.before ?? null,
      olderThanMs,
      confirmAll: d.confirm_all === true,
      actor: 'admin-api',
    }));
  }
  if (request.method === 'POST' && path === '/admin/notion-verification') {
    if (!masterAuthorized()) return new Response('Unauthorized', { status: 401 }); // N134 operator surface
    if (env.NOTION_ALLOW_VERIFICATION !== 'true' || env.NOTION_WEBHOOK_SECRET) {
      return Response.json({ error: 'verification_window_closed' }, { status: 409 });
    }
    const token = await state().consumeNotionVerification?.();
    if (!token) return Response.json({ error: 'no_pending_verification_token' }, { status: 404 });
    return Response.json({ ok: true, verification_token: token });
  }
  if (request.method === 'POST' && path === '/ai/complete') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    if (!env.AI) return Response.json({ error: 'Workers AI binding not configured' }, { status: 503 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    try { validateTaskSize(parsed.data?.task); } catch (err) { return Response.json({ error: err.message }, { status: 400 }); }
    // N134: daemon credential must not select arbitrary Workers AI
    // models (cost/model abuse); allowlist = default + cloud-executor set.
    const WORKERS_AI_ALLOWLIST = new Set([
      '@cf/meta/llama-3.1-8b-instruct-fast',
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@cf/google/gemma-4-26b-a4b-it',
      '@cf/zai-org/glm-4.7-flash',
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/meta/llama-4-scout-17b-16e-instruct',
    ]);
    const model = typeof parsed.data?.model === 'string' && parsed.data.model ? parsed.data.model : '@cf/meta/llama-3.1-8b-instruct-fast';
    if (!WORKERS_AI_ALLOWLIST.has(model)) return Response.json({ error: 'model_not_allowlisted' }, { status: 400 });
    const aiResult = await env.AI.run(model, { messages: [{ role: 'system', content: 'Follow the user prompt formatting instructions literally and concisely.' }, { role: 'user', content: parsed.data.task }] });
    const text = aiResult?.response ?? aiResult?.result?.response ?? '';
    return text ? Response.json({ ok: true, model, output: String(text) }) : Response.json({ error: 'Workers AI returned empty response' }, { status: 502 });
  }
  if (request.method === 'POST' && path === '/a2a') {
    const a2aAudience = `${env.OAUTH_ISSUER || url.origin}/a2a`;
    const auth = await verifyBearerOrOAuthToken(request, env, oauthState(), a2aAudience, state());
    if (!auth.authorized) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin, { resourceMetadataPath: '/.well-known/oauth-protected-resource/a2a' }) },
      });
    }
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ jsonrpc: '2.0', id: null, error: { code: parsed.status === 413 ? -32600 : -32700, message: parsed.error } }, { status: parsed.status });
    const body = parsed.data;
    if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return Response.json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
    }
    // A2A 1.0 JSON-RPC names (SendMessage/GetTask) + legacy 0.3 aliases.
    if (['tasks/send', 'message/send', 'SendMessage'].includes(body.method)) {
      if (!hasRequiredScope(auth.scope, 'mcp:write')) {
        await state().recordSecurityEvent?.('scope_denied', 'a2a', { required_scope: 'mcp:write', operation: body.method });
        return Response.json(
          { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Insufficient scope: requires mcp:write' } },
          { status: 403, headers: { 'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin, { error: 'insufficient_scope', scope: 'mcp:write', resourceMetadataPath: '/.well-known/oauth-protected-resource/a2a' }) } },
        );
      }
      const params = body.params ?? {};
      const key = params.id || params.idempotency_key
        || params.message?.messageId || params.message?.id || params.messageId;
      if (params.message !== undefined && params.message !== null && typeof params.message === 'object' && params.message.parts !== undefined && !Array.isArray(params.message.parts)) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'message.parts must be an array' } }, { status: 400 });
      }
      const partsText = Array.isArray(params.message?.parts)
        ? params.message.parts.map(part => (part && typeof part === 'object' && typeof part.text === 'string'
          && (part.kind === undefined || part.kind === 'text') && (part.type === undefined || part.type === 'text')
          ? part.text : '')).filter(Boolean).join('\n')
        : '';
      const text = partsText || params.task || '';
      if (typeof key !== 'string' || !key) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'id is required' } }, { status: 400 });
      }
      let mode;
      let targetAgent;
      let replyTarget;
      try {
        validateTaskSize(text);
        mode = resolveValidMode(params.mode, extractCommandPrefix(text));
        targetAgent = validateTargetAgent(params.target_agent ?? params.provider, env);
        replyTarget = validateReplyTarget(params.reply_target, env);
      } catch (err) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: err.message } }, { status: 400 });
      }
      const rawContextId = params.message?.contextId ?? params.contextId ?? params.correlation_id;
      const correlationId = typeof rawContextId === 'string' && rawContextId.trim() ? rawContextId.trim() : key;
      const approvalId = typeof params.approval_id === 'string' && params.approval_id ? params.approval_id : null;
      const decision = { mode, source: 'a2a', correlation_id: correlationId, task: text, ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}), ...(approvalId ? { approval_id: approvalId } : {}) };
      const result = await state().dispatchEvent(key, 'a2a', { task: text, correlation_id: correlationId, target_agent: targetAgent, reply_target: replyTarget, ...(approvalId ? { approval_id: approvalId } : {}) }, decision);
      if (result?.blocked && result.reason?.startsWith('approval_')) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32003, message: 'HITL approval required or invalid' } }, { status: 403 });
      if (result?.blocked) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32002, message: 'Bridge control mode is STOPPED' } }, { status: 503 });
      if (result?.queue_full) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32003, message: 'QUEUE_FULL' } }, {
          status: 429,
          headers: { 'retry-after': '30', 'x-queue-depth': String(result.queue_depth), 'x-queue-max': String(result.max_queued), 'access-control-expose-headers': EXPOSE_HEADERS },
        });
      }
      if (result?.conflict) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Idempotency conflict' } }, { status: 409 });
      const pendingA2a = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: result });
      if (!ctx?.waitUntil) await pendingA2a;
      const a2aState = { queued: 'submitted', running: 'working', retry_wait: 'working', succeeded: 'completed', dead_letter: 'failed', blocked: 'input-required' }[result.status] ?? result.status;
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: body.method === 'SendMessage'
        ? { id: key, contextId: correlationId, status: { state: a2aState }, deduplicated: result.deduplicated }
        : { id: key, status: { state: result.status }, deduplicated: result.deduplicated } });
    }
    if (body.method === 'tasks/get' || body.method === 'GetTask') {
      if (!hasRequiredScope(auth.scope, 'mcp:read')) {
        await state().recordSecurityEvent?.('scope_denied', 'a2a', { required_scope: 'mcp:read', operation: body.method });
        return Response.json(
          { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Insufficient scope: requires mcp:read' } },
          { status: 403, headers: { 'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin, { error: 'insufficient_scope', scope: 'mcp:read', resourceMetadataPath: '/.well-known/oauth-protected-resource/a2a' }) } },
        );
      }
      const key = body.params?.id || body.params?.idempotency_key;
      if (typeof key !== 'string' || !key) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'id is required' } }, { status: 400 });
      const job = await state().jobStatus(key);
      if (!job) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Task not found' } }, { status: 404 });
      const { lease_token: _omittedLease, ...safeJob } = job;
      if (body.method === 'GetTask') {
        const a2aState = { queued: 'submitted', running: 'working', retry_wait: 'working', succeeded: 'completed', dead_letter: 'failed', blocked: 'input-required' }[safeJob.status] ?? safeJob.status;
        const rawOutput = safeJob.result !== undefined && safeJob.result !== null
          ? safeJob.result
          : (safeJob.output !== undefined && safeJob.output !== null ? safeJob.output : null);
        const artifactParts = typeof rawOutput === 'string' && rawOutput
          ? [{ kind: 'text', text: rawOutput }]
          : (rawOutput && typeof rawOutput === 'object' ? [{ kind: 'data', data: rawOutput }] : null);
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: {
          id: key, contextId: safeJob.correlation_id ?? key,
          status: { state: a2aState },
          ...(artifactParts ? { artifacts: [{ artifactId: `${key}:result`, parts: artifactParts }] } : {}),
          metadata: { bridge_status: safeJob.status, provider: safeJob.provider ?? null, target_agent: safeJob.target_agent ?? null },
        } });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: safeJob });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: 'Method not found' } });
  }
  if (request.method === 'POST' && path === '/jobs/status') {
    if (!jobCallbackAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key) return Response.json({ error: 'idempotency_key is required' }, { status: 400 });
    const job = await state().jobStatus(body.idempotency_key);
    return job ? Response.json({ job }) : Response.json({ error: 'Job not found' }, { status: 404 });
  }
  if (request.method === 'POST' && (path === '/jobs/claim-next' || path === '/jobs/claim')) {
    if (!jobCallbackAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const targetAgent = parsed.data?.target_agent;
    const job = targetAgent
      ? await state().claimNextJob({ targetAgent })
      : await state().claimNextJob();
    return Response.json({ job });
  }
  if (request.method === 'POST' && path === '/jobs/heartbeat') {
    if (!jobCallbackAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    const key = body?.job_id || body?.idempotency_key;
    if (typeof key !== 'string' || !key || body?.lease_token === undefined || body?.lease_token === null) {
      return Response.json({ error: 'job_id and lease_token are required' }, { status: 400 });
    }
    const res = await state().heartbeatJob(key, {
      lease_token: body.lease_token,
      extend_seconds: body.extend_seconds ?? 180,
      ...(body.lease_generation !== undefined ? { lease_generation: body.lease_generation } : {}),
    });
    if (!res.ok) return Response.json({ error: res.error }, { status: 409 });
    return Response.json(res);
  }
  if (request.method === 'POST' && path === '/jobs/complete') {
    if (!jobCallbackAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request, completionMaxBytes);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key || typeof body.ok !== 'boolean') {
      return Response.json({ error: 'idempotency_key and boolean ok are required' }, { status: 400 });
    }
    const doState = state();
    const result = await doState.completeJob(body.idempotency_key, {
      ok: body.ok,
      blocked: body.blocked === true,
      terminal: body.terminal === true || body.is_terminal_failure === true,
      exit_code: body.exit_code ?? null,
      output: body.output ?? '',
      error: body.error ?? '',
      error_details: body.error_details ?? null,
      provider: body.provider ?? null,
      lease_token: body.lease_token ?? null,
      ...(body.lease_generation !== undefined ? { lease_generation: body.lease_generation } : {}),
      latency_ms: body.latency_ms ?? null,
      execution_plane: body.execution_plane ?? null,
      executor: (body.executor && typeof body.executor === 'object') ? body.executor : null,
    });
    if (!result.updated && !result.already_succeeded) {
      return Response.json({
        error: result.stale_lease
          ? 'Stale lease token; job was reclaimed'
          : result.invalid_success
            ? 'Invalid or helper-failure output cannot mark job succeeded'
            : 'Job is missing or not running',
        stale_lease: Boolean(result.stale_lease),
        invalid_success: Boolean(result.invalid_success),
      }, { status: 409 });
    }
    const secrets = envSecrets(env);
    const rawTask = result.task ?? body.task ?? body.idempotency_key;
    const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
    const rawSummary = completionReplySummary(body, result.reply_target, secrets, result.status);
    // Author-labelled replies: known trio/quad authors are tagged from
    // the job/provider identity; unknown providers stay untagged.
    const resultSummary = result.reply_target && AUTHOR_AGENTS.includes(result.target_agent)
      ? labelAgentReply(result.target_agent, rawSummary)
      : rawSummary;
    const replyStatus = await deliverViaOutbox({
      state: doState, intent: result.delivery_outbox?.[0] ?? null,
      env, replyTarget: result.reply_target ?? null,
      idempotencyKey: body.idempotency_key, taskSummary, resultSummary,
      ok: body.ok, provider: body.provider ?? null,
      jobStatus: result.status, body, secrets,
    });
    await recordTelegramReplyDelivery(doState, body.idempotency_key, result.reply_target ?? null, replyStatus, body.provider ?? null);
    const { task: _storedTask, reply_target: _replyTarget, ...publicResult } = result;
    return Response.json({
      ...publicResult,
      ...(env.SLACK_BOT_TOKEN ? { slack_notified: replyStatus.channel === 'slack' ? replyStatus.delivered : false } : {}),
      ...(replyStatus.channel && replyStatus.channel !== 'slack' ? { reply_delivery: replyStatus } : {}),
    });
  }
  if (request.method === 'POST' && path === '/jobs/cloud-callback') {
    const hmacSecret = getWebhookHmacSecret(env);
    // N134: cloud-callback accepts only its dedicated secret (bearer or
    // HMAC) or the HMAC-surface secret — never the daemon credential.
    // Fail closed when neither is configured.
    const configuredCallbackBearer = Boolean(env.CLOUD_CALLBACK_SECRET && timingSafeEqual(request.headers.get('authorization') || '', `Bearer ${env.CLOUD_CALLBACK_SECRET}`));
    if (!hmacSecret && !env.CLOUD_CALLBACK_SECRET) return authMisconfiguredResponse();
    let rawBody;
    try { rawBody = await readBoundedBody(request, completionMaxBytes); } catch { return new Response('Payload too large', { status: 413 }); }
    const hmacValid = await verifyBridgeHmac({
      rawBody,
      timestamp: request.headers.get('x-bridge-timestamp'),
      signature: request.headers.get('x-bridge-signature'),
      secret: env.CLOUD_CALLBACK_SECRET || hmacSecret,
    });
    if (!configuredCallbackBearer && !hmacValid) return new Response('Unauthorized', { status: 401 });
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key || typeof body.ok !== 'boolean') {
      return Response.json({ error: 'idempotency_key and boolean ok are required' }, { status: 400 });
    }
    const doState = state();
    const completionOpts = {
      ok: body.ok,
      blocked: body.blocked === true,
      terminal: body.terminal === true || body.is_terminal_failure === true,
      output: body.output ?? '',
      error: body.error ?? '',
      error_details: body.error_details ?? null,
      provider: body.provider ?? 'cloud-callback',
      lease_token: body.lease_token ?? null,
      latency_ms: body.latency_ms ?? null,
      execution_plane: body.execution_plane ?? 'github-cloud',
    };
    const jobRow = typeof doState.jobStatus === 'function' ? await doState.jobStatus(body.idempotency_key) : null;
    const isHandoff = (isExternalHandoffAgent(jobRow?.target_agent)
      || (jobRow?.target_agent === 'chatgpt' && jobRow?.execution_plane === 'chatgpt-connector'))
      && typeof doState.completeExternalHandoff === 'function';
    if (isHandoff) {
      // Completion provider must equal the target agent (enforced in
      // completeExternalHandoff); default it to the target when omitted.
      if (body.provider == null) completionOpts.provider = jobRow.target_agent;
      if (body.execution_plane == null) completionOpts.execution_plane = `${jobRow.target_agent}-connector`;
    }
    const result = isHandoff
      ? await doState.completeExternalHandoff(body.idempotency_key, completionOpts)
      : await doState.completeJob(body.idempotency_key, completionOpts);
    if (!result?.updated) {
      return Response.json({
        error: result?.stale_lease
          ? 'Stale lease token; job was reclaimed'
          : result?.invalid_success
            ? 'Invalid or helper-failure output cannot mark job succeeded'
            : 'Job is missing or not eligible for callback completion',
        stale_lease: Boolean(result?.stale_lease),
        invalid_success: Boolean(result?.invalid_success),
      }, { status: 409 });
    }
    const secrets = envSecrets(env);
    // Dual-consensus vote: individual agent completions never reply
    // directly; only the consensus decision (agree / escalate /
    // honest disagreement / labeled single-agent) reaches Telegram.
    const consensusRef = parseConsensusJobId(body.idempotency_key);
    if (consensusRef && typeof doState.recordConsensusVote === 'function') {
      let decision2 = await doState.recordConsensusVote({
        sessionId: consensusRef.sessionId, agent: consensusRef.agent, round: consensusRef.round,
        ok: body.ok, output: body.output ?? '',
      });
      if (decision2.action === 'escalate') {
        for (const agent of decision2.participants) {
          const task2 = buildConsensusTask({
            agent, question: decision2.question, round: 2, participants: decision2.participants,
            ownAnswer: decision2.answers?.[agent] ?? null,
            peerAnswers: decision2.answers ?? {},
          });
          const r2 = await doState.dispatchEvent(
            consensusJobId(consensusRef.sessionId, agent, 2), 'telegram',
            { task: task2, target_agent: agent, execution_plane: `${agent}-connector`, consensus: { session_id: consensusRef.sessionId, round: 2, participants: decision2.participants } },
            { mode: 'router', source: 'telegram', task: task2, target_agent: agent, fallback: false, untrusted_source: false },
            { executionPlane: `${agent}-connector` },
          );
          if (!r2 || r2.blocked || r2.queue_full || r2.load_shed || r2.conflict) {
            const fallbackDecision = await doState.recordConsensusVote({
              sessionId: consensusRef.sessionId, agent, round: 2, ok: false, output: '',
            });
            if (fallbackDecision?.action === 'final') {
              decision2 = fallbackDecision;
              break;
            }
          }
        }
      }
      let replyStatus = { delivered: false, channel: 'telegram', reason: `consensus_${decision2.action}` };
      if (decision2.action === 'final') {
        replyStatus = await deliverViaOutbox({
          state: doState,
          enqueue: decision2.reply_target ? { jobKey: consensusRef.sessionId, replyTarget: decision2.reply_target, output: decision2.text } : null,
          env, replyTarget: decision2.reply_target ?? null,
          idempotencyKey: consensusRef.sessionId, taskSummary: 'consensus',
          resultSummary: redactSensitiveText(decision2.text, secrets, 16000),
          ok: true, provider: (decision2.participants ?? []).join('+'), jobStatus: 'succeeded', body: {}, secrets,
        });
        await recordTelegramReplyDelivery(doState, consensusRef.sessionId, decision2.reply_target ?? null, replyStatus, (decision2.participants ?? []).join('+'));
      }
      const { task: _t, reply_target: _r, ...publicResult2 } = result;
      return Response.json({ ...publicResult2, consensus: { action: decision2.action, outcome: decision2.outcome ?? null }, reply_delivery: replyStatus });
    }
    const rawTask = result.task ?? body.task ?? body.idempotency_key;
    const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
    const rawResultSummary = completionReplySummary(body, result.reply_target, secrets, result.status);
    const resultSummary = isHandoff && AUTHOR_AGENTS.includes(jobRow.target_agent) && result.reply_target
      ? labelAgentReply(jobRow.target_agent, rawResultSummary)
      : rawResultSummary;
    const replyStatus = await deliverViaOutbox({
      state: doState, intent: result.delivery_outbox?.[0] ?? null,
      env,
      replyTarget: result.reply_target ?? null,
      idempotencyKey: body.idempotency_key,
      taskSummary,
      resultSummary,
      ok: body.ok,
      provider: completionOpts.provider,
      jobStatus: result.status,
      body,
      secrets,
    });
    await recordTelegramReplyDelivery(doState, body.idempotency_key, result.reply_target ?? null, replyStatus, completionOpts.provider);
    const { task: _storedTask, reply_target: _replyTarget, ...publicResult } = result;
    return Response.json({
      ...publicResult,
      ...(replyStatus.channel ? { reply_delivery: replyStatus } : {}),
    });
  }
  if (request.method === 'POST' && path === '/hitl/request') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    if (!env.SLACK_BOT_TOKEN) return Response.json({ error: 'SLACK_BOT_TOKEN is required for HITL approvals' }, { status: 503 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
      return Response.json({ error: 'Expected JSON object' }, { status: 400 });
    }
    const { job_key, action, summary = '', expected_actor = null, ttl_seconds = 900, task = null,
      target_agent = null, reply_target = null, fallback = null,
      max_cost_usd = null, write_scope = null, data_sources = null, duration_seconds = null } = parsed.data;
    if (typeof job_key !== 'string' || !job_key || typeof action !== 'string' || !/^[a-z][a-z0-9_-]{1,63}$/.test(action)) { // N145 action allowlist shape
      return Response.json({ error: 'job_key and action are required' }, { status: 400 });
    }
    const doState = state();
    const jobInfo = typeof doState.jobStatus === 'function' ? await doState.jobStatus(job_key) : null;
    const taskText = typeof task === 'string' && task ? task : ''; // N145 hash binds canonical task, not summary
    const scopeRecord = approvalScopeRecord({
      jobKey: job_key, action, task: taskText || jobInfo?.status || '',
      targetAgent: target_agent ?? jobInfo?.target_agent ?? '',
      replyTarget: reply_target ?? jobInfo?.reply_target ?? '',
      fallback: fallback === true, maxCostUsd: max_cost_usd,
      writeScope: write_scope, dataSources: data_sources, durationSeconds: duration_seconds,
    });
    if (!approvalScopeIsValid(scopeRecord)) {
      return Response.json({ error: 'invalid approval scope (max_cost_usd/duration_seconds)' }, { status: 400 });
    }
    const taskHash = await sha256Hex(approvalFingerprintInput(scopeRecord));
    const ttlMs = Math.min(3600_000, Math.max(60_000, (Number(ttl_seconds) || 900) * 1000));
    const expiresAt = Date.now() + ttlMs;
    const approvalId = crypto.randomUUID();
    const channel = env.SLACK_CHANNEL_ID;
    if (!channel || channel === 'STAGING_NOT_CONFIGURED') return Response.json({ error: 'SLACK_CHANNEL_ID is not configured' }, { status: 503 });
    const safeSummary = escapeSlackMrkdwn(redactSensitiveText(String(summary || action), envSecrets(env)).slice(0, 500));
    const safeJobKey = escapeSlackMrkdwn(job_key);
    const safeAction = escapeSlackMrkdwn(action);
    const slackRes = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel,
        text: `Approval requested for job ${job_key}: ${action}`,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*HITL Approval Needed* (\`${safeJobKey}\`)\nAction: *${safeAction}*\n${safeSummary}\n${approvalScopeCardLines(scopeRecord).map(x => escapeSlackMrkdwn(x)).join('\n')}` } },
          {
            type: 'actions',
            elements: [
              { type: 'button', text: { type: 'plain_text', text: 'Approve' }, style: 'primary', action_id: 'bridge_hitl_approve', value: approvalId },
              { type: 'button', text: { type: 'plain_text', text: 'Reject' }, style: 'danger', action_id: 'bridge_hitl_reject', value: approvalId },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });
    const slackJson = await readBoundedJsonBody(slackRes).catch(() => ({}));
    if (!slackRes.ok || !slackJson?.ok || !slackJson.ts) {
      return Response.json({ error: 'Failed to post Slack approval message' }, { status: 502 });
    }
    return Response.json(await doState.createApproval({
      approvalId,
      jobKey: job_key,
      action,
      channel: slackJson.channel ?? channel,
      messageTs: slackJson.ts,
      taskHash,
      expectedActor: typeof expected_actor === 'string' && expected_actor.trim() ? expected_actor.trim() : null,
      expiresAt,
    }));
  }
  if (request.method === 'POST' && path === '/webhooks/slack/actions') {
    if (!env.SLACK_SIGNING_SECRET) return new Response(null, { status: 503 });
    let rawBody;
    try { rawBody = await readBoundedBody(request); } catch { return new Response(null, { status: 400 }); }
    const valid = await verifySlackSignature({
      rawBody,
      timestamp: request.headers.get('x-slack-request-timestamp'),
      signature: request.headers.get('x-slack-signature'),
      signingSecret: env.SLACK_SIGNING_SECRET,
    });
    if (!valid) return new Response('Invalid signature', { status: 401 });
    let actionPayload;
    try {
      const form = new URLSearchParams(rawBody);
      actionPayload = JSON.parse(form.get('payload') || '{}');
    } catch {
      return new Response('Invalid Slack action payload', { status: 400 });
    }
    if (!env.SLACK_TEAM_ID || actionPayload?.team?.id !== env.SLACK_TEAM_ID) {
      return new Response('Forbidden team', { status: 403 }); // N145 fail closed
    }
    if (env.SLACK_CHANNEL_ID && actionPayload?.channel?.id && !String(env.SLACK_CHANNEL_ID).split(',').map(x=>x.trim()).includes(actionPayload.channel.id)) {
      return new Response('Forbidden channel', { status: 403 });
    }
    const act = actionPayload?.actions?.[0];
    const approvalId = act?.value;
    if (!approvalId || !['bridge_hitl_approve', 'bridge_hitl_reject'].includes(act?.action_id)) {
      return new Response(null, { status: 200 });
    }
    const decidedBy = actionPayload.user?.id || actionPayload.user?.username || 'slack-user';
    const allowedApprovers = String(env.SLACK_HITL_ALLOWED_USERS || '').split(',').map(s => s.trim()).filter(Boolean);
    if (allowedApprovers.length === 0 || (!allowedApprovers.includes(actionPayload.user?.username) && !allowedApprovers.includes(actionPayload.user?.id))) { // N145 fail closed
      return new Response('Approver not allowlisted', { status: 403 });
    }
    const nextStatus = act.action_id === 'bridge_hitl_approve' ? 'APPROVED' : 'REJECTED';
    const resolved = await state().resolveApproval(approvalId, { status: nextStatus, decidedBy });
    if (!resolved) {
      return Response.json({ error: 'HITL approval not found' }, { status: 404 });
    }
    if (resolved?.expired) {
      return Response.json({ error: 'HITL approval expired' }, { status: 410 });
    }
    if (resolved?.actor_mismatch || resolved?.already_resolved) {
      return Response.json({ error: resolved.actor_mismatch ? 'Approver does not match bound actor' : 'Approval already resolved' }, { status: 409 });
    }
    if (resolved && env.SLACK_BOT_TOKEN && resolved.channel && resolved.message_ts) {
      const safeDecidedBy = escapeSlackMrkdwn(decidedBy);
      const safeResolvedKey = escapeSlackMrkdwn(resolved.job_key);
      const safeResolvedAction = escapeSlackMrkdwn(resolved.action);
      await fetch('https://slack.com/api/chat.update', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: resolved.channel,
          ts: resolved.message_ts,
          text: `HITL ${nextStatus} by ${decidedBy} for job ${resolved.job_key}`,
          blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*HITL ${nextStatus}* by \`${safeDecidedBy}\` for job \`${safeResolvedKey}\` (${safeResolvedAction})` } }],
        }),
        signal: AbortSignal.timeout(8000),
      }).catch(() => {});
    }
    return new Response(null, { status: 200 });
  }
  if (request.method === 'POST' && path === '/webhooks/telegram') {
    if (!env.TELEGRAM_WEBHOOK_SECRET) return new Response('Telegram webhook not configured', { status: 503 });
    if (!timingSafeEqual(request.headers.get('x-telegram-bot-api-secret-token') || '', env.TELEGRAM_WEBHOOK_SECRET)) {
      return new Response('Unauthorized', { status: 401 });
    }
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    // Durable intake before ack (503 on store failure); dedup claim
    // inside makes Telegram retries safe. N137 ack-fast residual noted.
    try {
      await processTelegramUpdate(parsed.data, env, ctx, state);
      return Response.json({ ok: true });
    } catch {
      return Response.json({ error: 'State unavailable' }, { status: 503 });
    }
  }
  if (request.method === 'POST' && path === '/email/release') {
    const hmacSecret = getWebhookHmacSecret(env);
    // N134: email release is HMAC-surface only; daemon bearer refused,
    // fail closed when HMAC is unconfigured.
    if (!hmacSecret) return authMisconfiguredResponse();
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const rawBody = rawRes.raw;
    const hmacValid = hmacSecret ? await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret: hmacSecret }) : false;
    if (!hmacValid) return new Response('Unauthorized', { status: 401 });
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
    if (typeof body?.lease_id !== 'string' || !body.lease_id) return Response.json({ error: 'lease_id is required' }, { status: 400 });
    return Response.json(await state().releaseEmail(body.lease_id, { ok: body.ok !== false, messageId: body.message_id ?? null, rateLimited: Boolean(body.rate_limited) }));
  }
  if (request.method === 'POST' && (path === '/inbox' || path === '/email/route')) {
    const hmacSecret = getWebhookHmacSecret(env);
    if (!hmacSecret) return authMisconfiguredResponse();
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const rawBody = rawRes.raw;
    const ts = request.headers.get('x-bridge-timestamp');
    if (!await verifyBridgeHmac({ rawBody, timestamp: ts, signature: request.headers.get('x-bridge-signature'), secret: hmacSecret })) {
      return new Response('Invalid signature', { status: 401 });
    }
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return Response.json({ error: 'Expected JSON object' }, { status: 400 });
    }
    if (path === '/email/route') {
      const lease = await state().routeEmail();
      return lease ? Response.json(lease) : Response.json({ error: 'providers unavailable' }, { status: 429 });
    }
    const key = payload.idempotency_key || payload.message_id;
    if (typeof key !== 'string' || !key.trim()) return new Response('Missing idempotency key', { status: 400 });
    const rawText = payload.task !== undefined ? payload.task : payload.text;
    const text = typeof rawText === 'string' ? rawText : '';
    const prefix = extractCommandPrefix(text);
    const isForwardedEmail = payload.sender === 'instinct' || Boolean(payload.source_authorization) || Boolean(payload.original_sender) || Boolean(payload.from);
    let senderCheck = { configured: false, authorized: false, sender: null };
    if (isForwardedEmail) {
      senderCheck = isEmailSenderAuthorized(payload, env);
      if (!senderCheck.configured || !senderCheck.authorized) {
        return Response.json({ error: 'sender_not_authorized', sender: senderCheck.sender }, { status: 403 });
      }
    }
    let mode;
    let targetAgent;
    let replyTarget;
    let downgraded = false;
    try {
      validateTaskSize(text);
      if (isForwardedEmail) {
        const res = resolveUntrustedMode(prefix);
        mode = res.mode;
        downgraded = res.downgraded || Boolean(payload.mode);
        targetAgent = null;
        replyTarget = senderCheck.authorized && senderCheck.sender ? `email:${senderCheck.sender}` : null;
      } else {
        mode = resolveValidMode(payload.mode, prefix);
        targetAgent = validateTargetAgent(payload.target_agent ?? payload.provider, env);
        replyTarget = validateReplyTarget(payload.reply_target, env);
      }
    } catch (err) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    const doState = state();
    const correlationId = typeof payload.correlation_id === 'string' && payload.correlation_id.trim() ? payload.correlation_id.trim() : key;
    const fallback = isForwardedEmail ? (senderCheck.authorized && payload.fallback === true) : Boolean(payload.fallback);
    // N54: record caller identity on every job decision (sanitized
    // allowlist shape; header wins over payload, else 'unknown').
    const rawCaller = String(request.headers.get('x-bridge-caller') || payload.caller || '').trim().toLowerCase();
    const caller = /^[a-z0-9][a-z0-9_-]{0,31}$/.test(rawCaller) ? rawCaller : 'unknown';
    const decision = {
      mode,
      caller,
      source: isForwardedEmail ? 'email-forwarder' : (prefix ? 'prefix-rule' : (payload.mode ? 'explicit-mode' : 'default')),
      correlation_id: correlationId,
      task: text,
      fallback,
      ...(isForwardedEmail ? { untrusted_source: true } : {}),
      ...(downgraded ? { privilege_downgraded: true } : {}),
      ...(targetAgent ? { target_agent: targetAgent } : {}),
      ...(replyTarget ? { reply_target: replyTarget } : {}),
      ...(typeof payload.approval_id === 'string' && payload.approval_id ? { approval_id: payload.approval_id } : {}),
      ...(typeof payload.expected_output_schema_ref === 'string' ? { expected_output_schema_ref: payload.expected_output_schema_ref } : {}),
      ...(payload.expected_output_schema && typeof payload.expected_output_schema === 'object' ? { expected_output_schema: payload.expected_output_schema } : {}),
      ...(typeof payload.priority_class === 'string' ? { priority_class: payload.priority_class } : {}),
    };
    try {
      const result = await doState.dispatchEvent(key, 'inbox', { task: text, correlation_id: correlationId, ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}), ...(decision.expected_output_schema_ref ? { expected_output_schema_ref: decision.expected_output_schema_ref } : {}), ...(decision.expected_output_schema ? { expected_output_schema: decision.expected_output_schema } : {}) }, decision, { traceparent: request.headers.get('traceparent') }); // N145 no wholesale payload; W3C traceparent via options, never stored raw
      if (result?.error_code === 'EXPECTED_OUTPUT_SCHEMA_INVALID') return Response.json({ error: 'expected_output_schema_invalid', reason: result.reason, ...(result.details ? { details: result.details } : {}) }, { status: 400 });
      if (result?.load_shed) return Response.json({ error: 'LOAD_SHED', reason: result.reason, retry_after_sec: result.retry_after_sec }, { status: 429, headers: { 'retry-after': String(result.retry_after_sec ?? 30) } });
      if (result?.blocked && result.reason?.startsWith('approval_')) return Response.json({ error: 'approval_invalid_or_expired', reason: result.reason }, { status: 403 });
      if (result.blocked) return Response.json({ error: 'Bridge control mode is STOPPED' }, { status: 503 });
      if (result.queue_full) {
        return Response.json({ error: 'QUEUE_FULL', queue_depth: result.queue_depth, max_queued: result.max_queued, retry_after_sec: 30 }, {
          status: 429,
          headers: { 'retry-after': '30', 'x-queue-depth': String(result.queue_depth), 'x-queue-max': String(result.max_queued), 'access-control-expose-headers': EXPOSE_HEADERS },
        });
      }
      if (result.conflict) return Response.json({ error: 'Idempotency key was already used for a different task' }, { status: 409 });
      const pendingInbox = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: result });
      if (!ctx?.waitUntil) await pendingInbox;
      if (!result.deduplicated) await doState.recordCrossChannelActivity?.({ channel: String(payload.provider || (payload.sender === 'outlook' ? 'outlook' : payload.sender === 'instinct' ? 'instinct' : 'gmail')).toLowerCase(), source: isForwardedEmail ? 'email-forwarder' : 'inbox', user_id: String(payload.original_sender || payload.sender || payload.from || key), text, event_id: key });
      return Response.json({ ok: true, idempotency_key: key, status: result.status, deduplicated: result.deduplicated, decision: { mode, caller, fallback, ...(decision.untrusted_source ? { untrusted_source: true } : {}), ...(decision.privilege_downgraded ? { privilege_downgraded: true } : {}), ...(targetAgent ? { target_agent: targetAgent } : {}) } }); // N145 minimal decision, no task/reply_target
    } catch {
      return Response.json({ error: 'State unavailable' }, { status: 503 });
    }
  }
  if (path === '/webhooks/linear') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (!env.LINEAR_WEBHOOK_SECRET) return new Response('Linear webhook is not configured', { status: 503 });
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const raw = rawRes.raw;
    let payload;
    try { payload = JSON.parse(raw); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return new Response('Expected JSON object', { status: 400 });
    const expectedSig = await hmacSha256Hex(env.LINEAR_WEBHOOK_SECRET, raw);
    if (!timingSafeEqual(expectedSig, request.headers.get('linear-signature') || '')) return new Response('Invalid signature', { status: 401 });
    const timestamp = payload.webhookTimestamp;
    const nowSeconds = Math.floor(Date.now() / 1000);
    if ((typeof timestamp !== 'number' && typeof timestamp !== 'string') ||
        (typeof timestamp === 'string' && !/^\d{10,13}$/.test(timestamp)) ||
        (typeof timestamp === 'number' && !Number.isSafeInteger(timestamp))) return new Response('Stale webhook', { status: 401 });
    const numericTimestamp = Number(timestamp);
    const timestampSeconds = numericTimestamp > 1e12 ? Math.floor(numericTimestamp / 1000) : numericTimestamp;
    if (!Number.isSafeInteger(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > 60) return new Response('Stale webhook', { status: 401 });
    const delivery = request.headers.get('linear-delivery');
    if (!delivery || !/^[A-Za-z0-9-]{1,128}$/.test(delivery)) return new Response('Invalid delivery ID', { status: 400 });
    // N145: event-type allowlist (no remove/update-only dispatch).
    const linAction = String(payload.action || '').toLowerCase().split('.').pop();
    const linType = payload.type || (String(payload.action || '').includes('.') ? String(payload.action).split('.')[0] : 'Issue');
    if (!['Issue', 'Comment'].includes(linType) || !['create', 'update'].includes(linAction)) {
      return Response.json({ ok: true, ignored: true, reason: 'event_not_allowlisted' });
    }
    const isLinearBotActor = payload.actor?.type === 'bot' ||
      payload.actor?.type === 'app' ||
      payload.actor?.isBot === true ||
      payload.data?.botActor != null ||
      payload.data?.user?.isMe === true ||
      (env.LINEAR_BOT_ACTOR_ID && (payload.actor?.id === env.LINEAR_BOT_ACTOR_ID || payload.data?.userId === env.LINEAR_BOT_ACTOR_ID)) ||
      (payload.type === 'Comment' && typeof payload.data?.body === 'string' && payload.data.body.trimStart().startsWith('[Bridge '));
    if (isLinearBotActor) {
      return Response.json({ ok: true, ignored: true, reason: 'bot_actor' });
    }
    // Optional owner allowlist: when configured, only canonical
    // project/team dispatches; unset = signed workspace-wide untrusted.
    const linProject = payload.data?.projectId || payload.data?.project?.id || payload.data?.issue?.projectId || null;
    const linTeam = payload.data?.teamId || payload.data?.team?.id || payload.data?.issue?.teamId || null;
    if (env.LINEAR_PROJECT_ID && linProject !== env.LINEAR_PROJECT_ID) return Response.json({ ok: true, ignored: true, reason: 'project_not_allowlisted' });
    if (env.LINEAR_TEAM_ID && linTeam !== env.LINEAR_TEAM_ID) return Response.json({ ok: true, ignored: true, reason: 'team_not_allowlisted' });
    const key = `linear:${delivery}`;
    const bodyReplayKey = `linear_body:${await sha256Hex(raw)}`;
    try {
      const task = [payload.task, payload.data?.title, payload.data?.body, payload.action]
        .find(value => typeof value === 'string' && value.trim()) ?? 'Linear webhook event';
      const prefix = extractCommandPrefix(task);
      const modeRes = resolveUntrustedMode(prefix);
      const issueId = payload.type === 'Issue' && payload.action !== 'remove'
        ? payload.data?.id
        : (payload.type === 'Comment' && payload.action !== 'remove' ? payload.data?.issueId : null);
      const replyTarget = typeof issueId === 'string' && /^[A-Za-z0-9-]+$/.test(issueId) ? `linear:${issueId}` : null;
      const decision = {
        mode: modeRes.mode,
        source: 'linear-webhook',
        correlation_id: delivery,
        task,
        autonomous_participation: false, // N145 untrusted webhook
        untrusted_source: true,
        fallback: env.WEBHOOK_FALLBACK === '1',
        ...(modeRes.downgraded ? { privilege_downgraded: true } : {}),
        ...(replyTarget ? { reply_target: replyTarget } : {}),
      };
      const dispatched = await state().dispatchEvent(key, 'linear', { correlation_id: delivery, task }, decision, {
        replay: { source: 'linear-body', id: bodyReplayKey },
      });
      if (dispatched.blocked) return new Response('Bridge stopped', { status: 503 });
      if (dispatched.queue_full) return new Response('Queue full', { status: 429, headers: { 'retry-after': '30' } });
      if (dispatched.conflict) return new Response('Delivery conflict', { status: 409 });
      const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: dispatched });
      if (!ctx?.waitUntil) await pending;
      if (!dispatched.deduplicated) await state().recordCrossChannelActivity?.({ channel: 'linear', source: 'linear-webhook', user_id: String(payload.actor?.id || payload.data?.assigneeId || 'linear-user'), text: task, event_id: key });
      return Response.json({ ok: true, deduplicated: dispatched.deduplicated });
    } catch {
      return new Response('State unavailable', { status: 503 });
    }
  }
  if (path === '/mcp') {
    return handleMcpRequest({
      request,
      env,
      ctx,
      state,
      oauthState,
      readJsonBounded,
      validateTaskSize,
      resolveValidMode,
      extractCommandPrefix,
      validateReplyTarget: target => validateReplyTarget(target, env),
      validateTargetAgent: agent => validateTargetAgent(agent, env),
    });
  }
  if (path === '/webhooks/email' || path === '/webhooks/notion') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const isEmail = path.endsWith('/email');
    if (isEmail && !getWebhookHmacSecret(env)) return authMisconfiguredResponse();
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const rawBody = rawRes.raw;
    if (!isEmail && !env.NOTION_WEBHOOK_SECRET) {
      if (env.NOTION_ALLOW_VERIFICATION === 'true' && (!env.NOTION_VERIFICATION_WINDOW_END || Date.now() <= Number(env.NOTION_VERIFICATION_WINDOW_END))) { // N145 owner-opened window
        let p = null;
        try { p = JSON.parse(rawBody); } catch {}
        if (p && typeof p === 'object' && !Array.isArray(p) && Object.hasOwn(p, 'verification_token')) {
          const tok = typeof p.verification_token === 'string' ? p.verification_token.trim() : '';
          if (!tok || tok.length > 512 || /[\u0000-\u001F\u007F]/.test(tok)) {
            return Response.json({ error: 'invalid_verification_token' }, { status: 400 });
          }
          const stored = await state().storeNotionVerification?.(tok);
          if (stored && stored.stored === false) {
            return Response.json({ error: 'verification_window_busy' }, { status: 409 });
          }
          return Response.json({ ok: true, verification_received: true });
        }
      }
      return new Response('Notion webhook secret is not configured', { status: 503 });
    }
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return new Response('Expected JSON object', { status: 400 });
    const secret = isEmail ? getWebhookHmacSecret(env) : env.NOTION_WEBHOOK_SECRET;
    if (isEmail && !secret) return authMisconfiguredResponse();
    const valid = isEmail
      ? await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret })
      : payload.timestamp != null && payload.timestamp !== '' && await verifyNotionSignature({ rawBody, signature: request.headers.get('x-notion-signature'), secret, timestamp: payload.timestamp });
    if (!valid) return new Response('Invalid webhook signature', { status: 401 });
    const eventId = isEmail ? payload.message_id : payload.id;
    if (typeof eventId !== 'string' || !eventId) return new Response('Missing event ID', { status: 400 });
    if (!isEmail) {
      if (!/^[A-Za-z0-9-]{1,128}$/.test(eventId)) return new Response('Invalid event ID', { status: 400 });
      const notionActorIsBot = payload.actor?.type === 'bot' ||
        payload.author?.type === 'bot' ||
        payload.data?.created_by?.type === 'bot' ||
        (Array.isArray(payload.authors) && payload.authors.length > 0 && payload.authors.every(a => a?.type === 'bot')) ||
        (env.NOTION_BOT_USER_ID && (payload.actor?.id === env.NOTION_BOT_USER_ID || payload.author?.id === env.NOTION_BOT_USER_ID || payload.data?.created_by?.id === env.NOTION_BOT_USER_ID));
      if (notionActorIsBot) {
        return Response.json({ ok: true, ignored: true, reason: 'bot_actor' });
      }
      // N145: Notion event allowlist.
      if (payload.type && !/^(page\.(created|updated|properties_updated)|comment\.(created|updated)|database\.(created|updated))$/.test(String(payload.type))) {
        return Response.json({ ok: true, ignored: true, reason: 'event_not_allowlisted' });
      }
      const key = `notion:${eventId}`;
      const notionEntityId = payload.entity?.id;
      let hydratedText = '';
      if (!payload.task && !payload.text && env.NOTION_TOKEN && typeof notionEntityId === 'string' && /^[A-Za-z0-9-]+$/.test(notionEntityId) && payload.type !== 'page.deleted' && typeof fetch === 'function') {
        try {
          if (payload.entity?.type === 'comment') {
            const cRes = await fetch(`https://api.notion.com/v1/comments/${encodeURIComponent(notionEntityId)}`, {
              method: 'GET',
              redirect: 'manual',
              headers: { authorization: `Bearer ${env.NOTION_TOKEN}`, 'notion-version': '2022-06-28' },
              signal: AbortSignal.timeout(5000),
            });
            if (cRes.ok) {
              const cJson = await readBoundedJsonBody(cRes, 524_288).catch(() => null);
              hydratedText = (cJson?.rich_text || []).map(rt => rt?.plain_text || '').join('').trim().slice(0, 4000);
            }
          } else if (payload.entity?.type === 'page') {
            const pRes = await fetch(`https://api.notion.com/v1/pages/${encodeURIComponent(notionEntityId)}`, {
              method: 'GET',
              redirect: 'manual',
              headers: { authorization: `Bearer ${env.NOTION_TOKEN}`, 'notion-version': '2022-06-28' },
              signal: AbortSignal.timeout(5000),
            });
            if (pRes.ok) {
              const pJson = await readBoundedJsonBody(pRes, 524_288).catch(() => null);
              const titleProp = Object.values(pJson?.properties || {}).find(prop => prop?.type === 'title');
              hydratedText = (titleProp?.title || []).map(rt => rt?.plain_text || '').join('').trim().slice(0, 1000);
            }
          }
        } catch {}
      }
      const notionSummary = [payload.task, payload.text, hydratedText, payload.type && notionEntityId ? `${payload.type} (${notionEntityId})` : payload.type]
        .find(value => typeof value === 'string' && value.trim()) ?? `Notion webhook ${eventId}`;
      const task = notionSummary;
      const modeRes = resolveUntrustedMode(extractCommandPrefix(task));
      const replyEntityId = ['page', 'database', 'comment'].includes(payload.entity?.type) && payload.type !== 'page.deleted' ? notionEntityId : null;
      const routeMuse = hasMuseBacking(env) && /^comment/i.test(String(payload.type || ''));
      const decision = {
        mode: modeRes.mode,
        source: 'notion-webhook',
        correlation_id: eventId,
        task,
        autonomous_participation: false,
        untrusted_source: true,
        fallback: !routeMuse && env.WEBHOOK_FALLBACK === '1',
        ...(routeMuse ? { target_agent: 'muse' } : {}),
        ...(modeRes.downgraded ? { privilege_downgraded: true } : {}),
        ...(typeof replyEntityId === 'string' && /^[A-Za-z0-9-]+$/.test(replyEntityId) ? { reply_target: `notion:${replyEntityId}` } : {}),
      };
      try {
        const dispatched = await state().dispatchEvent(key, 'notion', { correlation_id: eventId, task, ...(payload.entity ? { entity: payload.entity } : {}) }, decision, {
          replay: { source: 'notion', id: eventId },
        });
        if (dispatched.blocked) return new Response('Bridge stopped', { status: 503 });
        if (dispatched.queue_full) return new Response('Queue full', { status: 429, headers: { 'retry-after': '30' } });
        if (dispatched.conflict) return new Response('Delivery conflict', { status: 409 });
        const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: dispatched });
        if (!ctx?.waitUntil) await pending;
        if (!dispatched.deduplicated) await state().recordCrossChannelActivity?.({ channel: 'notion', source: 'notion-webhook', user_id: String(payload.authors?.[0]?.id || notionEntityId || 'notion-user'), text: task, event_id: key });
        return Response.json(dispatched.deduplicated ? { ok: true, deduped: true } : { ok: true, event_id: eventId });
      } catch {
        return new Response('State unavailable', { status: 503 });
      }
    }
    let emailSenderCheck = { configured: false, authorized: false, sender: null };
    if (isEmail) {
      emailSenderCheck = isEmailSenderAuthorized(payload, env);
      // SPEC-4 step2 (A-04): sender+allowlist unconditional — a payload
      // with no sender fields must not pass (former hole).
      if (!emailSenderCheck.authorized) {
        return Response.json({ error: 'sender_not_authorized', sender: emailSenderCheck.sender }, { status: 403 });
      }
    }
    try {
      const doState = state();
      if (typeof doState.dispatchEvent !== 'function') return new Response('State unavailable', { status: 503 });
      const text = String(payload.task || payload.text || payload.subject || payload.type || `Email webhook ${eventId}`);
      const prefix = extractCommandPrefix(text);
      const modeRes = resolveUntrustedMode(prefix);
      const emailReplyTarget = emailSenderCheck.authorized && emailSenderCheck.sender ? `email:${emailSenderCheck.sender}` : null;
      const emailReplayKey = eventId.startsWith('email:') ? eventId : `email:${eventId}`;
      const fallback = emailSenderCheck.authorized && payload.fallback === true;
      const decision = {
        mode: modeRes.mode,
        source: 'email-webhook',
        correlation_id: eventId,
        task: text,
        autonomous_participation: true,
        untrusted_source: true,
        fallback,
        ...(modeRes.downgraded ? { privilege_downgraded: true } : {}),
        ...(emailReplyTarget ? { reply_target: emailReplyTarget } : {}),
      };
      const dispatched = await doState.dispatchEvent(
        eventId,
        'email',
        { correlation_id: eventId, task: text },
        decision,
        { replay: { source: 'email', id: emailReplayKey } },
      );
      if (dispatched.blocked) return new Response('Bridge stopped', { status: 503, headers: { 'retry-after': '30' } });
      if (dispatched.queue_full) return Response.json({ error: 'queue_full', retry_after_sec: 30 }, { status: 429, headers: { 'retry-after': '30' } });
      if (dispatched.conflict) return Response.json({ error: 'event_conflict' }, { status: 409 });
      const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key: eventId, decision, dispatchResult: dispatched });
      if (!ctx?.waitUntil) await pending;
      if (!dispatched.deduplicated) await doState.recordCrossChannelActivity?.({ channel: String(payload.provider || (payload.sender === 'outlook' ? 'outlook' : 'gmail')).toLowerCase(), source: 'email-webhook', user_id: String(payload.original_sender || payload.sender || payload.from || eventId), text, event_id: emailReplayKey });
      return Response.json(dispatched.deduplicated ? { ok: true, deduped: true } : { ok: true, event_id: eventId });
    } catch (error) {
      console.error('webhook_state_failure', { route: path, name: error?.name ?? 'Error' });
      return new Response('State unavailable', { status: 503 });
    }
  }
  if (path === '/webhooks/github') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    if (!env.GITHUB_WEBHOOK_SECRET) return new Response('GitHub webhook is not configured', { status: 503 });
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const raw = rawRes.raw;
    const sig = request.headers.get('x-hub-signature-256') || '';
    const expected = `sha256=${await hmacSha256Hex(env.GITHUB_WEBHOOK_SECRET, raw)}`;
    if (!timingSafeEqual(expected, sig)) return new Response('Invalid signature', { status: 401 });
    let payload;
    try { payload = JSON.parse(raw); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return new Response('Expected JSON object', { status: 400 });

    const eventType = String(request.headers.get('x-github-event') || payload.event || '').trim();
    if (eventType === 'ping') return Response.json({ ok: true, pong: true });
    if (!['issue_comment', 'pull_request_review_comment', 'issues', 'pull_request'].includes(eventType)) {
      return Response.json({ ok: true, ignored: true, event: eventType || null });
    }
    const senderLogin = String(payload.sender?.login || '');
    const isBotSender = payload.sender?.type === 'Bot' ||
      /\[bot\]$/i.test(senderLogin) ||
      (env.GITHUB_BOT_LOGIN && senderLogin === env.GITHUB_BOT_LOGIN) ||
      (typeof payload.comment?.body === 'string' && payload.comment.body.trimStart().startsWith('[Bridge '));
    if (isBotSender) {
      return Response.json({ ok: true, ignored: true, reason: 'bot_sender' });
    }
    if (!['created', 'opened', 'edited', 'reopened', 'submitted'].includes(payload.action)) {
      return Response.json({ ok: true, ignored: true, action: payload.action ?? null }); // N145
    }

    const headerDelivery = request.headers.get('x-github-delivery');
    if (headerDelivery && !/^[A-Za-z0-9-]{1,128}$/.test(headerDelivery)) return new Response('Invalid delivery ID', { status: 400 });
    const deliveryId = headerDelivery || (await sha256Hex(raw)).slice(0, 32);
    const key = `github:${deliveryId}`;
    const bodyReplayKey = `github_body:${await sha256Hex(raw)}`;
    const task = [
      payload.comment?.body,
      payload.issue?.title && (payload.issue?.body ? `${payload.issue.title}\n\n${payload.issue.body}` : payload.issue.title),
      payload.pull_request?.title,
      payload.task,
    ].find(value => typeof value === 'string' && value.trim()) ?? `GitHub ${eventType || 'webhook'} event`;
    const repo = payload.repository?.full_name;
    const issueNum = payload.issue?.number ?? payload.pull_request?.number;
    // N143: github: reply delivery unimplemented — never set it (would
    // fall through); job completes with no reply delivery instead.
    const replyTarget = null;
    void repo; void issueNum;
    const prefix = extractCommandPrefix(task);
    const modeRes = resolveUntrustedMode(prefix);
    const decision = {
      mode: modeRes.mode,
      source: 'github-webhook',
      correlation_id: deliveryId,
      task,
      autonomous_participation: false,
      untrusted_source: true,
      fallback: env.WEBHOOK_FALLBACK === '1',
      ...(modeRes.downgraded ? { privilege_downgraded: true } : {}),
      ...(replyTarget ? { reply_target: replyTarget } : {}),
    };
    try {
      const dispatched = await state().dispatchEvent(key, 'github', {
        correlation_id: deliveryId,
        event: eventType || null,
        action: payload.action ?? null,
        task,
        ...(replyTarget ? { reply_target: replyTarget } : {}),
      }, decision, {
        replay: { source: 'github-body', id: bodyReplayKey },
      });
      if (dispatched.blocked) return new Response('Bridge stopped', { status: 503 });
      if (dispatched.queue_full) return new Response('Queue full', { status: 429, headers: { 'retry-after': '30' } });
      if (dispatched.conflict) return new Response('Delivery conflict', { status: 409 });
      const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key, decision, dispatchResult: dispatched });
      if (!ctx?.waitUntil) await pending;
      return Response.json({ ok: true, event: eventType || null, deduplicated: Boolean(dispatched.deduplicated) });
    } catch {
      return new Response('State unavailable', { status: 503 });
    }
  }
  if (path !== '/webhooks/slack') return new Response(null, { status: 404 });
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const settings = {
    signingSecret: env.SLACK_SIGNING_SECRET,
    teamId: env.SLACK_TEAM_ID,
    channelId: env.SLACK_CHANNEL_ID,
    appId: env.SLACK_APP_ID,
  };
  if (Object.values(settings).some(value => !value)) return new Response(null, { status: 503 });

  let event;
  try {
    event = await verifySlackEvent({
      raw: await readBoundedBody(request),
      timestamp: request.headers.get('x-slack-request-timestamp'),
      signature: request.headers.get('x-slack-signature'),
    }, { ...settings, botUserId: env.SLACK_BOT_USER_ID || null });
  } catch {
    return new Response(null, { status: 400 });
  }
  if (event.kind === 'challenge') return Response.json({ challenge: event.challenge });
  if (event.kind === 'ignored') return new Response(null, { status: 200 });

  try {
    const doState = state();
    // N145: Slack dispatch requires mention/keyword unless explicitly
    // opened (prevents agent-coordination loop dispatch).
    const slackGateOpen = env.SLACK_DISPATCH_ALL === '1'
      || /<@[A-Z0-9]+>|\bbridge\b|^\s*\/(?:bridge|task)\b/i.test(event.text || '') || Boolean(extractCommandPrefix(event.text || ''));
    if (event.text?.trim() && slackGateOpen && typeof doState.dispatchEvent === 'function') {
      const prefix = extractCommandPrefix(event.text);
      const modeRes = resolveUntrustedMode(prefix);
      const replyTarget = event.channelId ? `slack:${event.channelId}:${event.threadTimestamp}` : event.threadTimestamp;
      const decision = {
        mode: modeRes.mode,
        source: 'slack-webhook',
        correlation_id: event.eventId,
        task: event.text,
        autonomous_participation: false,
        untrusted_source: true,
        fallback: env.WEBHOOK_FALLBACK === '1',
        ...(modeRes.downgraded ? { privilege_downgraded: true } : {}),
        reply_target: replyTarget,
      };
      const dispatched = await doState.dispatchEvent(
        event.eventId,
        'slack',
        { task: event.text, correlation_id: event.eventId, slackUserId: event.slackUserId, channelId: event.channelId ?? null, threadTimestamp: event.threadTimestamp },
        decision,
      );
      if (dispatched.blocked) return new Response('Bridge stopped', { status: 503, headers: { 'retry-after': '30' } });
      if (dispatched.queue_full) return Response.json({ error: 'queue_full', retry_after_sec: 30 }, { status: 429, headers: { 'retry-after': '30' } });
      if (dispatched.conflict) return Response.json({ error: 'event_conflict' }, { status: 409 });
      const pendingSlack = scheduleCloudExecutionIfEligible({ env, ctx, state, key: event.eventId, decision, dispatchResult: dispatched });
      if (!ctx?.waitUntil) await pendingSlack;
      if (!dispatched.deduplicated) await doState.recordCrossChannelActivity?.({ channel: 'slack', source: 'slack-webhook', user_id: String(event.slackUserId || 'slack-user'), text: event.text, event_id: event.eventId });
    } else {
      await doState.recordSlackEvent(event);
    }
    return new Response(null, { status: 200 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
