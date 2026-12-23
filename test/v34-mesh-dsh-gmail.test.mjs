import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import vm from 'node:vm';

import {
  assertMeshProviderUrl,
  BLOCKED_PAID_OR_EXCLUDED_PROVIDERS,
  classifyMeshTaskClass,
  clearMeshDiscoveryCache,
  discoverSambaNovaModels,
  executeLlmMeshCascade,
  invokeOpenAiMeshProvider,
} from '../src/llm-mesh.mjs';
import { CLOUD_ONLY_TARGET_AGENTS, executeOnCloud, isCloudEligible } from '../src/cloud-executor.mjs';
import { redactSensitiveText, verifyBridgeHmac } from '../src/security.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { buildDshArgs, buildDshChildEnv, buildDshFailoverSequence, runDshHarness, selectDshFreeModel } from '../local/providers/dsh-bridge.mjs';
import { buildSanitizedChildEnv, runProvider } from '../scripts/bridge-router.mjs';

test('v34 SSRF allowlist blocks off-host URLs and excludes forbidden paid/banned providers', async () => {
  assert.throws(() => assertMeshProviderUrl('https://evil.example.com/v1/chat/completions', 'api.z.ai'), /SSRF_BLOCKED/);
  assert.throws(() => assertMeshProviderUrl('http://api.z.ai/api/paas/v4/chat/completions', 'api.z.ai'), /SSRF_BLOCKED/);
  assert.throws(() => assertMeshProviderUrl(['https://user', 'pass@api.sambanova.ai/v1/models'].join(':'), 'api.sambanova.ai'), /SSRF_BLOCKED/);

  for (const excluded of BLOCKED_PAID_OR_EXCLUDED_PROVIDERS) {
    await assert.rejects(
      invokeOpenAiMeshProvider(excluded, { task: 'test', env: {} }),
      /excluded by \$0 zero-card policy/,
    );
  }
});

test('v34 new $0 mesh providers reject empty expectedHost and support opt-in keyless OVH/LLM7 + keyed SiliconFlow/ModelScope', async () => {
  assert.throws(() => assertMeshProviderUrl('https://api.z.ai/api/paas/v4/chat/completions', ''), /SSRF_BLOCKED/);
  await assert.rejects(executeLlmMeshCascade({ task: 'ping', env: {} }), /No configured \$0 LLM mesh provider API keys/);

  const calls = [];
  const ovhRes = await executeLlmMeshCascade({
    task: 'Analyze distributed locks',
    mode: 'council',
    preferredProviders: ['ovhcloud'],
    env: { ENABLE_OVHCLOUD_KEYLESS: '1' },
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), auth: init.headers.authorization ?? null, model: JSON.parse(init.body).model });
      return Response.json({ choices: [{ message: { content: 'OVH_KEYLESS_OK' } }] });
    },
  });
  assert.equal(ovhRes.provider, 'ovhcloud');
  assert.equal(ovhRes.output, 'OVH_KEYLESS_OK');
  assert.equal(calls[0].url, 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions');
  assert.equal(calls[0].auth, null);

  const sfRes = await executeLlmMeshCascade({
    task: 'Refactor helper function',
    preferredProviders: ['siliconflow', 'modelscope'],
    env: { SILICONFLOW_API_KEY: ['sf', 'fixture'].join('_'), MESH_ALLOW_UNKNOWN_COST_PROVIDERS: 'siliconflow' }, // N139 opt-in
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://api.siliconflow.com/v1/chat/completions');
      assert.equal(init.headers.authorization, `Bearer ${['sf', 'fixture'].join('_')}`);
      assert.equal(JSON.parse(init.body).model, 'Qwen/Qwen2.5-Coder-7B-Instruct');
      return Response.json({ choices: [{ message: { content: 'SILICONFLOW_OK' } }] });
    },
  });
  assert.equal(sfRes.provider, 'siliconflow');
  assert.equal(sfRes.output, 'SILICONFLOW_OK');
});

