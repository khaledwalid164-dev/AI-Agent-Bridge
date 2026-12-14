import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { classifyTaskRoute, selectHealthyProviders, updateLatencyEwma, buildCacheStablePrompt, generateFreeImage, generateFreeSpeech, fetchSafeUrlContent } from '../src/llm-mesh.mjs';
import { executeOnCloud } from '../src/cloud-executor.mjs';
import { handleOpenClawChatCompletions, handleOpenClawHookAgent, parseSkillFrontmatterGating } from '../src/openclaw-adapter.mjs';

test('0005 schema creates expected SQLite tables and defaults', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0005-decentralized-mesh-sync.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO provider_health(provider, updated_at) VALUES ('groq', 1)").run();
  assert.equal(db.prepare("SELECT success_count FROM provider_health WHERE provider='groq'").get().success_count, 0);
  db.prepare("INSERT INTO live_chat_messages(id,harness,status,topic,message,hlc_ms,created_at) VALUES ('x','codex','open','t','m',1,1)").run();
  assert.equal(db.prepare('SELECT seq FROM live_chat_messages').get().seq, 1);
  db.prepare("INSERT INTO peer_checkpoints(peer_id,hlc_ms,updated_at) VALUES ('p',1,1)").run();
  assert.equal(db.prepare("SELECT status FROM peer_checkpoints WHERE peer_id='p'").get().status, 'online');
  db.close();
});

test('routing, health filtering, EWMA, and cache prefix ordering', () => {
  assert.equal(classifyTaskRoute('quick greeting').taskClass, 'fast');
  assert.equal(classifyTaskRoute('debug this JavaScript bug').taskClass, 'coding');
  assert.equal(classifyTaskRoute('research and compare sources').taskClass, 'research');
  assert.deepEqual(selectHealthyProviders(['a', 'b'], { a: { cooldown_until: 20 }, b: { cooldown_until: 0 } }, 10), ['b']);
  assert.equal(updateLatencyEwma(100, 200), 120);
  assert.equal(buildCacheStablePrompt({ staticSystem: 's', coreMemory: 'm', retrievedDocs: 'd', dynamicContext: 'x' }), 's\n\nm\n\nd\n\nx');
});

test('Workers AI image and speech bindings are used without paid APIs', async () => {
  const calls = [];
  const env = { AI: { run: async (model, args) => { calls.push(model); return model.includes('flux') ? new Uint8Array([1, 2]) : { audio: 'AQI=' }; } } };
  assert.equal((await generateFreeImage({ prompt: 'tree', env })).provider, 'workers-ai');
  assert.match((await generateFreeSpeech({ text: 'hello', env })).provider, /^workers-ai:/);
  assert.equal(calls.length, 2);
});

test('safe URL reader blocks private addresses and removes script/style content', async () => {
  const blocked = await fetchSafeUrlContent({ url: 'https://127.0.0.1/admin' });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /SSRF_BLOCKED/);
  const metadata = await fetchSafeUrlContent({ url: 'https://169.254.169.254/latest/meta-data' });
  assert.equal(metadata.ok, false);
  const content = await fetchSafeUrlContent({ url: 'https://example.com', fetchImpl: async () => new Response('<title>Hi</title><style>badcss</style><script>bad()</script><p>good</p>', { headers: { 'content-type': 'text/html' } }) });
  assert.equal(content.title, 'Hi');
  assert.match(content.text, /good/);
  assert.doesNotMatch(content.text, /badcss|bad\(\)/);
});

test('cloud execution directly handles Cohere and Muse falls through to Workers AI', async () => {
  const cohere = await executeOnCloud({ env: { COHERE_API_KEY: 'cohere-test' }, job: { target_agent: 'cohere', task: 'hello' }, fetchImpl: async () => Response.json({ choices: [{ message: { content: 'cohere-ok' } }] }) });
  assert.equal(cohere.provider, 'cohere');
  const muse = await executeOnCloud({ env: { AI: { run: async () => ({ response: 'muse-ok' }) } }, job: { target_agent: 'muse', task: 'hello' } });
  assert.equal(muse.provider, 'workers-ai');
});

test('OpenClaw endpoints authenticate, dispatch idempotently, and parse skill gates', async () => {
  const chat = await handleOpenClawChatCompletions(new Request('https://edge/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }) }), { BRIDGE_MASTER_TOKEN: 'secret', AI: { run: async () => ({ response: 'hello back' }) } });
  assert.equal(chat.status, 200);
  assert.equal((await chat.json()).object, 'chat.completion');
  const dispatched = [];
  const hookRequest = new Request('https://edge/hooks/agent', { method: 'POST', headers: { authorization: 'Bearer hook', 'Idempotency-Key': 'job-1', 'content-type': 'application/json' }, body: JSON.stringify({ message: 'research this topic' }) });
  const hook = await handleOpenClawHookAgent(hookRequest, { OPENCLAW_HOOKS_TOKEN: 'hook' }, null, () => ({ dispatchEvent: async (...args) => { dispatched.push(args); return { deduplicated: false, status: 'queued' }; } }));
  assert.equal(hook.status, 202);
  assert.equal(dispatched[0][3].allowRequestSessionKey, false);
  const unauth = await handleOpenClawHookAgent(new Request('https://edge/hooks/agent', { method: 'POST' }), {}, null, null);
  assert.equal(unauth.status, 401);
  assert.deepEqual(parseSkillFrontmatterGating('---\nname: demo\ndescription: Example\nrequires:\n  bins:\n    - git\n  env: [TOKEN, REGION]\n---\nbody'), { name: 'demo', description: 'Example', requires: { bins: ['git'], env: ['TOKEN', 'REGION'] } });
});

// N110 tightening (Instinct review): OpenClaw chat never accepts the
// daemon/internal shared secret; dedicated token wins when configured.
test('OpenClaw chat rejects shared secret; dedicated token is sole credential', async () => {
  const req = token => new Request('https://edge/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
  });
  const env = { BRIDGE_MASTER_TOKEN: 'master-tok', CF_WEBHOOK_SHARED_SECRET: 'shared-tok', AI: { run: async () => ({ response: 'ok' }) } };
  assert.equal((await handleOpenClawChatCompletions(req('shared-tok'), env)).status, 401, 'shared secret is not an external credential');
  assert.equal((await handleOpenClawChatCompletions(req('master-tok'), env)).status, 200, 'master still works for existing clients');
  const dedicatedEnv = { ...env, OPENCLAW_API_TOKEN: 'dedicated-tok' };
  assert.equal((await handleOpenClawChatCompletions(req('master-tok'), dedicatedEnv)).status, 401, 'dedicated token replaces master');
  assert.equal((await handleOpenClawChatCompletions(req('dedicated-tok'), dedicatedEnv)).status, 200);
});
