import test from 'node:test';
import assert from 'node:assert/strict';
import { executeOnCloud } from '../src/cloud-executor.mjs';

test('cloud-executor runs workers-ai directly when AI binding exists', async () => {
  const res = await executeOnCloud({
    env: { AI: { run: async () => ({ response: 'CLOUD-24X7-OK' }) } },
    job: { idempotency_key: 'k1', mode: 'solo', target_agent: 'workers-ai', task: 'ping' },
    leaseToken: 1
  });
  assert.equal(res.provider, 'workers-ai');
  assert.equal(res.output, 'CLOUD-24X7-OK');
});

test('cloud-executor returns null for local-only agents like codex', async () => {
  const res = await executeOnCloud({
    env: {},
    job: { idempotency_key: 'k2', mode: 'router', target_agent: 'codex', task: 'check repo' },
    leaseToken: 1
  });
  assert.equal(res, null);
});
