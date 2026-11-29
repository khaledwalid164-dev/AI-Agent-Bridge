import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';

const bridgeSecret='bridge-test-secret';
function req(body,headers={}){return new Request('https://bridge.test/mcp',{method:'POST',headers:{authorization:`Bearer ${bridgeSecret}`,accept:'application/json, text/event-stream','content-type':'application/json',...headers},body:JSON.stringify(body)});}
function env(){const jobs=new Map();const ids=new Set();const doStub={status:async()=>({jobs:{queued:jobs.size},dead_letter:0,email:[],circuit_breakers:[]}),routeEmail:async()=>({provider:'gmail',lease_id:'lease-1'}),claimEvent:async(id)=>{if(ids.has(id))return false;ids.add(id);return true},enqueue:async(key,payload,decision)=>{jobs.set(key,{status:'queued',payload,decision});return jobs.get(key)}};return {CF_WEBHOOK_SHARED_SECRET:bridgeSecret,LINEAR_WEBHOOK_SECRET:'linear-test-secret',BRIDGE_STATE:{getByName:()=>doStub}};}

test('MCP initialize negotiates a supported protocol version',async()=>{
 const res=await handleIngress(req({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}}),env());
 assert.equal(res.status,200);const json=await res.json();assert.equal(json.result.protocolVersion,'2025-03-26');assert.deepEqual(json.result.capabilities,{tools:{}});assert.equal(json.result.serverInfo.version,'2.0.0');
});
test('MCP tools/list includes complete schemas',async()=>{
 const res=await handleIngress(req({jsonrpc:'2.0',id:2,method:'tools/list'}),env());const tools=(await res.json()).result.tools;assert.deepEqual(tools.map(t=>t.name),['bridge_status','bridge_dispatch','bridge_email_route']);for(const tool of tools){assert.equal(tool.inputSchema.type,'object');assert.ok(tool.inputSchema.properties);}
 assert.deepEqual(tools[1].inputSchema.required,['idempotency_key','task']);
});
test('MCP tools/call executes status and durable dispatch',async()=>{
 const e=env();const status=await handleIngress(req({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'bridge_status'}}),e);assert.deepEqual(JSON.parse((await status.json()).result.content[0].text),{jobs:{queued:0},dead_letter:0,email:[],circuit_breakers:[]});
 const dispatch=await handleIngress(req({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'bridge_dispatch',arguments:{idempotency_key:'mcp-task-1',task:'inspect'}}}),e);assert.equal(JSON.parse((await dispatch.json()).result.content[0].text).status,'queued');
});
test('MCP rejects missing bearer auth',async()=>{const r=await handleIngress(new Request('https://bridge.test/mcp',{method:'POST',body:'{}'}),env());assert.equal(r.status,401);});
test('Linear verifies raw hex HMAC, 60s timestamp and delivery dedupe',async()=>{
 const e=env();const timestamp=Math.floor(Date.now()/1000);const body=JSON.stringify({webhookTimestamp:timestamp,action:'Issue.create'});const signature=createHmac('sha256','linear-test-secret').update(body).digest('hex');
 const make=()=>new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':signature,'linear-delivery':'delivery-1'},body});
 const one=await handleIngress(make(),e);assert.equal(one.status,200);assert.equal((await one.json()).deduplicated,false);const replay=await handleIngress(make(),e);assert.equal((await replay.json()).deduplicated,true);
 const invalid=await handleIngress(new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':'bad','linear-delivery':'d2'},body}),e);assert.equal(invalid.status,401);
 const staleBody=JSON.stringify({webhookTimestamp:timestamp-61});const staleSig=createHmac('sha256','linear-test-secret').update(staleBody).digest('hex');const stale=await handleIngress(new Request('https://bridge.test/webhooks/linear',{method:'POST',headers:{'linear-signature':staleSig,'linear-delivery':'d3'},body:staleBody}),e);assert.equal(stale.status,401);
});
