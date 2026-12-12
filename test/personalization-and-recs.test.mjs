import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { classifyTopic, classifyUserActivityCadence, decayAndBoostScore, extractUserInterests, generateTailoredRecommendations } from '../src/personalization.mjs';
import { formatBridgeJobTask } from '../local/lib/resilience.mjs';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') return { format:'module',shortCircuit:true,source:'export class DurableObject { constructor(ctx, env) { this.ctx=ctx; this.env=env; } }' };
    if (url.endsWith('.sql')) return { format:'module',shortCircuit:true,source:`export default ${JSON.stringify(readFileSync(new URL(url),'utf8'))};` };
    return nextLoad(url,context);
  },
});

test('extracts English and Arabic topics and classifies them', () => {
  const english = extractUserInterests('I want to learn about Python programming and AI agents');
  const arabic = extractUserInterests('أريد تعلم البرمجة والذكاء الاصطناعي');
  assert.ok(english.some(item => item.topic === 'programming' || item.category === 'programming'));
  assert.ok(english.some(item => item.category === 'ai_agents'));
  assert.ok(arabic.some(item => item.category === 'programming'));
  assert.equal(classifyTopic('حماية الحسابات'), 'security');
});

test('score decay remains capped and dormant cadence uses last seen recency', () => {
  assert.equal(decayAndBoostScore({ score: 500, days: 0, boost: 9, cap: 5 }), 5);
  const now = Date.parse('2026-12-09T00:00:00Z');
  assert.equal(classifyUserActivityCadence({ active_days_count: 10, last_seen_at: now - 20 * 86400000 }, now), 'dormant');
  assert.notEqual(classifyUserActivityCadence({ active_days_count: 10, last_seen_at: now - 1 * 86400000 }, now), 'dormant');
});

test('recommendations suppress muted topics and honor opt out', () => {
  const interests = [{ topic: 'python', category: 'programming', score: 4 }, { topic: 'agents', category: 'ai_agents', score: 3 }];
  const recs = generateTailoredRecommendations({ user: { user_id: 'u1' }, preferences: { proactive_opt_in: 1, muted_topics_json: '["python"]' }, interests, nowIso: '2026-12-09T00:00:00Z' });
  assert.deepEqual(recs.map(item => item.topic), ['agents']);
  assert.deepEqual(generateTailoredRecommendations({ preferences: { proactive_opt_in: 0 }, interests }), []);
});

test('bridge prompt includes bounded personalization and keeps sensitive keys redacted', () => {
  const prompt = formatBridgeJobTask({ payload: { task: 'Help', user_profile: { interests: ['Python', 'AI'], top_categories: ['programming'], preferred_format: 'concise', api_key: 'sk-secret-value-123456' } } });
  assert.match(prompt, /interests: Python, AI/);
  assert.match(prompt, /top_categories: programming/);
  assert.match(prompt, /preferred_format: concise/);
  assert.doesNotMatch(prompt, /sk-secret-value-123456/);
});

test('BridgeState preference, cross-channel, recommendation routes are authenticated and persist feedback', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { BridgeState } = await import('../src/worker.mjs');
  const db = new DatabaseSync(':memory:');
  const ctx = { storage: { sql: { exec(query,...params) { const trimmed=String(query).trim(); if(trimmed.includes(';')&&trimmed.split(';').filter(s=>s.trim()).length>1&&params.length===0){db.exec(query);return{toArray:()=>[],rowsWritten:0};} const statement=db.prepare(query); const select=/^\s*(SELECT|PRAGMA)/i.test(query); const result=select?statement.all(...params):statement.run(...params); return {toArray:()=>select?result:[],rowsWritten:select?0:Number(result.changes||0)}; } }, transactionSync(fn){return fn();}, setAlarm:async()=>{} } };
  const state = new BridgeState(ctx,{CF_WEBHOOK_SHARED_SECRET:'test-shared-secret'});
  const call = (path,method='GET',body) => state.fetch(new Request(`https://do.test${path}`,{method,headers:{authorization:'Bearer test-shared-secret','content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})}));
  try {
    assert.equal((await state.fetch(new Request('https://do.test/analytics/preferences?user_id=u1'))).status,401);
    assert.equal((await call('/analytics/preferences','POST',{user_id:'u1',channel:'telegram',language:'ar',proactive_opt_in:1,muted_topics_json:'["python"]'})).status,200);
    assert.equal((await call('/analytics/cross-channel','POST',{user_id:'u1',channel:'slack',topic:'Python programming'})).status,200);
    const generated = await (await call('/analytics/recommendations','POST',{user_id:'u1',channel:'telegram',generate:true})).json();
    assert.equal(generated.length,0,'muted topic must not be recommended');
    await call('/analytics/preferences','POST',{user_id:'u1',channel:'telegram',muted_topics_json:'[]'});
    await call('/analytics/cross-channel','POST',{user_id:'u1',channel:'telegram',topic:'Python programming'});
    const recs = await (await call('/analytics/recommendations','POST',{user_id:'u1',channel:'telegram',generate:true})).json();
    assert.ok(recs.some(rec=>rec.topic==='python programming'));
    const result = await call('/analytics/recommendations','POST',{user_id:'u1',channel:'telegram',action:'mute',id:recs[0].id});
    assert.equal(result.status,200);
    assert.ok(JSON.parse(db.prepare('SELECT muted_topics_json FROM user_preferences WHERE channel=? AND user_id=?').get('telegram','u1').muted_topics_json).includes(recs[0].topic));
  } finally { db.close(); }
});

