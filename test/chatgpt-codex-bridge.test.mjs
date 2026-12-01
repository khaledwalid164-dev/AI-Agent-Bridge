import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rmdir } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { runChatgptCodex } from '../local/providers/chatgpt-codex-bridge.mjs';
import { ProviderSemaphore, ProviderCircuitBreaker, sanitizeProviderError } from '../local/lib/resilience.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { createDaemonWebSocketClient, drainConcurrentJobs, prepareRuntimeEnvironment, processClaimedJob } from '../local/daemon.mjs';

test('chatgpt provider passes prompt to direct Codex runner with read-only sandbox', async () => {
  const result = await runChatgptCodex('اقتباس " \' ` $() && || ;', { runner: async (provider, task, options) => {
    assert.equal(provider.name, 'codex');
    assert.deepEqual(provider.args(), ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-']);
    assert.equal(task, 'اقتباس " \' ` $() && || ;');
    assert.equal(options.cwd, undefined);
    return 'OK';
  } });
  assert.deepEqual(result, { status: 'succeeded', provider: 'codex', output: 'OK' });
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

test('daemon renews the claimed lease during a slow provider run and completes it', async () => {
  const calls = [];
  const request = async (path, secret, body) => {
    assert.equal(secret, 'fixture-secret');
    calls.push({ path, body });
    if (path === '/jobs/claim-next') return { job: { idempotency_key: 'test-lease', lease_token: 7, payload: { task: 'run' }, decision: { mode: 'router' } } };
    if (path === '/jobs/complete') return { status: 'blocked' };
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
  const env = prepareRuntimeEnvironment({ PATH: 'C:\\Windows', USERPROFILE: 'C:\\Users\\test', APPDATA: 'C:\\Users\\test\\AppData\\Roaming' }, 'win32', 'E:\\AI-Workspace');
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
      if (route === '/jobs/complete') { completion = body; return { status: 'blocked' }; }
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
  const base = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : '/tmp';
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
  assert.deepEqual(sockets[0].options, { headers: { authorization: 'Bearer not-logged' } });
  sockets[0].emit('open');
  sockets[0].emit('message', { data: JSON.stringify({ type: 'job_available', idempotency_key: 'wake-test' }) });
  assert.deepEqual(wakes, ['connected', 'job_available']);
  let immediateClaims = 0;
  for (const wake of wakes) if (wake === 'job_available') immediateClaims += 1;
  assert.equal(immediateClaims, 1);
  client.close();
});

test('bridge-doctor discovers Goose from the bundled Windows install path', () => {
  const testTempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
  const root = mkdtempSync(path.join(testTempRoot, 'bridge-doctor-test-'));
  const home = path.join(root, 'user');
  const install = path.join(root, 'Goose', 'resources', 'bin');
  const nodeBin = path.join(root, 'nodebin');
  const scripts = path.join(root, 'repo', 'scripts');
  const doctor = path.join(scripts, 'bridge-doctor.mjs');
  const fakeGoose = path.join(install, 'goose.exe');
  const env = { ...process.env, USERPROFILE: home, GOOSE_EXE: '', PATH: nodeBin, GOOSE_TEST_MARKER: 'GOOSE_TEST_OK' };
  try {
    mkdirSync(install, { recursive: true });
    mkdirSync(nodeBin, { recursive: true });
    mkdirSync(scripts, { recursive: true });
    writeFileSync(fakeGoose, '#!/bin/sh\nprintf "goose v1.61.1\\n"\n');
    chmodSync(fakeGoose, 0o755);
    const source = readFileSync(path.resolve('scripts/bridge-doctor.mjs'), 'utf8')
      .replaceAll("'E:\\\\Downloads\\\\Goose\\\\resources\\\\bin\\\\goose.exe'", JSON.stringify(fakeGoose));
    writeFileSync(doctor, source);
    for (const file of ['wrangler.jsonc', 'local/slack/manifest.json']) {
      const dest = path.join(root, 'repo', file); mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(path.resolve(file), dest);
    }
    const result = spawnSync(process.execPath, [doctor, '--json'], { cwd: path.join(root, 'repo'), env: { ...env, PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /"goose": "1\.61\.1"/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
