import test from 'node:test';
import assert from 'node:assert/strict';
import { drainConcurrentJobs, prepareRuntimeEnvironment, createDaemonWebSocketClient, processClaimedJob } from '../local/daemon.mjs';
import { circuitBreaker, routeLocalTask } from '../local/bridge-router.mjs';
import { isHelperFailureOutput, ProviderCircuitBreaker, ProviderSemaphore, sanitizeProviderError } from '../local/lib/resilience.mjs';
import { processOne } from '../scripts/local-daemon.mjs';
import { codexArgs, PROVIDERS, runProvider } from '../scripts/bridge-router.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const tick = () => new Promise(resolve => setImmediate(resolve));

test('claim failure waits for already active providers before releasing the drain', async () => {
  let finish;
  const provider = new Promise(resolve => { finish = resolve; });
  let claims = 0, settled = false;
  const drain = drainConcurrentJobs({ secret: 'fixture', maxConcurrent: 2,
    request: async () => { if (++claims === 1) return { job: { idempotency_key: 'first' } }; throw new Error('network unavailable'); },
    processJob: async () => provider,
  });
  const observed = drain.then(() => { settled = true; }, error => { settled = true; return error; });
  await tick();
  assert.equal(settled, false);
  finish({ status: 'succeeded' });
  assert.match((await observed).message, /network unavailable/);
});

test('result observer failure is contained until all active providers settle', async () => {
  let finishSecond;
  const second = new Promise(resolve => { finishSecond = resolve; });
  let claims = 0, settled = false;
  const drain = drainConcurrentJobs({ secret: 'fixture', maxConcurrent: 2,
    request: async () => ({ job: ++claims <= 2 ? { idempotency_key: String(claims) } : null }),
    processJob: async ({ job }) => job.idempotency_key === '1' ? { status: 'succeeded' } : second,
    onResult: async () => { throw new Error('disk unavailable'); },
  });
  const observed = drain.catch(error => { settled = true; return error; });
  await tick();
  assert.equal(settled, false);
  finishSecond({ status: 'succeeded' });
  assert.ok(await observed instanceof AggregateError);
});

test('runtime preserves configured isolated Codex home and rejects sibling paths', () => {
  const env = { CODEX_HOME: 'E:\\AI-Workspace\\custom-codex-home' };
  assert.equal(prepareRuntimeEnvironment(env, 'win32', 'E:\\AI-Workspace').CODEX_HOME, 'E:\\AI-Workspace\\custom-codex-home');
  assert.equal(prepareRuntimeEnvironment({ CODEX_HOME: 'E:\\AI-Workspace-other\\auth' }, 'win32', 'E:\\AI-Workspace').CODEX_HOME, 'E:\\AI-Workspace\\codex-home');
});

test('nonzero command evidence overrides a provider success label and preserves provenance', async () => {
  let completion;
  await processClaimedJob({ secret: 'fixture', job: { idempotency_key: 'nonzero', lease_token: 1, payload: { task: 'run' } },
    route: async () => ({ status: 'succeeded', provider: 'goose', output: 'Wrapped explanation', exit_code: 2, stderr: 'diagnostic '.repeat(80) }),
    request: async (_route, _secret, body) => { completion = body; return { updated: true, status: 'retry_wait' }; },
  });
  assert.equal(completion.ok, false);
  assert.equal(completion.provider, 'goose');
  assert.equal(completion.error_details.exit_code, 2);
  assert.ok(completion.error_details.stderr_tail.length > 400);
});

test('daemon rejects top-level provider error envelopes, including cloud fallback output', async () => {
  for (const output of [
    JSON.stringify({ error: 'requested README task was not performed' }),
    '[Cloud fallback: workers-ai] {"error":"requested README task was not performed"}',
    '```json\n{"error":"requested README task was not performed"}\n```',
    JSON.stringify({ status: 'failure', message: 'provider task failed' }),
    JSON.stringify({ exit_code: 17, message: 'command failed' }),
  ]) {
    let completion;
    const result = await processClaimedJob({
      secret: 'fixture-secret',
      job: { idempotency_key: `false-success-${Buffer.from(output).toString('hex').slice(0, 12)}`, lease_token: 1, payload: { task: 'perform task' } },
      route: async () => ({ status: 'succeeded', provider: 'codex', output }),
      request: async (route, _secret, body) => {
        if (route === '/jobs/complete') { completion = body; return { updated: true, status: 'retry_wait' }; }
        return { ok: true };
      },
      outputDir: process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp\\daemon-false-success-test' : undefined,
    });
    assert.equal(completion.ok, false, output);
    assert.equal(completion.blocked, false, output);
    assert.equal(completion.provider, 'codex', output);
    assert.match(completion.error, /requested README|reported failure|command failed|reported exit_code/);
    assert.ok(completion.error_details.root_cause.length > 0);
    assert.notEqual(result.status, 'succeeded');
  }
});

test('non-Codex builder-reviewer cannot bypass isolation by using ordinary text routing', async () => {
  const result = await routeLocalTask('modify source', { provider: 'goose', mode: 'builder-reviewer' });
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /isolated builder/);
});

test('semaphore holds capacity while handing a permit to queued callers', async () => {
  const semaphore = new ProviderSemaphore({ codex: 1 });
  let release, active = 0, maximum = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const work = async wait => { active++; maximum = Math.max(maximum, active); await wait; active--; };
  const first = semaphore.withPermit('codex', () => work(gate));
  const queued = semaphore.withPermit('codex', () => work(tick()));
  release();
  const newcomer = Promise.resolve().then(() => semaphore.withPermit('codex', () => work(tick())));
  await Promise.all([first, queued, newcomer]);
  assert.equal(maximum, 1);
  assert.equal(semaphore.active('codex'), 0);
});

