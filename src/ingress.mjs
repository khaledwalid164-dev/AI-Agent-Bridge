import { verifySlackEvent } from './slack-ingress.mjs';
import { hmacSha256Hex, readBoundedJsonBody, redactSensitiveText, safeFetch, signAgentCard, timingSafeEqual, verifyBridgeHmac, verifyNotionSignature, verifySlackSignature } from './security.mjs';
import { buildWwwAuthenticateHeader, EXPOSE_HEADERS, handleOAuthRequest, hasRequiredScope, sha256Hex, verifyBearerOrOAuthToken } from './oauth-mcp.mjs';
import { approvalFingerprintInput, approvalScopeCardLines, approvalScopeIsValid, approvalScopeRecord } from './approval-fingerprint.mjs';
import { handleMcpRequest, sanitizePublicJob, scheduleCloudExecutionIfEligible } from './mcp.mjs';
import { answerTelegramCallback, completionReplySummary, deliverReplyTarget, deliverViaOutbox, envSecrets, recordTelegramReplyDelivery, sendTelegramChatAction, sendTelegramText, splitTelegramReply, validateReplyTarget, workerVersionMetadata } from './reply-delivery.mjs';
import { handleOpenClawChatCompletions, handleOpenClawHookAgent } from './openclaw-adapter.mjs';
import { handleGatedMediaGen, handleTelegramStickerImageVoiceIntent } from './telegram-media-gen.mjs';
import { handleTelegramDbCommand } from './telegram-db-commands.mjs';
import {
  extractPlanOrDigestIntent,
  extractPreferredNameIntent,
  handleTelegramPlansAndStudyCommand,
  inferCadenceMinutes,
} from './telegram-companion-planner.mjs';
import {
  extractTelegramUrlExcerpts as inspectTelegramUrlExcerpts,
  extractTelegramUrls,
} from './telegram-url-inspector.mjs';
export { extractTelegramUrls };
import { handleTelegramCloudFileGen } from './telegram-file-gen.mjs';
import { handleEdgeDashboardRequest } from './edge-dashboard.mjs';
import { fetchSafeUrlContent, generateFreeImage, generateFreeSpeech } from './llm-mesh.mjs';
import { renderClientAnalyticsReport, renderPersonalAnalyticsReport, sanitizeExtractedMemory } from './client-intelligence.mjs';
import { CLOUD_ONLY_TARGET_AGENTS } from './cloud-executor.mjs';
import { AUTHOR_AGENTS, TELEGRAM_AGENTS, isExternalHandoffAgent, isTelegramAgentEnabled, labelAgentReply, commandSuffixAllowed, parseTelegramAgentCommand, parseTelegramAgentsCommand } from './telegram-agents.mjs';
import { aggregateTelegramAlbum, buildTelegramLinkQueueEntry, buildTelegramMediaQueueEntry, classifyTelegramMediaSize, createTelegramAlbumAggregator, extractTelegramReplyContext, formatTelegramAlbumContext, formatTelegramReplyContext, isCredentialFileName, parseTelegramMedia, telegramMediaCapBytes, telegramMediaReference, TELEGRAM_MEDIA_CAPS } from './telegram-media.mjs';
import { decompressDeflateRaw, extractArchiveSummary, extractLegacyDocumentStrings, extractOfficeDocumentText, xmlToPlainText } from './telegram-archive.mjs';
import { buildAggregatedAlbumUpdate, flushDueTelegramAlbums as flushDueTelegramAlbumsShared, isTelegramAlbumDoBufferEnabled, telegramAlbumWindowMs } from './telegram-album-buffer.mjs';
import {
  LLAVA_MAX_IMAGE_BYTES,
  callGeminiInline,
  callGeminiInlineDetailed,
  describeMediaWithFreeVision,
  extractPdfTextFromBytesAsync,
  formatStickerDescription,
  getTelegramMediaBytes,
  mediaAttempt,
  transcribeAudioBytes,
} from './telegram-media-extract.mjs';
export { LLAVA_MAX_IMAGE_BYTES, callGeminiInline, callGeminiInlineDetailed };
import { drainTelegramInboxRows, isTelegramDurableInboxEnabled } from './telegram-inbox.mjs';
import { analyzeTelegramAlbumItems, isTelegramAlbumAllMediaEnabled } from './telegram-album-analysis.mjs';
import { CONSENSUS_MODES, buildConsensusTask, consensusDisplayName, consensusJobId, consensusParticipants, isConsensusModeEnabled, isDualConsensusEnabled, parseConsensusCommand, parseConsensusJobId, resolveConsensusCommandRoster } from './dual-consensus.mjs';
import { buildTelegramFastPathReply, classifyTelegramFastPath } from './telegram-fast-path.mjs';
import { parseDirectCloudCommand, parseLocalHarnessCommand, resolveTelegramCommandPlane, resolveTelegramDispatchRoute } from './telegram-command-plane.mjs';
import { classifyDeterministicRoutingIntent, formatDisabledAgentRefusal, isExplicitTelegramLocalTask, validateTelegramRoutingTarget, verifyCompletionNoSubstitution } from './telegram-routing.mjs';
import { applyTelegramChatContext, assessTelegramMediaHonesty, buildTelegramDispatchUserText, buildTelegramVoicePrompt, formatTelegramChatContextMedia, resolveTelegramMessageLanguage } from './telegram-context.mjs';
import { formatTelegramErrorReply } from './telegram-renderer.mjs';
import { TELEGRAM_MEDIA_EXTRACTION_PROMPT, TELEGRAM_QUALITY_INSTRUCTION } from './telegram-format.mjs';
import { PURPOSE_TOKENS, authorizePurpose, purposeTokenStatus, resolvePurposeToken, verifyBearerPurpose } from './scoped-tokens.mjs';
import { MESH_AUTHOR_TOKEN_ENV, createMeshSeenSet, decideMeshRelay, isMeshProtocolEnabled, meshDigest, selectRelayPeers, validateMeshEnvelope, verifyMeshEnvelope } from './mesh-protocol.mjs';
export { TELEGRAM_REFERENCE_MAX_BYTES, aggregateTelegramAlbum, classifyTelegramMediaSize, createTelegramAlbumAggregator, extractTelegramReplyContext, formatTelegramAlbumContext, formatTelegramReplyContext, parseTelegramMedia, telegramMediaCapBytes, telegramMediaReference, TELEGRAM_MEDIA_CAPS } from './telegram-media.mjs';
export { decompressDeflateRaw, extractArchiveSummary, extractLegacyDocumentStrings, extractOfficeDocumentText, extractTarEntries, extractZipEntries, uint8ToBase64, xmlToPlainText, OFFICE_PART_MAX_BYTES } from './telegram-archive.mjs';
export { completionReplySummary, deliverReplyTarget, envSecrets, recordTelegramReplyDelivery, sendTelegramReply, splitTelegramReply, validateReplyTarget, workerVersionMetadata };
import { GEMINI_INLINE_MIME_TYPES, buildTelegramMediaExtractionPrompt, isArabicTelegramUser, naturalMediaPrompt, normalizeGeminiMimeType, sniffTelegramMediaMime, telegramStructuredText } from './telegram-media-prompt.mjs';
export { GEMINI_INLINE_MIME_TYPES, buildTelegramMediaExtractionPrompt, normalizeGeminiMimeType, sniffTelegramMediaMime, telegramStructuredText };
import { TELEGRAM_CHANNEL_INSTRUCTION, TELEGRAM_TEXT_CHANNEL_INSTRUCTION, maskTelegramHandle, sharedTelegramPhone, telegramContactSavedReply, telegramDisplayName, telegramFirstUseNotice, telegramPromptName, telegramWelcome, telegramWelcomeKeyboard } from './telegram-identity.mjs';
export { TELEGRAM_CHANNEL_INSTRUCTION, TELEGRAM_TEXT_CHANNEL_INSTRUCTION };
const telegramMedia = parseTelegramMedia; // expand-2051 A: alias stays with its ingress callers
import { authMisconfiguredResponse, completionArtifactsMaxBytes, completionMaxBytes, doProxyHeader, escapeSlackMrkdwn, extractCommandPrefix, getWebhookHmacSecret, hasMuseBacking, isEmailSenderAuthorized, maxBytes, readBoundedBody, readJsonBounded, readRawBodySafely, resolveUntrustedMode, resolveValidMode, truncateUtf8, validateTargetAgent, validateTaskSize } from './ingress-helpers.mjs';
import { checkWorkspaceBinding, normalizeCatchupResponse, parseCatchupQuery, resolveWorkspaceDoName } from './sync-catchup.mjs';
import { withConsolidatedFlags } from './feature-flags.mjs';
import { dispatchRegisteredPluginCommand } from '../sdk/plugin-sdk.mjs';
import { canPersistTelegramIdentity, handleTelegramPrivacyCommand } from './telegram-privacy-commands.mjs';
import { executeTelegramLifeCommand, isTelegramLifeCommand } from './telegram-life-handlers.mjs';
import { deliverDirectCommandReply } from './telegram-receipts.mjs';
import { handleEmailWebhookDispatch, isBlockedTarget, loadShedResponse, parseAndVerifySlackEvent } from './ingress-wave11-guards.mjs';
import { runWorkersAiGuarded, secondsUntilNextUtcDay } from './workers-ai-budget.mjs';
import { BRIDGE_VERSION, buildProjectBrief, CURRENT_RELEASE, renderLlmsTxt } from './project-brief.mjs';
import { TELEGRAM_MAX_MEDIA_BYTES, TELEGRAM_BOT_API_DOWNLOAD_LIMIT_BYTES, callDoAnalytics, consensusAdmissionText, dispatchDualConsensus, extractTelegramUrlExcerpts, handleTelegramGenerationIntent, processTelegramMedia, processTelegramMediaBytes, sendTelegramMultipart, sendTelegramReply, settleConsensusCallback, startTelegramTypingHeartbeat } from './ingress-telegram-media.mjs';
import { checkBridgeIsolateRateLimit, isObviousBotProbe, withBridgeEdgeCache } from './cf-edge-shield.mjs';
import { handleIngressWebhookRoute } from './ingress-webhooks.mjs';
export { TELEGRAM_MAX_MEDIA_BYTES, TELEGRAM_BOT_API_DOWNLOAD_LIMIT_BYTES, handleTelegramGenerationIntent, processTelegramMedia, processTelegramMediaBytes, startTelegramTypingHeartbeat };