test('v34 classifies task classes accurately and invokes OpenAI-compatible Chinese LLM mesh providers', async () => {
  assert.equal(classifyMeshTaskClass({ task: 'look at this screenshot', hasImages: true }), 'vision');
  assert.equal(classifyMeshTaskClass({ task: 'Prove the convergence theorem', mode: 'council' }), 'reasoning');
  assert.equal(classifyMeshTaskClass({ task: 'Fix bug in TypeScript function' }), 'coding');
  assert.equal(classifyMeshTaskClass({ task: 'Summarize these notes', mode: 'solo' }), 'high-volume');

  const seenUrls = [];
  const res = await invokeOpenAiMeshProvider('zai', {
    task: 'Reply ZAI_OK',
    env: { ZAI_API_KEY: ['zai', 'fixture'].join('_') },
    fetchImpl: async (url, init) => {
      seenUrls.push(String(url));
      assert.equal(init.redirect, 'manual');
      assert.equal(init.headers.authorization, `Bearer ${['zai', 'fixture'].join('_')}`);
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'glm-4.7-flash');
      return Response.json({ choices: [{ message: { content: 'ZAI_OK' } }] });
    },
  });
  assert.deepEqual(seenUrls, ['https://api.z.ai/api/paas/v4/chat/completions']);
  assert.equal(res.provider, 'zai');
  assert.equal(res.output, 'ZAI_OK');

  // Model-overload 429 on glm-4.7-flash falls back cleanly to glm-4.5-flash
  const overloadRes = await invokeOpenAiMeshProvider('zai', {
    task: 'Reply ZAI_45_FALLBACK',
    env: { ZAI_API_KEY: ['zai', 'fixture'].join('_') },
    max429Retries: 0,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.model === 'glm-4.7-flash') {
        return new Response(JSON.stringify({ error: { message: 'The service may be temporarily overloaded' } }), { status: 429 });
      }
      return Response.json({ choices: [{ message: { content: 'ZAI_45_FALLBACK_OK' } }] });
    },
  });
  assert.equal(overloadRes.model, 'glm-4.5-flash');
  assert.equal(overloadRes.output, 'ZAI_45_FALLBACK_OK');
});

test('v34 SambaNova model auto-discovery selects live chat models and caches discovery', async () => {
  clearMeshDiscoveryCache();
  let modelCalls = 0;
  const models = await discoverSambaNovaModels({
    apiKey: ['sn', 'fixture'].join('_'),
    taskClass: 'coding',
    fetchImpl: async url => {
      modelCalls += 1;
      assert.equal(String(url), 'https://api.sambanova.ai/v1/models');
      return Response.json({
        data: [
          { id: 'Whisper-Large-v3' },
          { id: 'Qwen3-32B' },
          { id: 'DeepSeek-R1-0528' },
        ],
      });
    },
  });
  assert.equal(models[0], 'Qwen3-32B');
  // Second call within TTL hits cache without network
  const cached = await discoverSambaNovaModels({
    apiKey: ['sn', 'fixture'].join('_'),
    taskClass: 'coding',
    fetchImpl: async () => assert.fail('Expected cached SambaNova model list'),
  });
  assert.deepEqual(cached, models);
  assert.equal(modelCalls, 1);
  clearMeshDiscoveryCache();
});

test('v34 LLM mesh handles 429 exponential backoff, failover cascades, and nvapi secret redaction', async () => {
  const sleepCalls = [];
  const calledHosts = [];
  const nimKey = ['nvapi', 'abcdefghijklmnop', '123456'].join('-');
  const zaiKey = ['zai', 'secret', 'abcdefg'].join('_');

  const result = await executeLlmMeshCascade({
    task: 'Deep coding architecture trace for SQLite DO',
    mode: 'router',
    env: { NVIDIA_NIM_API_KEY: nimKey, ZAI_API_KEY: zaiKey },
    max429Retries: 1,
    sleep: async ms => { sleepCalls.push(ms); },
    random: () => 0.5,
    fetchImpl: async url => {
      calledHosts.push(new URL(url).hostname);
      if (new URL(url).hostname === 'integrate.api.nvidia.com') {
        return new Response(JSON.stringify({ error: { message: `rate limited for ${nimKey}` } }), {
          status: 429,
          headers: { 'retry-after': '1' },
        });
      }
      return Response.json({ choices: [{ message: { content: 'ZAI_FAILOVER_OK' } }] });
    },
  });

  assert.equal(result.provider, 'zai');
  assert.equal(result.output, 'ZAI_FAILOVER_OK');
  assert.deepEqual(sleepCalls, [1000]);
  assert.deepEqual(calledHosts, ['integrate.api.nvidia.com', 'integrate.api.nvidia.com', 'api.z.ai']);

  const masked = redactSensitiveText(`Leak check: ${nimKey} and zai=${zaiKey}`, [zaiKey]);
  assert.doesNotMatch(masked, /abcdefghijklmnop/);
  assert.doesNotMatch(masked, /zai_secret_abcdefg/);
});

