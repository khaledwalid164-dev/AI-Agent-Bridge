import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { processOne } from '../scripts/local-daemon.mjs';

test('daemon claims, executes, and acknowledges a successful job', async () => {
  const calls = [];
  const request = async (route, _secret, body) => {
    calls.push({ route, body });
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'success-flow', lease_token: 9, payload: { task: 'complete task' }, decision: { mode: 'router' }, attempts: 1 } };
    if (route === '/jobs/complete') return { updated: true, status: 'succeeded' };
    assert.fail(`unexpected daemon request ${route}`);
  };
  const logged = [];
  const processed = await processOne('fixture', {
    request,
    routeTask: async task => ({ provider: 'codex', output: `finished: ${task}` }),
    log: async message => logged.push(message),
    outputDir: 'E:\\AI-Workspace\\connect\\test-output',
    mkdir: async () => {},
    writeFile: async () => {},
  });
  assert.equal(processed, true);
  assert.deepEqual(calls.map(call => call.route), ['/jobs/claim-next', '/jobs/complete']);
  assert.deepEqual(calls[0].body, {});
  assert.equal(calls[1].body.ok, true);
  assert.equal(calls[1].body.status, undefined);
  assert.equal(calls[1].body.idempotency_key, 'success-flow');
  assert.equal(calls[1].body.lease_token, 9);
  assert.equal(calls[1].body.provider, 'codex');
  assert.equal(calls[1].body.output, 'finished: complete task');
  assert.match(logged[0], /job=success-flow result=succeeded/);
});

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

test('daemon rejects a fenced provider error envelope as failed output', async () => {
  let completion;
  await processOne('fixture', {
    request: async (route, _secret, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'fenced-error', payload: { task: 'run' }, decision: { mode: 'router' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'retry_wait' };
    },
    routeTask: async () => '```json\n{"error":"provider failed"}\n```',
    log: async () => {},
    writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /provider envelope/i);
});

test('daemon surfaces output promotion failure after completion acknowledgement', async () => {
  const calls = [];
  const outputDir = await mkdtemp(path.join(process.cwd(), '.test-local-daemon-'));
  try {
    await assert.rejects(processOne('fixture', {
      request: async (route, _secret, body) => {
        calls.push(route);
        return route === '/jobs/claim-next'
          ? { job: { idempotency_key: 'rename-failure', lease_token: 7, payload: { task: 'run' }, attempts: 1 } }
          : { updated: true, status: 'succeeded' };
      },
      routeTask: async () => 'valid result',
      log: async () => {},
      outputDir,
      rename: async () => { throw new Error('promotion failed'); },
    }), /promotion failed/);
    assert.deepEqual(calls, ['/jobs/claim-next', '/jobs/complete']);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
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
