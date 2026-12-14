import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { acquireDaemonInstanceLock } from '../local/daemon.mjs';
import { processOne } from '../scripts/local-daemon.mjs';
import { runProvider, PROVIDERS } from '../scripts/bridge-router.mjs';
import { lintSkillsDirectory } from '../scripts/bridge-doctor.mjs';
import { sendTelegramText } from '../src/reply-delivery.mjs';
import { sendTelegramReply } from '../src/ingress.mjs';

const read = p => readFile(new URL(`../${p}`, import.meta.url), 'utf8');

test('trackC: scripts daemon is a shim; canonical owns completion', async () => {
  const shim = await read('scripts/local-daemon.mjs');
  assert.match(shim, /processClaimedJob/);
  assert.doesNotMatch(shim, /\/jobs\/complete|\/jobs\/heartbeat|spawn\(/);
  let completion;
  const processed = await processOne('fixture', {
    request: async (route, _s, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'shim-1', lease_token: 3, payload: { task: 'run' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'succeeded' };
    },
    routeTask: async () => ({ provider: 'codex', output: 'done' }),
    log: async () => {}, mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(processed, true);
  assert.equal(completion.execution_plane, 'local-daemon');
  assert.equal(completion.executor.adapter, 'local-daemon');
});

test('trackC: daemon instance lock refuses live holder, reclaims stale', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'daemon-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'state', 'daemon.lock');
  const first = await acquireDaemonInstanceLock({ lockPath, pid: 1111, isAlive: () => true });
  await assert.rejects(
    acquireDaemonInstanceLock({ lockPath, pid: 2222, isAlive: p => p === 1111 }),
    /daemon_already_running: pid 1111/,
  );
  // Stale holder (dead pid) is reclaimed.
  const second = await acquireDaemonInstanceLock({ lockPath, pid: 2222, isAlive: () => false });
  // First owner's release must not remove the reclaimer's lock.
  await first.release();
  assert.equal((await readFile(lockPath, 'utf8')).trim(), '2222');
  await second.release();
  await assert.rejects(readFile(lockPath, 'utf8'), /ENOENT/);
});

test('trackC: all DPAPI vault writers share one named mutex', async () => {
  for (const file of ['scripts/add-vault-secret.ps1', 'scripts/split-purpose-tokens-dpapi.ps1', 'scripts/start-freellmapi-dpapi.ps1']) {
    const src = await read(file);
    assert.match(src, /Local\\AI-Agent-Bridge-DpapiVault/, file);
    assert.match(src, /WaitOne\(30000\)/, file);
    assert.match(src, /AbandonedMutexException/, file);
    assert.match(src, /ReleaseMutex\(\)/, file);
    // Mutex acquired before the vault read-modify-write.
    assert.ok(src.indexOf('DpapiVault') < src.indexOf('ProtectedData]::Protect'), file);
  }
});

test('trackC: provider child output is capped at 1MiB', async () => {
  const provider = PROVIDERS.find(p => p.name === 'codex');
  const fakeSpawn = () => {
    const child = new EventEmitter();
    child.stdin = new EventEmitter(); child.stdin.end = () => {};
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.pid = 4242; child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', 'x'.repeat(1024 * 1024 + 10));
      child.emit('close', 0);
    });
    return child;
  };
  await assert.rejects(
    runProvider(provider, 'task', { spawn: fakeSpawn, platform: 'linux' }),
    /output exceeded 1MiB cap/,
  );
});

test('trackC: shared Telegram sender retries 429 and drops dead thread only on thread-400', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const payloads = [];
  const replies = [
    { status: 429, body: { ok: false, parameters: { retry_after: 0 } } },
    { status: 400, body: { ok: false, description: 'Bad Request: message thread not found' } },
    { status: 200, body: { ok: true, result: { message_id: 9 } } },
  ];
  globalThis.fetch = async (_url, init) => {
    payloads.push(JSON.parse(init.body));
    const next = replies.shift();
    return { ok: next.status === 200, status: next.status, headers: { get: () => null }, json: async () => next.body, text: async () => JSON.stringify(next.body) };
  };
  const outcome = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'fixture' }, { chatId: '42', text: 'hi', threadId: 7 });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.sent_message_ids, [9]);
  assert.equal(payloads.length, 3);
  assert.equal(payloads[0].message_thread_id, 7);
  assert.equal(payloads[2].message_thread_id, undefined);
  // Ingress reply rides the same ladder.
  payloads.length = 0;
  replies.push({ status: 200, body: { ok: true, result: { message_id: 10 } } });
  assert.equal(await sendTelegramReply({ TELEGRAM_BOT_TOKEN: 'fixture' }, '42', 'hello', 7, 5), true);
  assert.equal(payloads[0].reply_to_message_id, 5);
  assert.equal(payloads[0].allow_sending_without_reply, true);
});

test('trackC: no bespoke sendMessage ladder outside reply-delivery', async () => {
  for (const file of ['src/ingress.mjs', 'src/worker.mjs', 'src/mcp.mjs']) {
    assert.doesNotMatch(await read(file), /sendMessage/, file);
  }
  const delivery = await read('src/reply-delivery.mjs');
  assert.equal((delivery.match(/\/sendMessage/g) ?? []).length, 1);
});

test('trackC: skills lint flags name/dir mismatch and stale refs; repo skills clean', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'skills-lint-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, 'alpha'), { recursive: true });
  await writeFile(path.join(dir, 'alpha', 'SKILL.md'),
    '---\nname: beta\ndescription: Demo.\n---\nSee [gone](references/gone.md).\n');
  const report = await lintSkillsDirectory(dir);
  assert.equal(report.errors, 1);
  assert.match(report.items[0].errors.join(' '), /name_dir_mismatch \(beta != alpha\)/);
  assert.match(report.items[0].errors.join(' '), /stale_ref \(references\/gone\.md\)/);
  const repo = await lintSkillsDirectory();
  assert.equal(repo.errors, 0, JSON.stringify(repo.items.filter(i => i.errors.length)));
});
