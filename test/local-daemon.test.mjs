import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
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
    outputDir: 'E:\\AI-Workspace\\connect\\test-output', mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /empty output/);
  assert.equal(completion.provider, null);
});


test('daemon times out a hung router process and releases completion with its claim token', async () => {
  let completion; let terminated = false;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'hung-router', claim_token: 'claim-1', payload: { task: 'hang' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true };
  };
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough();
  await processOne('unused-test-secret', {
    request, timeoutMs: 5, spawn: () => child,
    terminateProcessTree: processToKill => { terminated = processToKill === child; queueMicrotask(() => child.emit('close', null)); },
  });
  assert.equal(terminated, true);
  assert.equal(completion.ok, false);
  assert.match(completion.error, /timed out after 5ms/);
  assert.equal(completion.claim_token, 'claim-1');
});


test('daemon marks known provider runtime refusals blocked instead of succeeded', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'runtime-block', claim_token: 'claim-runtime', payload: { task: 'inspect repository' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true, status: body.blocked ? 'blocked' : 'succeeded' };
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => ({ provider: 'codex', output: 'I could not inspect the repository because app runtime provisioning service is unavailable; refusing helper fallback.' }),
    outputDir: 'E:\\AI-Workspace\\connect\\test-output', mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.equal(completion.blocked, true);
  assert.equal(completion.claim_token, 'claim-runtime');
  assert.match(completion.error, /runtime provisioning unavailable/);
  assert.equal(completion.provider, 'codex');
});


test('daemon blocks unavailable builder-reviewer rather than retrying it', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'reviewer-unavailable', claim_token: 'claim-review', payload: { task: 'review change' }, decision: { mode: 'builder-reviewer' }, attempts: 1 } };
    completion = body;
    return { updated: true, status: body.blocked ? 'blocked' : 'retry_wait' };
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => { throw new Error('builder-reviewer requires an explicit diff collector and reviewer; refusing implicit approval'); },
    outputDir: 'E:\\\\AI-Workspace\\\\connect\\\\test-output', mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.equal(completion.blocked, true);
  assert.equal(completion.claim_token, 'claim-review');
  assert.match(completion.error, /not configured with a real reviewer/);
  assert.match(completion.output, /^BLOCKED:/);
});