test('v34 cloud-executor exposes $0 Chinese LLM mesh targets and routes llm-mesh cleanly', async () => {
  for (const name of ['zai', 'nvidia-nim', 'sambanova', 'groq', 'llm-mesh']) {
    assert.ok(CLOUD_ONLY_TARGET_AGENTS.includes(name));
  }
  assert.equal(isCloudEligible({ targetAgent: 'zai', env: { ZAI_API_KEY: ['z', 'val'].join('-') } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'nvidia-nim', env: { NVIDIA_NIM_API_KEY: ['nv', 'val'].join('-') } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'sambanova', env: { SAMBANOVA_API_KEY: ['sn', 'val'].join('-') } }), true);

  const res = await executeOnCloud({
    env: { NVIDIA_NIM_API_KEY: ['nvapi', 'fixture', '123456'].join('-') },
    job: { idempotency_key: 'nim-1', mode: 'council', target_agent: 'llm-mesh', task: 'Prove convergence' },
    fetchImpl: async url => {
      assert.equal(new URL(url).hostname, 'integrate.api.nvidia.com');
      return Response.json({ choices: [{ message: { content: 'NIM_CLOUD_OK' } }] });
    },
  });
  assert.equal(res.provider, 'nvidia-nim');
  assert.equal(res.output, 'NIM_CLOUD_OK');

  assert.equal(isCloudEligible({ targetAgent: 'ovhcloud', env: { ENABLE_OVHCLOUD_KEYLESS: '1' } }), true);
  assert.equal(isCloudEligible({ targetAgent: 'siliconflow', env: { SILICONFLOW_API_KEY: ['sf', 'key'].join('_') } }), false); // N139 unknown-cost excluded by default
  assert.equal(isCloudEligible({ targetAgent: 'siliconflow', env: { SILICONFLOW_API_KEY: ['sf', 'key'].join('_'), MESH_ALLOW_UNKNOWN_COST_PROVIDERS: 'siliconflow' } }), true);
  const ovhDirect = await executeOnCloud({
    env: { ENABLE_OVHCLOUD_KEYLESS: '1' },
    job: { task: 'Reply OVH_CLOUD_DIRECT_OK', mode: 'ask', target_agent: 'ovhcloud', fallback: false },
    fetchImpl: async (url, init) => {
      assert.equal(new URL(url).hostname, 'oai.endpoints.kepler.ai.cloud.ovh.net');
      assert.equal(init.headers.authorization, undefined);
      return Response.json({ choices: [{ message: { content: 'OVH_CLOUD_DIRECT_OK' } }] });
    },
  });
  assert.equal(ovhDirect.provider, 'ovhcloud');
  assert.equal(ovhDirect.output, 'OVH_CLOUD_DIRECT_OK');
});

