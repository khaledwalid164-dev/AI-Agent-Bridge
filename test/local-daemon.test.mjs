import assert from 'node:assert/strict';
import test from 'node:test';
import { processOne } from '../scripts/local-daemon.mjs';

test('daemon reports failure if durable output cannot be written', async () => {
  const calls = [];
  const request = async (route, _secret, body) => {
    calls.push({ route, body });
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'write-failure', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    return { updated: true, status: 'retry_wait' };
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => 'valid result',
    log: async () => {},
    outputDir: 'Z:\\missing-parent\\result',
    writeFile: async () => { throw new Error('simulated disk failure'); },
    mkdir: async () => {},
  });
  assert.equal(calls[1].route, '/jobs/complete');
  assert.equal(calls[1].body.ok, false);
  assert.match(calls[1].body.error, /disk failure/);
});

test('daemon preserves the selected provider in the completion record', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'provider-proof', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true };
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => ({ provider: 'codex', output: 'proof' }),
    log: async () => {},
    outputDir: 'E:\\AI-Workspace\\connect\\test-output',
    mkdir: async () => {},
    writeFile: async () => {},
  });
  assert.equal(completion.ok, true);
  assert.equal(completion.provider, 'codex');
  assert.equal(completion.output, 'proof');
});

test('daemon does not mark empty router output as success', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'empty-output', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true };
  };
  await processOne('unused-test-secret', {
    request, routeTask: async () => ({ provider: 'codex', output: '  ' }),
    log: async () => {},
    outputDir: 'E:\\AI-Workspace\\connect\\test-output', mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /empty output/);
  assert.equal(completion.provider, 'codex');
});

test('daemon treats an unacknowledged completion as a failure', async () => {
  const request = async route => route === '/jobs/claim-next'
    ? { job: { idempotency_key: 'stale-job', lease_token: 2, payload: { task: 'test' } } }
    : { updated: false };
  await assert.rejects(processOne('fixture', {
    request,
    routeTask: async () => '',
    log: async () => assert.fail('A rejected completion cannot be logged as accepted'),
  }), /rejected job completion/);
});
