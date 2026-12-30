// Extracted webhook, email, and inbox route handlers from src/ingress.mjs (Wave 38).
// Zero circular dependencies — never imports from ./ingress.mjs.
import { hmacSha256Hex, readBoundedJsonBody, timingSafeEqual, verifyBridgeHmac, verifyNotionSignature, verifySlackSignature } from './security.mjs';
import { EXPOSE_HEADERS, sha256Hex } from './oauth-mcp.mjs';
import { scheduleCloudExecutionIfEligible } from './mcp.mjs';
import { validateReplyTarget } from './reply-delivery.mjs';
import { isTelegramDurableInboxEnabled } from './telegram-inbox.mjs';
import { authMisconfiguredResponse, escapeSlackMrkdwn, extractCommandPrefix, getWebhookHmacSecret, hasMuseBacking, isEmailSenderAuthorized, readJsonBounded, readRawBodySafely, resolveUntrustedMode, resolveValidMode, validateTargetAgent, validateTaskSize } from './ingress-helpers.mjs';
import { handleEmailWebhookDispatch, isBlockedTarget, loadShedResponse, parseAndVerifySlackEvent } from './ingress-wave11-guards.mjs';

export async function handleIngressWebhookRoute({
  request,
  url,
  path,
  env,
  ctx,
  state,
  drainTelegramInbox,
  processTelegramUpdate,
}) {
  if (request.method === 'POST' && path === '/webhooks/slack/actions') {
    if (!env.SLACK_SIGNING_SECRET) return new Response(null, { status: 503 });
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const rawBody = rawRes.raw;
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
    if (env.SLACK_CHANNEL_ID && (!actionPayload?.channel?.id || !String(env.SLACK_CHANNEL_ID).split(',').map(x => x.trim()).includes(actionPayload.channel.id))) {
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
    if (!parsed.data?.message && !parsed.data?.callback_query) {
      return Response.json({ ok: true, ignored: true });
    }
    // Track C ack-fast, exact-'1' TELEGRAM_DURABLE_INBOX only:
    // store the sanitized update durably, ack, drain via waitUntil
    // (+ DO alarm). Store failure answers 503 so Telegram retries;
    // overflow/invalid and phone-contact updates (phone numbers are
    // never stored) fall through to the synchronous path below.
    // Gate absent = previous synchronous behaviour byte-for-byte.
    if (isTelegramDurableInboxEnabled(env) && !parsed.data?.message?.contact?.phone_number) {
      try {
        const doState = state();
        if (typeof doState.storeTelegramInboxUpdate === 'function') {
          const stored = await doState.storeTelegramInboxUpdate(parsed.data);
          if (stored.status === 'stored' || stored.status === 'duplicate') {
            const drain = drainTelegramInbox(env, doState).catch(() => {});
            if (ctx?.waitUntil) ctx.waitUntil(drain);
            return Response.json({ ok: true });
          }
        }
      } catch {
        return Response.json({ error: 'State unavailable' }, { status: 503 });
      }
    }
    // Durable intake before ack (503 on store failure); dedup claim
    // inside makes Telegram retries safe.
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
    try { payload = JSON.parse(rawBody); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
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
    const expectedSig = await hmacSha256Hex(env.LINEAR_WEBHOOK_SECRET, raw);
    if (!timingSafeEqual(expectedSig, request.headers.get('linear-signature') || '')) return new Response('Invalid signature', { status: 401 });
    let payload;
    try { payload = JSON.parse(raw); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return new Response('Expected JSON object', { status: 400 });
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
      const shedLin = loadShedResponse(dispatched);
      if (shedLin) return shedLin;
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

  if (path === '/webhooks/email' || path === '/webhooks/notion') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const isEmail = path.endsWith('/email'), secret = isEmail ? getWebhookHmacSecret(env) : env.NOTION_WEBHOOK_SECRET;
    if (isEmail && !secret) return authMisconfiguredResponse();
    const rawRes = await readRawBodySafely(request);
    if (!rawRes.ok) return rawRes.response;
    const rawBody = rawRes.raw;
    if (!isEmail && !env.NOTION_WEBHOOK_SECRET) {
      if (env.NOTION_ALLOW_VERIFICATION === 'true' && (!env.NOTION_VERIFICATION_WINDOW_END || Date.now() <= Number(env.NOTION_VERIFICATION_WINDOW_END))) { // N145 owner-opened window
        let p = null;
        try { p = JSON.parse(rawBody); } catch { /* non-fatal: invalid JSON skips verification check */ }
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
    const verifyNotion = ts => verifyNotionSignature({ rawBody, signature: request.headers.get('x-notion-signature'), secret, timestamp: ts });
    const badSig = () => new Response('Invalid webhook signature', { status: 401 });
    const valid = isEmail
      ? await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret })
      : await verifyNotion();
    if (!valid) return badSig();
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return new Response('Expected JSON object', { status: 400 });
    if (!isEmail && (!payload.timestamp || !await verifyNotion(payload.timestamp))) return badSig();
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
      if (typeof payload.type !== 'string' || !/^(page\.(created|updated|properties_updated)|comment\.(created|updated)|database\.(created|updated))$/.test(payload.type)) {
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
        } catch { /* non-fatal: hydration fallback uses webhook summary */ }
      }
      const notionSummary = [payload.task, payload.text, hydratedText, payload.type && notionEntityId ? `${payload.type} (${notionEntityId})` : payload.type]
        .find(value => typeof value === 'string' && value.trim()) ?? `Notion webhook ${eventId}`;
      const task = notionSummary;
      const modeRes = resolveUntrustedMode(extractCommandPrefix(task));
      const replyEntityId = ['page', 'database', 'comment'].includes(payload.entity?.type) && payload.type !== 'page.deleted' ? notionEntityId : null;
      const routeMuse = hasMuseBacking(env) && !isBlockedTarget({ target: 'muse', env, source: 'notion-webhook', isOwner: false }).blocked && /^comment/i.test(String(payload.type || ''));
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
        const shedNot = loadShedResponse(dispatched);
        if (shedNot) return shedNot;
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
    return handleEmailWebhookDispatch({ payload, eventId, emailSenderCheck, env, ctx, state, routePath: path });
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
    // N143: github: reply delivery unimplemented — never set it (would
    // fall through); job completes with no reply delivery instead.
    const replyTarget = null;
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
      const shedGh = loadShedResponse(dispatched);
      if (shedGh) return shedGh;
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

  if (path !== '/webhooks/slack') return null;
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const settings = {
    signingSecret: env.SLACK_SIGNING_SECRET,
    teamId: env.SLACK_TEAM_ID,
    channelId: env.SLACK_CHANNEL_ID,
    appId: env.SLACK_APP_ID,
  };
  if (Object.values(settings).some(value => !value)) return new Response(null, { status: 503 });

  const slackRes = await parseAndVerifySlackEvent(request, { ...settings, botUserId: env.SLACK_BOT_USER_ID || null });
  if (!slackRes.ok) return slackRes.response;
  const event = slackRes.event;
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
      const shedSlk = loadShedResponse(dispatched);
      if (shedSlk) return shedSlk;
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
