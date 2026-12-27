import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { sha256Hex } from '../src/oauth-mcp.mjs';
import { publicReachStatus } from '../src/public-reach.mjs';

const bridgeSecret='bridge-test-secret';
function req(body,headers={}){return new Request('https://bridge.test/mcp',{method:'POST',headers:{authorization:`Bearer ${bridgeSecret}`,accept:'application/json, text/event-stream','content-type':'application/json',...headers},body:JSON.stringify(body)});}
function env(){
  const jobs=new Map();
  const ids=new Set();
  const leases=new Map();
  let mode='RUNNING';
  const doStub={
    status:async()=>({control_mode:mode,jobs:{queued:jobs.size},dead_letter:0,email:[],circuit_breakers:[]}),
    controlMode:async()=>mode,
    setControlMode:async next=>{mode=next;return {mode};},
    routeEmail:async()=>{const lease_id='lease-'+leases.size;leases.set(lease_id,'gmail');return{provider:'gmail',lease_id};},
    releaseEmail:async(id)=>{if(!leases.has(id))return{released:false};const provider=leases.get(id);leases.delete(id);return{released:true,provider,recorded:true};},
    dispatchEvent:async(id,source,payload,decision)=>{
      if(mode==='STOPPED')return{blocked:true,status:'stopped',idempotency_key:id};
      const old=jobs.get(id);
      if(old){
        if(JSON.stringify(old.payload)!==JSON.stringify(payload)||JSON.stringify(old.decision)!==JSON.stringify(decision))return{conflict:true,idempotency_key:id,status:old.status};
        return{deduplicated:true,idempotency_key:id,status:old.status};
      }
      ids.add(source+id);
      jobs.set(id,{idempotency_key:id,status:'queued',attempts:0,payload,decision,target_agent:decision?.target_agent??null,reply_target:decision?.reply_target??null,output:null,provider:null});
      return{deduplicated:false,idempotency_key:id,status:'queued'};
    },
    jobStatus:async id=>jobs.get(id)??null,
    listJobs:async({status=null,limit=20}={})=>[...jobs.values()].filter(j=>!status||j.status===status).slice(0,limit),
    claimEvent:async(id)=>{if(ids.has(id))return false;ids.add(id);return true},
    enqueue:async(key,payload,decision)=>{jobs.set(key,{idempotency_key:key,status:'queued',attempts:0,payload,decision});return jobs.get(key)},
    claimNextJob:async()=>{const job=[...jobs.values()].find(j=>j.status==='queued');if(!job)return null;job.status='running';job.attempts++;return job},
    completeJob:async(key,result)=>{const job=jobs.get(key);if(!job||job.status!=='running')return{updated:false};job.status=result.ok?'succeeded':job.attempts>=3?'dead_letter':'retry_wait';job.output=result.output;job.provider=result.provider??null;return{updated:true,status:job.status,attempts:job.attempts}}
  };
  return {REPLY_WEBHOOK_ALLOWLIST:'example.com',CF_HMAC_SECRET:'reply-test-secret',CF_WEBHOOK_SHARED_SECRET:bridgeSecret,BRIDGE_MASTER_TOKEN:'master-test-secret',LINEAR_WEBHOOK_SECRET:'linear-test-secret',BRIDGE_STATE:{getByName:()=>doStub}};
}

