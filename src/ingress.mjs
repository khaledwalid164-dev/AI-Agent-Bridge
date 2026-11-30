import { verifySlackEvent } from './slack-ingress.mjs';
import { assertPublicUrl, redactSensitiveText, safeFetch, signAgentCard, timingSafeEqual, verifyBridgeHmac, verifyNotionSignature, verifySlackSignature } from './security.mjs';

const maxBytes = 32768;
const validModes = new Set(['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline']);
const validTargetAgents = new Set(['auto', 'codex', 'gemini', 'goose', 'workers-ai']);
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

function validateTargetAgent(targetAgent) {
  if (targetAgent === undefined || targetAgent === null || targetAgent === '') return null;
  if (typeof targetAgent !== 'string' || !validTargetAgents.has(targetAgent.trim())) {
    throw new Error(`Invalid target_agent: ${targetAgent}`);
  }
  return targetAgent.trim();
}

function validateTaskSize(task) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task must be a non-empty string');
  if (new TextEncoder().encode(task).byteLength > maxBytes) throw new Error('task exceeds 32 KiB limit');
}

function extractCommandPrefix(text) {
  return String(text || '').match(/^\/(code|review|research|council|ops|linear|solo|router|builder-reviewer|parallel-research|autonomous-pipeline)\b/i)?.[1]?.toLowerCase() ?? null;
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
  } catch {
    return { status: 413, error: 'Payload too large' };
  }
  try {
    return { ok: true, raw, data: JSON.parse(raw || '{}') };
  } catch {
    return { status: 400, error: 'Invalid JSON' };
  }
}

function envSecrets(env) {
  return Object.entries(env ?? {})
    .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY/i.test(name) && typeof value === 'string')
    .map(([, value]) => value);
}

function validateReplyTarget(replyTarget) {
  if (replyTarget === undefined || replyTarget === null || replyTarget === '') return null;
  if (typeof replyTarget !== 'string') throw new Error('reply_target must be a string');
  const trimmed = replyTarget.trim();
  if (/^https?:/i.test(trimmed)) return assertPublicUrl(trimmed);
  if (/^(slack:[A-Za-z0-9]+(:\d+\.\d+)?|notion:[A-Za-z0-9-]+|linear:[A-Za-z0-9-]+|\d+\.\d+)$/.test(trimmed)) {
    return trimmed;
  }
  throw new Error('Invalid reply_target format');
}

