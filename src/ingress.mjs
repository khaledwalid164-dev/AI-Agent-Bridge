import { verifySlackEvent } from './slack-ingress.mjs';
import { verifyBridgeHmac, verifyNotionSignature } from './security.mjs';

const maxBytes = 32768;

async function readBoundedBody(request) {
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
      if (size > maxBytes) throw new Error('Slack request exceeds size limit');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function handleIngress(request, env) {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/health') return Response.json({ ok: true, budget: '$0', a2a: 'v1.0', modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'] });
  if (request.method === 'GET' && path === '/.well-known/agent-card.json') return Response.json({
    name: 'AI-Agent-Bridge', description: 'Authenticated event-driven agent bridge.', version: '1.0.0',
    supportedInterfaces: [{ url: `${new URL(request.url).origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    provider: { organization: 'AI-Agent-Bridge', url: 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge' },
    capabilities: { streaming: false, pushNotifications: false, extensions: [] },
    securitySchemes: {}, securityRequirements: [],
    defaultInputModes: ['application/json'], defaultOutputModes: ['application/json'],
    skills: [{ id: 'route_event', name: 'Route Bridge Event', description: 'Routes authenticated bridge events.', tags: ['webhooks', 'routing'], examples: [], inputModes: ['application/json'], outputModes: ['application/json'], securityRequirements: [] }],
  });
  if (path === '/webhooks/email' || path === '/webhooks/notion') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const rawBody = await request.text();
    const secret = path.endsWith('/email') ? env.CF_WEBHOOK_SHARED_SECRET : env.NOTION_WEBHOOK_SECRET;
    const valid = path.endsWith('/email')
      ? await verifyBridgeHmac({ rawBody, timestamp: request.headers.get('x-bridge-timestamp'), signature: request.headers.get('x-bridge-signature'), secret })
      : await verifyNotionSignature({ rawBody, signature: request.headers.get('x-notion-signature'), secret });
    if (!valid) return new Response('Invalid webhook signature', { status: 401 });
    let payload;
    try { payload = JSON.parse(rawBody); } catch { return new Response('Invalid JSON', { status: 400 }); }
    const eventId = path.endsWith('/email') ? payload.message_id : payload.id;
    if (typeof eventId !== 'string' || !eventId) return new Response('Missing event ID', { status: 400 });
    try {
      const state = env.BRIDGE_STATE.getByName('project');
      const claimed = await state.claimEvent(eventId, path.endsWith('/email') ? 'email' : 'notion');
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
    const state = env.BRIDGE_STATE.getByName('project');
    await state.recordSlackEvent(event);
    return new Response(null, { status: 200 });
  } catch {
    return new Response(null, { status: 503 });
  }
}