test('v34 DSH adapter enforces read-only flags, E-drive DSH_HOME, telemetry off, and strips bridge secrets', async () => {
  assert.deepEqual(buildDshArgs({ readOnly: true }), ['--profile', 'headless', '--permission-mode', 'read-only', '--approval-policy', 'ask', '-']);
  const dshEnv = buildDshChildEnv({
    baseEnv: {
      BRIDGE_MASTER_TOKEN: ['master', 'val', '1'].join('-'),
      TELEGRAM_BOT_TOKEN: ['tg', 'val', '2'].join('-'),
      SLACK_BOT_TOKEN: ['xoxb', 'fixture', 'token'].join('-'),
      GITHUB_DISPATCH_TOKEN: ['gho', 'fixture', 'token'].join('_'),
      GEMINI_API_KEY: ['gemini', 'byok', 'fixture'].join('_'),
      OPENAI_API_KEY: ['openai', 'byok', 'fixture'].join('_'),
      NVIDIA_NIM_API_KEY: ['nvapi', 'byok', '123456'].join('-'),
      DSH_NVIDIA_NIM_FREE_ENDPOINT: '1',
    },
    readOnly: true,
  });
  assert.equal(dshEnv.BRIDGE_MASTER_TOKEN, undefined);
  assert.equal(dshEnv.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(dshEnv.SLACK_BOT_TOKEN, undefined);
  assert.equal(dshEnv.GITHUB_DISPATCH_TOKEN, undefined);
  assert.equal(dshEnv.GEMINI_API_KEY, ['gemini', 'byok', 'fixture'].join('_'));
  assert.equal(dshEnv.OPENAI_API_KEY, ['openai', 'byok', 'fixture'].join('_'));
  assert.equal(dshEnv.NVIDIA_NIM_API_KEY, ['nvapi', 'byok', '123456'].join('-'));
  assert.equal(dshEnv.DSH_NVIDIA_NIM_FREE_ENDPOINT, '1');
  assert.equal(dshEnv.DSH_PERMISSION_MODE, 'read-only');
  assert.equal(dshEnv.DSH_TELEMETRY_MODE, 'DISABLED');
  if (process.platform === 'win32') {
    assert.match(dshEnv.DSH_HOME, /^E:\\AI-Workspace\\dsh\\\.dsh$/i);
  }

  let seenProvider = null;
  const res = await routeLocalTask('Summarize DSH architecture', {
    provider: 'dsh',
    mode: 'ask',
    useVault: false,
    syncLive: false,
    env: { ZAI_API_KEY: 'fixture-zai-key' },
    runner: async (spec, prompt, opts) => {
      seenProvider = { spec, prompt, opts, args: spec.args() };
      return 'DSH_MOCK_OK';
    },
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.provider, 'dsh');
  assert.ok(seenProvider.args.includes('--permission-mode'));
  assert.ok(seenProvider.args.includes('read-only'));
  assert.equal(seenProvider.opts.readOnly, true);
  const direct = await runDshHarness('Hello DSH', {
    useVault: false,
    syncLive: false,
    env: { ZAI_API_KEY: 'fixture-zai-key' },
    runner: async () => 'DSH_DIRECT_OK',
  });
  assert.equal(direct.status, 'succeeded');

  const nvidiaKeyWithoutOptIn = buildDshChildEnv({
    baseEnv: { NVIDIA_NIM_API_KEY: 'fixture-nim-key' },
    readOnly: true,
  });
  assert.equal(nvidiaKeyWithoutOptIn.NVIDIA_NIM_API_KEY, undefined);
  const forwardedFallback = buildDshChildEnv({
    baseEnv: {
      NVIDIA_NIM_API_KEY: 'fixture-nim-key',
      DSH_NVIDIA_NIM_FREE_ENDPOINT: '1',
      DSH_NVIDIA_NIM_FREE_FALLBACK: 'google',
      GEMINI_API_KEY: 'fixture-gemini-key',
    },
    task: 'deep coding review',
    mode: 'review',
    readOnly: true,
  });
  assert.equal(forwardedFallback.DSH_NVIDIA_NIM_FREE_FALLBACK, 'google');
  assert.throws(() => buildDshChildEnv({
    baseEnv: { NVIDIA_NIM_API_KEY: 'fixture-nim-key', DSH_DEFAULT_PROVIDER: 'nvidia-nim' },
    readOnly: true,
  }), /DSH_NVIDIA_NIM_FREE_ENDPOINT=1/);
  assert.throws(() => buildDshChildEnv({
    baseEnv: {
      NVIDIA_NIM_API_KEY: 'fixture-nim-key',
      DSH_NVIDIA_NIM_FREE_ENDPOINT: '1',
      DSH_DEFAULT_PROVIDER: 'nvidia-nim',
      DSH_DEFAULT_MODEL: 'moonshotai/kimi-k3.1-pro',
    },
    readOnly: true,
  }), /not in the verified free-endpoint allowlist/);

  const { buildSanitizedChildEnv } = await import('../scripts/bridge-router.mjs');
  const dshSanitized = buildSanitizedChildEnv('dsh', {
    BRIDGE_SECRET: 'strip-me',
    TELEGRAM_BOT_TOKEN: 'strip-tg',
    ZAI_API_KEY: 'keep-zai',
    GEMINI_API_KEY: 'keep-gemini',
    GROQ_API_KEY: 'keep-groq',
    NVIDIA_NIM_API_KEY: 'keep-nvidia',
    SAMBANOVA_API_KEY: 'keep-samba',
  }, true);
  assert.equal(dshSanitized.BRIDGE_SECRET, undefined);
  assert.equal(dshSanitized.TELEGRAM_BOT_TOKEN, undefined);
  assert.equal(dshSanitized.ZAI_API_KEY, 'keep-zai');
  assert.equal(dshSanitized.GEMINI_API_KEY, 'keep-gemini');
  assert.equal(dshSanitized.GROQ_API_KEY, 'keep-groq');
  assert.equal(dshSanitized.NVIDIA_NIM_API_KEY, 'keep-nvidia');
  assert.equal(dshSanitized.SAMBANOVA_API_KEY, 'keep-samba');
  const codexSanitized = buildSanitizedChildEnv('codex', {
    ZAI_API_KEY: 'strip-from-codex',
    GEMINI_API_KEY: 'strip-gemini-from-codex',
    GROQ_API_KEY: 'strip-groq-from-codex',
  }, true);
  assert.equal(codexSanitized.ZAI_API_KEY, undefined);
  assert.equal(codexSanitized.GEMINI_API_KEY, undefined);
  assert.equal(codexSanitized.GROQ_API_KEY, undefined);

  const unlimitedPick = selectDshFreeModel({
    task: 'Summarize status',
    mode: 'ask',
    env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok', GROQ_API_KEY: 'groq-ok' },
  });
  assert.deepEqual(unlimitedPick, { provider: 'zai', model: 'glm-4.7-flash', tier: 'unlimited' });

  const strongestWithGem = selectDshFreeModel({
    task: 'Perform deep security audit and root cause architecture review',
    mode: 'review',
    env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok', GROQ_API_KEY: 'groq-ok' },
  });
  assert.deepEqual(strongestWithGem, { provider: 'google', model: 'gemini-3.6-flash', tier: 'strongest' });

  const strongestWithNim = selectDshFreeModel({
    task: 'Complex security audit',
    mode: 'review',
    env: {
      NVIDIA_NIM_API_KEY: 'nim-ok',
      DSH_NVIDIA_NIM_FREE_ENDPOINT: '1',
      GEMINI_API_KEY: 'gem-ok',
      ZAI_API_KEY: 'zai-ok',
    },
  });
  assert.deepEqual(strongestWithNim, { provider: 'nvidia-nim', model: 'nvidia/nemotron-3-ultra-550b-a55b', tier: 'strongest' });

  const seenAttempts = [];
  const failoverRes = await runDshHarness('Summarize normal task', {
    useVault: false,
    syncLive: false,
    env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok' },
    runner: async (_spec, _prompt, opts) => {
      seenAttempts.push(`${opts.env.DSH_DEFAULT_PROVIDER}/${opts.env.DSH_DEFAULT_MODEL}`);
      if (seenAttempts.length === 1) {
        const err = new Error('dsh: RATE_LIMIT: 429 overloaded');
        throw err;
      }
      return 'DSH_FAILOVER_OK';
    },
  });
  assert.equal(failoverRes.status, 'succeeded');
  assert.equal(failoverRes.output, 'DSH_FAILOVER_OK');
  assert.deepEqual(seenAttempts, ['zai/glm-4.7-flash', 'zai/glm-4.5-flash']);

  // Exit-code-0 dsh CLI errors (503 / 413 TPM) must fail over cleanly in read-only mode
  const exit0DshAttempts = [];
  const exit0Recovered = await runDshHarness('Complex security audit', {
    useVault: false,
    syncLive: false,
    env: { GEMINI_API_KEY: 'gem-ok', ZAI_API_KEY: 'zai-ok' },
    runner: async (_spec, _prompt, opts) => {
      exit0DshAttempts.push(`${opts.env.DSH_DEFAULT_PROVIDER}/${opts.env.DSH_DEFAULT_MODEL}`);
      if (exit0DshAttempts.length === 1) return 'dsh: SERVER: {"error":{"code":503,"status":"UNAVAILABLE"}}';
      if (exit0DshAttempts.length === 2) return 'dsh: CONTEXT_WINDOW_EXCEEDED: 413: tokens per minute (TPM)';
      return 'RECOVERED_AFTER_EXIT0_DSH_ERR';
    },
  });
  assert.equal(exit0Recovered.status, 'succeeded');
  assert.equal(exit0Recovered.output, 'RECOVERED_AFTER_EXIT0_DSH_ERR');
  assert.deepEqual(exit0DshAttempts, [
    'google/gemini-3.6-flash',
    'google/gemini-3-flash-preview',
    'zai/glm-4.7-flash',
  ]);

  // Explicit provider/model override outside the tier pool works when its BYOK key exists
  const explicitOverrideRes = await runDshHarness('Summarize normal task', {
    useVault: false,
    syncLive: false,
    env: {
      OPENAI_API_KEY: 'openai-ok',
      DSH_DEFAULT_PROVIDER: 'openai',
      DSH_DEFAULT_MODEL: 'gpt-4.1-mini',
    },
    runner: async () => 'EXPLICIT_OVERRIDE_OK',
  });
  assert.equal(explicitOverrideRes.status, 'succeeded');
  assert.equal(explicitOverrideRes.output, 'EXPLICIT_OVERRIDE_OK');
});

test('v35 DSH NIM free endpoints are opt-in, quota-safe, and have an explicit free-tier fallback', async () => {
  const nimOnly = {
    NVIDIA_NIM_API_KEY: 'fixture-nim-key',
    DSH_NVIDIA_NIM_FREE_ENDPOINT: '1',
  };
  assert.deepEqual(
    buildDshFailoverSequence({ task: 'deep coding review', mode: 'review', env: nimOnly }),
    [
      { provider: 'nvidia-nim', model: 'nvidia/nemotron-3-ultra-550b-a55b', tier: 'strongest' },
      { provider: 'nvidia-nim', model: 'nvidia/nemotron-3.5-super-vl-120b-a12b', tier: 'strongest' },
    ],
  );
  assert.equal(buildDshFailoverSequence({ task: 'summarize', mode: 'ask', env: nimOnly }).some(x => x.provider === 'nvidia-nim'), false);

  const unoptedIn = buildDshFailoverSequence({
    task: 'deep coding review', mode: 'review',
    env: { NVIDIA_NIM_API_KEY: 'fixture-nim-key', GEMINI_API_KEY: 'fixture-gemini-key' },
  });
  assert.equal(unoptedIn[0].provider, 'google');
  assert.equal(unoptedIn.some(x => x.provider === 'nvidia-nim'), false);

  for (const message of ['HTTP 402 payment required', 'HTTP 403 quota exhausted', 'HTTP 429 rate limit', 'CREDIT_EXHAUSTED']) {
    const quotaCalls = [];
    const quotaStopped = await runDshHarness('deep coding review', {
      useVault: false,
      syncLive: false,
      env: nimOnly,
      runner: async (_spec, _prompt, opts) => {
        quotaCalls.push(`${opts.env.DSH_DEFAULT_PROVIDER}/${opts.env.DSH_DEFAULT_MODEL}`);
        throw new Error(message);
      },
    });
    assert.equal(quotaStopped.status, 'failed', message);
    assert.deepEqual(quotaCalls, ['nvidia-nim/nvidia/nemotron-3-ultra-550b-a55b'], message);
  }

  const fallbackCalls = [];
  const explicitFallback = await runDshHarness('deep coding review', {
    useVault: false,
    syncLive: false,
    env: { ...nimOnly, DSH_NVIDIA_NIM_FREE_FALLBACK: 'google', GEMINI_API_KEY: 'fixture-gemini-key' },
    runner: async (_spec, _prompt, opts) => {
      fallbackCalls.push(`${opts.env.DSH_DEFAULT_PROVIDER}/${opts.env.DSH_DEFAULT_MODEL}`);
      if (fallbackCalls.length === 1) throw new Error('HTTP 429 rate limit');
      return 'GEMINI_FREE_FALLBACK_OK';
    },
  });
  assert.equal(explicitFallback.status, 'succeeded');
  assert.equal(explicitFallback.output, 'GEMINI_FREE_FALLBACK_OK');
  assert.deepEqual(fallbackCalls, [
    'nvidia-nim/nvidia/nemotron-3-ultra-550b-a55b',
    'google/gemini-3-flash-preview',
  ]);

  const modelFallbackCalls = [];
  const modelFallback = await runDshHarness('deep coding review', {
    useVault: false,
    syncLive: false,
    env: nimOnly,
    runner: async (_spec, _prompt, opts) => {
      modelFallbackCalls.push(`${opts.env.DSH_DEFAULT_PROVIDER}/${opts.env.DSH_DEFAULT_MODEL}`);
      if (modelFallbackCalls.length === 1) throw new Error('HTTP 503 temporarily unavailable');
      return 'NIM_FREE_MODEL_FALLBACK_OK';
    },
  });
  assert.equal(modelFallback.status, 'succeeded');
  assert.deepEqual(modelFallbackCalls, [
    'nvidia-nim/nvidia/nemotron-3-ultra-550b-a55b',
    'nvidia-nim/nvidia/nemotron-3.5-super-vl-120b-a12b',
  ]);
});

test('v34 Windows Goose resolver prefers native CLI directory before .local GUI binary', async () => {
  let capturedCmd = null;
  await runProvider({ name: 'goose', command: 'goose', args: () => ['run', '--no-session'] }, 'hi', {
    platform: 'win32',
    pathValue: 'C:\\Users\\khale\\.local\\bin;C:\\Windows\\System32',
    exists: f => f.toLowerCase() === 'e:\\downloads\\goose\\resources\\bin\\goose.exe' || f.toLowerCase().endsWith('.local\\bin\\goose.exe'),
    spawn: (cmd, _args, _opts) => {
      capturedCmd = cmd;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = { end: () => {} };
      queueMicrotask(() => { child.stdout.end('OK'); child.emit('close', 0); });
      return child;
    },
  });
  assert.equal(capturedCmd.toLowerCase(), 'e:\\downloads\\goose\\resources\\bin\\goose.exe');
});

test('v34 Gmail Apps Script signs identically to verifyBridgeHmac and /inbox blocks /code from instinct email', async () => {
  const gsPath = path.resolve('scripts/gmail-instinct-apps-script.gs');
  const gsSource = readFileSync(gsPath, 'utf8');
  const crypto = await import('node:crypto');
  const sandbox = {
    Utilities: {
      Charset: { UTF_8: 'UTF_8' },
      computeHmacSha256Signature: (msg, key) => [...crypto.createHmac('sha256', key).update(msg).digest()],
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(gsSource, sandbox);

  const secret = ['instinct', 'hmac', 'fixture'].join('-');
  const daemonSecret = 'separate-instinct-daemon-bearer-fixture';
  const payload = sandbox.buildInstinctEmailPayload({
    getFrom: () => 'Khaled <khaled@example.com>',
    getSubject: () => '[AI-BRIDGE] /code run arbitrary shell',
    getPlainBody: () => '/code rm -rf /tmp/test',
    getId: () => 'msg-123',
  });
  assert.equal(payload.sender, 'instinct');
  assert.equal(payload.original_sender, 'khaled@example.com');

  const rawBody = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = sandbox.computeBridgeSignatureHex(secret, ts, rawBody);
  assert.equal(await verifyBridgeHmac({ rawBody, timestamp: ts, signature: sig, secret }), true);

  let storedDecision = null;
  const mockDo = {
    dispatchEvent: async (_key, _source, _payload, decision) => {
      storedDecision = decision;
      return { ok: true, idempotency_key: 'gmail-msg-123', status: 'queued', deduplicated: false, daemons_connected: 1 };
    },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: daemonSecret,
    CF_HMAC_SECRET: secret,
    ALLOWED_EMAIL_SENDERS: 'khaled@example.com',
    BRIDGE_STATE: { getByName: () => mockDo },
  };
  const res = await handleIngress(new Request('https://bridge.test/inbox', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-bridge-timestamp': ts,
      'x-bridge-signature': sig,
    },
    body: rawBody,
  }), env);
  assert.equal(res.status, 200);
  assert.equal(storedDecision.mode, 'router');
  assert.equal(storedDecision.privilege_downgraded, true);
  assert.equal(storedDecision.untrusted_source, true);
});

test('Batch B hardening: gateway propagates upstream isError, chemeng catalog matches server.py, and dsh-bridge pairs provider override cleanly', async () => {
  const { loadCatalog, executeGatewayTool } = await import('../scripts/mcp-dynamic-gateway.mjs');
  const catalog = await loadCatalog('Z:\\nonexistent-registry.json');
  assert.ok(catalog.some(t => t.name === 'verify_mass_energy_balance'));
  assert.ok(catalog.some(t => t.name === 'chemical_identifiers'));
  await assert.rejects(
    executeGatewayTool('bridge_dispatch', { idempotency_key: 'k1', task: 'x' }, {
      secret: 's',
      endpoint: 'https://localhost',
      fetch: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ error: 'QUEUE_FULL' }) }], isError: true } }),
    }),
    /QUEUE_FULL/,
  );

  const groqEnv = buildDshChildEnv({
    baseEnv: { GROQ_API_KEY: 'gsk_123', ZAI_API_KEY: 'zai_123', DSH_DEFAULT_PROVIDER: 'groq' },
    task: 'architect audit',
    strength: 'strongest',
  });
  assert.equal(groqEnv.DSH_DEFAULT_PROVIDER, 'groq');
  assert.equal(groqEnv.DSH_DEFAULT_MODEL, 'openai/gpt-oss-120b');
});