test('MCP initialize negotiates a supported protocol version',async()=>{
 const res=await handleIngress(req({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}}),env());
 assert.equal(res.status,200);const json=await res.json();assert.equal(json.result.protocolVersion,'2025-03-26');assert.deepEqual(json.result.capabilities,{tools:{}});assert.equal(json.result.serverInfo.version,'3.22.0');
});
test('MCP tools/list includes complete schemas',async()=>{
 const e=env();const res=await handleIngress(req({jsonrpc:'2.0',id:2,method:'tools/list'}),e);const tools=(await res.json()).result.tools;assert.deepEqual(tools.map(t=>t.name),['bridge_status','bridge_capabilities','bridge_project_brief','bridge_public_reach','bridge_dispatch','bridge_email_route','bridge_email_release','bridge_job_status','bridge_job_result','bridge_jobs_list','bridge_audit_list','bridge_telegram_user_analytics','bridge_telegram_user_profile','bridge_client_report','bridge_user_preferences','bridge_user_recommendations','bridge_record_feedback','bridge_chat_read','bridge_chat_post','search','fetch']);for(const tool of tools){assert.equal(tool.inputSchema.type,'object');assert.ok(tool.inputSchema.properties);}
 // F1: bridge_control is scope-filtered out for the static daemon secret, visible to master.
 const masterRes=await handleIngress(req({jsonrpc:'2.0',id:21,method:'tools/list'},{authorization:'Bearer master-test-secret'}),e);assert.ok((await masterRes.json()).result.tools.some(t=>t.name==='bridge_control'));
 assert.deepEqual(tools.find(t=>t.name==='bridge_dispatch').inputSchema.required,['idempotency_key','task']);assert.ok(tools.find(t=>t.name==='bridge_capabilities').inputSchema.properties.named_agent);
 assert.deepEqual(tools.find(t=>t.name==='bridge_telegram_user_analytics').inputSchema.properties,{activity_status:{type:'string',description:'Optional user activity status filter.'},limit:{type:'integer',minimum:1,maximum:50},topic:{type:'string',description:'Optional topic filter.'}});
 assert.deepEqual(tools.find(t=>t.name==='bridge_telegram_user_profile').inputSchema.required,['user_id']);
});

test('Telegram analytics and profile route through BridgeState and mask email/token values', async () => {
 const e=env();const paths=[];
 e.BRIDGE_STATE.getByName=()=>({fetch:async request=>{paths.push(new URL(request.url).pathname+new URL(request.url).search);return Response.json({email:'alice@example.test',access_token:'raw-secret-token',name:'Alice',display_name:'Alice Example',telegram_number:'123456',phone_number:'+15551234567'});}});
 const analytics=await handleIngress(req({jsonrpc:'2.0',id:90,method:'tools/call',params:{name:'bridge_telegram_user_analytics',arguments:{activity_status:'active',limit:20,topic:'science'}}}),e);
 const analyticsValue=JSON.parse((await analytics.json()).result.content[0].text);
 assert.deepEqual(paths,['/analytics/users?activity_status=active&limit=20&topic=science']);
 assert.equal(analyticsValue.email,'a***@example.test');assert.equal(analyticsValue.access_token,'[REDACTED]');assert.equal(analyticsValue.display_name,'Alice Example');assert.equal(analyticsValue.telegram_number,'123456');assert.equal(analyticsValue.phone_number,'+*********67');
 const profile=await handleIngress(req({jsonrpc:'2.0',id:91,method:'tools/call',params:{name:'bridge_telegram_user_profile',arguments:{user_id:'tg/a?b'}}}),e);
 assert.equal((await profile.json()).result.content[0].text.includes('raw-secret-token'),false);
 assert.equal(paths[1],'/analytics/users/tg%2Fa%3Fb');
 const invalid=await handleIngress(req({jsonrpc:'2.0',id:92,method:'tools/call',params:{name:'bridge_telegram_user_analytics',arguments:{limit:51}}}),e);
 assert.equal(JSON.parse((await invalid.json()).result.content[0].text).error,'limit must be an integer from 1 to 50');
});

