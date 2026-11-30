import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';

const bridgeSecret='bridge-test-secret';
function req(body,headers={}){return new Request('https://bridge.test/mcp',{method:'POST',headers:{authorization:`Bearer ${bridgeSecret}`,accept:'application/json, text/event-stream','content-type':'application/json',...headers},body:JSON.stringify(body)});}
function env(){const jobs=new Map();const ids=new Set();const doStub={status:async()=>({jobs:{queued:jobs.size},dead_letter:0,email:[],circuit_breakers:[]}),routeEmail:async()=>({provider:'gmail',lease_id:'lease-1',expires_at:Date.now()+300000}),releaseEmailLease:async id=>({released:id==='lease-1',provider:id==='lease-1'?'gmail':undefined}),dispatchEvent:async(id,source,payload,decision)=>{const old=jobs.get(id);if(old){if(JSON.stringify(old.payload)!==JSON.stringify(payload)||JSON.stringify(old.decision)!==JSON.stringify(decision))return{conflict:true,status:old.status};return{deduplicated:true,status:old.status};}ids.add(source+id);jobs.set(id,{idempotency_key:id,status:'queued',attempts:0,payload,decision,output:null,provider:null});return{deduplicated:false,status:'queued'}},jobStatus:async id=>jobs.get(id)??null,claimEvent:async(id)=>{if(ids.has(id))return false;ids.add(id);return true},enqueue:async(key,payload,decision)=>{jobs.set(key,{idempotency_key:key,status:'queued',attempts:0,payload,decision});return jobs.get(key)},claimNextJob:async()=>{const job=[...jobs.values()].find(j=>j.status==='queued');if(!job)return null;job.status='running';job.attempts++;return job},completeJob:async(key,result)=>{const job=jobs.get(key);if(!job||job.status!=='running')return{updated:false};job.status=result.blocked?'blocked':result.ok?'succeeded':job.attempts>=3?'dead_letter':'retry_wait';job.output=result.output;job.provider=result.provider??null;return{updated:true,status:job.status,attempts:job.attempts}}};return {CF_WEBHOOK_SHARED_SECRET:bridgeSecret,LINEAR_WEBHOOK_SECRET:'linear-test-secret',BRIDGE_STATE:{getByName:()=>doStub}};}

test('MCP initialize negotiates a supported protocol version',async()=>{
 const res=await handleIngress(req({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}}),env());
 assert.equal(res.status,200);const json=await res.json();assert.equal(json.result.protocolVersion,'2025-03-26');assert.deepEqual(json.result.capabilities,{tools:{}});assert.equal(json.result.serverInfo.version,'2.0.0');
});
test('MCP tools/list includes complete schemas',async()=>{
 const res=await handleIngress(req({jsonrpc:'2.0',id:2,method:'tools/list'}),env());const tools=(await res.json()).result.tools;assert.deepEqual(tools.map(t=>t.name),['bridge_status','bridge_dispatch','bridge_email_route','bridge_email_release','bridge_job_status']);for(const tool of tools){assert.equal(tool.inputSchema.type,'object');assert.ok(tool.inputSchema.properties);}
 assert.deepEqual(tools[1].inputSchema.required,['idempotency_key','task']);
});
test('MCP tools/call executes status, durable dispatch, and exact job status',async()=>{
 const e=env();const status=await handleIngress(req({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'bridge_status'}}),e);assert.deepEqual(JSON.parse((await status.json()).result.content[0].text),{jobs:{queued:0},dead_letter:0,email:[],circuit_breakers:[]});
 const dispatch=await handleIngress(req({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'inspect'}}}),e);assert.equal(JSON.parse((await dispatch.json()).result.content[0].text).status,'queued');
 const replay=await handleIngress(req({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'inspect'}}}),e);assert.equal(JSON.parse((await replay.json()).result.content[0].text).deduplicated,true);
 const conflict=await handleIngress(req({jsonrpc:'2.0',id:6,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'different'}}}),e);const conflictResult=(await conflict.json()).result;assert.equal(JSON.parse(conflictResult.content[0].text).conflict,true);assert.equal(conflictResult.isError,true);
 const jobStatus=await handleIngress(req({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'bridge_job_status',arguments:{idempotency_key:'mcp-task-1'}}}),e);assert.equal(JSON.parse((await jobStatus.json()).result.content[0].text).status,'queued');
 const lease=await handleIngress(req({jsonrpc:'2.0',id:71,method:'tools/call',params:{name:'bridge_email_release',arguments:{lease_id:'lease-1'}}}),e);assert.deepEqual(JSON.parse((await lease.json()).result.content[0].text),{released:true,provider:'gmail'});
});

test('MCP dispatch rejects unsupported modes and oversized tasks before enqueue',async()=>{
 const e=env();
 const invalid=await handleIngress(req({jsonrpc:'2.0',id:41,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'bad-mode',task:'inspect',mode:'invalid_enum_test'}}}),e);
 const invalidResult=(await invalid.json()).result;assert.equal(invalidResult.isError,true);assert.match(invalidResult.content[0].text,/mode must be one of/);
 const oversized=await handleIngress(req({jsonrpc:'2.0',id:42,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'too-large',task:'x'.repeat(16*1024+1)}}}),e);
 const oversizedResult=(await oversized.json()).result;assert.equal(oversizedResult.isError,true);assert.match(oversizedResult.content[0].text,/exceeds 16384 UTF-8 bytes/);
 assert.equal((await e.BRIDGE_STATE.getByName('project').status()).jobs.queued,0);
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