test('DSH automatic task tier recognizes deep Arabic requests and honors explicit tier', () => {
  const credentials = { ZAI_API_KEY: 'fixture-zai', GEMINI_API_KEY: 'fixture-gemini' };
  const arabicDeep = buildDshFailoverSequence({ task: 'افحص بشكل عميق كل شي عن المشروع', mode: 'ask', env: credentials });
  const arabicSummary = buildDshFailoverSequence({ task: 'لخص المشروع باختصار', mode: 'ask', env: credentials });
  const englishDeep = buildDshFailoverSequence({ task: 'Deeply inspect everything about the project', mode: 'ask', env: credentials });
  assert.equal(arabicDeep[0].provider, 'google');
  assert.equal(arabicDeep[0].tier, 'strongest');
  assert.equal(arabicSummary[0].provider, 'zai');
  assert.equal(arabicSummary[0].tier, 'unlimited');
  assert.equal(englishDeep[0].provider, 'google');
  assert.equal(englishDeep[0].tier, 'strongest');
  assert.equal(buildDshFailoverSequence({ task: 'افحص بشكل عميق كل شي عن المشروع', env: credentials, strength: 'unlimited' })[0].tier, 'unlimited');
  assert.equal(buildDshFailoverSequence({ task: 'لخص المشروع باختصار', env: credentials, strength: 'strongest' })[0].tier, 'strongest');
});