const AGENT_CARD_CACHE_MAX = 8;
const agentCardCache = new Map();

export function withSecurityHeaders(response, request) {
  if (!response || response.status === 101 || response.webSocket) return response;
  let isHttps = false;
  let reqPath = '';
  try {
    const parsedUrl = new URL(request?.url || 'http://localhost');
    isHttps = parsedUrl.protocol === 'https:';
    reqPath = parsedUrl.pathname;
  } catch { /* non-fatal */ }
  const applyHeaders = headers => {
    if (!headers.has('x-content-type-options')) headers.set('x-content-type-options', 'nosniff');
    if (!headers.has('x-frame-options')) headers.set('x-frame-options', 'DENY');
    if (!headers.has('referrer-policy')) headers.set('referrer-policy', 'no-referrer');
    if (isHttps && !headers.has('strict-transport-security')) {
      headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    }
    const ct = (headers.get('content-type') || '').toLowerCase();
    if (!headers.has('content-security-policy') && !ct.includes('text/html')) {
      headers.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
    }
    if (!headers.has('cache-control') && (
      response.status >= 400
      || reqPath === '/' || reqPath === '/robots.txt'
      || reqPath === '/health' || reqPath === '/version' || reqPath === '/mcp' || reqPath === '/status'
      || reqPath.startsWith('/jobs/') || reqPath.startsWith('/admin/')
    )) {
      headers.set('cache-control', 'no-store');
    }
    if (ct.includes('text/html') && !headers.has('permissions-policy')) {
      headers.set('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    }
  };
  try {
    applyHeaders(response.headers);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    applyHeaders(headers);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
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



// Album aggregation (expand-next, default OFF): with
// TELEGRAM_ALBUM_AGGREGATION=1 and a waitUntil-capable ctx, items of
// one media_group are buffered for a bounded fixed window
// (TELEGRAM_ALBUM_WINDOW_MS, clamped 250..5000, default 1200) and
// dispatched ONCE as a synthetic aggregated message carrying every
// item reference + merged caption. Without waitUntil we never buffer
// (an isolate eviction would lose items — per-item dispatch is the
// honest fallback). Each item's update_id claim already happened in
// processTelegramUpdate, so the synthetic dispatch must not re-claim.
const albumPendingContexts = new Map();
const MAX_ALBUM_PENDING_CONTEXTS = 200;
const ALBUM_PENDING_GRACE_MS = 5000;
function pruneAlbumPendingContexts(now = Date.now()) {
  for (const [k, v] of albumPendingContexts) if (v?.expiresAt && now >= v.expiresAt) albumPendingContexts.delete(k);
  while (albumPendingContexts.size >= MAX_ALBUM_PENDING_CONTEXTS) albumPendingContexts.delete(albumPendingContexts.keys().next().value);
}
const telegramAlbumAggregator = createTelegramAlbumAggregator({
  onFlush: (album, messages, key) => {
    const pending = albumPendingContexts.get(key);
    albumPendingContexts.delete(key);
    if (!pending || !album) return null;
    const built = buildAggregatedAlbumUpdate(
      messages.map((message, i) => ({ update_id: i === 0 ? pending.updateId : null, message })),
    );
    if (!built) return null;
    return processClaimedTelegramUpdate(built.update, pending.env, pending.ctx, pending.state, pending.doState);
  },
});

// DO-backed album flush: shared claim/dispatch loop lives in
// telegram-album-buffer.mjs; ingress supplies the claimed-update
// dispatcher (eviction-proof: buffer is SQLite, not isolate RAM).
export function flushDueTelegramAlbums(rawEnv, doState, now = Date.now()) {
  const env = withConsolidatedFlags(rawEnv);
  return flushDueTelegramAlbumsShared(env, doState, now, async update => {
    const waits = [];
    const ctx = { waitUntil: promise => waits.push(Promise.resolve(promise).catch(() => {})) };
    await processClaimedTelegramUpdate(update, env, ctx, () => doState, doState);
    await Promise.all(waits);
  });
}

// Durable inbox drain: shared claim/process loop lives in
// telegram-inbox.mjs; ingress supplies processTelegramUpdate (dedup
// claim + F8 release semantics unchanged). Runs regardless of the
// TELEGRAM_DURABLE_INBOX gate so stored rows survive a flip off.
export function drainTelegramInbox(rawEnv, doState, now = Date.now()) {
  const env = withConsolidatedFlags(rawEnv);
  return drainTelegramInboxRows(doState, now, async update => {
    const waits = [];
    const ctx = { waitUntil: promise => waits.push(Promise.resolve(promise).catch(() => {})) };
    await processTelegramUpdate(update, env, ctx, () => doState);
    await Promise.all(waits);
  });
}

async function processTelegramUpdate(update, env, ctx, state) {
  if (!update?.message && !update?.callback_query) return;
  const doState = state();
  // N137: claim update_id before any side effect (Telegram retry dedup).
  let claimedEventId = null;
  if (update?.update_id != null && typeof doState.claimEvent === 'function') {
    const claimed = await doState.claimEvent(`tg-update:${update.update_id}`, 'telegram-update');
    if (!claimed && !update.__inbox) return;
    claimedEventId = `tg-update:${update.update_id}`;
  }
  try {
    await processClaimedTelegramUpdate(update, env, ctx, state, doState);
  } catch (err) {
    // F8: processing failed after the claim; release it so Telegram's
    // retry (webhook answers 503) reprocesses instead of deduping the
    // update away. On success the claim stays and retries dedupe.
    if (claimedEventId && typeof doState.releaseEvent === 'function') {
      try { await doState.releaseEvent(claimedEventId, 'telegram-update'); } catch { /* non-fatal: claim TTL expires */ }
    }
    throw err;
  }
}

async function processClaimedTelegramUpdate(update, env, ctx, state, doState) {
  const callback = update?.callback_query;
  const message = update?.message;
  const allowlist = parseTelegramAllowlist(env);
  const rateChatId = String(callback?.message?.chat?.id ?? message?.chat?.id ?? '');
  const rateUserId = String(callback?.from?.id ?? message?.from?.id ?? 'unknown');
  const rateIsOwner = isTelegramOwner(rateUserId, rateChatId, allowlist);
  // N137 / DO-04: enforce per-user rate limit for non-owners before callback/message dispatch.
  if (!rateIsOwner && rateUserId !== 'unknown' && typeof doState.checkTelegramRate === 'function') {
    const rate = await doState.checkTelegramRate(rateUserId);
    if (rate && !rate.allowed) {
      if (callback?.id) await answerTelegramCallback(env, callback.id, 'Rate limited; please wait.').catch(() => {});
      return;
    }
  }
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
  const chatId = String(message?.chat?.id ?? '');
  const userId = String(message?.from?.id ?? 'unknown');
  const isOwner = isTelegramOwner(userId, chatId, allowlist);
  const authorized = chatId && (isOwner || (env.TELEGRAM_ALLOW_PUBLIC_USERS === '1' && userId !== 'unknown'));
  if (!message || !chatId || !authorized) return;
  // DO-backed buffer (both exact-'1' gates): durable in SQLite, no
  // waitUntil needed, isolate eviction cannot lose the album.
  // Overflow / DO error falls through to per-item dispatch below —
  // honest fallback, never buffer-and-lose.
  if (isTelegramAlbumDoBufferEnabled(env) && message.media_group_id
    && !message.__album_aggregated
    && typeof doState.bufferTelegramAlbumItem === 'function') {
    try {
      const buffered = await doState.bufferTelegramAlbumItem({
        updateId: update?.update_id ?? null, message,
        windowMs: telegramAlbumWindowMs(env), now: Date.now(),
      });
      if (buffered?.status === 'buffered' || buffered?.status === 'duplicate') return;
      if (buffered?.status === 'flush_ready') {
        await flushDueTelegramAlbums(env, doState, Date.now());
        return;
      }
      // overflow / not_album: fall through per-item.
    } catch { /* DO unavailable: fall through per-item */ }
  }
  if (env.TELEGRAM_ALBUM_AGGREGATION === '1' && message.media_group_id
    && !message.__album_aggregated && typeof ctx?.waitUntil === 'function') {
    const windowMs = telegramAlbumWindowMs(env);
    const pushed = telegramAlbumAggregator.push(message, { windowMs });
    if (pushed.status === 'buffered' || pushed.status === 'duplicate') {
      if (!albumPendingContexts.has(pushed.key)) {
        const nowMs = Date.now();
        pruneAlbumPendingContexts(nowMs);
        const deadline = nowMs + windowMs + ALBUM_PENDING_GRACE_MS;
        albumPendingContexts.set(pushed.key, {
          env, ctx, state, doState, updateId: update?.update_id ?? null, expiresAt: deadline,
        });
        ctx.waitUntil(new Promise(resolve => {
          const check = () => {
            if (!albumPendingContexts.has(pushed.key)) return resolve();
            if (Date.now() >= deadline) { albumPendingContexts.delete(pushed.key); return resolve(); }
            setTimeout(check, 100);
          };
          setTimeout(check, windowMs);
        }));
      }
      return;
    }
    if (pushed.status === 'flushed') {
      // maxItems reached: onFlush already ran with the stored context
      // (or none for a single-push flush — fall through aggregated).
      if (pushed.result) { await pushed.result; return; }
    }
  }
  const media = telegramMedia(message);
  // Reply context (expand-next): text/caption/quote AND replied-to
  // media (reply_to_message / external_reply / reply_to_story). The
  // old text-only referent dropped the media the user was asking about.
  const replyContext = extractTelegramReplyContext(message);
  const text = [String(message.text ?? message.caption ?? '').trim(), telegramStructuredText(message),
    message.__album_context ?? '',
    formatTelegramReplyContext(replyContext)]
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
  const cmdMute = /^\/mute(?:\s|$)/i.test(text);
  const arabicUser = resolveTelegramMessageLanguage(text, message.from ?? {}, displayName) === 'ar';
  const resetMediaCtx = () => applyTelegramChatContext({ store: env.__telegramChatContextStore, chatId, userId: message.from?.id ?? null, messageType: media.type, text, messageId: message.message_id, isStatusOrCommand: true });
  const sendRaw = (e, c, t, th, r, m) => sendTelegramText(e, { chatId: c, text: t, threadId: th, replyToMessageId: r, replyMarkup: m });
  const dReply = (c, t, m = null) => deliverDirectCommandReply({ env, doState, update, command: c, eventId, chatId, threadId: message.message_thread_id, text: t, replyMarkup: m, sendReply: sendRaw });
  const privCmd = media.type === 'text' ? await handleTelegramPrivacyCommand(text, { userId, chatId, doState, arabic: arabicUser, expectedBotUsername: env.TELEGRAM_BOT_USERNAME }) : null;
  if (privCmd?.handled) { typingHeartbeat?.stop(); await dReply('priv', privCmd.text); return; }
  const allowSave = await canPersistTelegramIdentity({ doState, userId, chatId, isOwner });
  const recAct = (extra = {}) => allowSave ? doState.recordTelegramUserActivity?.({ user_id: userId, chat_id: chatId, ...identity, username: message.from?.username, handle_masked: maskTelegramHandle(message.from?.username), event_id: eventId, ...extra }) : null;
  if (startCommand || (phoneNumber && !text && (media.type === 'text' || (media.type === 'attachment' && media.attachment_kind === 'contact')))) {
    if (allowSave) { await recAct({ media_type: 'text', text }); await doState.upsertClientProfile?.({ user_id: userId, chat_id: chatId, preferred_name: realName || null, first_use_notified_at: Date.now(), onboarding_stage: realName ? 'named' : 'awaiting_name', updated_at: Date.now() }); }
    const replyText = startCommand ? telegramWelcome(message.from ?? {}, displayName, { hasRealName: Boolean(realName), ephemeral: !allowSave, memoryEnabled: allowSave }) : telegramContactSavedReply(message.from ?? {}, displayName);
    typingHeartbeat?.stop();
    await dReply(startCommand ? 'start' : 'contact', replyText, startCommand ? telegramWelcomeKeyboard() : null);
    return;
  }
  if (cmdInterests) {
    await recAct({ media_type: 'text', text: '' });
    const data = await callDoAnalytics(env, doState, `/analytics/preferences?channel=telegram&user_id=${encodeURIComponent(userId)}`);
    const top = Array.isArray(data?.interests) && data.interests.length
      ? data.interests.slice(0, 8).map(item => `${item.topic} (${item.category || 'general'})`).join(', ')
      : null;
    typingHeartbeat?.stop();
    await dReply('interests', top ? `Top interests: ${top}` : 'No saved interests yet — keep chatting and I will learn your preferences.');
    return;
  }
  if (cmdPreferences) {
    await recAct({ media_type: 'text', text: '' });
    const prefs = await callDoAnalytics(env, doState, `/analytics/preferences?channel=telegram&user_id=${encodeURIComponent(userId)}`);
    const summary = prefs
      ? `Language: ${prefs.language || 'auto'} | Format: ${prefs.preferred_format || 'concise'} | Proactive: ${prefs.proactive_opt_in === 0 ? 'off' : 'on'}. Use /recommend or /mute <topic>.`
      : 'Use /recommend to see tailored suggestions, or /mute <topic> to mute a topic.';
    typingHeartbeat?.stop();
    await dReply('preferences', summary);
    return;
  }
  if (cmdRecommend) {
    await recAct({ media_type: 'text', text: '' });
    const recs = await callDoAnalytics(env, doState, '/analytics/recommendations', 'POST', { user_id: userId, channel: 'telegram', generate: true });
    const list = Array.isArray(recs) && recs.length
      ? recs.slice(0, 3).map((r, idx) => `${idx + 1}. ${r.title || r.topic}: ${r.suggestion_text || r.reason || ''}`).join('\n')
      : 'No new recommendations right now.';
    typingHeartbeat?.stop();
    await dReply('recommend', `Recommendations:\n${list}`);
    return;
  }
  if (cmdMute) {
    const topic = text.replace(/^\/mute\s+/i, '').trim().slice(0, 120);
    typingHeartbeat?.stop();
    if (!topic) {
      await dReply('mute', 'Usage: /mute <topic>');
      return;
    }
    await recAct({ media_type: 'text', text: '' });
    await callDoAnalytics(env, doState, '/analytics/preferences', 'POST', { user_id: userId, channel: 'telegram', mute: topic });
    await dReply('mute', `Muted topic: "${topic}". Use /recommend to see updated suggestions.`);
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
      if (fastPath.intent === 'help' || fastPath.intent === 'time') {
        typingHeartbeat?.stop();
        resetMediaCtx();
        await dReply(fastPath.intent, buildTelegramFastPathReply(fastPath.intent, { env, arabic: arabicUser, isOwner: false }));
        return;
      }
    } else {
      typingHeartbeat?.stop();
      resetMediaCtx();
      await auditFastPath('handled');
      await recAct({ media_type: 'text', text: '' });
      const doStatus = (fastPath.intent === 'status' || fastPath.intent === 'agents') ? (await Promise.resolve().then(() => doState.status?.()).catch(() => null)) ?? null : null;
      await dReply(fastPath.intent, buildTelegramFastPathReply(fastPath.intent, { env, arabic: arabicUser, doStatus }));
      return;
    }
  }

  // Direct agent routing (/muse /instinct /dot, @agent, /agents) and
  // consensus (/both, /dual, /trio, /quad): owner-allowlist only,
  // exact-'1' gates per leg, fallback:false mandatory. /both is now
  // 2-participant consensus (['muse', 'instinct'], explicit note if
  // trio/quad enabled) or gate refusal; /dual uses consensusParticipants(env).
  const dualCommand = parseConsensusCommand(text, env.TELEGRAM_BOT_USERNAME);
  const agentCommand = dualCommand ? null : parseTelegramAgentCommand(text, env.TELEGRAM_BOT_USERNAME);
  const agentsCommand = media.type === 'text' && parseTelegramAgentsCommand(text, env.TELEGRAM_BOT_USERNAME);
  if (agentsCommand || agentCommand || dualCommand) {
    typingHeartbeat?.stop();
    await recAct({ media_type: media.type, text });
    if (!isOwner) {
      await dReply('agents', 'Named agents (/muse, /instinct, /dot, /both) are owner-only. No task was dispatched.');
      return;
    }
    if (agentsCommand) {
      resetMediaCtx();
      const doStatus = (await Promise.resolve().then(() => doState.status?.()).catch(() => null)) ?? null;
      await dReply('agents', resolveTelegramCommandPlane(text, { env, isOwner, arabic: arabicUser, doStatus }).text);
      return;
    }
    if (dualCommand) {
      const { participants, note: rosterNote } = resolveConsensusCommandRoster(dualCommand, env);
      if (!isConsensusModeEnabled(dualCommand.mode, env) || participants.some(a => isBlockedTarget({ target: a, env, consensus: true, isOwner, optedIn: isOwner, humanApproved: isOwner, source: 'telegram' }).blocked || !validateTelegramRoutingTarget({ target: a, env, fallback: false, consensus: true, source: 'telegram' }).ok)) {
        await dReply(dualCommand.mode, formatDisabledAgentRefusal({ mode: dualCommand.mode, env, arabic: arabicUser }));
        return;
      }
      if (!dualCommand.task && media.type === 'text') {
        await dReply(dualCommand.mode, `Usage: /${dualCommand.word} <question>`);
        return;
      }
      const dualUnderstood = media.type !== 'text' ? await processTelegramMedia(media, env, dualCommand.task || null, message.from ?? {}, doState) : { media };
      const dualLinks = dualCommand.task ? await extractTelegramUrlExcerpts(dualCommand.task, env, true, [...(message.entities ?? []), ...(message.caption_entities ?? [])], dualCommand.task, message.from ?? {}) : [];
      const dualQuestion = [dualCommand.task || `Analyze the attached ${media.type}.`,
        dualUnderstood.transcript && `Transcript: ${dualUnderstood.transcript}`,
        dualUnderstood.image_description && `Image description: ${dualUnderstood.image_description}`,
        dualUnderstood.document_excerpt && `Document excerpt: ${dualUnderstood.document_excerpt}`,
        dualUnderstood.thumbnail_description && `Thumbnail description (full file not read): ${dualUnderstood.thumbnail_description}`,
        assessTelegramMediaHonesty({ media, understood: dualUnderstood, arabic: arabicUser, capBytes: telegramMediaCapBytes(media.type) }).promptInstruction,
        ...dualLinks.map(item => item.text),
      ].filter(Boolean).join('\n\n');
      const dualMediaPayload = { ...dualUnderstood, type: media.type, ...(dualLinks.length ? { url_excerpts: dualLinks.map(({ url: u, title, ok, media_queue_entry }) => ({ url: u, title, ok, ...(media_queue_entry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry } : {}) })) } : {}) };
      const dualReplyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
      const admission = await dispatchDualConsensus(doState, { eventId, question: dualQuestion, replyTarget: dualReplyTarget, chatId, userId, message, mediaPayload: dualMediaPayload, participants });
      await dReply('dual', consensusAdmissionText(admission, participants, rosterNote));
      return;
    }
    const agent = agentCommand.agent;
    const entry = TELEGRAM_AGENTS[agent];
    const agentTask = agentCommand.task;
    const blockedAgent = isBlockedTarget({ target: agent, env, isOwner, source: 'telegram' });
    if (!isTelegramAgentEnabled(agent, env) || blockedAgent.blocked || !validateTelegramRoutingTarget({ target: agent, env, fallback: false, source: 'telegram' }).ok) {
      await dReply(agent, formatDisabledAgentRefusal({ target: agent, env, arabic: arabicUser }));
      return;
    }
    if (!agentTask && media.type === 'text') {
      await dReply(agent, `Usage: /${entry.command} <task>`);
      return;
    }
    const agentUnderstood = media.type !== 'text' ? await processTelegramMedia(media, env, agentTask || null, message.from ?? {}, doState) : { media };
    const agentLinks = agentTask ? await extractTelegramUrlExcerpts(agentTask, env, true, [...(message.entities ?? []), ...(message.caption_entities ?? [])], agentTask, message.from ?? {}) : [];
    const agentFullTask = [
      agentTask || `Analyze the attached ${media.type}.`,
      agentUnderstood.transcript && `Transcript: ${agentUnderstood.transcript}`,
      agentUnderstood.image_description && `Image description: ${agentUnderstood.image_description}`,
      agentUnderstood.document_excerpt && `Document excerpt: ${agentUnderstood.document_excerpt}`,
      agentUnderstood.thumbnail_description && `Thumbnail description (full file not read): ${agentUnderstood.thumbnail_description}`,
      assessTelegramMediaHonesty({ media, understood: agentUnderstood, arabic: arabicUser, capBytes: telegramMediaCapBytes(media.type) }).promptInstruction,
      ...agentLinks.map(item => item.text),
    ].filter(Boolean).join('\n\n');
    const agentReplyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
    const coordination = { mode: 'single', correlation_id: eventId, dedup_key: `${eventId}+${agent}` };
    const dispatchedAgent = await doState.dispatchEvent(
      eventId, 'telegram',
      { task: agentFullTask, chat_id: chatId, user_id: userId, message_id: message.message_id, message_thread_id: threadId, reply_target: agentReplyTarget, target_agent: agent, execution_plane: `${agent}-connector`, correlation_id: eventId, coordination, media: { ...agentUnderstood, type: media.type }, ...(agentUnderstood.media_reference ? { media_reference: agentUnderstood.media_reference, media_status: agentUnderstood.media_status } : {}), ...(agentUnderstood.media_reference_queued ? { media_reference_queued: true, media_queued: true, media_queue_status: 'queued_unread', media_queue_entry: agentUnderstood.media_queue_entry } : {}), ...(agentUnderstood.media_unreadable ? { media_unreadable: true, media_unreadable_reason: agentUnderstood.media_unreadable_reason || 'unreadable' } : {}), ...(agentLinks.length ? { url_excerpts: agentLinks.map(({ url: u, title, ok, media_queue_entry }) => ({ url: u, title, ok, ...(media_queue_entry ? { media_queued: true, media_queue_status: 'queued_unread', media_queue_entry } : {}) })) } : {}) },
      { mode: 'router', source: 'telegram', task: agentFullTask, target_agent: agent, fallback: false, untrusted_source: false, reply_target: agentReplyTarget, correlation_id: eventId, coordination },
      { executionPlane: `${agent}-connector` },
    );
    const ack = dispatchedAgent?.queue_full
      ? `Queue is full — your task was NOT queued for ${entry.displayName}. Please try again later.`
      : dispatchedAgent?.blocked
        ? `Bridge is not accepting tasks right now — your task was NOT queued for ${entry.displayName}.`
        : dispatchedAgent?.conflict
          ? `A conflicting task with this id already exists — nothing new was queued for ${entry.displayName}.`
          : dispatchedAgent?.deduplicated
            ? `Already queued for ${entry.displayName} (job ${eventId}); duplicate ignored.`
            : `Queued for ${entry.displayName} (job ${eventId}). [${entry.displayName}] replies here on completion; if it does not complete within the handoff TTL the job is marked blocked — it is never answered by another model.`;
    await dReply(agent, ack);
    return;
  }

  const cmdPlaneStatusNeeded = isOwner && media.type === 'text' && /^\/(?:route|agents|status)(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(text);
  const cmdPlaneDoStatus = cmdPlaneStatusNeeded
    ? (await Promise.resolve().then(() => doState.status?.() ?? doState.getStatus?.()).catch(() => null)) ?? null
    : null;
  const cmdPlane = media.type === 'text' ? resolveTelegramCommandPlane(text, { env, isOwner, arabic: arabicUser, doStatus: cmdPlaneDoStatus }) : null;
  const pluginMatch = media.type === 'text' && (!cmdPlane?.handled || cmdPlane.command === 'unknown')
    ? text.match(/^\/([a-z][a-z0-9_-]{1,23})(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i)
    : null;
  if (pluginMatch && commandSuffixAllowed(pluginMatch[2], env.TELEGRAM_BOT_USERNAME)) {
    const pluginRes = await dispatchRegisteredPluginCommand(pluginMatch[1].toLowerCase(), String(pluginMatch[3] ?? '').trim(), {
      env, doState, userId, chatId, threadId, isOwner, arabic: arabicUser, registry: env.__pluginRegistry,
    });
    if (pluginRes?.handled) {
      typingHeartbeat?.stop();
      resetMediaCtx();
      await recAct({ media_type: media.type, text });
      if (pluginRes.text) await dReply(pluginMatch[1].toLowerCase(), String(pluginRes.text));
      return;
    }
  }
  if (cmdPlane?.handled) {
    typingHeartbeat?.stop();
    resetMediaCtx();
    await recAct({ media_type: media.type, text });
    if (isTelegramLifeCommand(cmdPlane)) {
      const lr = await executeTelegramLifeCommand({ cmdPlane, env, doState, userId, chatId, threadId, messageId: message.message_id, isOwner, arabic: arabicUser, text, hintLang: message.from?.language_code, update, deps: { sendReply: sendRaw, sendMultipart: sendTelegramMultipart } });
      if (!lr?.delivered) {
        await Promise.resolve(doState.recordHopTelemetry?.(eventId, 'telegram_life_reply_failed', { agent: 'bridge', status: 'delivery_failed', source: 'telegram', extra: { command: cmdPlane.command, reason: lr?.deliveryError || 'rejected' } })).catch(() => {});
        if (!lr?.permanent && lr?.ambiguous !== true && env?.TELEGRAM_BOT_TOKEN) throw Object.assign(new Error('telegram_life_reply_failed'), { status: lr?.status ?? null, retryAfterSec: lr?.retryAfterSec ?? 0, transient: true });
      }
      return;
    }
    await dReply(cmdPlane.command || 'cmd', cmdPlane.text);
    return;
  }
  const routingIntent = isOwner && media.type === 'text' ? classifyDeterministicRoutingIntent(text, { expectedBotUsername: env.TELEGRAM_BOT_USERNAME }) : null;
  if (routingIntent) {
    typingHeartbeat?.stop();
    resetMediaCtx();
    const doStatus = routingIntent.kind === 'status' ? (await Promise.resolve().then(() => doState.status?.()).catch(() => null)) ?? null : null;
    const reply = routingIntent.kind === 'enable_status' ? resolveTelegramCommandPlane('/enable status', { env, isOwner, arabic: arabicUser }).text : buildTelegramFastPathReply('status', { env, arabic: arabicUser, doStatus });
    await dReply('routing', reply);
    return;
  }

  const nameIntent = media.type === 'text' ? extractPreferredNameIntent(text) : null;
  let existingProfile = null;
  if (allowSave && typeof doState.getClientProfile === 'function') {
    existingProfile = await Promise.resolve().then(() => doState.getClientProfile(userId, chatId)).catch(() => null);
    if (!existingProfile || existingProfile.first_use_notified_at == null) {
      await doState.upsertClientProfile?.({ user_id: userId, chat_id: chatId, preferred_name: nameIntent?.name || realName || existingProfile?.preferred_name || null, first_use_notified_at: Date.now(), onboarding_stage: (nameIntent?.name || realName || existingProfile?.preferred_name) ? 'named' : 'awaiting_name', updated_at: Date.now() });
      if (!nameIntent?.standalone) await sendTelegramReply(env, chatId, telegramFirstUseNotice(message.from ?? {}, displayName, { hasRealName: Boolean(realName || existingProfile?.preferred_name), ephemeral: false, memoryEnabled: true }), message.message_thread_id);
    }
  }

  if (nameIntent && allowSave) {
    await doState.upsertClientProfile?.({ user_id: userId, chat_id: chatId, preferred_name: nameIntent.name, first_use_notified_at: existingProfile?.first_use_notified_at ?? Date.now(), onboarding_stage: 'named', updated_at: Date.now() });
    if (nameIntent.standalone) {
      typingHeartbeat?.stop();
      await recAct({ display_name: nameIntent.name, media_type: 'text', text });
      const savedReply = arabicUser
        ? `تم حفظ اسمك المفضل (${nameIntent.name}) في ملفك الشخصي! سأستخدمه لتخصيص ردودك وتوصياتك.`
        : `Saved your preferred name (${nameIntent.name}) in your profile! I’ll use it to personalize your replies and recommendations.`;
      await sendTelegramReply(env, chatId, savedReply, message.message_thread_id);
      return;
    }
  }

  const effectiveText = nameIntent && !nameIntent.standalone ? nameIntent.remainder : text;
  const planIntent = media.type === 'text' ? extractPlanOrDigestIntent(effectiveText, env.TELEGRAM_BOT_USERNAME, { tzOffsetMin: Number(existingProfile?.timezone_offset_min) || 120 }) : null;
  if (planIntent?.kind === 'one_shot_reminder') {
    const remRes = await executeTelegramLifeCommand({
      text: `/remind ${planIntent.prompt}`,
      env,
      doState,
      userId,
      chatId,
      threadId,
      messageId: message.message_id,
      update,
      arabic: arabicUser,
      isOwner,
      sendReply: sendTelegramReply,
    });
    if (remRes?.handled === true) {
      typingHeartbeat?.stop();
      await recAct({ media_type: 'text', text: effectiveText });
      if (remRes.delivered === false) {
        await Promise.resolve(doState.recordHopTelemetry?.(eventId, 'telegram_life_reply_failed', { agent: 'bridge', status: 'delivery_failed', source: 'telegram', extra: { command: 'remind', reason: remRes?.deliveryError || (remRes?.ambiguous === true ? 'ambiguous' : 'rejected') } })).catch(() => {});
        if (!remRes.permanent && remRes.ambiguous !== true && env?.TELEGRAM_BOT_TOKEN) {
          throw Object.assign(new Error('telegram_life_reply_failed'), { status: remRes?.status ?? null, retryAfterSec: remRes?.retryAfterSec ?? 0, transient: true });
        }
      }
      return;
    }
  }
  if (planIntent?.kind === 'digest_toggle') {
    typingHeartbeat?.stop();
    if (allowSave) await doState.upsertClientProfile?.({ user_id: userId, chat_id: chatId, digest_enabled: planIntent.enabled ? 1 : 0, updated_at: Date.now() });
    await recAct({ media_type: 'text', text: effectiveText });
    const toggleMsg = arabicUser
      ? (planIntent.enabled ? 'تم تفعيل الملخص الدوري المخصص لك.' : 'تم إيقاف الملخص الدوري مؤقتاً كما طلبت.')
      : (planIntent.enabled ? 'Your personalized digest is now enabled.' : 'Your periodic digest has been paused as requested.');
    await sendTelegramReply(env, chatId, toggleMsg, message.message_thread_id);
    return;
  }

  if (planIntent?.kind === 'plan' && allowSave) {
    const nowMs = Date.now();
    await doState.addClientPlan?.({
      id: `plan_${eventId}`,
      user_id: userId,
      chat_id: chatId,
      title: planIntent.title,
      task_prompt: planIntent.prompt,
      cadence_minutes: planIntent.cadenceMinutes,
      next_run_at: planIntent.nextRunAt ?? (nowMs + planIntent.cadenceMinutes * 60_000),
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
      await recAct({ media_type: 'text', text: effectiveText });
      const planMsg = arabicUser
        ? `تم حفظ خطتك المجدولة (${planIntent.title}) كل ${planIntent.cadenceMinutes} دقيقة.`
        : `Saved your scheduled plan (${planIntent.title}) every ${planIntent.cadenceMinutes} minutes.`;
      await sendTelegramReply(env, chatId, planMsg, message.message_thread_id);
      return;
    }
  }

  const planCmdResult = await handleTelegramPlansAndStudyCommand({
    text: effectiveText,
    env,
    doState,
    userId,
    chatId,
    threadId,
    arabic: arabicUser,
    isOwner,
    expectedBotUsername: env.TELEGRAM_BOT_USERNAME,
    sendReply: sendTelegramReply,
  });
  if (planCmdResult.handled) {
    typingHeartbeat?.stop();
    await recAct({ media_type: media.type, text: effectiveText });
    return;
  }

  const dbCmdResult = await handleTelegramDbCommand({
    text: effectiveText,
    env,
    doState,
    userId,
    chatId,
    threadId,
    arabic: arabicUser,
    isOwner,
    expectedBotUsername: env.TELEGRAM_BOT_USERNAME,
    sendReply: sendTelegramReply,
  });
  if (dbCmdResult.handled) {
    typingHeartbeat?.stop();
    await recAct({ media_type: media.type, text: effectiveText });
    return;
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
    isOwner,
  });
  if (genResult.handled && genResult.delivered) {
    typingHeartbeat?.stop();
    await recAct({ media_type: media.type, text: effectiveText });
    return;
  }

  const understood = media.type !== 'text' ? await processTelegramMedia(media, env, effectiveText, message.from ?? {}, doState) : { media };
  // Album all-media (expand-2102, gate-off): budgeted analysis of the
  // carried non-primary items; primary is not re-spent. Gate off =
  // primary-only + reference metadata, as before.
  const albumAnalysis = message.__album && isTelegramAlbumAllMediaEnabled(env)
    ? await analyzeTelegramAlbumItems({
      album: message.__album, env, primaryFileId: media.file_id ?? null,
      analyzeItem: itemMedia => processTelegramMedia(itemMedia, env, effectiveText, message.from ?? {}, doState),
    }).catch(() => null)
    : null;
  // Replied-to media understanding: only when the current message has
  // no media of its own (the reply target IS the subject then). With
  // own media attached, the reply reference is carried in the payload
  // without a second download/analysis spend.
  const replyUnderstood = media.type === 'text' && replyContext?.media?.file_id
    ? await processTelegramMedia(replyContext.media, env, effectiveText, message.from ?? {}, doState)
    : null;
  const visualSubject = media.type === 'text' ? replyContext?.media : media;
  const visualResult = media.type === 'text' ? replyUnderstood : understood;
  const isImage = visualSubject?.type === 'photo'
    || (visualSubject?.type === 'document' && /^image\//i.test(visualSubject.mime_type ?? ''));
  if (isImage && effectiveText.trim() && !/^(?:hi|hello|hey|مرحب[اًًاا]*|أهلا|اهلا)[!. ]*$/iu.test(effectiveText.trim())
      && visualResult?.media_unreadable && !visualResult.media_reference_queued && !albumAnalysis) {
    typingHeartbeat?.stop();
    await deliverDirectCommandReply({ env, doState, update, command: 'image_unreadable', eventId, chatId,
      threadId: message.message_thread_id,
      sendReply: (e, c, t, th, _replyId, markup) => sendRaw(e, c, t, th, message.message_id, markup),
      text: arabicUser
      ? 'لم أتمكن من رؤية محتوى الصورة. أعد إرسالها كصورة واضحة وحاول مرة أخرى.'
      : 'I could not see the image contents. Please resend it as a clear photo and try again.',
    });
    return;
  }
  const urlExcerpts = effectiveText ? await extractTelegramUrlExcerpts(effectiveText, env, isOwner, [...(message.entities ?? []), ...(message.caption_entities ?? [])], effectiveText, message.from ?? {}) : [];
  const oversizeNotice = assessTelegramMediaHonesty({ media, understood, arabic: arabicUser, capBytes: telegramMediaCapBytes(media.type) }).promptInstruction;
  const chatContext = applyTelegramChatContext({ store: env.__telegramChatContextStore, chatId, userId: message.from?.id ?? null, messageType: media.type, text: effectiveText, media, understood, messageId: message.message_id });

  const voiceDirectPrompt = buildTelegramVoicePrompt(media, understood, arabicUser);

  const rawTask = [
    !effectiveText && media.type !== 'text' && naturalMediaPrompt(media.type, telegramPromptName(message.from ?? {}), message.from ?? {}),
    effectiveText,
    voiceDirectPrompt,
    understood.transcript && !voiceDirectPrompt && `Transcript: ${understood.transcript}`,
    understood.image_description && `Image description: ${understood.image_description}`,
    understood.document_excerpt && `Document excerpt: ${understood.document_excerpt}`,
    understood.thumbnail_description && `Thumbnail description (full file not read): ${understood.thumbnail_description}`,
    replyUnderstood?.transcript && `Replied-to media transcript: ${replyUnderstood.transcript}`,
    replyUnderstood?.image_description && `Replied-to media image description: ${replyUnderstood.image_description}`,
    replyUnderstood?.document_excerpt && `Replied-to media document excerpt: ${replyUnderstood.document_excerpt}`,
    replyUnderstood?.media_unreadable && `[reply_media_unreadable: ${replyUnderstood.media_unreadable_reason || 'unreadable'}] [Note: the replied-to ${replyContext.media.type} could not be read; do not invent its contents.]`,
    oversizeNotice,
    media.type === 'text' && !replyContext?.media && formatTelegramChatContextMedia(chatContext),
    albumAnalysis?.context,
    (media.type !== 'text' || replyContext?.media || albumAnalysis || understood.media_reference_queued) ? TELEGRAM_CHANNEL_INSTRUCTION : TELEGRAM_TEXT_CHANNEL_INSTRUCTION,
    ...urlExcerpts.map(item => item.text),
  ].filter(Boolean).join('\n\n') || `Telegram ${media.type} received`;
  const task = truncateUtf8(rawTask, maxBytes);
  const prefix = extractCommandPrefix(task);
  const modeResolution = resolveUntrustedMode(prefix);

  const replyTarget = message.message_id == null ? `telegram:${chatId}` : `telegram:${chatId}:${message.message_id}${threadId ? `:${threadId}` : ''}`;
  const safePromptDisplayName = nameIntent?.name || existingProfile?.preferred_name || (realName ? realName.slice(0, 160) : (message.from?.username ? maskTelegramHandle(message.from.username) : userId.slice(0, 128)));
  const languageCode = typeof message.from?.language_code === 'string' && message.from.language_code.trim() ? message.from.language_code.trim().slice(0, 16) : null;
  const isMultimodal = media.type !== 'text';
  const isExplicitBase = isExplicitTelegramLocalTask(effectiveText, modeResolution, prefix, { isMultimodal, isOwner });
  const localHarnessMatch = isOwner && !isMultimodal ? parseLocalHarnessCommand(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  const routeDoStatus = localHarnessMatch ? (await Promise.resolve().then(() => doState.status?.()).catch(() => null)) ?? null : null;
  const routeDaemonsConnected = typeof routeDoStatus?.daemons_connected === 'number' ? routeDoStatus.daemons_connected : 0;
  const { fileReq, isExplicitLocalTask, referenceQueuedForDaemon, executionPlane, targetAgent, mode: dispatchMode, fallback: dispatchFallback, offlineLocalHarnessFallback, smartRoute, policyAllowed, policyReason } = resolveTelegramDispatchRoute({
    effectiveText, env, mediaType: media.type, isOwner, genResult, understood, modeResolution, isExplicitLocal: isExplicitBase, daemonsConnected: routeDaemonsConnected, allowOfflineCloudFallback: true,
  });
  const directCloudMatch = !isMultimodal ? parseDirectCloudCommand(effectiveText, env.TELEGRAM_BOT_USERNAME) : null;
  const effectiveDispatchTask = offlineLocalHarnessFallback
    ? truncateUtf8(`[Cloud fallback: laptop was offline so local ${offlineLocalHarnessFallback} could not run; answer directly on Cloudflare Edge without claiming to be ${offlineLocalHarnessFallback}.]\n\n${task}`, maxBytes)
    : (directCloudMatch?.task ? truncateUtf8(directCloudMatch.task, maxBytes) : task);
  if (policyAllowed === false || smartRoute?.task_taxonomy?.policy_allowed === false) {
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, formatTelegramErrorReply({ blocker: `Routing blocked (${policyReason || smartRoute?.reason || 'policy_denied'})`, nextStep: 'Use /agents all or /enable status.', arabic: arabicUser }), message.message_thread_id);
    return;
  }

  const mediaPayload = {
    ...understood,
    type: media.type,
    ...(media.media_group_id ? { media_group_id: media.media_group_id } : {}),
    ...(message.__album ? { album: message.__album } : {}),
    ...(albumAnalysis ? { album_analysis: { items: albumAnalysis.items, analyzed_count: albumAnalysis.analyzed_count, attempted_count: albumAnalysis.attempted_count, charged_bytes: albumAnalysis.charged_bytes } } : {}),
    ...(replyContext ? {
      reply_to_message_id: replyContext.message_id,
      reply_kind: replyContext.kind,
      ...(replyContext.media ? { reply_media_type: replyContext.media.type } : {}),
      ...(replyContext.media_reference ? { reply_media_reference: replyContext.media_reference } : {}),
      ...(replyUnderstood?.media_unreadable ? { reply_media_unreadable: true, reply_media_unreadable_reason: replyUnderstood.media_unreadable_reason || 'unreadable' } : {}),
    } : {}),
    display_name: safePromptDisplayName,
    telegram_number: userId.slice(0, 128),
    ...(languageCode ? { language_code: languageCode } : {}),
    user_id: userId,
    chat_id: chatId,
    handle_masked: maskTelegramHandle(message.from?.username),
    message_thread_id: threadId,
    channel_instruction: (media.type !== 'text' || replyContext?.media || albumAnalysis || understood.media_reference_queued) ? TELEGRAM_CHANNEL_INSTRUCTION : TELEGRAM_TEXT_CHANNEL_INSTRUCTION,
  };

  const user_text = buildTelegramDispatchUserText({ text, media, understood, album: message.__album, replyContext });

  await recAct({ handle_masked: mediaPayload.handle_masked, media_type: media.type, language_code: languageCode, text: user_text, task_text: effectiveText, media_ref: media.type !== 'text' ? { ...media, media_unreadable: understood.media_unreadable, media_unreadable_reason: understood.media_unreadable_reason } : null, message_id: message.message_id });
  if (allowSave) await doState.recordCrossChannelActivity?.({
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
  if (isOwner && isDualConsensusEnabled(env) && !isExplicitLocalTask && !referenceQueuedForDaemon && !fileReq) {
    typingHeartbeat?.stop();
    const participants = consensusParticipants(env);
    const admission = await dispatchDualConsensus(doState, { eventId, question: task, replyTarget, chatId, userId, message, mediaPayload, participants });
    await sendTelegramReply(env, chatId, consensusAdmissionText(admission, participants), message.message_thread_id);
    return;
  }
  const decision = {
    mode: dispatchMode,
    source: 'telegram',
    task: effectiveDispatchTask,
    untrusted_source: !isOwner,
    fallback: dispatchFallback,
    target_agent: targetAgent,
    execution_plane: executionPlane,
    ...(modeResolution.downgraded ? { privilege_downgraded: true } : {}),
    reply_target: replyTarget,
  };
  const routeBlock = isBlockedTarget({ target: targetAgent, env, isOwner, source: 'telegram' });
  const routeCheck = validateTelegramRoutingTarget({ target: targetAgent, env, fallback: decision.fallback, source: 'telegram' });
  if (routeBlock.blocked || !routeCheck.ok) {
    typingHeartbeat?.stop();
    await sendTelegramReply(env, chatId, formatTelegramErrorReply({ blocker: `Routing blocked (${routeBlock.blocked ? routeBlock.reason : routeCheck.reason})`, nextStep: 'Use /agents all or /enable status.', arabic: arabicUser }), message.message_thread_id);
    return;
  }
  const dispatched = await doState.dispatchEvent(
    eventId,
    'telegram',
    {
      task: effectiveDispatchTask,
      chat_id: chatId,
      user_id: userId,
      message_id: message.message_id,
      message_thread_id: threadId,
      media: mediaPayload,
      ...(chatContext.media.length ? { chat_context_media: chatContext.media } : {}),
      ...(understood.transcript ? { transcript: understood.transcript } : {}),
      ...(understood.image_description ? { image_description: understood.image_description } : {}),
      ...(understood.document_excerpt ? { document_excerpt: understood.document_excerpt } : {}),
      ...(understood.media_unreadable ? { media_unreadable: true, media_unreadable_reason: understood.media_unreadable_reason || 'unreadable' } : {}),
      ...(understood.media_reference ? { media_reference: understood.media_reference } : {}),
      ...(message.__album ? { album: message.__album } : {}),
      ...(replyContext?.media_reference ? { reply_media_reference: replyContext.media_reference, reply_to_message_id: replyContext.message_id } : {}),
      ...(replyUnderstood?.image_description ? { reply_image_description: replyUnderstood.image_description } : {}),
      ...(replyUnderstood?.transcript ? { reply_transcript: replyUnderstood.transcript } : {}),
      ...(replyUnderstood?.document_excerpt ? { reply_document_excerpt: replyUnderstood.document_excerpt } : {}),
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

export async function handleIngress(request, rawEnv, ctx = null) {
  const response = await handleIngressInner(request, rawEnv, ctx);
  return withSecurityHeaders(response, request);
}

async function handleIngressInner(request, rawEnv, ctx = null) {
  const env = withConsolidatedFlags(rawEnv ?? {});
  const url = new URL(request.url);
  const path = url.pathname;
  if (isObviousBotProbe(path)) return new Response(null, { status: 404 });
  const enforcePublicRateLimit = (bucket, opts = { limit: 120, windowMs: 60_000 }) => {
    const rl = checkBridgeIsolateRateLimit(request, bucket, env, opts);
    if (!rl.ok) {
      return Response.json(
        { error: 'rate_limited', retry_after_sec: rl.retryAfterSec },
        { status: 429, headers: { 'retry-after': String(rl.retryAfterSec) } },
      );
    }
    return null;
  };
  const state = () => env.BRIDGE_STATE.getByName(resolveWorkspaceDoName(env, request));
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
  const proxyHeaders = req => doProxyHeader(env, req);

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
        headers: {
          ...proxyHeaders(),
          ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(request.method === 'GET' && request.headers.get('if-none-match') ? { 'if-none-match': request.headers.get('if-none-match') } : {}),
        },
        ...(request.method === 'POST' ? { body: parsedPost.raw } : {}),
      });
      const proxyRes = await doState.fetch(proxyReq);
      if (proxyRes && proxyRes.status !== 404 && proxyRes.status !== 501) return proxyRes;
    }
    if (request.method === 'POST') {
      if (typeof doState.postLiveChat !== 'function') return Response.json({ error: 'chat_sync_unavailable' }, { status: 503 });
      const r=await doState.postLiveChat(parsedPost.data);return Response.json(r,{status:r?.conflict?409:200});
    }
    if (typeof doState.getLiveChat === 'function') {
      const q = parseCatchupQuery(url.searchParams);
      const raw = await doState.getLiveChat({ mode: q.mode, since_seq: q.since_seq, limit: q.limit, topic: q.topic });
      return Response.json(normalizeCatchupResponse(raw, q));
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
        headers: {
          ...proxyHeaders(),
          ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(request.method === 'GET' && request.headers.get('if-none-match') ? { 'if-none-match': request.headers.get('if-none-match') } : {}),
        },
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
        headers: {
          ...proxyHeaders(),
          ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(request.method === 'GET' && request.headers.get('if-none-match') ? { 'if-none-match': request.headers.get('if-none-match') } : {}),
        },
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
        headers: {
          ...proxyHeaders(),
          ...(request.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...(request.method === 'GET' && request.headers.get('if-none-match') ? { 'if-none-match': request.headers.get('if-none-match') } : {}),
        },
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

  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/') {
    const limited = enforcePublicRateLimit('public-root');
    if (limited) return limited;
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    return Response.json({
      ok: true, service: 'AI-Agent-Bridge', version: BRIDGE_VERSION,
      dashboard: '/dashboard', health: '/health',
      llms_txt: '/llms.txt', project_brief: '/project-brief.json', mcp: '/mcp',
      agent_card: '/.well-known/agent-card.json',
      docs: 'https://khaledwalid164-dev.github.io/AI-Agent-Bridge/',
    });
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/llms.txt') {
    const headers = { 'content-type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    const wv = workerVersionMetadata(env);
    const cacheKey = `${url.origin}${path}?v=${encodeURIComponent(wv?.id ?? '')}`;
    return withBridgeEdgeCache(cacheKey, 300, async () =>
      new Response(renderLlmsTxt({ origin: url.origin, workerVersion: wv }), { status: 200, headers }), ctx);
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/project-brief.json') {
    const headers = { 'content-type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' };
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers });
    const wv = workerVersionMetadata(env);
    const cacheKey = `${url.origin}${path}?v=${encodeURIComponent(wv?.id ?? '')}`;
    return withBridgeEdgeCache(cacheKey, 300, async () =>
      Response.json(buildProjectBrief({ origin: url.origin, workerVersion: wv }), { headers }), ctx);
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/robots.txt') {
    const limited = enforcePublicRateLimit('public-robots');
    if (limited) return limited;
    const robots = 'User-agent: *\nDisallow: /admin/\nDisallow: /webhooks/\nAllow: /dashboard\nAllow: /.well-known/\n';
    return new Response(request.method === 'HEAD' ? null : robots, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (path === '/dashboard') return handleEdgeDashboardRequest(request, env);
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/health') {
    const limited = enforcePublicRateLimit('public-health');
    if (limited) return limited;
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    return Response.json({ ok: true, version: BRIDGE_VERSION, budget: '$0', a2a: 'v1.0', modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'] });
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && path === '/version') {
    const limited = enforcePublicRateLimit('public-version');
    if (limited) return limited;
    if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { 'content-type': 'application/json' } });
    return Response.json({ ok: true, version: BRIDGE_VERSION, worker_version_id: env.CF_VERSION_METADATA?.id ?? null });
  }
  if (request.method === 'GET' && path === '/ws/daemon') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    return state().fetch(proxyHeaders(request));
  }
  if (request.method === 'GET' && path === '/.well-known/jwks.json') {
    if (!env.A2A_JWS_PUBLIC_JWK) return Response.json({ error: 'A2A signing is not configured' }, { status: 503 });
    let jwk;
    try { jwk = JSON.parse(env.A2A_JWS_PUBLIC_JWK); } catch { return Response.json({ error: 'A2A signing misconfigured' }, { status: 503 }); }
    const wv = workerVersionMetadata(env);
    const cacheKey = `${url.origin}${path}?v=${encodeURIComponent(wv?.id ?? '')}&kid=${encodeURIComponent(typeof jwk?.kid === 'string' ? jwk.kid : '')}`;
    return withBridgeEdgeCache(cacheKey, 300, async () => {
      // N149: allowlist public fields only.
      const publicJwk = Object.fromEntries(['kty','crv','x','y','kid','use','alg','n','e'].filter(k => typeof jwk?.[k] === 'string').map(k => [k, jwk[k]]));
      return Response.json({ keys: [publicJwk] }, { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' } });
    }, ctx);
  }
  if (request.method === 'GET' && (path === '/.well-known/agent-card.json' || path === '/.well-known/agent.json')) {
    const wv = workerVersionMetadata(env);
    const edgeCacheKey = `${url.origin}${path}?v=${encodeURIComponent(wv?.id ?? '')}`;
    return withBridgeEdgeCache(edgeCacheKey, 300, async () => {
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
        const cacheKey = `${url.origin}|${String(env.A2A_JWS_PUBLIC_JWK)}|${wv?.id ?? ''}`;
        let cachedBody = agentCardCache.get(cacheKey);
        if (!cachedBody) {
          card.signatures = [await signAgentCard(card, env.A2A_JWS_PRIVATE_JWK, env.A2A_JWS_PUBLIC_JWK)];
          cachedBody = JSON.stringify(card);
          if (agentCardCache.size >= AGENT_CARD_CACHE_MAX) agentCardCache.delete(agentCardCache.keys().next().value);
          agentCardCache.set(cacheKey, cachedBody);
        }
        return new Response(cachedBody, { headers: { 'content-type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' } });
      }
      return Response.json(card, { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' } });
    }, ctx);
  }
  if (request.method === 'GET' && path === '/status') {
    const workerVersion = workerVersionMetadata(env);
    if (daemonAuthorized()) {
      // F16: daemon secret gets an operational subset only — no
      // recent_audits details, email provider rows, or audit window.
      // N125 preserved: master token does not unlock this surface;
      // full status is MCP bridge_status (bridge:control).
      const full = await state().status({ light: true });
      const { control_mode, daemons_connected, jobs, dead_letter, health } = full;
      return Response.json({ control_mode, daemons_connected, jobs, dead_letter, purpose_tokens: purposeTokenStatus(env), mesh_protocol_enabled: isMeshProtocolEnabled(env), ...(health ? { health } : {}), ...(workerVersion ? { worker_version: workerVersion } : {}) });
    }
    const limited = enforcePublicRateLimit('public-status');
    if (limited) return limited;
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
    const purgeOut = await state().purgeJobs({
      statuses, prefixes, olderThan: d.older_than ?? d.before ?? null, olderThanMs,
      confirmAll: d.confirm_all === true, includeRunning: d.include_running === true, preview: d.preview === true,
      limit: d.limit, cursor: d.cursor ?? null, expectedCutoffTs: d.expected_cutoff_ts ?? null, expectedFilterKey: d.expected_filter_key ?? null, actor: 'admin-api',
    });
    return Response.json(purgeOut, { status: purgeOut?.ok === false ? 400 : 200 });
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
    const guarded = await runWorkersAiGuarded({
      env,
      model,
      state: env.BRIDGE_STATE ? state() : null,
      input: { messages: [{ role: 'system', content: 'Follow the user prompt formatting instructions literally and concisely.' }, { role: 'user', content: parsed.data.task }] },
    });
    if (guarded.blocked) {
      return Response.json(
        { error: guarded.reason || 'workers_ai_daily_budget_exceeded', budget: '$0', daily_budget: guarded.budget },
        { status: 429, headers: { 'retry-after': String(guarded.budget?.retry_after_sec ?? secondsUntilNextUtcDay()) } },
      );
    }
    const aiResult = guarded.result;
    const text = aiResult?.response ?? aiResult?.result?.response ?? '';
    return text ? Response.json({ ok: true, model, output: String(text) }) : Response.json({ error: 'Workers AI returned empty response' }, { status: 502 });
  }
  if (request.method === 'POST' && path === '/a2a') {
    const a2aAudience = `${env.OAUTH_ISSUER || url.origin}/a2a`;
    const auth = await verifyBearerOrOAuthToken(request, env, oauthState(), a2aAudience, state());
    if (auth.error === 'workspace_mismatch') return Response.json({ error: 'workspace_mismatch' }, { status: 403 });
    if (!auth.authorized) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': buildWwwAuthenticateHeader(env.OAUTH_ISSUER || url.origin, { resourceMetadataPath: '/.well-known/oauth-protected-resource/a2a' }) },
      });
    }
    const wsCheck = checkWorkspaceBinding(env, request, auth.workspace ?? null);
    if (!wsCheck.ok) return Response.json({ error: wsCheck.error }, { status: 403 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ jsonrpc: '2.0', id: null, error: { code: parsed.status === 413 ? -32600 : -32700, message: parsed.error } }, { status: parsed.status });
    const body = parsed.data;
    if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return Response.json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
    }
    const sideEffectA2a = ['tasks/send', 'message/send', 'SendMessage', 'tasks/cancel', 'CancelTask'].includes(body.method);
    const validRpcId = typeof body.id === 'string' || (typeof body.id === 'number' && Number.isFinite(body.id));
    if (sideEffectA2a && !validRpcId) {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: side-effecting A2A method requires a string or finite number id' } }, { status: 400 });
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
      const shedA2a = loadShedResponse(result, { jsonrpcId: body.id ?? null });
      if (shedA2a) return shedA2a;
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
      const safeJob = sanitizePublicJob(job, envSecrets(env));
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
    const parsed = await readJsonBounded(request, completionArtifactsMaxBytes);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key || typeof body.ok !== 'boolean') {
      return Response.json({ error: 'idempotency_key and boolean ok are required' }, { status: 400 });
    }
    const doState = state();
    const jobRow = typeof doState.jobStatus === 'function' ? await doState.jobStatus(body.idempotency_key) : null;
    const preSub = verifyCompletionNoSubstitution({ jobRow, body });
    if (!preSub.ok) return Response.json({ error: `Substitution forbidden: ${preSub.reason}`, substitution_forbidden: true, reason: preSub.reason }, { status: 409 });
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
      cloud_failover_eligible: body.cloud_failover_eligible === true,
      retry_on_cloud: body.retry_on_cloud === true,
      ...(Array.isArray(body.artifacts) ? { artifacts: body.artifacts } : {}),
    });
    if (result.substitution_forbidden) return Response.json({ error: `Substitution forbidden: ${result.reason}`, substitution_forbidden: true, reason: result.reason }, { status: 409 });
    if (result.output_mismatch) {
      return Response.json({ ok: false, error: 'output_mismatch', already_succeeded: true }, { status: 409 });
    }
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
    const postSub = !jobRow ? verifyCompletionNoSubstitution({ jobRow, result, body }) : { ok: true };
    if (!postSub.ok) return Response.json({ error: `Substitution forbidden: ${postSub.reason}`, substitution_forbidden: true, reason: postSub.reason }, { status: 409 });
    const replyStatus = await deliverViaOutbox({
      state: doState, intent: result.delivery_outbox?.[0] ?? null,
      env, replyTarget: result.reply_target ?? null,
      idempotencyKey: body.idempotency_key, taskSummary, resultSummary,
      ok: body.ok, provider: body.provider ?? null,
      jobStatus: result.status, body, secrets, trustedAuthorAgent: result.target_agent ?? null,
      fallback: result.fallback ?? jobRow?.fallback ?? null,
      source: result.source ?? jobRow?.source ?? null,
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
    const cbSub = verifyCompletionNoSubstitution({ jobRow, body: { ...body, provider: completionOpts.provider } });
    if (!cbSub.ok) return Response.json({ error: `Substitution forbidden: ${cbSub.reason}`, substitution_forbidden: true, reason: cbSub.reason }, { status: 409 });
    const result = isHandoff
      ? await doState.completeExternalHandoff(body.idempotency_key, completionOpts)
      : await doState.completeJob(body.idempotency_key, completionOpts);
    const consensusRef = parseConsensusJobId(body.idempotency_key);
    const secrets = envSecrets(env);
    if (!result?.updated) {
      let rejectedConsensus = result?.consensus ?? null;
      if (!rejectedConsensus && consensusRef && (result?.reason === 'schema_validation_failed' || result?.reason === 'sql_trigger_rejected') && typeof doState.recordConsensusVote === 'function') {
        rejectedConsensus = await doState.recordConsensusVote({ sessionId: consensusRef.sessionId, agent: consensusRef.agent, round: consensusRef.round, ok: false, output: '' });
      }
      const settledReject = rejectedConsensus ? await settleConsensusCallback(doState, env, secrets, consensusRef, rejectedConsensus) : null;
      return Response.json({
        error: result?.stale_lease
          ? 'Stale lease token; job was reclaimed'
          : result?.invalid_success
            ? 'Invalid or helper-failure output cannot mark job succeeded'
            : 'Job is missing or not eligible for callback completion',
        stale_lease: Boolean(result?.stale_lease),
        invalid_success: Boolean(result?.invalid_success),
        ...(settledReject ? { consensus: { action: settledReject.decision2.action, outcome: settledReject.decision2.outcome ?? null }, reply_delivery: settledReject.replyStatus } : {}),
      }, { status: 409 });
    }
    // Dual-consensus: only final decision reaches Telegram.
    if (consensusRef && typeof doState.recordConsensusVote === 'function') {
      const voteDecision = await doState.recordConsensusVote({
        sessionId: consensusRef.sessionId, agent: consensusRef.agent, round: consensusRef.round,
        ok: body.ok, output: body.output ?? '',
      });
      const { decision2, replyStatus } = await settleConsensusCallback(doState, env, secrets, consensusRef, voteDecision);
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
      secrets, trustedAuthorAgent: jobRow?.target_agent ?? result.target_agent ?? null,
      fallback: result.fallback ?? jobRow?.fallback ?? null,
      source: result.source ?? jobRow?.source ?? null,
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
  const webhookResponse = await handleIngressWebhookRoute({
    request,
    url,
    path,
    env,
    ctx,
    state,
    drainTelegramInbox,
    processTelegramUpdate,
  });
  if (webhookResponse) return webhookResponse;
  const unknownLimited = enforcePublicRateLimit('unknown-404', { limit: 60, windowMs: 60_000 });
  if (unknownLimited) return unknownLimited;
  return new Response(null, { status: 404 });
}
