import { extractCommandPrefix, readRawBodySafely, resolveUntrustedMode, validateTaskSize } from './ingress-helpers.mjs';
import { scheduleCloudExecutionIfEligible } from './mcp.mjs';
import { verifySlackEvent } from './slack-ingress.mjs';
import { evaluateTaskPolicy } from './task-taxonomy.mjs';

// Split-brain governance guard: consults TASK_TAXONOMY / evaluateTaskPolicy so
// blocked targets (muse, hex) stay hard-blocked even if legacy env vars
// (e.g. MUSE_WEBHOOK_URL, HEX_ENABLED) are set. On owner Telegram commands,
// explicit exact-'1' MUSE_ENABLED opt-in is honored when not policy-locked.
export function isBlockedTarget({
  target = null,
  env = {},
  taskClass = 'fast_chat',
  isOwner = true,
  consensus = false,
  source = null,
  optedIn = false,
  humanApproved = false,
} = {}) {
  const normTarget = String(target ?? '').trim().toLowerCase();
  if (!normTarget) return { blocked: false, reason: null };
  const policyEval = evaluateTaskPolicy(consensus ? 'external_review_consensus' : taskClass, {
    target: normTarget,
    isOwner,
    optedIn: optedIn === true,
    humanApproved: humanApproved === true,
  });
  if (policyEval.allowed) return { blocked: false, reason: null };
  if (normTarget === 'muse' && source === 'telegram' && isOwner && env?.MUSE_ENABLED === '1' && env?.MUSE_POLICY_LOCKED !== '1') {
    return { blocked: false, reason: null };
  }
  return { blocked: true, reason: policyEval.reason || 'target_blocked_by_policy' };
}

// DO-03: Surface DO load-shedding as HTTP 503 + Retry-After on /a2a and webhooks
// so upstream callers retry safely instead of treating dropped events as 200 OK.
export function loadShedResponse(dispatched, { jsonrpcId = undefined } = {}) {
  if (!dispatched?.load_shed) return null;
  const retryAfter = String(Math.max(1, Number(dispatched.retry_after_sec) || 30));
  if (jsonrpcId !== undefined) {
    return Response.json(
      { jsonrpc: '2.0', id: jsonrpcId, error: { code: -32002, message: 'Service Unavailable: load_shed' } },
      { status: 503, headers: { 'retry-after': retryAfter } },
    );
  }
  return Response.json(
    { error: 'LOAD_SHED', reason: dispatched.reason ?? 'load_shed', retry_after_sec: Number(retryAfter) },
    { status: 503, headers: { 'retry-after': retryAfter } },
  );
}

// DO-03 + DO-07: /webhooks/email validation, email:-prefixed idempotency key, and load-shed 503.
export async function handleEmailWebhookDispatch({ payload, eventId, emailSenderCheck, env, ctx, state, routePath }) {
  try {
    const doState = state();
    if (typeof doState.dispatchEvent !== 'function') return new Response('State unavailable', { status: 503 });
    const text = String(payload.task || payload.text || payload.subject || payload.type || `Email webhook ${eventId}`);
    try {
      validateTaskSize(text);
    } catch (err) {
      return Response.json({ error: err.message }, { status: 400 });
    }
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
      emailReplayKey,
      'email',
      { correlation_id: eventId, task: text },
      decision,
      { replay: { source: 'email', id: emailReplayKey } },
    );
    const shed = loadShedResponse(dispatched);
    if (shed) return shed;
    if (dispatched.blocked) return new Response('Bridge stopped', { status: 503, headers: { 'retry-after': '30' } });
    if (dispatched.queue_full) return Response.json({ error: 'queue_full', retry_after_sec: 30 }, { status: 429, headers: { 'retry-after': '30' } });
    if (dispatched.conflict) return Response.json({ error: 'event_conflict' }, { status: 409 });
    const pending = scheduleCloudExecutionIfEligible({ env, ctx, state, key: emailReplayKey, decision, dispatchResult: dispatched });
    if (!ctx?.waitUntil) await pending;
    if (!dispatched.deduplicated && emailSenderCheck.authorized) {
      const rawChannel = String(payload.provider || (payload.sender === 'outlook' ? 'outlook' : 'gmail')).toLowerCase();
      const channel = rawChannel === 'outlook' ? 'outlook' : 'gmail';
      await doState.recordCrossChannelActivity?.({
        channel,
        source: 'email-webhook',
        user_id: String(emailSenderCheck.sender || eventId),
        text,
        event_id: emailReplayKey,
      });
    }
    return Response.json(dispatched.deduplicated ? { ok: true, deduped: true } : { ok: true, event_id: eventId });
  } catch (error) {
    console.error('webhook_state_failure', { route: routePath, name: error?.name ?? 'Error' });
    return new Response('State unavailable', { status: 503 });
  }
}

// DO-12: Distinguish oversized payloads (413) and invalid Slack signatures (401)
// from malformed/out-of-scope payloads (400).
export async function parseAndVerifySlackEvent(request, settings) {
  const rawRes = await readRawBodySafely(request);
  if (!rawRes.ok) return { ok: false, response: rawRes.response };
  try {
    const event = await verifySlackEvent({
      raw: rawRes.raw,
      timestamp: request.headers.get('x-slack-request-timestamp'),
      signature: request.headers.get('x-slack-signature'),
    }, settings);
    return { ok: true, event };
  } catch (err) {
    const msg = String(err?.message ?? '');
    if (/exceeds size limit|too large/i.test(msg)) {
      return { ok: false, response: new Response('Payload too large', { status: 413 }) };
    }
    if (/Invalid Slack request authentication/i.test(msg)) {
      return { ok: false, response: new Response('Invalid signature', { status: 401 }) };
    }
    return { ok: false, response: new Response(null, { status: 400 }) };
  }
}
