import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFalseSuccessOutput, executeOnCloud, isCloudEligible } from '../src/cloud-executor.mjs';

test('cloud rejects a fenced error envelope without rejecting ordinary explanatory output', () => {
  const fencedError = '```json\n{"error":"requested task was not performed"}\n```';
  assert.deepEqual(detectFalseSuccessOutput(fencedError), { invalid: true, reason: 'provider_error' });
  assert.deepEqual(detectFalseSuccessOutput('[Cloud fallback: workers-ai] ' + fencedError), { invalid: true, reason: 'provider_error' });
  assert.deepEqual(detectFalseSuccessOutput('Example response:\n' + fencedError), { invalid: true, reason: 'provider_error' }); // N118: label must not bypass
  assert.deepEqual(detectFalseSuccessOutput('```json\n{"result":"OK"}\n```'), { invalid: false });
  assert.deepEqual(detectFalseSuccessOutput('CRITICAL_FAILURE: provider refused task'), { invalid: true, reason: 'explicit_error_indicator' });
  assert.deepEqual(detectFalseSuccessOutput('ERROR_CODE: E_REFUSED'), { invalid: true, reason: 'explicit_error_indicator' });
  assert.deepEqual(detectFalseSuccessOutput('Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```'), { invalid: false }); // N118 refinement: quoted fenced example is valid
  assert.deepEqual(detectFalseSuccessOutput('```text\nERROR_CODE: E_WHOLE_ANSWER\n```'), { invalid: true, reason: 'explicit_error_indicator' }); // block IS the answer
  assert.deepEqual(detectFalseSuccessOutput('ERROR_CODE: E_REAL\nDetails follow.\n```text\nERROR_CODE: EXAMPLE_ONLY\n```'), { invalid: true, reason: 'explicit_error_indicator' });
  assert.deepEqual(detectFalseSuccessOutput('Review passed cleanly with no errors found.'), { invalid: false });
});

test('cloud-executor runs workers-ai directly when AI binding exists', async () => {
  const res = await executeOnCloud({
    env: { AI: { run: async () => ({ response: 'CLOUD-24X7-OK' }) } },
    job: { idempotency_key: 'k1', mode: 'solo', target_agent: 'workers-ai', task: 'ping' },
    leaseToken: 1
  });
  assert.equal(res.provider, 'workers-ai');
  assert.equal(res.output, 'CLOUD-24X7-OK');
});

test('cloud-executor keeps connected Codex local and fails fast when offline with no cloud provider', async () => {
  const res = await executeOnCloud({
    env: {},
    job: { idempotency_key: 'k2', mode: 'router', target_agent: 'codex', task: 'check repo' },
    leaseToken: 1,
    daemonsConnected: 1,
  });
  assert.equal(res, null);
  await assert.rejects(
    executeOnCloud({ env: {}, job: { idempotency_key: 'k2-offline', target_agent: 'codex', task: 'check repo' }, daemonsConnected: 0 }),
    /Local Codex was offline and no Antigravity Cloud, Gemini, or Workers AI fallback is configured/,
  );
});

test('offline Goose routes to the GitHub Actions runner and preserves the Goose target', async () => {
  assert.equal(isCloudEligible({ targetAgent: 'goose', daemonsConnected: 0, env: { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_REPO: 'owner/repo' } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'goose', daemonsConnected: 1, env: { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_REPO: 'owner/repo' } }), false);
  let requestBody;
  const result = await executeOnCloud({
    env: { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_REPO: 'owner/repo' },
    job: { idempotency_key: 'goose-job', target_agent: 'goose', task: 'Summarize this task' },
    leaseToken: 8,
    daemonsConnected: 0,
    fetchImpl: async (_url, init) => { requestBody = JSON.parse(init.body); return new Response(null, { status: 204 }); },
  });
  assert.equal(result.provider, 'github-runner');
  assert.equal(result.asyncDispatched, true);
  assert.equal(requestBody.client_payload.target_agent, 'goose');
});

test('offline Goose falls back to Gemini when GitHub dispatch fails', async () => {
  const result = await executeOnCloud({
    env: { GITHUB_DISPATCH_TOKEN: 'test-token', GITHUB_REPO: 'owner/repo', GEMINI_API_KEY: 'test-gemini-key' },
    job: { idempotency_key: 'goose-fallback', target_agent: 'goose', task: 'Answer briefly' },
    daemonsConnected: 0,
    fetchImpl: async url => {
      if (String(url).includes('/dispatches')) return new Response('', { status: 503 });
      return Response.json({ candidates: [{ content: { parts: [{ text: 'GEMINI-FALLBACK-OK' }] } }] });
    },
  });
  assert.equal(result.provider, 'gemini');
  assert.match(result.output, /GitHub Actions Goose runner was unavailable/);
  assert.match(result.output, /GEMINI-FALLBACK-OK/);
  await assert.rejects(
    executeOnCloud({ env: {}, job: { idempotency_key: 'goose-no-provider', target_agent: 'goose', task: 'Answer' }, daemonsConnected: 0 }),
    /Local Goose was offline and no GitHub runner, Gemini, or Workers AI fallback is configured/,
  );
});

