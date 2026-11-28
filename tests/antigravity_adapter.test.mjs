import test from 'node:test';
import assert from 'node:assert/strict';
import { createAntigravityAdapter } from '../adapters/antigravity/antigravity-adapter.mjs';

test('status fails closed when URL or auth is missing', async () => {
  const noUrl = createAntigravityAdapter({});
  assert.deepEqual(await noUrl.status(), {
    available: false,
    reason: 'ANTIGRAVITY_BRIDGE_URL is not configured',
  });

  const noAuth = createAntigravityAdapter({
    ANTIGRAVITY_BRIDGE_URL: 'https://antigravity.example.com/a2a',
  });
  assert.deepEqual(await noAuth.status(), {
    available: false,
    reason: 'ANTIGRAVITY_BRIDGE_TOKEN or ANTIGRAVITY_HMAC_SECRET is required',
  });
});

test('status blocks SSRF localhost and non-https URLs', async () => {
  const httpUrl = createAntigravityAdapter({
    ANTIGRAVITY_BRIDGE_URL: 'http://antigravity.example.com/a2a',
    ANTIGRAVITY_BRIDGE_TOKEN: 'tok',
  });
  const res1 = await httpUrl.status();
  assert.equal(res1.available, false);

  const localUrl = createAntigravityAdapter({
    ANTIGRAVITY_BRIDGE_URL: 'https://127.0.0.1/a2a',
    ANTIGRAVITY_BRIDGE_TOKEN: 'tok',
  });
  const res2 = await localUrl.status();
  assert.equal(res2.available, false);

  const ok = createAntigravityAdapter({
    ANTIGRAVITY_BRIDGE_URL: 'https://antigravity.example.com/a2a',
    ANTIGRAVITY_BRIDGE_TOKEN: 'tok',
    ALLOWED_AGENT_HOSTS: 'antigravity.example.com',
  });
  assert.deepEqual(await ok.status(), { available: true });
});

test('start throws when unconfigured and cancel requires executionId', async () => {
  const adapter = createAntigravityAdapter({});
  await assert.rejects(() => adapter.start({ taskId: 't1', objective: 'hi' }), /not configured/);
  await assert.rejects(() => adapter.cancel(''), /executionId is required/);
});