async function deliverReplyTarget({ env, replyTarget, idempotencyKey, taskSummary, resultSummary, ok, provider }) {
  const statusTag = ok ? 'succeeded' : 'failed';
  if (replyTarget && /^https:/i.test(replyTarget)) {
    try {
      const res = await safeFetch(replyTarget, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotency_key: idempotencyKey, status: statusTag, provider, task: taskSummary, summary: resultSummary }),
      });
      return { delivered: res.ok, channel: 'webhook', status: res.status };
    } catch {
      return { delivered: false, channel: 'webhook' };
    }
  }
  if (replyTarget?.startsWith('notion:') && env.NOTION_TOKEN) {
    const pageId = replyTarget.slice('notion:'.length);
    try {
      const res = await fetch('https://api.notion.com/v1/comments', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.NOTION_TOKEN}`, 'notion-version': '2022-06-28', 'content-type': 'application/json' },
        body: JSON.stringify({ parent: { page_id: pageId }, rich_text: [{ type: 'text', text: { content: `[Bridge ${statusTag}] ${taskSummary}\n${resultSummary}`.slice(0, 1800) } }] }),
      });
      return { delivered: res.ok, channel: 'notion' };
    } catch {
      return { delivered: false, channel: 'notion' };
    }
  }
  if (replyTarget?.startsWith('linear:') && env.LINEAR_API_KEY) {
    const issueId = replyTarget.slice('linear:'.length);
    try {
      const res = await fetch('https://api.linear.app/graphql', {
        method: 'POST',
        headers: { authorization: env.LINEAR_API_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'mutation($issueId:String!,$body:String!){commentCreate(input:{issueId:$issueId,body:$body}){success}}', variables: { issueId, body: `[Bridge ${statusTag}] ${taskSummary}\n\n${resultSummary}` } }),
      });
      return { delivered: res.ok, channel: 'linear' };
    } catch {
      return { delivered: false, channel: 'linear' };
    }
  }
  if (env.SLACK_BOT_TOKEN && ok) {
    let channel = env.SLACK_CHANNEL_ID || 'C0CML04BXS6';
    let threadTs;
    if (replyTarget?.startsWith('slack:')) {
      const [, ch, ts] = replyTarget.split(':');
      if (ch) channel = ch;
      if (ts) threadTs = ts;
    } else if (replyTarget && /^\d+\.\d+$/.test(replyTarget)) {
      threadTs = replyTarget;
    }
    try {
      const slackRes = await fetch('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ channel, ...(threadTs ? { thread_ts: threadTs } : {}), text: `Bridge task: ${taskSummary}\nResult: ${resultSummary}` }),
      });
      const slackJson = await slackRes.json().catch(() => ({}));
      return { delivered: Boolean(slackRes.ok && slackJson?.ok !== false), channel: 'slack' };
    } catch {
      return { delivered: false, channel: 'slack' };
    }
  }
  return { delivered: false, channel: null };
}

async function processTelegramUpdate(update, env, doState) {
  const message = update?.message;
  if (!message || !env.TELEGRAM_ALLOWED_CHAT_ID || String(message.chat?.id ?? '') !== String(env.TELEGRAM_ALLOWED_CHAT_ID)) {
    return;
  }
  let text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text && message.voice?.file_id && env.TELEGRAM_BOT_TOKEN && env.GROQ_API_KEY) {
    const fileMetaRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getFile?file_id=${encodeURIComponent(message.voice.file_id)}`);
    const fileMeta = await fileMetaRes.json().catch(() => null);
    const filePath = fileMeta?.result?.file_path;
    if (filePath) {
      const audioRes = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${filePath}`);
      if (audioRes.ok) {
        const audioBlob = await audioRes.blob();
        const form = new FormData();
        form.append('file', audioBlob, 'voice.ogg');
        form.append('model', 'whisper-large-v3-turbo');
        const groqRes = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.GROQ_API_KEY}` },
          body: form,
        });
        const groqJson = await groqRes.json().catch(() => null);
        text = String(groqJson?.text ?? '').trim();
      }
    }
  }
  if (!text) return;
  const eventId = `tg-${update.update_id ?? message.message_id}`;
  const prefix = extractCommandPrefix(text);
  await doState.dispatchEvent(
    eventId,
    'telegram',
    { task: text, chat_id: message.chat.id, message_id: message.message_id },
    { mode: resolveValidMode(null, prefix), source: 'telegram-voice', task: text },
  );
}