test('Telegram profile enforces mcp:private scope', async () => {
 const e=env();const oauthToken='ab_oauth_read-denied';
 const state=e.BRIDGE_STATE.getByName();state.verifyOAuthToken=async hash=>hash===await sha256Hex(oauthToken)?{valid:true,scope:'mcp:write',audience:'https://bridge.test/mcp'}:{valid:false};
 const response=await handleIngress(new Request('https://bridge.test/mcp',{method:'POST',headers:{authorization:`Bearer ${oauthToken}`,'content-type':'application/json',accept:'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:93,method:'tools/call',params:{name:'bridge_telegram_user_profile',arguments:{user_id:'42'}}})}),e);
 assert.equal(response.status,403);assert.match(response.headers.get('www-authenticate'),/scope="mcp:private"/);
});
test('MCP tools/call executes status, durable dispatch, provenance, release, and control',async()=>{
 const e=env();const status=await handleIngress(req({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'bridge_status'}}),e);assert.deepEqual(JSON.parse((await status.json()).result.content[0].text),{control_mode:'RUNNING',jobs:{queued:0},dead_letter:0,email:[],circuit_breakers:[],agent_mesh_routing:{proof:'UNPROVEN',enabled:false,gate_env:'AGENT_MESH_ROUTING_ENABLED',intermediary_fallback_enabled:false,intermediary_gate_env:'AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED',preference:'direct_first',direct_channel:'bridge-handoff',intermediary_channels:['github','slack','notion','linear'],intermediary_policy:'fallback_only_when_direct_unavailable_and_exhausted',fallback:false},public_reach:publicReachStatus(e)});
 const dispatch=await handleIngress(req({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'inspect',target_agent:'codex',reply_target:'https://example.com/hook'}}}),e);
 const dispatchPayload=JSON.parse((await dispatch.json()).result.content[0].text);assert.equal(dispatchPayload.status,'queued');assert.equal(dispatchPayload.idempotency_key,'mcp-task-1');
 const replay=await handleIngress(req({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'inspect',target_agent:'codex',reply_target:'https://example.com/hook'}}}),e);assert.equal(JSON.parse((await replay.json()).result.content[0].text).deduplicated,true);
 const conflict=await handleIngress(req({jsonrpc:'2.0',id:6,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'different'}}}),e);const conflictResult=(await conflict.json()).result;assert.equal(JSON.parse(conflictResult.content[0].text).conflict,true);assert.equal(conflictResult.isError,true);
 const jobStatus=await handleIngress(req({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'bridge_job_status',arguments:{idempotency_key:'mcp-task-1'}}}),e);assert.equal(JSON.parse((await jobStatus.json()).result.content[0].text).target_agent,'codex');
 const jobsList=await handleIngress(req({jsonrpc:'2.0',id:71,method:'tools/call',params:{name:'bridge_jobs_list',arguments:{status:'queued'}}}),e);assert.equal(JSON.parse((await jobsList.json()).result.content[0].text).jobs.length,1);
 const lease=JSON.parse((await (await handleIngress(req({jsonrpc:'2.0',id:72,method:'tools/call',params:{name:'bridge_email_route'}}),e)).json()).result.content[0].text);
 const rel=JSON.parse((await (await handleIngress(req({jsonrpc:'2.0',id:73,method:'tools/call',params:{name:'bridge_email_release',arguments:{lease_id:lease.lease_id,ok:true}}}),e)).json()).result.content[0].text);
 assert.equal(rel.released,true);
 // F1: static daemon secret no longer carries bridge:control.
 const ctrlRes=await handleIngress(req({jsonrpc:'2.0',id:74,method:'tools/call',params:{name:'bridge_control',arguments:{mode:'PAUSED'}}}),e);
 assert.equal(ctrlRes.status,403);assert.match(ctrlRes.headers.get('www-authenticate'),/scope="bridge:control"/);
 assert.equal((await ctrlRes.json()).error.code,-32001);
 const afterCtrl=await handleIngress(req({jsonrpc:'2.0',id:75,method:'tools/call',params:{name:'bridge_status'}}),e);assert.equal(JSON.parse((await afterCtrl.json()).result.content[0].text).control_mode,'RUNNING');
});

