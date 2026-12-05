import assert from 'node:assert/strict';
import test from 'node:test';
import { readVaultSecret, readVaultSecrets } from '../scripts/lib/vault-secret.mjs';

test('DPAPI helper prefers an already injected process value', () => {
  let spawned = false;
  const value = readVaultSecret('BRIDGE_MASTER_TOKEN', {
    env: { BRIDGE_SECRET: 'test-secret-in-memory' },
    platform: 'win32',
    spawnSyncImpl: () => { spawned = true; throw new Error('should not spawn'); },
  });
  assert.equal(value, 'test-secret-in-memory');
  assert.equal(spawned, false);
});

test('DPAPI helper invokes PowerShell with shell disabled and captures the key in memory only', () => {
  const calls = [];
  const value = readVaultSecret('BRIDGE_MASTER_TOKEN', {
    env: {},
    platform: 'win32',
    spawnSyncImpl: (executable, args, options) => {
      calls.push({ executable, args, options });
      return { status: 0, stdout: 'test-secret-in-memory\r\n', stderr: '' };
    },
  });
  assert.equal(value, 'test-secret-in-memory');
  assert.equal(calls[0].options.shell, false);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.ok(calls[0].args.includes('-Raw'));
});

test('DPAPI helper fails closed off Windows when the key is not injected', () => {
  assert.throws(() => readVaultSecret('BRIDGE_MASTER_TOKEN', { env: {}, platform: 'linux' }), /DPAPI vault access is available on Windows only/);
});

test('readVaultSecret accepts explicit fallback via BRIDGE_SECRET env without disk plaintext secret files', () => {
  const value = readVaultSecret('BRIDGE_MASTER_TOKEN', {
    env: { BRIDGE_SECRET: 'memory-only-token' },
    platform: 'linux',
  });
  assert.equal(value, 'memory-only-token');
});

test('readVaultSecrets returns only configured DPAPI keys and embeds validated keys inside -Command script without trailing args', () => {
  const calls = [];
  const keys = readVaultSecrets(['ZAI_API_KEY', 'GEMINI_API_KEY', 'MISSING_KEY', 'BAD;INJECT'], {
    env: {},
    platform: 'win32',
    spawnSyncImpl: (executable, args) => {
      calls.push({ executable, args });
      return { status: 0, stdout: '{"ZAI_API_KEY":"zai-test","GEMINI_API_KEY":"gem-test"}', stderr: '' };
    },
  });
  assert.deepEqual(keys, { ZAI_API_KEY: 'zai-test', GEMINI_API_KEY: 'gem-test' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.length, 4);
  assert.equal(calls[0].args[2], '-Command');
  assert.match(calls[0].args[3], /\$keys = @\('ZAI_API_KEY','GEMINI_API_KEY','MISSING_KEY'\)/);
  assert.doesNotMatch(calls[0].args[3], /BAD;INJECT/);
});
