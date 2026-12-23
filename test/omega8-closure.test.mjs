import assert from 'node:assert/strict';
import test from 'node:test';
import { readBridgeSecret } from '../local/daemon.mjs';
import { runDshHarness } from '../local/providers/dsh-bridge.mjs';
import { isTerminalProviderError } from '../local/lib/resilience.mjs';
import { runWorkersAi } from '../scripts/bridge-router.mjs';
import { handleIngress, workerVersionMetadata } from '../src/ingress.mjs';
import { isTerminalFailure } from '../src/cloud-executor.mjs';

test('OMEGA-8 F23: version metadata is exposed as worker_version, never mislabelled as a deploy id', async () => {
  const env = {
    CF_VERSION_METADATA: { id: 'version-123', tag: 'release-tag', timestamp: '2026-12-07T00:00:00.000Z' },
    BRIDGE_STATE: { getByName: () => ({ status: async () => ({ control_mode: 'RUNNING' }) }) },
  };
  assert.deepEqual(workerVersionMetadata(env), {
    id: 'version-123', tag: 'release-tag', timestamp: '2026-12-07T00:00:00.000Z',
  });
  assert.equal(workerVersionMetadata({ CF_VERSION_METADATA: { id: 'x'.repeat(161) } }), null);
  assert.deepEqual(workerVersionMetadata({ CF_VERSION_METADATA: { id: 'v'.repeat(160), tag: 't'.repeat(161) } }), { id: 'v'.repeat(160) });
  const response = await handleIngress(new Request('https://bridge.test/status'), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.worker_version, workerVersionMetadata(env));
  assert.equal(body.deploy_id, undefined);
  const mcp = await handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_status', arguments: {} } }),
  }), { ...env, CF_WEBHOOK_SHARED_SECRET: 'daemon-test-token' });
  assert.equal(mcp.status, 200);
  const mcpBody = await mcp.json();
  assert.deepEqual(JSON.parse(mcpBody.result.content[0].text).worker_version, workerVersionMetadata(env));
});

test('OMEGA-8 F33: daemon and Workers AI reject plaintext secret file configuration', async () => {
  const env = { BRIDGE_SECRET_FILE: 'E:\\legacy\\bridge-secret.txt', BRIDGE_SECRET: '' };
  await assert.rejects(readBridgeSecret({ env, platform: 'linux' }), /process environment or DPAPI vault/);
  let requestCount = 0;
  await assert.rejects(runWorkersAi('test task', {
    env,
    platform: 'linux',
    fetch: async () => { requestCount += 1; return Response.json({ output: 'unexpected' }); },
  }), /bridge secret is not configured/);
  assert.equal(requestCount, 0);
});

test('OMEGA-8 F33: environment secret can be injected in memory without reading a file', async () => {
  let authorization = '';
  const output = await runWorkersAi('test task', {
    endpoint: 'https://bridge.example.test',
    env: { BRIDGE_DAEMON_SECRET: 'memory-only-test-secret', BRIDGE_SECRET_FILE: 'E:\\legacy\\ignored.txt', BRIDGE_WORKER_URL: 'https://bridge.example.test' }, // N133 daemon surface name
    platform: 'linux',
    fetch: async (_url, init) => {
      authorization = init.headers.authorization;
      return Response.json({ output: 'ok' });
    },
  });
  assert.equal(output, 'ok');
  assert.equal(authorization, 'Bearer memory-only-test-secret');
});

test('OMEGA-8 F22: DSH refuses to launch its default provider when the BYOK pool is empty', async () => {
  for (const baseEnv of [{}, { DSH_DEFAULT_PROVIDER: 'google', DSH_DEFAULT_MODEL: 'gemini-3.6-flash' }]) {
    let launches = 0;
    const result = await runDshHarness('safe test task', {
      mode: 'ask',
      platform: 'linux',
      baseEnv,
      useVault: false,
      syncLive: false,
      env: {
        ZAI_API_KEY: '', GEMINI_API_KEY: '', GROQ_API_KEY: '', NVIDIA_NIM_API_KEY: '',
      },
      runner: async () => { launches += 1; return 'should never run'; },
    });
    assert.equal(launches, 0);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /No BYOK provider configured/);
  }
  for (const reason of ['PI_AI_ERROR: credits exhausted', 'no credits remaining', 'insufficient_quota', 'billing required', 'No BYOK provider configured']) {
    assert.equal(isTerminalFailure({ error: reason }), true, reason);
    assert.equal(isTerminalProviderError(reason), true, reason);
  }
  assert.equal(isTerminalFailure({ error: 'temporary rate limit 429' }), false);
  assert.equal(isTerminalProviderError('temporary rate limit 429'), false);
});

test('OMEGA-8 F28: unsupported local Antigravity is absent from MCP schema and rejected before enqueue', async () => {
  const state = { status: async () => ({ control_mode: 'RUNNING' }) };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-test-token',
    BRIDGE_STATE: { getByName: () => state },
  };
  const list = await handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }), env);
  const tools = (await list.json()).result.tools;
  const dispatch = tools.find(tool => tool.name === 'bridge_dispatch');
  assert.ok(dispatch);
  assert.equal(dispatch.inputSchema.properties.target_agent.enum.includes('antigravity'), false);
  assert.equal(dispatch.inputSchema.properties.target_agent.enum.includes('antigravity-cloud'), true);

  const denied = await handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bridge_dispatch', arguments: { idempotency_key: 'agy-disabled', task: 'safe probe', target_agent: 'antigravity' } } }),
  }), env);
  const deniedBody = await denied.json();
  assert.equal(deniedBody.result.isError, true);
  assert.match(deniedBody.result.content[0].text, /no enforced read-only sandbox/i);
});
