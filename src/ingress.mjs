import { verifySlackEvent } from './slack-ingress.mjs';
import { verifyBridgeHmac, verifyNotionSignature, timingSafeEqual } from './security.mjs';

const maxBytes = 32768;
const maxTaskBytes = 16 * 1024;
const dispatchModes = ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'];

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
  const daemonAuthorized = () => Boolean(env.CF_WEBHOOK_SHARED_SECRET && timingSafeEqual(request.headers.get('authorization') || '', `Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`));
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
  if(request.method==='POST'&&path==='/jobs/status'){
    if(!daemonAuthorized())return new Response('Unauthorized',{status:401});
    let body;try{body=await request.json()}catch{return Response.json({error:'Invalid JSON'},{status:400})}
    if(typeof body?.idempotency_key!=='string'||!body.idempotency_key)return Response.json({error:'idempotency_key is required'},{status:400});
    const job=await state().jobStatus(body.idempotency_key);
    return job?Response.json({job}):Response.json({error:'Job not found'},{status:404});
  }
  if(request.method==='POST'&&path==='/jobs/claim-next'){
    if(!daemonAuthorized())return new Response('Unauthorized',{status:401});
    return Response.json({job:await state().claimNextJob()});
  }
  if(request.method==='POST'&&path==='/jobs/complete'){
    if(!daemonAuthorized())return new Response('Unauthorized',{status:401});
    let body;try{body=await request.json()}catch{return Response.json({error:'Invalid JSON'},{status:400})}
    if(typeof body?.idempotency_key!=='string'||!body.idempotency_key||typeof body.ok!=='boolean'||(body.blocked!==undefined&&typeof body.blocked!=='boolean'))return Response.json({error:'idempotency_key, boolean ok, and optional boolean blocked are required'},{status:400});
    const result=await state().completeJob(body.idempotency_key,{ok:body.ok,blocked:body.blocked??false,output:body.output??'',error:body.error??'',provider:body.provider??null,claim_token:body.claim_token??null});
    if(!result.updated)return Response.json({error:'Job is missing or not running'},{status:409});
    if(body.ok&&env.SLACK_BOT_TOKEN){
      const task=(body.task??body.idempotency_key).toString().replace(/[\r\n]+/g,' ').slice(0,180);
      const summary=String(body.output??'').replace(/[\r\n]+/g,' ').slice(0,240);
      await fetch('https://slack.com/api/chat.postMessage',{method:'POST',headers:{authorization:`Bearer ${env.SLACK_BOT_TOKEN}`,'content-type':'application/json'},body:JSON.stringify({channel:env.SLACK_CHANNEL_ID||'C0CML04BXS6',text:`Bridge task: ${task}\nResult: ${summary}`})}).catch(()=>{});
    }
    return Response.json(result);
  }
  if(request.method==='POST'&&(path==='/inbox'||path==='/email/route')){
    const rawBody=await request.text(); const ts=request.headers.get('x-bridge-timestamp');
    if(!await verifyBridgeHmac({rawBody,timestamp:ts,signature:request.headers.get('x-bridge-signature'),secret:env.CF_WEBHOOK_SHARED_SECRET}))return new Response('Invalid signature',{status:401});
    let payload;try{payload=JSON.parse(rawBody)}catch{return new Response('Invalid JSON',{status:400})}
    if(path==='/email/route'){const lease=await state().routeEmail();return lease?Response.json(lease):Response.json({error:'providers unavailable'},{status:429})}
    const key=payload.idempotency_key||payload.message_id;if(!key)return new Response('Missing idempotency key',{status:400});
    const text=String(payload.task||payload.text||'');const prefix=text.match(/^\/(code|review|research|council|ops|linear)\b/i)?.[1]?.toLowerCase();
    const decision={mode:prefix||'router',source:'prefix-rule',task:text};
    const result=await state().dispatchEvent(key,'inbox',payload,decision);
    if(result.conflict)return Response.json({error:'Idempotency key was already used for a different task'}, {status:409});
    return Response.json({ok:true,status:result.status,deduplicated:result.deduplicated,decision});
  }
  if(request.method==='POST'&&path==='/webhooks/linear'){
    if(!env.LINEAR_WEBHOOK_SECRET)return new Response('Linear webhook is not configured',{status:401});
    const raw=await request.text();let payload;try{payload=JSON.parse(raw)}catch{return new Response('Invalid JSON',{status:400})}
    const timestamp=Number(payload.webhookTimestamp??request.headers.get('linear-timestamp'));
    const nowSeconds=Math.floor(Date.now()/1000);
    const timestampSeconds=timestamp>1e12?Math.floor(timestamp/1000):timestamp;
    if(!Number.isFinite(timestampSeconds)||Math.abs(nowSeconds-timestampSeconds)>60)return new Response('Stale webhook',{status:401});
    const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(env.LINEAR_WEBHOOK_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const mac=new Uint8Array(await crypto.subtle.sign('HMAC',key,new TextEncoder().encode(raw)));const expected=[...mac].map(b=>b.toString(16).padStart(2,'0')).join('');
    if(!timingSafeEqual(expected,request.headers.get('linear-signature')||''))return new Response('Invalid signature',{status:401});
    const delivery=request.headers.get('linear-delivery');if(!delivery)return new Response('Missing delivery',{status:400});
    return Response.json({ok:true,deduplicated:!(await state().claimEvent(delivery,'linear'))});
  }
  if(request.method==='POST'&&path==='/mcp'){
    const auth=request.headers.get('authorization')||'';if(!env.CF_WEBHOOK_SHARED_SECRET||!timingSafeEqual(auth,`Bearer ${env.CF_WEBHOOK_SHARED_SECRET}`))return new Response('Unauthorized',{status:401});
    if(request.headers.get('accept')&&!request.headers.get('accept').includes('application/json')&&!request.headers.get('accept').includes('text/event-stream'))return new Response('Unsupported Accept header',{status:406});
    let body;try{body=await request.json()}catch{return Response.json({jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}},{status:400})}
    if(body?.jsonrpc!=='2.0'||typeof body.method!=='string')return Response.json({jsonrpc:'2.0',id:body?.id??null,error:{code:-32600,message:'Invalid Request'}},{status:400});
    if(body.method==='notifications/initialized')return new Response(null,{status:202});
    let result;
    if(body.method==='initialize'){
      const supported=['2026-07-28','2025-03-26'];const protocolVersion=supported.includes(body.params?.protocolVersion)?body.params.protocolVersion:'2025-03-26';
      result={protocolVersion,capabilities:{tools:{}},serverInfo:{name:'ai-agent-bridge',version:'2.0.0'}};
    }else if(body.method==='tools/list'){
      result={tools:[
        {name:'bridge_status',description:'Read the BridgeState status dashboard.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
        {name:'bridge_dispatch',description:'Enqueue an authorized task in BridgeState.',inputSchema:{type:'object',properties:{idempotency_key:{type:'string'},task:{type:'string'},mode:{type:'string',enum:['solo','router','council','builder-reviewer','parallel-research','autonomous-pipeline']}},required:['idempotency_key','task'],additionalProperties:false}},
        {name:'bridge_email_route',description:'Lease the least-utilized available email provider for up to five minutes.',inputSchema:{type:'object',properties:{},additionalProperties:false}},\n        {name:'bridge_email_release',description:'Release an email-provider lease when work finishes.',inputSchema:{type:'object',properties:{lease_id:{type:'string',minLength:1}},required:['lease_id'],additionalProperties:false}},
        {name:'bridge_job_status',description:'Read the exact status and result for one dispatched job.',inputSchema:{type:'object',properties:{idempotency_key:{type:'string'}},required:['idempotency_key'],additionalProperties:false}},
      ]};
    }else if(body.method==='tools/call'){
      const name=body.params?.name;const args=body.params?.arguments??{};let value;
      try{
        if(name==='bridge_status')value=await state().status();
        else if(name==='bridge_email_route')value=await state().routeEmail()??{error:'providers unavailable'};\n        else if(name==='bridge_email_release'){\n          if(typeof args.lease_id!=='string'||!args.lease_id)throw new Error('lease_id is required');\n          value=await state().releaseEmailLease(args.lease_id);\n        }
        else if(name==='bridge_job_status'){
          if(typeof args.idempotency_key!=='string'||!args.idempotency_key)throw new Error('idempotency_key is required');
          value=await state().jobStatus(args.idempotency_key)??{error:'Job not found'};
        }
        else if(name==='bridge_dispatch'){
          if(typeof args.idempotency_key!=='string'||!args.idempotency_key||typeof args.task!=='string'||!args.task.trim())throw new Error('idempotency_key and non-empty task are required');
          const mode=args.mode??'router';
          if(typeof mode!=='string'||!dispatchModes.includes(mode))throw new Error(`mode must be one of: ${dispatchModes.join(', ')}`);
          if(new TextEncoder().encode(args.task).byteLength>maxTaskBytes)throw new Error(`task exceeds ${maxTaskBytes} UTF-8 bytes`);
          value=await state().dispatchEvent(args.idempotency_key,'mcp',{task:args.task},{mode,source:'mcp'});
        }else return Response.json({jsonrpc:'2.0',id:body.id,error:{code:-32602,message:'Unknown tool'}},{status:200});
      }catch(error){value={error:error.message};}
      result={content:[{type:'text',text:JSON.stringify(value)}],isError:Boolean(value?.error||value?.conflict)};
    }else return Response.json({jsonrpc:'2.0',id:body.id,error:{code:-32601,message:'Method not found'}},{status:200});
    if(body.id===undefined)return new Response(null,{status:202});
    return Response.json({jsonrpc:'2.0',id:body.id,result});
  }
  if (path === '/webhooks/email' || path === '/webhooks/notion') {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    const rawBody = await request.text();
    if (path === '/webhooks/notion' && !env.NOTION_WEBHOOK_SECRET) {
      try {
        const p = JSON.parse(rawBody);
        if (typeof p?.verification_token === 'string') {
          return Response.json({ ok: true, verification_received: true });
        }
      } catch {}
    }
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



