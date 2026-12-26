import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { runChatgptCodex } from '../local/providers/chatgpt-codex-bridge.mjs';
import { ProviderSemaphore, ProviderCircuitBreaker, sanitizeProviderError } from '../local/lib/resilience.mjs';
import { getHttpFallbackProviders, routeLocalTask, runHttpFallback } from '../local/bridge-router.mjs';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';
import { createDaemonWebSocketClient, drainConcurrentJobs, prepareRuntimeEnvironment, processClaimedJob } from '../local/daemon.mjs';

test('Codex nonzero exit preserves sanitized stderr through router and daemon completion', async () => {
  let completion;
  await processClaimedJob({
    secret: 'diagnostic-fixture-secret',
    job: { idempotency_key: 'diagnostic-chain', target_agent: 'codex', lease_token: 1, payload: { task: 'diagnostic' }, decision: {} },
    request: async (route, secret, body) => { completion = body; return { updated: true, status: 'retry_wait' }; },
    route: (task, options) => routeLocalTask(task, { ...options, runner: async () => {
      const error = new Error('Controlled command failure');
      error.exitCode = 7;
      error.stderr = '\u001b[31m' + 'real diagnostic context '.repeat(28) + '\u001b[0m';
      throw error;
    } }),
  });
  assert.equal(completion.ok, false);
  assert.equal(completion.error_details.exit_code, 7);
  assert.ok(completion.error_details.stderr_tail.length > 400);
  assert.doesNotMatch(completion.error_details.stderr_tail, /\u001b\[/);
});

test('chatgpt provider passes prompt to direct Codex runner with read-only sandbox', async t => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-test-'));
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });
  const task = 'اقتباس " \' ` $() && || ;';
  const readOnlyArgs = [...CODEX_CAP_ARGS, 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'];
  for (const withAuthFile of [false, true]) {
    if (withAuthFile) writeFileSync(path.join(home, 'auth.json'), '{}');
    const expectedArgs = withAuthFile ? ['-c', 'cli_auth_credentials_store="file"', ...readOnlyArgs] : readOnlyArgs;
    const result = await runChatgptCodex(task, { runner: async (provider, prompt, options) => {
      assert.equal(provider.name, 'codex');
      assert.deepEqual(provider.args(), expectedArgs);
      assert.ok(provider.args().includes('model="gpt-6-luna"'));
      assert.ok(provider.args().includes('model_reasoning_effort="low"'));
      assert.equal(prompt, task);
      assert.equal(options.cwd, undefined);
      return 'OK';
    } });
    assert.deepEqual(result, { status: 'succeeded', provider: 'codex', output: 'OK' });
  }
});

test('builder-reviewer cannot claim success without worktree and verified review', async () => {
  const result = await runChatgptCodex('fix', { mode: 'builder-reviewer', builderRun: async () => ({ approved: false, feedback: 'No diff' }) });
  assert.equal(result.status, 'blocked');
  assert.equal(result.approved, false);
  const approved = await runChatgptCodex('fix', { mode: 'builder-reviewer', builderRun: async (task, options) => {
    assert.equal(task, 'fix');
    assert.equal(typeof options.getDiff, 'function');
    assert.equal(typeof options.review, 'function');
    return { approved: true, iterations: 1 };
  } });
  assert.equal(approved.status, 'succeeded');
});

test('provider semaphore enforces one active chatgpt call', async () => {
  const semaphore = new ProviderSemaphore();
  let release;
  const first = semaphore.withPermit('chatgpt', () => new Promise(resolve => { release = resolve; }));
  let secondStarted = false;
  const second = semaphore.withPermit('chatgpt', async () => { secondStarted = true; });
  await Promise.resolve();
  assert.equal(semaphore.active('chatgpt'), 1);
  assert.equal(secondStarted, false);
  release();
  await Promise.all([first, second]);
  assert.equal(secondStarted, true);
});

test('circuit breaker opens after three failures then recovers after 120 seconds', async () => {
  let now = 0;
  const breaker = new ProviderCircuitBreaker({ clock: () => now });
  for (let i = 0; i < 3; i++) await assert.rejects(breaker.run('codex', async () => { throw new Error('failed'); }));
  assert.equal(breaker.isOpen('codex'), true);
  await assert.rejects(breaker.run('codex', async () => 'unexpected'), /circuit open/);
  now = 120_000;
  assert.equal(await breaker.run('codex', async () => 'OK'), 'OK');
});