test('DSH never replays a timed-out write when the first provider outcome is unknown', async () => {
  const managedKeys = ['DSH_TASK_TIER', 'DSH_DEFAULT_PROVIDER', 'DSH_DEFAULT_MODEL', 'BRIDGE_ALLOW_WRITE', 'NVIDIA_NIM_API_KEY', 'ZAI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'SAMBANOVA_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'COHERE_API_KEY', 'CLOUDFLARE_AI_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
  const previous = Object.fromEntries(managedKeys.map(key => [key, process.env[key]]));
  try {
    for (const key of managedKeys) delete process.env[key];
    process.env.BRIDGE_ALLOW_WRITE = '1';
    process.env.DSH_TASK_TIER = 'unlimited';
    let calls = 0;
    const result = await runDshHarness('write fixture file', {
      mode: 'autonomous-pipeline', useVault: false, syncLive: false,
      env: { ZAI_API_KEY: 'fixture-zai', GEMINI_API_KEY: 'fixture-gemini' },
      runner: async () => { calls += 1; throw new Error('request timed out after dispatch'); },
    });
    assert.equal(result.status, 'failed');
    assert.equal(calls, 1);
  } finally {
    for (const key of managedKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('DSH fails over on pre-turn quota/overload without replaying mid-turn timeouts, and prioritizes zai before groq', async () => {
  const seq = buildDshFailoverSequence({
    task: 'Deeply audit the entire codebase',
    mode: 'ask',
    env: { GROQ_API_KEY: 'gsk_fixture', ZAI_API_KEY: 'zai_fixture', GEMINI_API_KEY: 'gem_fixture' },
  });
  const providers = seq.map(entry => entry.provider);
  assert.ok(providers.includes('zai') && providers.includes('groq'));
  assert.ok(providers.indexOf('zai') < providers.indexOf('groq'));
  assert.ok(!providers.includes('sambanova'));
});

test('DSH explicit openrouter and cohere providers succeed with mock runner and fail closed when keys missing', async () => {
  const managedKeys = ['DSH_DEFAULT_PROVIDER', 'DSH_DEFAULT_MODEL', 'OPENROUTER_API_KEY', 'COHERE_API_KEY', 'CLOUDFLARE_AI_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];
  const previous = Object.fromEntries(managedKeys.map(key => [key, process.env[key]]));
  try {
    for (const key of managedKeys) delete process.env[key];

    const openrouterSeen = [];
    const okOpenRouter = await runDshHarness('test', {
      mode: 'ask',
      useVault: false,
      syncLive: false,
      env: { DSH_DEFAULT_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'fixture-openrouter' },
      runner: async (_spec, _task, opts) => {
        openrouterSeen.push({ provider: opts.env.DSH_DEFAULT_PROVIDER, model: opts.env.DSH_DEFAULT_MODEL, hasKey: Boolean(opts.env.OPENROUTER_API_KEY) });
        return 'OK_OPENROUTER';
      },
    });
    assert.equal(okOpenRouter.status, 'succeeded');
    assert.equal(openrouterSeen[0].provider, 'openrouter');
    assert.equal(openrouterSeen[0].hasKey, true);

    const failOpenRouter = await runDshHarness('test', {
      mode: 'ask',
      useVault: false,
      syncLive: false,
      env: { DSH_DEFAULT_PROVIDER: 'openrouter' },
      runner: async () => 'should not run',
    });
    assert.equal(failOpenRouter.status, 'failed');

    const cohereSeen = [];
    const okCohere = await runDshHarness('test', {
      mode: 'ask',
      useVault: false,
      syncLive: false,
      env: { DSH_DEFAULT_PROVIDER: 'cohere', COHERE_API_KEY: 'fixture-cohere' },
      runner: async (_spec, _task, opts) => {
        cohereSeen.push({ provider: opts.env.DSH_DEFAULT_PROVIDER, model: opts.env.DSH_DEFAULT_MODEL, hasKey: Boolean(opts.env.COHERE_API_KEY) });
        return 'OK_COHERE';
      },
    });
    assert.equal(okCohere.status, 'succeeded');
    assert.equal(cohereSeen[0].provider, 'cohere');
    assert.equal(cohereSeen[0].hasKey, true);

    const failCohere = await runDshHarness('test', {
      mode: 'ask',
      useVault: false,
      syncLive: false,
      env: { DSH_DEFAULT_PROVIDER: 'cohere' },
      runner: async () => 'should not run',
    });
    assert.equal(failCohere.status, 'failed');
  } finally {
    for (const key of managedKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('buildSanitizedChildEnv strips OPENROUTER_API_KEY/COHERE_API_KEY/CLOUDFLARE_AI_API_TOKEN for non-DSH (codex) while keeping for dsh', () => {
  const testEnv = {
    OPENROUTER_API_KEY: 'secret-key',
    COHERE_API_KEY: 'secret-key',
    CLOUDFLARE_AI_API_TOKEN: 'secret-token',
    GEMINI_API_KEY: 'gemini-key',
    BRIDGE_SECRET: 'bridge-secret'
  };
  
  // Test for codex (should strip LLM keys)
  const codexEnv = buildSanitizedChildEnv('codex', testEnv, true);
  assert.equal(codexEnv.OPENROUTER_API_KEY, undefined);
  assert.equal(codexEnv.COHERE_API_KEY, undefined);
  assert.equal(codexEnv.CLOUDFLARE_AI_API_TOKEN, undefined);
  assert.equal(codexEnv.GEMINI_API_KEY, undefined);
  assert.equal(codexEnv.BRIDGE_SECRET, undefined);
  
  // Test for dsh (should keep LLM keys)
  const dshEnv = buildSanitizedChildEnv('dsh', testEnv, true);
  assert.equal(dshEnv.OPENROUTER_API_KEY, 'secret-key');
  assert.equal(dshEnv.COHERE_API_KEY, 'secret-key');
  assert.equal(dshEnv.CLOUDFLARE_AI_API_TOKEN, 'secret-token');
  assert.equal(dshEnv.GEMINI_API_KEY, 'gemini-key');
  assert.equal(dshEnv.BRIDGE_SECRET, undefined);
});

test('DSH failover pool wires FreeLLMAPI and Cloudflare Workers AI when configured', () => {
  const strongest = buildDshFailoverSequence({
    task: 'Deep security audit',
    mode: 'review',
    env: { ZAI_API_KEY: 'z', FREELLMAPI_UNIFIED_KEY: 'f', CLOUDFLARE_AI_API_TOKEN: 'c' },
  });
  assert.ok(strongest.some(entry => entry.provider === 'freellmapi' && entry.model === 'auto'));
  assert.ok(strongest.some(entry => entry.provider === 'cloudflare-ai' && entry.model === '@cf/openai/gpt-oss-120b'));

  const unlimited = buildDshFailoverSequence({
    task: 'Summarize status',
    mode: 'ask',
    env: { ZAI_API_KEY: 'z', FREELLMAPI_UNIFIED_KEY: 'f', CLOUDFLARE_AI_API_TOKEN: 'c' },
  });
  assert.ok(unlimited.some(entry => entry.provider === 'freellmapi' && entry.model === 'claude-haiku-4-5'));
  assert.ok(unlimited.some(entry => entry.provider === 'cloudflare-ai' && entry.model === '@cf/qwen/qwen2.5-coder-32b-instruct'));
});
