import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { MESH_PROVIDER_CONFIGS, assertMeshProviderUrl, invokeOpenAiMeshProvider } from '../src/llm-mesh.mjs';

const providerIds = ['mistral', 'huggingface', 'ollama', 'routeway', 'bazaarlink', 'orcarouter', 'unorouter', 'agnes', 'longcat', 'cheapllm', 'kilo'];

test('global free mesh providers have exact HTTPS host allowlists', () => {
  for (const id of providerIds) {
    const config = MESH_PROVIDER_CONFIGS[id];
    assert.ok(config, `${id} is registered`);
    const endpoint = new URL(config.endpoint);
    assert.equal(endpoint.protocol, 'https:');
    assert.equal(endpoint.hostname, config.allowedHost);
    assert.equal(assertMeshProviderUrl(config.endpoint, config.allowedHost), config.endpoint);
    assert.throws(() => assertMeshProviderUrl(`https://attacker.example/${id}`, config.allowedHost), /SSRF_BLOCKED/);
    assert.throws(() => assertMeshProviderUrl(config.endpoint, ''), /SSRF_BLOCKED/);
  }
});

test('mesh provider rejects URL host substitution before making a request', async () => {
  assert.throws(() => assertMeshProviderUrl('https://api.mistral.ai.attacker.example/v1/chat/completions', 'api.mistral.ai'), /SSRF_BLOCKED/);
  assert.throws(() => assertMeshProviderUrl('http://api.mistral.ai/v1/chat/completions', 'api.mistral.ai'), /https|SSRF_BLOCKED/i);
});

test('mesh failure text redacts newly supported provider secrets', async () => {
  const tokenFixture = ['mistral', 'sample', 'key', '000000'].join('-');
  await assert.rejects(invokeOpenAiMeshProvider('mistral', {
    task: 'hello', env: { MISTRAL_API_KEY: tokenFixture, MESH_ALLOW_UNKNOWN_COST_PROVIDERS: 'mistral' }, // N139 explicit unknown-cost opt-in
    fetchImpl: async () => Response.json({ error: `rejected ${tokenFixture}` }, { status: 401 }),
  }), error => {
    assert.equal(String(error.message).includes(tokenFixture), false);
    return true;
  });
});

test('Kilo keyless access requires explicit opt-in', async () => {
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    assert.equal(init.headers.authorization, undefined);
    return Response.json({ choices: [{ message: { content: 'ok' } }] });
  };
  await assert.rejects(invokeOpenAiMeshProvider('kilo', { task: 'hello', env: {}, fetchImpl }), /KILO_API_KEY is not configured/);
  assert.equal(calls, 0);
  const result = await invokeOpenAiMeshProvider('kilo', { task: 'hello', env: { ENABLE_KILO_KEYLESS: '1' }, fetchImpl });
  assert.equal(result.output, 'ok');
  assert.equal(calls, 1);
});

test('add-vault-secret PowerShell self-check succeeds without touching the vault', { skip: process.platform !== 'win32' }, () => {
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'scripts/add-vault-secret.ps1', '-SelfCheckOnly',
  ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Self-check passed/);
});