test('offline Codex uses Antigravity, Gemini, then Workers AI with an explicit offline note', async () => {
  const modelCalls = [];
  const result = await executeOnCloud({
    env: { GEMINI_API_KEY: 'test-gemini-key', AI: { run: async () => ({ response: 'WORKERS-AI-LAST-RESORT' }) } },
    job: { idempotency_key: 'codex-offline', target_agent: 'codex', task: 'Answer briefly' },
    daemonsConnected: 0,
    fetchImpl: async url => {
      modelCalls.push(String(url));
      return new Response('provider unavailable', { status: 503 });
    },
  });
  assert.equal(isCloudEligible({ targetAgent: 'codex', daemonsConnected: 0, env: { AI: {} } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'codex', daemonsConnected: 1, env: { AI: {} } }), false);
  assert.equal(modelCalls.length, 3);
  assert.match(modelCalls[0], /gemini-3-flash-preview:generateContent/);
  assert.match(modelCalls[1], /gemini-3\.1-flash-lite-preview:generateContent/);
  assert.match(modelCalls[2], /gemini-3\.5-flash-lite:generateContent/);
  assert.equal(result.provider, 'workers-ai');
  assert.match(result.output, /local Codex was offline/);
  assert.match(result.output, /WORKERS-AI-LAST-RESORT/);
  await assert.rejects(
    executeOnCloud({ env: {}, job: { idempotency_key: 'codex-no-provider', target_agent: 'codex', task: 'Answer' }, daemonsConnected: 0 }),
    /Local Codex was offline and no Antigravity Cloud, Gemini, or Workers AI fallback is configured/,
  );
});

test('interactive router mesh budget leaves time for Gemini fallback', async () => {
  const startedAt = Date.now();
  let meshAborted = false;
  const result = await executeOnCloud({
    env: { ZAI_API_KEY: 'test-zai-key', GEMINI_API_KEY: 'test-gemini-key' },
    job: { target_agent: 'router', mode: 'router', task: 'Give a short practical answer', forceSingle: true },
    fetchImpl: async (url, init) => {
      if (new URL(url).hostname === 'generativelanguage.googleapis.com') {
        return Response.json({ candidates: [{ content: { parts: [{ text: 'Gemini fallback had time to run' }] } }] });
      }
      await new Promise(resolve => {
        if (init.signal.aborted) { meshAborted = true; resolve(); }
        else init.signal.addEventListener('abort', () => { meshAborted = true; resolve(); }, { once: true });
      });
      throw new Error('mesh request aborted at cascade deadline');
    },
  });
  assert.equal(result.provider, 'gemini');
  assert.match(result.output, /Gemini fallback had time to run/);
  assert.equal(meshAborted, true);
  assert.ok(Date.now() - startedAt < 18_000, 'interactive mesh and Gemini fallback should complete within the Worker request budget');
});

test('council synthesis clears its timeout and retains Muse/Instinct advisor framing', async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const cleared = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = originalSetTimeout(fn, ms, ...args);
    timers.push({ fn, ms, handle });
    return handle;
  };
  globalThis.clearTimeout = handle => { cleared.push(handle); return originalClearTimeout(handle); };
  const providerSignals = [];
  const prompts = [];
  try {
    const result = await executeOnCloud({
      env: { GEMINI_API_KEY: 'test-gemini-key', ZAI_API_KEY: 'test-zai-key' },
      job: { target_agent: 'chat', mode: 'council', task: 'Compare these approaches', userContext: { preferred_name: 'Mina', preferred_model: 'model-x' } },
      fetchImpl: async (url, init) => {
        const hostname = new URL(url).hostname;
        if (hostname === 'api.z.ai') {
          providerSignals.push(init.signal);
          prompts.push(JSON.parse(init.body).messages);
          return Response.json({ choices: [{ message: { content: 'Mesh draft' } }] });
        }
        providerSignals.push(init.signal);
        const body = JSON.parse(init.body);
        const prompt = body.contents[0].parts[0].text;
        prompts.push(prompt);
        return Response.json({ candidates: [{ content: { parts: [{ text: prompt.includes('Draft 1') ? 'Combined answer' : 'Gemini draft' }] } }] });
      },
    });
    assert.equal(result.provider, 'cloud-council');
    assert.equal(result.output, 'Combined answer');
    assert.equal(timers.filter(timer => timer.ms === 7000).length, 3, 'two provider calls and synthesis each get a bounded timeout');
    assert.equal(cleared.length, 3, 'every provider and synthesis timeout timer should be cleared');
    assert.ok(providerSignals.every(signal => signal instanceof AbortSignal));
    const councilSystem = prompts.find(item => Array.isArray(item))?.[0]?.content;
    assert.match(councilSystem, /Muse advisor role/);
    assert.match(councilSystem, /Instinct advisor role/);
    assert.doesNotMatch(councilSystem, /Preferred name: Mina|Preferred model: model-x|<untrusted_user_context>/);
    const systemContents = prompts.flatMap(item => Array.isArray(item) ? item.filter(message => message.role === 'system').map(message => message.content) : []);
    assert.ok(systemContents.every(content => !/<untrusted_user_context>|Preferred name: Mina|Preferred model: model-x/.test(content)));
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
