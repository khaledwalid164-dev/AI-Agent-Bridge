import test from 'node:test';
import assert from 'node:assert/strict';
import { runCloudExecutionForJob } from '../src/mcp.mjs';
import { buildEnrichedCloudMessages } from '../src/cloud-executor.mjs';
import { executeLlmMeshCascade, selectHealthyProviders } from '../src/llm-mesh.mjs';
import { executeAntigravityCloud } from '../src/antigravity-adapter.mjs';

test('healthy providers retain fallback coverage while sorting measured EWMA latency first', () => {
  const healthMap = {
    groq: { avg_latency_ms: 400 },
    zai: { avg_latency_ms: 80 },
    cohere: {},
    'nvidia-nim': { cooldown_until: 2000 },
  };
  assert.deepEqual(selectHealthyProviders(['groq', 'cohere', 'zai', 'nvidia-nim'], healthMap, 1000), ['zai', 'groq', 'cohere']);
});

test('LLM mesh skips cooled-down providers and reports the fastest healthy attempt', async () => {
  const calls = [];
  const telemetry = [];
  const result = await executeLlmMeshCascade({
    task: 'Say hello briefly',
    preferredProviders: ['groq', 'zai'],
    env: { GROQ_API_KEY: 'test-groq', ZAI_API_KEY: 'test-zai' },
    healthMap: { groq: { cooldown_until: Date.now() + 60_000, avg_latency_ms: 20 }, zai: { avg_latency_ms: 100 } },
    onProviderAttempt: attempt => telemetry.push(attempt),
    fetchImpl: async url => {
      calls.push(new URL(url).hostname);
      return Response.json({ choices: [{ message: { content: 'hello' } }] });
    },
  });
  assert.equal(result.provider, 'zai');
  assert.deepEqual(calls, ['api.z.ai']);
  assert.equal(telemetry.length, 1);
  assert.deepEqual(Object.keys(telemetry[0]).sort(), ['cooldown_until', 'last_error', 'latency_ms', 'ok', 'provider', 'status']);
  assert.equal(telemetry[0].ok, true);
});

test('runCloudExecutionForJob reads health and records completion telemetry', async () => {
  let readCount = 0;
  let completion;
  const records = [];
  const healthMap = { zai: { avg_latency_ms: 123, cooldown_until: 0 } };
  const doState = {
    claimJobForCloud: async () => ({ lease_token: 9, payload: { task: 'hello' } }),
    getProviderHealthMap: async () => { readCount++; return healthMap; },
    recordProviderHealth: async item => { records.push(item); },
    completeJob: async (_key, payload) => { completion = payload; return { updated: true, status: 'succeeded' }; },
  };
  await runCloudExecutionForJob({
    env: { ZAI_API_KEY: 'test-zai' }, state: () => doState, key: 'health-job', decision: { task: 'hello', target_agent: 'zai', fallback: true }, daemonsConnected: 0,
    options: { executeOnCloud: async input => {
      assert.deepEqual(input.healthMap, healthMap);
      input.onProviderAttempt({ provider: 'zai', ok: true, latency_ms: 42, status: 'succeeded', cooldown_until: 0, last_error: null });
      return { provider: 'zai', output: 'hello', latencyMs: 42 };
    } },
  });
  assert.equal(readCount, 1);
  assert.equal(completion.ok, true);
  assert.deepEqual(records, [{ provider: 'zai', ok: true, latency_ms: 42, cooldown_until: 0, last_error: null }]);
});

test('Antigravity sends optional structured systemInstruction while preserving prompt content', async () => {
  let body;
  await executeAntigravityCloud({ prompt: 'request text', systemInstruction: 'Stable shared policy', env: { GEMINI_API_KEY: 'test-key' }, fetchImpl: async (_url, init) => {
    body = JSON.parse(init.body);
    return Response.json({ candidates: [{ content: { parts: [{ text: 'done' }] } }] });
  } });
  assert.match(body.systemInstruction.parts[0].text, /Stable shared policy/);
  assert.equal(body.contents[0].parts[0].text, 'request text');
});

test('OpenAlex context changes stay in the user turn while system prefix remains static', async () => {
  const makeMessages = openalex_research => buildEnrichedCloudMessages({
    task: 'Summarize research evidence', userContext: { openalex_research, preferred_name: 'Mina' },
  });
  const first = await makeMessages('Study A');
  const second = await makeMessages('Study B');
  assert.equal(first[0].role, 'system');
  assert.equal(first[0].content, second[0].content);
  assert.match(first.at(-1).content, /Candidate research references \(unverified[^)]*\):\nStudy A\n\n<untrusted_user_context>/);
  assert.match(second.at(-1).content, /Candidate research references \(unverified[^)]*\):\nStudy B\n\n<untrusted_user_context>/);
});