export async function handleIngress(request, env, ctx = null) {
  const url = new URL(request.url);
  const path = url.pathname;
  const state = () => env.BRIDGE_STATE.getByName('project');
  const daemonAuthorized = () => Boolean(env.CF_WEBHOOK_SHARED_SECRET && timingSafeEqual(request.headers.get('authorization') || '', `Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`));

  if (request.method === 'GET' && path === '/health') {
    return Response.json({ ok: true, budget: '$0', a2a: 'v1.0', modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'] });
  }
  if (request.method === 'GET' && path === '/ws/daemon') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    return state().fetch(request);
  }
  if (request.method === 'GET' && path === '/.well-known/jwks.json') {
    if (!env.A2A_JWS_PUBLIC_JWK) return Response.json({ error: 'A2A signing is not configured' }, { status: 503 });
    const jwk = JSON.parse(env.A2A_JWS_PUBLIC_JWK);
    const { d, p, q, dp, dq, qi, oth, ...publicJwk } = jwk;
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
    const full = await state().status();
    if (daemonAuthorized()) return Response.json(full);
    return Response.json({ ok: true, control_mode: full.control_mode ?? 'RUNNING', daemons_connected: full.daemons_connected ?? 0, jobs: full.jobs, dead_letter: full.dead_letter });
  }
  if (request.method === 'POST' && path === '/admin/purge-jobs') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    return Response.json(await state().purgeJobs({ statuses: parsed.data?.statuses, prefixes: parsed.data?.prefixes }));
  }
  if (request.method === 'POST' && path === '/ai/complete') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    if (!env.AI) return Response.json({ error: 'Workers AI binding not configured' }, { status: 503 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    try { validateTaskSize(parsed.data?.task); } catch (err) { return Response.json({ error: err.message }, { status: 400 }); }
    const model = typeof parsed.data?.model === 'string' && parsed.data.model ? parsed.data.model : '@cf/meta/llama-3.1-8b-instruct-fast';
    const aiResult = await env.AI.run(model, { messages: [{ role: 'system', content: 'Follow the user prompt formatting instructions literally and concisely.' }, { role: 'user', content: parsed.data.task }] });
    const text = aiResult?.response ?? aiResult?.result?.response ?? '';
    return text ? Response.json({ ok: true, model, output: String(text) }) : Response.json({ error: 'Workers AI returned empty response' }, { status: 502 });
  }
  if (request.method === 'POST' && path === '/a2a') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ jsonrpc: '2.0', id: null, error: { code: parsed.status === 413 ? -32600 : -32700, message: parsed.error } }, { status: parsed.status });
    const body = parsed.data;
    if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return Response.json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
    }
    if (body.method === 'tasks/send' || body.method === 'message/send') {
      const params = body.params ?? {};
      const key = params.id || params.idempotency_key;
      const text = params.message?.parts?.map(part => part.text ?? '').join('\n') || params.task || '';
      if (typeof key !== 'string' || !key) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'id is required' } }, { status: 400 });
      }
      let mode;
      let targetAgent;
      let replyTarget;
      try {
        validateTaskSize(text);
        mode = resolveValidMode(params.mode, extractCommandPrefix(text));
        targetAgent = validateTargetAgent(params.target_agent);
        replyTarget = validateReplyTarget(params.reply_target);
      } catch (err) {
        return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: err.message } }, { status: 400 });
      }
      const result = await state().dispatchEvent(key, 'a2a', { task: text, target_agent: targetAgent, reply_target: replyTarget }, { mode, source: 'a2a', ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}) });
      if (result?.conflict) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Idempotency conflict' } }, { status: 409 });
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: { id: key, status: { state: result.status }, deduplicated: result.deduplicated } });
    }
    if (body.method === 'tasks/get') {
      const key = body.params?.id || body.params?.idempotency_key;
      if (typeof key !== 'string' || !key) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32602, message: 'id is required' } }, { status: 400 });
      const job = await state().jobStatus(key);
      if (!job) return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32004, message: 'Task not found' } }, { status: 404 });
      return Response.json({ jsonrpc: '2.0', id: body.id ?? null, result: job });
    }
    return Response.json({ jsonrpc: '2.0', id: body.id ?? null, error: { code: -32601, message: 'Method not found' } });
  }
  if (request.method === 'POST' && path === '/jobs/status') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key) return Response.json({ error: 'idempotency_key is required' }, { status: 400 });
    const job = await state().jobStatus(body.idempotency_key);
    return job ? Response.json({ job }) : Response.json({ error: 'Job not found' }, { status: 404 });
  }
  if (request.method === 'POST' && path === '/jobs/claim-next') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const targetAgent = parsed.data?.target_agent;
    const job = targetAgent
      ? await state().claimNextJob({ targetAgent })
      : await state().claimNextJob();
    return Response.json({ job });
  }
  if (request.method === 'POST' && path === '/jobs/complete') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const body = parsed.data;
    if (typeof body?.idempotency_key !== 'string' || !body.idempotency_key || typeof body.ok !== 'boolean') {
      return Response.json({ error: 'idempotency_key and boolean ok are required' }, { status: 400 });
    }
    const result = await state().completeJob(body.idempotency_key, {
      ok: body.ok,
      blocked: body.blocked === true,
      output: body.output ?? '',
      error: body.error ?? '',
      provider: body.provider ?? null,
      lease_token: body.lease_token ?? null,
      latency_ms: body.latency_ms ?? null,
    });
    if (!result.updated) {
      return Response.json({ error: result.stale_lease ? 'Stale lease token; job was reclaimed' : 'Job is missing or not running', stale_lease: Boolean(result.stale_lease) }, { status: 409 });
    }
    const secrets = envSecrets(env);
    const rawTask = result.task ?? body.task ?? body.idempotency_key;
    const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), secrets).slice(0, 180);
    const resultSummary = redactSensitiveText(String(body.ok ? (body.output ?? '') : (body.error ?? '')).replace(/[\r\n]+/g, ' '), secrets).slice(0, 240);
    const replyStatus = await deliverReplyTarget({
      env,
      replyTarget: result.reply_target ?? null,
      idempotencyKey: body.idempotency_key,
      taskSummary,
      resultSummary,
      ok: body.ok,
      provider: body.provider ?? null,
    });
    const { task: _storedTask, reply_target: _replyTarget, ...publicResult } = result;
    return Response.json({
      ...publicResult,
      ...(env.SLACK_BOT_TOKEN ? { slack_notified: replyStatus.channel === 'slack' ? replyStatus.delivered : false } : {}),
      ...(replyStatus.channel && replyStatus.channel !== 'slack' ? { reply_delivery: replyStatus } : {}),
    });
  }
  if (request.method === 'POST' && path === '/hitl/request') {
    if (!daemonAuthorized()) return new Response('Unauthorized', { status: 401 });
    if (!env.SLACK_BOT_TOKEN) return Response.json({ error: 'SLACK_BOT_TOKEN is required for HITL approvals' }, { status: 503 });
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: parsed.status });
    const { job_key, action, summary = '' } = parsed.data;
    if (typeof job_key !== 'string' || !job_key || typeof action !== 'string' || !action) {
      return Response.json({ error: 'job_key and action are required' }, { status: 400 });
    }
    const approvalId = crypto.randomUUID();
    const channel = env.SLACK_CHANNEL_ID || 'C0CML04BXS6';
    const safeSummary = redactSensitiveText(String(summary || action), envSecrets(env)).slice(0, 500);
    const slackRes = await fetch('https://slack.com/api/chat.postMessage', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        channel,
        text: `Approval requested for job ${job_key}: ${action}`,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `*HITL Approval Needed* (\`${job_key}\`)\nAction: *${action}*\n${safeSummary}` } },
          {
            type: 'actions',
            elements: [
              { type: 'button', text: { type: 'plain_text', text: 'Approve' }, style: 'primary', action_id: 'bridge_hitl_approve', value: approvalId },
              { type: 'button', text: { type: 'plain_text', text: 'Reject' }, style: 'danger', action_id: 'bridge_hitl_reject', value: approvalId },
            ],
          },
        ],
      }),
    });
    const slackJson = await slackRes.json().catch(() => ({}));
    if (!slackRes.ok || !slackJson?.ok || !slackJson.ts) {
      return Response.json({ error: 'Failed to post Slack approval message' }, { status: 502 });
    }
    return Response.json(await state().createApproval({ approvalId, jobKey: job_key, action, channel: slackJson.channel ?? channel, messageTs: slackJson.ts }));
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
    const act = actionPayload?.actions?.[0];
    const approvalId = act?.value;
    if (!approvalId || !['bridge_hitl_approve', 'bridge_hitl_reject'].includes(act?.action_id)) {
      return new Response(null, { status: 200 });
    }
    const nextStatus = act.action_id === 'bridge_hitl_approve' ? 'APPROVED' : 'REJECTED';
    const decidedBy = actionPayload.user?.username || actionPayload.user?.id || 'slack-user';
    const resolved = await state().resolveApproval(approvalId, { status: nextStatus, decidedBy });
    if (resolved && env.SLACK_BOT_TOKEN && resolved.channel && resolved.message_ts) {
      await fetch('https://slack.com/api/chat.update', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          channel: resolved.channel,
          ts: resolved.message_ts,
          text: `HITL ${nextStatus} by ${decidedBy} for job ${resolved.job_key}`,
          blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*HITL ${nextStatus}* by \`${decidedBy}\` for job \`${resolved.job_key}\` (${resolved.action})` } }],
        }),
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
    const task = processTelegramUpdate(parsed.data, env, state());
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(task);
    else await task;
    return Response.json({ ok: true });
  }
  if (request.method === 'POST' && path === '/email/release') {
    let rawBody;
    try { rawBody = await readBoundedBody(request); } catch { return new Response('Payload too large', { status: 413 }); }
    const hmacValid = await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret: env.CF_WEBHOOK_SHARED_SECRET });
    if (!daemonAuthorized() && !hmacValid) return new Response('Unauthorized', { status: 401 });
    let body;
    try { body = JSON.parse(rawBody || '{}'); } catch { return Response.json({ error: 'Invalid JSON' }, { status: 400 }); }
    if (typeof body?.lease_id !== 'string' || !body.lease_id) return Response.json({ error: 'lease_id is required' }, { status: 400 });
    return Response.json(await state().releaseEmail(body.lease_id, { ok: body.ok !== false, messageId: body.message_id ?? null, rateLimited: Boolean(body.rate_limited) }));
  }
  if (request.method === 'POST' && (path === '/inbox' || path === '/email/route')) {
    let rawBody;
    try { rawBody = await readBoundedBody(request); } catch { return new Response('Payload too large', { status: 413 }); }
    const ts = request.headers.get('x-bridge-timestamp');
    if (!await verifyBridgeHmac({ rawBody, timestamp: ts, signature: request.headers.get('x-bridge-signature'), secret: env.CF_WEBHOOK_SHARED_SECRET })) {
      return new Response('Invalid signature', { status: 401 });
    }
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    if (path === '/email/route') {
      const lease = await state().routeEmail();
      return lease ? Response.json(lease) : Response.json({ error: 'providers unavailable' }, { status: 429 });
    }
    const key = payload.idempotency_key || payload.message_id;
    if (!key) return new Response('Missing idempotency key', { status: 400 });
    const text = String(payload.task || payload.text || '');
    const prefix = extractCommandPrefix(text);
    let mode;
    let targetAgent;
    let replyTarget;
    try {
      validateTaskSize(text);
      mode = resolveValidMode(payload.mode, prefix);
      targetAgent = validateTargetAgent(payload.target_agent);
      replyTarget = validateReplyTarget(payload.reply_target);
    } catch (err) {
      return Response.json({ error: err.message }, { status: 400 });
    }
    const decision = { mode, source: prefix ? 'prefix-rule' : (payload.mode ? 'explicit-mode' : 'default'), task: text, ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}) };
    const result = await state().dispatchEvent(key, 'inbox', payload, decision);
    if (result.blocked) return Response.json({ error: 'Bridge control mode is STOPPED' }, { status: 503 });
    if (result.conflict) return Response.json({ error: 'Idempotency key was already used for a different task' }, { status: 409 });
    return Response.json({ ok: true, idempotency_key: key, status: result.status, deduplicated: result.deduplicated, decision });
  }
  if (request.method === 'POST' && path === '/webhooks/linear') {
    if (!env.LINEAR_WEBHOOK_SECRET) return new Response('Linear webhook is not configured', { status: 401 });
    let raw;
    try { raw = await readBoundedBody(request); } catch { return new Response('Payload too large', { status: 413 }); }
    let payload;
    try { payload = JSON.parse(raw); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const timestamp = Number(payload.webhookTimestamp ?? request.headers.get('linear-timestamp'));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const timestampSeconds = timestamp > 1e12 ? Math.floor(timestamp / 1000) : timestamp;
    if (!Number.isFinite(timestampSeconds) || Math.abs(nowSeconds - timestampSeconds) > 60) return new Response('Stale webhook', { status: 401 });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.LINEAR_WEBHOOK_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
    const expected = [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!timingSafeEqual(expected, request.headers.get('linear-signature') || '')) return new Response('Invalid signature', { status: 401 });
    const delivery = request.headers.get('linear-delivery');
    if (!delivery) return new Response('Missing delivery', { status: 400 });
    const doState = state();
    const claimed = await doState.claimEvent(delivery, 'linear');
    if (claimed && typeof doState.dispatchEvent === 'function') {
      const task = String(payload.task || payload.data?.title || payload.action || 'Linear webhook event');
      const prefix = extractCommandPrefix(task);
      const issueId = payload.data?.id ? `linear:${payload.data.id}` : null;
      await doState.dispatchEvent(delivery, 'linear', { ...payload, task }, { mode: resolveValidMode(null, prefix), source: 'linear-webhook', task, ...(issueId ? { reply_target: issueId } : {}) });
    }
    return Response.json({ ok: true, deduplicated: !claimed });
  }
  if (request.method === 'POST' && path === '/mcp') {
    const auth = request.headers.get('authorization') || '';
    if (!env.CF_WEBHOOK_SHARED_SECRET || !timingSafeEqual(auth, `Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`)) return new Response('Unauthorized', { status: 401 });
    if (request.headers.get('accept') && !request.headers.get('accept').includes('application/json') && !request.headers.get('accept').includes('text/event-stream')) {
      return new Response('Unsupported Accept header', { status: 406 });
    }
    const parsed = await readJsonBounded(request);
    if (!parsed.ok) return Response.json({ jsonrpc: '2.0', id: null, error: { code: parsed.status === 413 ? -32600 : -32700, message: parsed.error } }, { status: parsed.status === 413 ? 413 : 400 });
    const body = parsed.data;
    if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return Response.json({ jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }, { status: 400 });
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    let result;
    if (body.method === 'initialize') {
      const supported = ['2026-07-28', '2025-03-26'];
      const protocolVersion = supported.includes(body.params?.protocolVersion) ? body.params.protocolVersion : '2025-03-26';
      result = { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ai-agent-bridge', version: '3.0.0' } };
    } else if (body.method === 'tools/list') {
      result = {
        tools: [
          { name: 'bridge_status', description: 'Read the BridgeState status dashboard.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
          {
            name: 'bridge_dispatch',
            description: 'Enqueue an authorized task in BridgeState.',
            inputSchema: {
              type: 'object',
              properties: {
                idempotency_key: { type: 'string' },
                task: { type: 'string' },
                mode: { type: 'string', enum: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'] },
                target_agent: { type: 'string', enum: ['auto', 'codex', 'gemini', 'goose', 'workers-ai'] },
                reply_target: { type: 'string' },
              },
              required: ['idempotency_key', 'task'],
              additionalProperties: false,
            },
          },
          { name: 'bridge_email_route', description: 'Lease the least-utilized available email provider.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
          {
            name: 'bridge_email_release',
            description: 'Release a leased email provider slot and optionally record send completion.',
            inputSchema: {
              type: 'object',
              properties: { lease_id: { type: 'string' }, ok: { type: 'boolean' }, message_id: { type: 'string' }, rate_limited: { type: 'boolean' } },
              required: ['lease_id'],
              additionalProperties: false,
            },
          },
          { name: 'bridge_job_status', description: 'Read the exact status and result for one dispatched job.', inputSchema: { type: 'object', properties: { idempotency_key: { type: 'string' } }, required: ['idempotency_key'], additionalProperties: false } },
          { name: 'bridge_job_result', description: 'Read the exact completion output, provider, and error for one dispatched job.', inputSchema: { type: 'object', properties: { idempotency_key: { type: 'string' } }, required: ['idempotency_key'], additionalProperties: false } },
          {
            name: 'bridge_jobs_list',
            description: 'List recent jobs optionally filtered by status.',
            inputSchema: {
              type: 'object',
              properties: { status: { type: 'string', enum: ['queued', 'running', 'retry_wait', 'succeeded', 'dead_letter'] }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
              additionalProperties: false,
            },
          },
          {
            name: 'bridge_control',
            description: 'Read or update the BridgeState emergency control mode (RUNNING, PAUSED, STOPPED).',
            inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['RUNNING', 'PAUSED', 'STOPPED'] } }, additionalProperties: false },
          },
        ],
      };
    } else if (body.method === 'tools/call') {
      const name = body.params?.name;
      const args = body.params?.arguments ?? {};
      let value;
      try {
        if (name === 'bridge_status') value = await state().status();
        else if (name === 'bridge_email_route') value = await state().routeEmail() ?? { error: 'providers unavailable' };
        else if (name === 'bridge_email_release') {
          if (typeof args.lease_id !== 'string' || !args.lease_id) throw new Error('lease_id is required');
          value = await state().releaseEmail(args.lease_id, { ok: args.ok !== false, messageId: args.message_id ?? null, rateLimited: Boolean(args.rate_limited) });
          if (!value.released) value = { error: 'Lease not found or already released' };
        } else if (name === 'bridge_job_status' || name === 'bridge_job_result') {
          if (typeof args.idempotency_key !== 'string' || !args.idempotency_key) throw new Error('idempotency_key is required');
          value = await state().jobStatus(args.idempotency_key) ?? { error: 'Job not found' };
        } else if (name === 'bridge_jobs_list') {
          value = { jobs: await state().listJobs({ status: args.status ?? null, limit: args.limit ?? 20 }) };
        } else if (name === 'bridge_control') {
          value = args.mode ? await state().setControlMode(args.mode) : { mode: await state().controlMode() };
        } else if (name === 'bridge_dispatch') {
          if (typeof args.idempotency_key !== 'string' || !args.idempotency_key) throw new Error('idempotency_key is required');
          validateTaskSize(args.task);
          const mode = resolveValidMode(args.mode, extractCommandPrefix(args.task));
          const replyTarget = validateReplyTarget(args.reply_target);
          const targetAgent = validateTargetAgent(args.target_agent);
          value = await state().dispatchEvent(
            args.idempotency_key,
            'mcp',
            { task: args.task, ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}) },
            { mode, source: 'mcp', ...(targetAgent ? { target_agent: targetAgent } : {}), ...(replyTarget ? { reply_target: replyTarget } : {}) },
          );
          if (value?.blocked) value = { error: 'Bridge control mode is STOPPED' };
        } else return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'Unknown tool' } }, { status: 200 });
      } catch (error) {
        value = { error: error.message };
      }
      result = { content: [{ type: 'text', text: JSON.stringify(value) }], isError: Boolean(value?.error || value?.conflict) };
    } else return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }, { status: 200 });
    if (body.id === undefined) return new Response(null, { status: 202 });
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  }
  if (path === '/webhooks/email' || path === '/webhooks/notion') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    let rawBody;
    try { rawBody = await readBoundedBody(request); } catch { return new Response('Payload too large', { status: 413 }); }
    const isEmail = path.endsWith('/email');
    if (!isEmail && !env.NOTION_WEBHOOK_SECRET) {
      if (env.NOTION_ALLOW_VERIFICATION === 'true') {
        try {
          const p = JSON.parse(rawBody);
          if (typeof p?.verification_token === 'string') return Response.json({ ok: true, verification_received: true });
        } catch {}
      }
      return new Response('Notion webhook secret is not configured', { status: 503 });
    }
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const secret = isEmail ? env.CF_WEBHOOK_SHARED_SECRET : env.NOTION_WEBHOOK_SECRET;
    const valid = isEmail
      ? await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret })
      : await verifyNotionSignature({ rawBody, signature: request.headers.get('x-notion-signature'), secret, timestamp: payload?.timestamp ?? request.headers.get('x-notion-timestamp') });
    if (!valid) return new Response('Invalid webhook signature', { status: 401 });
    const eventId = isEmail ? payload.message_id : payload.id;
    if (typeof eventId !== 'string' || !eventId) return new Response('Missing event ID', { status: 400 });
    try {
      const doState = state();
      const claimed = await doState.claimEvent(eventId, isEmail ? 'email' : 'notion');
      if (claimed && typeof doState.dispatchEvent === 'function') {
        const text = String(payload.task || payload.text || payload.subject || payload.type || `${isEmail ? 'Email' : 'Notion'} webhook ${eventId}`);
        const prefix = extractCommandPrefix(text);
        const notionPage = !isEmail && payload.entity?.id ? `notion:${payload.entity.id}` : null;
        await doState.dispatchEvent(
          eventId,
          isEmail ? 'email' : 'notion',
          { ...payload, task: text },
          { mode: resolveValidMode(null, prefix), source: isEmail ? 'email-webhook' : 'notion-webhook', task: text, ...(notionPage ? { reply_target: notionPage } : {}) },
        );
      }
      return Response.json(claimed ? { ok: true, event_id: eventId } : { ok: true, deduped: true });
    } catch (error) {
      console.error('webhook_state_failure', { route: path, name: error?.name ?? 'Error' });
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
    }, settings);
  } catch {
    return new Response(null, { status: 400 });
  }
  if (event.kind === 'challenge') return Response.json({ challenge: event.challenge });
  if (event.kind === 'ignored') return new Response(null, { status: 200 });

  try {
    const doState = state();
    const recorded = await doState.recordSlackEvent(event);
    if (recorded && typeof doState.dispatchEvent === 'function' && event.text?.trim()) {
      const prefix = extractCommandPrefix(event.text);
      await doState.dispatchEvent(
        event.eventId,
        'slack',
        { task: event.text, slackUserId: event.slackUserId, threadTimestamp: event.threadTimestamp },
        { mode: resolveValidMode(null, prefix), source: 'slack-webhook', task: event.text, reply_target: event.threadTimestamp },
      );
    }
    return new Response(null, { status: 200 });
  } catch {
    return new Response(null, { status: 503 });
  }
}