test('provider errors strip CLIXML, ANSI, and configured secrets', async () => {
  const redacted = sanitizeProviderError('\x1b[31mproblem\x1b[0m secret-value #< CLIXML<token>', ['secret-value']);
  assert.equal(redacted, 'problem [REDACTED] ');
  const failed = await runChatgptCodex('test', { runner: async () => { throw new Error('Bearer unsafe-value'); } });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'Bearer [REDACTED]');
});

test('local router sends chatgpt tasks to the Codex session', async () => {
  const result = await routeLocalTask('test', { provider: 'chatgpt', runner: async () => 'routed' });
  assert.equal(result.provider, 'codex');
  assert.equal(result.output, 'routed');
});

test('auto routing fails over from unavailable Codex to Goose without claiming false success', async () => {
  const tried = [];
  const result = await routeLocalTask('test', { provider: 'auto', executeProvider: async name => {
    tried.push(name);
    if (name === 'chatgpt') throw new Error('not logged in');
    return { status: 'succeeded', provider: name, output: 'OK' };
  } });
  assert.deepEqual(tried, ['chatgpt', 'goose']);
  assert.equal(result.provider, 'goose');
});

test('HTTP fallback eligibility requires credentials or explicit keyless opt-in', () => {
  assert.deepEqual(getHttpFallbackProviders({}), []);
  assert.deepEqual(getHttpFallbackProviders({ FREELLMAPI_UNIFIED_KEY: 'fixture-freellmapi-key', GEMINI_API_KEY: 'fixture-gemini-key' }), ['freellmapi', 'gemini']);
  assert.deepEqual(getHttpFallbackProviders({ BRIDGE_ENABLE_OVH_FALLBACK: '1', BRIDGE_ENABLE_LLM7_FALLBACK: 'true' }), ['ovh']);
});

test('auto routing reaches mocked HTTP fallback after local providers fail', async () => {
  const tried = [];
  const result = await routeLocalTask('offline task', {
    provider: 'auto',
    env: { FREELLMAPI_UNIFIED_KEY: 'fixture-freellmapi-key' },
    executeProvider: async name => { tried.push(name); throw new Error(`${name} unavailable`); },
    executeHttpFallback: async (name, task) => {
      tried.push(name);
      assert.equal(task, 'offline task');
      return { status: 'succeeded', provider: name, output: 'HTTP_OK' };
    },
  });
  assert.deepEqual(tried, ['chatgpt', 'goose', 'dsh', 'freellmapi']);
  assert.equal(result.output, 'HTTP_OK');
});

test('HTTP fallback sends selected credential and prompt only to configured endpoint', async () => {
  let request;
  const result = await runHttpFallback('summarize', {
    provider: 'freellmapi',
    env: { FREELLMAPI_UNIFIED_KEY: 'fixture-freellmapi-key', GEMINI_API_KEY: 'must-not-leak' },
    fetch: async (url, options) => {
      request = { url, options };
      return { ok: true, json: async () => ({ choices: [{ message: { content: 'FREE_OK' } }] }) };
    },
  });
  assert.equal(request.url, 'http://127.0.0.1:3131/v1/chat/completions');
  assert.equal(request.options.headers.authorization, 'Bearer fixture-freellmapi-key');
  assert.equal(request.options.redirect, 'manual');
  assert.deepEqual(JSON.parse(request.options.body), { model: 'auto', messages: [{ role: 'user', content: 'summarize' }], stream: false });
  assert.equal(result.output, 'FREE_OK');
});

test('keyless fallback is opt-in and failed auto fallback redacts configured secrets', async () => {
  await assert.rejects(runHttpFallback('x', { provider: 'ovh', env: {}, fetch: async () => { throw new Error('must not fetch'); } }), /BRIDGE_ENABLE_OVH_FALLBACK=1/);
  await assert.rejects(runHttpFallback('x', { provider: 'llm7', env: { BRIDGE_ENABLE_LLM7_FALLBACK: '1' }, fetch: async (url, options) => {
    assert.equal(url, 'https://api.llm7.io/v1/chat/completions');
    assert.equal(options.headers.authorization, undefined);
    return { ok: false, status: 503 };
  } }), /llm7 HTTP 503/);

  await assert.rejects(routeLocalTask('offline', {
    provider: 'auto', env: { FREELLMAPI_UNIFIED_KEY: 'fixture-secret-value' },
    executeProvider: async () => { throw new Error('local provider unavailable'); },
    executeHttpFallback: async () => { throw new Error('request failed Bearer fixture-secret-value'); },
  }), error => {
    assert.doesNotMatch(error.message, /fixture-secret-value/);
    assert.match(error.message, /\[REDACTED\]/);
    return true;
  });
});

