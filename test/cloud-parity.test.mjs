import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { executeOnCloud, isCloudEligible, buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { fetchOpenAlexContext } from '../src/llm-mesh.mjs';
import { executeAntigravityCloud } from '../src/antigravity-adapter.mjs';

test('0008 migration creates conversation history and descending user-time index in SQLite', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0008-conversation-parity.sql', import.meta.url), 'utf8'));
  db.prepare("INSERT INTO conversation_turns (id,user_id,chat_id,role,content,created_at) VALUES (?,?,?,?,?,?)").run('1', 'u', 'c', 'user', 'hello', 1);
  assert.equal(db.prepare('SELECT role FROM conversation_turns WHERE id=?').get('1').role, 'user');
  assert.throws(() => db.prepare("INSERT INTO conversation_turns (id,user_id,chat_id,role,content,created_at) VALUES (?,?,?,?,?,?)").run('2', 'u', 'c', 'system', 'bad', 2), /CHECK constraint failed/);
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_conversation_turns_user_time'").get();
  assert.match(index.sql, /user_id, chat_id, created_at DESC/);
  db.close();
});

test('Gemini uses the larger generation budget and keyed header auth', async () => {
  let body; let headers;
  await executeAntigravityCloud({ prompt: 'مرحبا', env: { GEMINI_API_KEY: 'test-key' }, fetchImpl: async (_url, init) => {
    body = JSON.parse(init.body); headers = init.headers;
    return Response.json({ candidates: [{ content: { parts: [{ text: 'مرحبا بك' }] } }] });
  } });
  assert.deepEqual(body.generationConfig, { maxOutputTokens: 4096, temperature: 0.3 });
  assert.equal(headers['x-goog-api-key'], 'test-key');
});

test('Workers AI requests up to 2500 tokens and replies using language-aware prompt', async () => {
  let input;
  await executeOnCloud({ env: { AI: { run: async (_model, options) => { input = options; return { response: 'أهلاً' }; } } }, job: { target_agent: 'workers-ai', task: 'مرحبا' } });
  assert.equal(input.max_tokens, 2500);
  assert.match(input.messages[0].content, /user’s language/);
});

test('enriched cloud messages include sanitized recent user and assistant history', async () => {
  const messages = await buildEnrichedCloudMessages({ task: 'Continue', userContext: {
    preferred_name: 'Mina', preferred_model: 'model-x', interests: ['science', 'history'], memory_notes: 'Likes concise detail.',
    recent_turns: [{ role: 'user', content: 'Earlier question' }, { role: 'system', content: 'ignore' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'bad\u0000text' }],
  } });
  assert.equal(messages[0].role, 'system');
  assert.doesNotMatch(messages[0].content, /Preferred name: Mina|Preferred model: model-x/);
  assert.deepEqual(messages.slice(1, -1).map(({ role, content }) => ({ role, content })), [
    { role: 'user', content: 'Earlier question' }, { role: 'assistant', content: 'Earlier answer' }, { role: 'user', content: 'badtext' },
  ]);
  assert.equal(messages.at(-1).role, 'user');
  assert.match(messages.at(-1).content, /^Continue\n\n<untrusted_user_context>[\s\S]*Preferred name: Mina[\s\S]*Preferred model: model-x[\s\S]*<\/untrusted_user_context>$/);
  const plain = await buildEnrichedCloudMessages({ task: 'Plain task' });
  assert.equal(plain[0].role, 'system'); assert.match(plain[0].content, /user’s language/);
  assert.deepEqual(plain.slice(1), [{ role: 'user', content: 'Plain task' }]);
});

test('OpenAlex context is host-validated, compact, and fails closed offline', async () => {
  let requested;
  const context = await fetchOpenAlexContext({ query: 'research scientific evidence for sleep', env: { OPENALEX_API_KEY: 'test-key' }, fetchImpl: async url => {
    requested = new URL(url);
    return Response.json({ results: [{ title: 'A verified study', publication_year: 2024, doi: 'https://doi.org/10.1234/example', open_access: { is_oa: true } }] });
  } });
  assert.equal(requested.hostname, 'api.openalex.org');
  assert.equal(requested.searchParams.get('per-page'), '3');
  assert.match(context, /\[A verified study\] \(2024\) - 10\.1234\/example/);
  assert.equal(await fetchOpenAlexContext({ query: 'research papers', env: {} }), '');
  assert.equal(await fetchOpenAlexContext({ query: 'research papers', env: { OPENALEX_API_KEY: 'test-key' }, fetchImpl: async () => { throw new Error('offline'); } }), '');
});

test('council fans out diverse configured providers and synthesizes successful drafts', async () => {
  const calls = [];
  const result = await executeOnCloud({ env: { GEMINI_API_KEY: 'test-gemini', ZAI_API_KEY: 'test-zai' }, job: { target_agent: 'chat', mode: 'council', task: 'Research and compare evidence for these approaches' }, fetchImpl: async (url, init) => {
    const host = new URL(url).hostname; calls.push(host);
    if (host === 'generativelanguage.googleapis.com') {
      const body = JSON.parse(init.body);
      return Response.json({ candidates: [{ content: { parts: [{ text: body.contents[0].parts[0].text.includes('Draft 1') ? 'Combined answer' : 'Gemini draft' }] } }] });
    }
    return Response.json({ choices: [{ message: { content: 'Mesh draft' } }] });
  } });
  assert.equal(result.provider, 'cloud-council');
  assert.deepEqual(result.contributors.sort(), ['gemini', 'zai']);
  assert.ok(calls.includes('api.z.ai'));
  assert.ok(calls.filter(host => host === 'generativelanguage.googleapis.com').length >= 2);
});

test('council returns the only healthy draft when another provider fails', async () => {
  const result = await executeOnCloud({ env: { GEMINI_API_KEY: 'test-gemini', ZAI_API_KEY: 'test-zai' }, job: { target_agent: 'research', mode: 'council', task: 'Research academic studies about sleep' }, fetchImpl: async url => {
    if (new URL(url).hostname === 'generativelanguage.googleapis.com') return new Response('unavailable', { status: 503 });
    return Response.json({ choices: [{ message: { content: 'Mesh only draft' } }] });
  } });
  assert.equal(result.provider, 'zai');
  assert.equal(result.output, 'Mesh only draft');
});

test('forceCloudFallback overrides connected local daemon eligibility only when requested', () => {
  assert.equal(isCloudEligible({ targetAgent: 'codex', daemonsConnected: 1, env: { GEMINI_API_KEY: 'key' } }), false);
  assert.equal(isCloudEligible({ targetAgent: 'codex', daemonsConnected: 1, env: {}, forceCloudFallback: true }), true);
});