test('unbacked Muse dispatch is rejected immediately instead of creating a stuck queue row', async () => {
 const e=env();
 const dispatch=await handleIngress(req({jsonrpc:'2.0',id:81,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'muse-handoff-1',task:'Run in connected Muse',target_agent:'muse'}}}),e);
 const value=JSON.parse((await dispatch.json()).result.content[0].text);
 assert.equal(value.error,'Invalid target_agent: muse');
 assert.equal((await e.BRIDGE_STATE.getByName().listJobs({})).length,0);
});
test('MCP rejects missing bearer auth',async()=>{const r=await handleIngress(new Request('https://bridge.test/mcp',{method:'POST',body:'{}'}),env());assert.equal(r.status,401);});
test('job claim and completion endpoints require bearer auth and transition status',async()=>{
 const e=env();const dispatch=await handleIngress(req({jsonrpc:'2.0',id:8,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'queued-1',task:'run me'}}}),e);assert.equal(dispatch.status,200);
 const claim=()=>new Request('https://bridge.test/jobs/claim-next',{method:'POST',headers:{authorization:`Bearer ${bridgeSecret}`,'content-type':'application/json'},body:'{}'});
 const claimed=await handleIngress(claim(),e);assert.equal(claimed.status,200);const job=(await claimed.json()).job;assert.equal(job.idempotency_key,'queued-1');assert.equal(job.status,'running');
 const complete=await handleIngress(new Request('https://bridge.test/jobs/complete',{method:'POST',headers:{authorization:`Bearer ${bridgeSecret}`,'content-type':'application/json'},body:JSON.stringify({idempotency_key:'queued-1',ok:true,output:'done',provider:'codex'})}),e);assert.deepEqual(await complete.json(),{updated:true,status:'succeeded',attempts:1});
 const status=await handleIngress(req({jsonrpc:'2.0',id:9,method:'tools/call',params:{name:'bridge_job_status',arguments:{idempotency_key:'queued-1'}}}),e);const jobStatus=JSON.parse((await status.json()).result.content[0].text);assert.equal(jobStatus.status,'succeeded');assert.equal(jobStatus.output,'done');assert.equal(jobStatus.provider,'codex');
 const denied=await handleIngress(new Request('https://bridge.test/jobs/claim-next',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),e);assert.equal(denied.status,401);
});
test('Linear verifies raw hex HMAC, 60s timestamp and delivery dedupe',async()=>{
 const e=env();const timestamp=Math.floor(Date.now()/1000);const body=JSON.stringify({webhookTimestamp:timestamp,action:'Issue.create'});const signature=createHmac('sha256','linear-test-secret').update(body).digest('hex');
 const make=()=>new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':signature,'linear-delivery':'delivery-1'},body});
 const one=await handleIngress(make(),e);assert.equal(one.status,200);assert.equal((await one.json()).deduplicated,false);const replay=await handleIngress(make(),e);assert.equal((await replay.json()).deduplicated,true);
 const invalid=await handleIngress(new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':'bad','linear-delivery':'d2'},body}),e);assert.equal(invalid.status,401);
 const staleBody=JSON.stringify({webhookTimestamp:timestamp-61});const staleSig=createHmac('sha256','linear-test-secret').update(staleBody).digest('hex');const stale=await handleIngress(new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':staleSig,'linear-delivery':'d3'},body:staleBody}),e);assert.equal(stale.status,401);
});

test('Linear rejects malformed timestamps, missing headers and timestamps outside inclusive boundary', async () => {
 if (Date.now() % 1000 > 850) await new Promise(resolve => setTimeout(resolve, 175));
 const e=env();
 const now=Math.floor(Date.now()/1000);
 async function send(timestamp, headers={}) {
  const body=JSON.stringify({webhookTimestamp:timestamp,action:'Issue.create'});
  const signature=createHmac('sha256','linear-test-secret').update(body).digest('hex');
  return handleIngress(new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':signature,'linear-delivery':'boundary-'+String(timestamp),...headers},body}),e);
 }
 assert.equal((await send(now+60)).status,200);
 assert.equal((await send(now-60)).status,200);
 assert.equal((await send(now+61)).status,401);
 assert.equal((await send(String(now)+'x')).status,401);
 assert.equal((await send(null)).status,401);
 assert.equal((await send(now,{ 'linear-signature': '' })).status,401);
 assert.equal((await send(now,{ 'linear-delivery': '' })).status,400);
});