test('daemon renews the claimed lease during a slow provider run and completes it', async () => {
  const calls = [];
  const request = async (path, secret, body) => {
    assert.equal(secret, 'fixture-secret');
    calls.push({ path, body });
    if (path === '/jobs/claim-next') return { job: { idempotency_key: 'test-lease', lease_token: 7, payload: { task: 'run' }, decision: { mode: 'router' } } };
    if (path === '/jobs/complete') return { updated: true, status: 'blocked' };
    return { ok: true };
  };
  const result = await processClaimedJob({
    secret: 'fixture-secret', request, heartbeatMs: 5,
    outputDir: 'E:\\AI-Workspace\\outputs',
    route: async () => { await new Promise(resolve => setTimeout(resolve, 25)); return { status: 'blocked', provider: 'codex', reason: 'no review' }; },
  });
  assert.equal(result.status, 'blocked');
  assert.ok(calls.some(call => call.path === '/jobs/heartbeat' && call.body.lease_token === 7));
  const complete = calls.find(call => call.path === '/jobs/complete');
  assert.equal(complete.body.ok, false);
  assert.equal(complete.body.blocked, true);
});

test('daemon confines Codex, npm, temp and state paths to E on Windows', () => {
  const env = prepareRuntimeEnvironment({ PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\test', APPDATA: 'C:\\Users\\test\\AppData\\Roaming', GOOSE_BIN_DIR: 'E:\\Downloads\\Goose\\resources\\bin' }, 'win32', 'E:\\AI-Workspace');
  for (const name of ['CODEX_HOME', 'TEMP', 'TMP', 'NPM_CONFIG_CACHE', 'BRIDGE_STATE_DIR', 'BRIDGE_TEMP_DIR']) {
    assert.match(env[name], /^E:/);
  }
  assert.match(env.PATH, /Goose/);
  assert.match(env.PATH, /npm-global/);
});

test('burst drain claims distinct jobs with bounded concurrent execution', async () => {
  const pending = Array.from({ length: 4 }, (_, i) => ({ idempotency_key: `job-${i}` }));
  let active = 0;
  let peak = 0;
  const claimed = await drainConcurrentJobs({
    secret: 'fixture-secret', maxConcurrent: 2,
    request: async () => ({ job: pending.shift() ?? null }),
    processJob: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return { status: 'succeeded' };
    },
  });
  assert.equal(claimed, 4);
  assert.equal(peak, 2);
});

test('daemon blocks JSON approved:false instead of persisting a false success', async () => {
  let completion;
  const result = await processClaimedJob({
    secret: 'fixture-secret',
    job: { idempotency_key: 'reject-review', lease_token: 2, payload: { task: 'review' } },
    request: async (route, secret, body) => {
      assert.equal(secret, 'fixture-secret');
      if (route === '/jobs/complete') { completion = body; return { updated: true, status: 'blocked' }; }
      throw new Error(`Unexpected route ${route}`);
    },
    route: async () => ({ status: 'succeeded', provider: 'codex', output: '{"approved":false}' }),
  });
  assert.equal(result.status, 'blocked');
  assert.equal(completion.ok, false);
  assert.equal(completion.blocked, true);
  assert.equal(completion.output, '');
});

test('rejected completion removes pending output and reports the conflict', async () => {
  const base = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
  const outputDir = await mkdtemp(path.join(base, 'bridge-lease-test-'));
  try {
    const result = await processClaimedJob({
      secret: 'fixture-secret', outputDir,
      job: { idempotency_key: 'stale-job', lease_token: 4, payload: { task: 'run' } },
      route: async () => ({ status: 'succeeded', provider: 'codex', output: 'valid result' }),
      request: async route => { if (route === '/jobs/complete') throw new Error('HTTP 409 stale lease'); throw new Error('Unexpected route'); },
    });
    assert.equal(result.status, 'completion_rejected');
    assert.deepEqual(await readdir(outputDir), []);
  } finally { await rmdir(outputDir); }
});

test('daemon connects authenticated /ws/daemon and wakes immediate job claim on job_available', async () => {
  const sockets = [];
  const wakes = [];
  const timers = [];
  class FakeWebSocket {
    constructor(url, options) { this.url = url; this.options = options; this.listeners = {}; sockets.push(this); }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    send(value) { this.sent = value; }
    close() {}
    emit(name, event = {}) { this.listeners[name]?.(event); }
  }
  const client = createDaemonWebSocketClient({
    workerUrl: 'https://bridge.test', secret: 'not-logged', WebSocketImpl: FakeWebSocket,
    onWake: reason => wakes.push(reason), pingIntervalMs: 100, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer: () => {},
  });
  assert.equal(sockets[0].url, 'wss://bridge.test/ws/daemon');
  assert.equal(sockets[0].options[0], 'bridge-daemon-v1');
  assert.match(sockets[0].options[1], /^bridge-daemon-auth\.[A-Za-z0-9_-]+$/);
  sockets[0].emit('open');
  sockets[0].emit('message', { data: JSON.stringify({ type: 'job_available', idempotency_key: 'wake-test' }) });
  assert.deepEqual(wakes, ['connected', 'job_available']);
  let immediateClaims = 0;
  for (const wake of wakes) if (wake === 'job_available') immediateClaims += 1;
  assert.equal(immediateClaims, 1);
  client.close();
});

test('bridge-doctor discovers Goose from a platform-native install directory', { skip: process.platform === 'win32' }, () => {
  const testTempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
  const root = mkdtempSync(path.join(testTempRoot, 'bridge-doctor-test-'));
  const home = path.join(root, 'user');
  const install = path.join(root, 'Goose', 'resources', 'bin');
  const nodeBin = path.join(root, 'nodebin');
  const scripts = path.join(root, 'repo', 'scripts');
  const doctor = path.join(scripts, 'bridge-doctor.mjs');
  const fakeGoose = path.join(install, 'goose');
  const env = { ...process.env, USERPROFILE: home, GOOSE_EXE: '', PATH: nodeBin, GOOSE_TEST_MARKER: 'GOOSE_TEST_OK' };
  try {
    mkdirSync(install, { recursive: true });
    mkdirSync(nodeBin, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    writeFileSync(fakeGoose, '#!/bin/sh\nprintf "goose v1.61.1\\n"\n');
    chmodSync(fakeGoose, 0o755);
    env.GOOSE_BIN_DIR = install;
    copyFileSync(path.resolve('scripts/bridge-doctor.mjs'), doctor);
    for (const file of ['wrangler.jsonc', 'local/slack/manifest.json']) {
      const dest = path.join(root, 'repo', file); mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.resolve(file), dest);
    }
    const result = spawnSync(process.execPath, [doctor, '--json', '--offline'], { cwd: path.join(root, 'repo'), env: { ...env, PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).goose, 'goose v1.61.1');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('F1: helper exit-1 and pre-start failures never report succeeded and preserve >400-char sanitized diagnostics', async () => {
  const longDetail = `The local execution helper exited with status 1 before Node started. No command stderr was captured. #< CLIXML\r\n<Objs Version="1.1.0.1"><Obj S="progress"><AV>Boot</AV></Obj></Objs>\x1B[31mBearer super-secret-jwt-123456\x1B[0m ${'diagnostic-stack-context-detail '.repeat(22)}`;
  const codexHelperFail = await runChatgptCodex('audit helper', { runner: async () => longDetail });
  assert.equal(codexHelperFail.status, 'failed');
  assert.ok(codexHelperFail.error.length > 400 && codexHelperFail.error.length <= 2048);
  assert.doesNotMatch(codexHelperFail.error, /CLIXML|<Objs|\x1B\[|super-secret-jwt-123456/);
  assert.equal(codexHelperFail.error_details.provider, 'codex');

  let completedPayload;
  const daemonOutcome = await processClaimedJob({
    secret: 'fixture-secret',
    job: { idempotency_key: 'f1-helper-fail', lease_token: 9, payload: { task: 'run' }, decision: { mode: 'ask' } },
    request: async (route, _secret, body) => {
      if (route === '/jobs/complete') { completedPayload = body; return { updated: true, status: 'retry_wait' }; }
      return { ok: true };
    },
    route: async () => ({ status: 'succeeded', provider: 'codex', output: longDetail }),
  });
  assert.equal(daemonOutcome.status, 'retry_wait');
  assert.equal(completedPayload.ok, false);
  assert.equal(completedPayload.output, '');
  assert.ok(completedPayload.error.length > 400);
  assert.doesNotMatch(completedPayload.error, /CLIXML|<Objs|super-secret-jwt-123456/);
  assert.equal(completedPayload.error_details.stage, 'local-exec');
  assert.ok(completedPayload.error_details.root_cause.length > 400);
});

test('F2: local daemon refuses executing cloud-only targets even if handed directly', async () => {
  for (const cloudTarget of ['workers-ai', 'gemini', 'antigravity-cloud', 'github-runner', 'chemeng-cloud', 'llm-mesh']) {
    let routed = false;
    const outcome = await processClaimedJob({
      secret: 'fixture-secret',
      job: { idempotency_key: `skip-${cloudTarget}`, target_agent: cloudTarget, lease_token: 1, payload: { task: 'ping' } },
      request: async () => { throw new Error('Should not call worker endpoints'); },
      route: async () => { routed = true; return { status: 'succeeded', output: 'NO' }; },
    });
    assert.equal(routed, false);
    assert.equal(outcome.status, 'skipped_cloud_only');
    assert.equal(outcome.skipped, true);
  }
});

test('local daemon preserves router mode and rejects empty JSON, VERDICT: REJECTED, and prefixed CRITICAL_FAILURE parity', async () => {
  const seenModes = [];
  for (const output of ['{}', '[]', 'VERDICT: REJECTED\nbroken', '[Cloud fallback: gemini] CRITICAL_FAILURE: refused', 'Error: spawn codex ENOENT']) {
    let bodySent;
    await processClaimedJob({
      secret: 'fixture-secret',
      job: { idempotency_key: `parity-${seenModes.length}`, target_agent: 'codex', lease_token: 1, payload: { task: 'x' }, decision: { mode: 'router' } },
      request: async (route, _secret, body) => {
        if (route === '/jobs/complete') {
          bodySent = body;
          return { updated: true, status: 'retry_wait' };
        }
        return { ok: true };
      },
      route: async (_task, opts) => {
        seenModes.push(opts.mode);
        return { status: 'succeeded', provider: 'codex', output };
      },
    });
    assert.equal(bodySent.ok, false, `expected false-success rejection for: ${output}`);
  }
  assert.ok(seenModes.every(m => m === 'router'));
});

test('auto routing in builder-reviewer mode preserves Codex block instead of falling back', async () => {
  let fallbackCalled = false;
  const result = await routeLocalTask('refactor module', {
    mode: 'builder-reviewer',
    provider: 'auto',
    allowWrite: true,
    builderRun: async () => ({ approved: false, feedback: 'Needs tests' }),
    runner: async () => {
      fallbackCalled = true;
      return 'should not fall back to non-isolated provider';
    },
  });
  assert.equal(fallbackCalled, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.approved, false);
});

test('executeBuilderCommand terminates stalled commands on timeout', { timeout: 5000 }, async () => {
  const { executeBuilderCommand } = await import('../local/providers/chatgpt-codex-bridge.mjs');
  await assert.rejects(
    () => executeBuilderCommand(process.execPath, ['-e', 'setTimeout(()=>{}, 10000)'], process.cwd(), 150),
    /timed out/i,
  );
});

test('Telegram multi-user tasks keep media and reply targets isolated per job', async () => {
  const prompts = [];
  const outputDir = await mkdtemp(path.join(process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir(), 'telegram-isolation-'));
  for (const [chat, caption, privateText] of [['101', 'first image', 'alpha-only'], ['202', 'second image', 'beta-only']]) {
    const job = { idempotency_key: `telegram-${chat}`, target_agent: 'codex', reply_target: `telegram:${chat}`, payload: { task: 'Describe this', caption, image_description: privateText } };
    const seen = await processClaimedJob({
      secret: 'fixture', job,
      route: async (task, options) => { prompts.push({ task, target: options.replyTarget }); return { status: 'succeeded', output: `ok-${chat}`, provider: 'codex' }; },
      request: async route => route === '/jobs/complete' ? { updated: true, status: 'succeeded' } : { ok: true },
      outputDir,
    });
    assert.equal(seen.status, 'succeeded');
  }
  assert.equal(prompts[0].target, 'telegram:101');
  assert.equal(prompts[1].target, 'telegram:202');
  assert.match(prompts[0].task, /alpha-only/);
  assert.doesNotMatch(prompts[0].task, /beta-only/);
  assert.match(prompts[1].task, /beta-only/);
  assert.doesNotMatch(prompts[1].task, /alpha-only/);
  await rmSync(outputDir, { recursive: true, force: true });
});
