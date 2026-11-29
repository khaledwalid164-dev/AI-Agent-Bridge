import { verifySlackEvent } from './slack-ingress.mjs';
import { verifyBridgeHmac, verifyNotionSignature, timingSafeEqual } from './security.mjs';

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
  const state = () => env.BRIDGE_STATE.getByName('project');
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
  if(request.method==='GET'&&path==='/status'){return Response.json(await state().status());}
  if(request.method==='POST'&&(path==='/inbox'||path==='/email/route')){
    const rawBody=await request.text(); const ts=request.headers.get('x-bridge-timestamp');
    if(!await verifyBridgeHmac({rawBody,timestamp:ts,signature:request.headers.get('x-bridge-signature'),secret:env.CF_WEBHOOK_SHARED_SECRET}))return new Response('Invalid signature',{status:401});
    let payload;try{payload=JSON.parse(rawBody)}catch{return new Response('Invalid JSON',{status:400})}
    if(path==='/email/route'){const lease=await state().routeEmail();return lease?Response.json(lease):Response.json({error:'providers unavailable'},{status:429})}
    const key=payload.idempotency_key||payload.message_id;if(!key)return new Response('Missing idempotency key',{status:400});
    const text=String(payload.task||payload.text||'');const prefix=text.match(/^\/(code|review|research|council|ops|linear)\b/i)?.[1]?.toLowerCase();
    const decision={mode:prefix||'router',source:'prefix-rule',task:text};
    const claimed=await state().claimEvent(key,'inbox');
    if(!claimed)return Response.json({ok:true,deduplicated:true});
    const result=await state().enqueue(key,payload,decision);
    return Response.json({ok:true,status:result.status,deduplicated:false,decision});
  }
  if(request.method==='POST'&&path==='/webhooks/linear'){
    const raw=await request.text();const ts=Number(request.headers.get('linear-timestamp'));const now=Math.floor(Date.now()/1000);
    if(!Number.isFinite(ts)||Math.abs(now-ts)>60)return new Response('Stale webhook',{status:401});
    if(!env.LINEAR_WEBHOOK_SECRET)return new Response('Linear webhook is not configured',{status:401});
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINEAR_WEBHOOK_SECRET||''),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const mac=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(raw)));const expected=[...mac].map(b=>b.toString(16).padStart(2,'0')).join('');
    if(!timingSafeEqual(expected,request.headers.get('linear-signature')||''))return new Response('Invalid signature',{status:401});
    const delivery=request.headers.get('linear-delivery');if(!delivery)return new Response('Missing delivery',{status:400});
    return Response.json({ok:true,deduplicated:!(await state().claimEvent(delivery,'linear'))});
  }
  if(request.method==='POST'&&path==='/mcp'){
    const auth=request.headers.get('authorization')||'';if(!env.CF_WEBHOOK_SHARED_SECRET||!timingSafeEqual(auth,`Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`))return new Response('Unauthorized',{status:401});
    const body=await request.json();if(body.method==='tools/list')return Response.json({jsonrpc:'2.0',id:body.id,result:{tools:[{name:'bridge_status'},{name:'bridge_dispatch'},{name:'bridge_email_route'}]}});
    return Response.json({jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Method not implemented'}});
  }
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