test('failed WebSocket ping discards stale socket so reconnect can create a replacement', () => {
  const timers = [];
  const sockets = [];
  class Socket {
    constructor() { this.listeners = {}; sockets.push(this); }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    send() { throw new Error('socket broken'); }
    close() { this.listeners.close?.(); }
  }
  const client = createDaemonWebSocketClient({ secret: 'fixture', workerUrl: 'https://bridge.example.invalid', WebSocketImpl: Socket,
    setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer: () => {}, random: () => 0,
  });
  sockets[0].listeners.open();
  timers.shift()();
  assert.equal(client.connected, false);
  timers.shift()();
  assert.equal(sockets.length, 2);
  client.close();
});

test('prose runtime errors (MODULE_NOT_FOUND, Traceback) fail F1 across both daemon paths and isHelperFailureOutput', async () => {
  assert.equal(isHelperFailureOutput("Sure! Error: Cannot find module '/x.js' (MODULE_NOT_FOUND)"), true);
  assert.equal(isHelperFailureOutput('Traceback (most recent call last):\n  File "a.py"'), true);

  let completion;
  await processOne('fixture', {
    request: async (route, _s, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'prose-script-1', lease_token: 3, payload: { task: 'run' }, decision: { mode: 'router' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'dead_letter' };
    },
    routeTask: async () => ({ provider: 'gemini', output: "Here is output:\nError: Cannot find module '/missing.js' (MODULE_NOT_FOUND)" }),
    log: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /MODULE_NOT_FOUND/);
  assert.equal(completion.lease_token, 3);
  assert.equal(completion.execution_plane, 'local-daemon');
});

test('read-only codexArgs ignores BRIDGE_ALLOW_WRITE and agy/ollama avoid argv flag injection', async () => {
  const prev = process.env.BRIDGE_ALLOW_WRITE;
  process.env.BRIDGE_ALLOW_WRITE = '1';
  try {
    const pinned = ['-c', 'model="gpt-6-luna"', '-c', 'model_reasoning_effort="low"'];
    assert.deepEqual(codexArgs('hi', 'ask'), [...pinned, 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-']);
    assert.deepEqual(codexArgs('hi', 'router'), [...pinned, 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-']);
    assert.deepEqual(codexArgs('hi', 'builder-reviewer'), [...pinned, 'exec', '--skip-git-repo-check', '-']);
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_ALLOW_WRITE;
    else process.env.BRIDGE_ALLOW_WRITE = prev;
  }

  const agyProvider = PROVIDERS.find(p => p.name === 'agy');
  assert.deepEqual(agyProvider.args('--help'), ['-p', '--', '--help']);

  const ollamaProvider = PROVIDERS.find(p => p.name === 'ollama');
  let captured;
  await runProvider(ollamaProvider, '--malicious-flag && calc.exe', {
    platform: 'linux',
    spawn: (cmd, args, opts) => {
      captured = { cmd, args, opts, stdin: null };
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = { end: v => { captured.stdin = v; } };
      queueMicrotask(() => { child.stdout.end('safe ollama output'); child.emit('close', 0); });
      return child;
    },
  });
  assert.deepEqual(captured.args, ['run', 'codellama']);
  assert.equal(captured.opts.shell, false);
  assert.equal(captured.stdin, '--malicious-flag && calc.exe');
});

test('C8: poison-pill task failures do not trip ProviderCircuitBreaker or starve healthy jobs', async () => {
  let now = 1000;
  const breaker = new ProviderCircuitBreaker({ threshold: 3, cooldownMs: 120_000, clock: () => now });
  for (let i = 0; i < 4; i += 1) {
    await assert.rejects(routeLocalTask(`FAILHARD-${i}`, {
      provider: 'chatgpt',
      mode: 'ask',
      runner: async () => {
        const err = new Error('Test command exited with status 1');
        err.exitCode = 1;
        err.stderr = 'Assertion failed in task';
        throw err;
      },
    }), /exited with status 1/);
  }
  // Healthy task still runs cleanly through the shared singleton breaker after 4 deterministic task failures
  assert.equal(circuitBreaker.isOpen('chatgpt'), false);
  const healthy = await routeLocalTask('healthy job', {
    provider: 'chatgpt',
    mode: 'ask',
    runner: async () => 'HEALTHY-OK',
  });
  assert.equal(healthy.status, 'succeeded');
  assert.equal(healthy.output, 'HEALTHY-OK');

  // Outage / quota errors still trip the provider breaker as designed
  for (let i = 0; i < 3; i += 1) {
    await assert.rejects(breaker.run('codex', async () => { throw new Error('spawn ENOENT'); }));
  }
  assert.equal(breaker.isOpen('codex'), true);
});

test('sanitizeProviderError masks passwords, Basic auth, JWT, AWS, Groq, CF, and OAuth tokens', () => {
  const sample = [
    'password=hunter2',
    'Authorization: Basic dXNlcjpwYXNz',
    'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123',
    'gsk_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    'cfut_dddddddddddddddddddddddddddddddddddddddd',
    'ab_oauth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456',
  ].join(' ');
  const cleaned = sanitizeProviderError(sample);
  assert.doesNotMatch(cleaned, /hunter2|dXNlcjpwYXNz|sk-ant-|gsk_eeee|cfut_dddd|ab_oauth_aaaa|AKIAIOSFODNN7EXAMPLE|eyJhbGci/);
});
