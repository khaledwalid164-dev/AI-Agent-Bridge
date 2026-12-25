import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertSafeSandboxRoot, resolveWorkspaceRoot } from '../local/lib/job-sandbox.mjs';
import { collectRedactionSecrets, processClaimedJob, pruneOldOutputs, shutdownDaemonGracefully } from '../local/daemon.mjs';
import { createCappedOutputCollector, MAX_COMMAND_OUTPUT_BYTES, runCommandWithTimeout } from '../local/providers/chatgpt-codex-bridge.mjs';
import { resolveDshInvocation } from '../local/providers/dsh-bridge.mjs';
import { resolveClaudeInvocation } from '../local/providers/claude-bridge.mjs';
import { formatCmdExeCommandLine, resolveWindowsCmdInvocation } from '../local/lib/resilience.mjs';
import { runBridgeDoctor } from '../scripts/bridge-doctor.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('LOC-01: portable workspace resolution allows C:\\Users\\dev and rejects OS system dirs & repo root', () => {
  assert.equal(resolveWorkspaceRoot('C:\\Users\\dev\\AI-Bridge-Workspace', { platform: 'win32' }), 'C:\\Users\\dev\\AI-Bridge-Workspace');
  assert.equal(
    assertSafeSandboxRoot('C:\\Users\\dev\\AI-Bridge-Workspace\\jobs', 'win32', { workspaceRoot: 'C:\\Users\\dev\\AI-Bridge-Workspace' }),
    'C:\\Users\\dev\\AI-Bridge-Workspace\\jobs',
  );

  // Precedence: AI_BRIDGE_WORKSPACE -> BRIDGE_WORKSPACE_ROOT -> E:\AI-Workspace (if exists) -> LOCALAPPDATA/AI-Bridge-Workspace
  assert.equal(
    resolveWorkspaceRoot(undefined, { platform: 'win32', env: { AI_BRIDGE_WORKSPACE: 'C:\\Users\\alice\\ws', BRIDGE_WORKSPACE_ROOT: 'C:\\Users\\bob\\ws' }, exists: () => false }),
    'C:\\Users\\alice\\ws',
  );
  assert.equal(
    resolveWorkspaceRoot(undefined, { platform: 'win32', env: { BRIDGE_WORKSPACE_ROOT: 'C:\\Users\\bob\\ws' }, exists: () => false }),
    'C:\\Users\\bob\\ws',
  );
  assert.equal(
    resolveWorkspaceRoot(undefined, { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, exists: () => false }),
    'C:\\Users\\dev\\AppData\\Local\\AI-Bridge-Workspace',
  );
  assert.equal(
    resolveWorkspaceRoot(undefined, { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' }, exists: p => p === 'E:\\AI-Workspace' }),
    'E:\\AI-Workspace',
  );
  assert.equal(
    resolveWorkspaceRoot(undefined, { platform: 'linux', env: { HOME: '/home/dev' } }),
    '/home/dev/ai-workspace',
  );

  for (const badWin of ['C:\\', 'C:\\Windows', 'C:\\Windows\\System32', 'C:\\Program Files\\App', 'C:\\Program Files (x86)\\App', 'C:\\ProgramData\\App']) {
    assert.throws(() => resolveWorkspaceRoot(badWin, { platform: 'win32' }), /Unsafe workspace root/);
    assert.throws(() => assertSafeSandboxRoot(badWin, 'win32'), /Unsafe sandbox root/);
  }
  for (const badPosix of ['/', '/etc', '/etc/ssh', '/usr', '/usr/local', '/System', '/System/Library']) {
    assert.throws(() => resolveWorkspaceRoot(badPosix, { platform: 'linux' }), /Unsafe workspace root/);
    assert.throws(() => assertSafeSandboxRoot(badPosix, 'linux'), /Unsafe sandbox root/);
  }
  assert.throws(() => resolveWorkspaceRoot(REPO_ROOT, { platform: process.platform }), /repository root/);
});

test('LOC-02: shutdownDaemonGracefully awaits activeDrainPromise (capped) before releasing instance lock', async () => {
  const events = [];
  let releaseDrain;
  const activeDrainPromise = new Promise(resolve => { releaseDrain = resolve; });
  const wsClient = { close: () => events.push('ws_closed') };
  const instanceLock = { release: async () => { events.push('lock_released'); } };

  const shutdownPromise = shutdownDaemonGracefully({
    activeDrainPromise,
    wsClient,
    instanceLock,
    timeoutMs: 5000,
    onStopped: () => events.push('stopped'),
  });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(events, ['stopped', 'ws_closed']);
  releaseDrain();
  await shutdownPromise;
  assert.deepEqual(events, ['stopped', 'ws_closed', 'lock_released']);

  // Verify timeout cap when drain hangs.
  const capEvents = [];
  const neverResolves = new Promise(() => {});
  const t0 = Date.now();
  await shutdownDaemonGracefully({
    activeDrainPromise: neverResolves,
    wsClient: { close: () => capEvents.push('ws_closed') },
    instanceLock: { release: async () => { capEvents.push('lock_released'); } },
    timeoutMs: 30,
    onStopped: () => capEvents.push('stopped'),
  });
  assert.ok(Date.now() - t0 < 1000);
  assert.deepEqual(capEvents, ['stopped', 'ws_closed', 'lock_released']);
});

test('LOC-03: pruneOldOutputs removes outputs > 7 days and orphaned .part > 1 hour while keeping fresh files', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w20c-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mqDir = path.join(dir, 'media-queue');
  mkdirSync(mqDir, { recursive: true });

  const nowMs = Date.now();
  const oldOutput = path.join(dir, 'old-job.md');
  const freshOutput = path.join(dir, 'fresh-job.md');
  const oldPart = path.join(mqDir, 'orphan.part');
  const freshPart = path.join(mqDir, 'active.part');
  const oldMedia = path.join(mqDir, 'expired-media.bin');
  const freshMedia = path.join(mqDir, 'fresh-media.bin');

  for (const f of [oldOutput, freshOutput, oldPart, freshPart, oldMedia, freshMedia]) {
    writeFileSync(f, 'data', 'utf8');
  }
  const eightDaysAgo = new Date(nowMs - 8 * 24 * 60 * 60 * 1000);
  const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
  const tenMinsAgo = new Date(nowMs - 10 * 60 * 1000);

  utimesSync(oldOutput, eightDaysAgo, eightDaysAgo);
  utimesSync(oldMedia, eightDaysAgo, eightDaysAgo);
  utimesSync(oldPart, twoHoursAgo, twoHoursAgo);
  utimesSync(freshPart, tenMinsAgo, tenMinsAgo);
  utimesSync(freshOutput, twoHoursAgo, twoHoursAgo);
  utimesSync(freshMedia, twoHoursAgo, twoHoursAgo);

  const summary = await pruneOldOutputs({ outputDir: dir, nowMs });
  assert.equal(summary.removed, 3);
  assert.equal(summary.removedParts, 1);
  assert.equal(existsSync(oldOutput), false);
  assert.equal(existsSync(oldMedia), false);
  assert.equal(existsSync(oldPart), false);
  assert.equal(existsSync(freshOutput), true);
  assert.equal(existsSync(freshMedia), true);
  assert.equal(existsSync(freshPart), true);
});

test('LOC-07: daemon secret redaction reads from both passed env and process.env', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'w20c-redact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const envOnlyKey = 'env-only-fixture-a1b2';
  const secrets = collectRedactionSecrets('bridge-secret-123', { GEMINI_API_KEY: envOnlyKey });
  assert.ok(secrets.includes('bridge-secret-123'));
  assert.ok(secrets.includes(envOnlyKey));

  let completion;
  const res = await processClaimedJob({
    secret: 'bridge-secret-123',
    sandboxRoot: path.join(dir, 'jobs'),
    outputDir: path.join(dir, 'out'),
    env: { GEMINI_API_KEY: 'env-only-fixture-9876' },
    job: { idempotency_key: 'redact-env-only', lease_token: 5, payload: { task: 'test' }, decision: { mode: 'ask' } },
    route: async () => {
      throw new Error('Upstream rejected key env-only-fixture-9876');
    },
    request: async (route, _s, body) => {
      if (route === '/jobs/complete') {
        completion = body;
        return { updated: true, status: 'retry_wait' };
      }
      return { ok: true };
    },
  });
  assert.equal(res.status, 'retry_wait');
  assert.equal(completion.ok, false);
  assert.doesNotMatch(completion.error, /env-only-fixture-9876/);
  assert.match(completion.error, /\[REDACTED\]/);
});

test('LOC-04: chatgpt-codex-bridge caps stdout and stderr buffers at 2 MiB each', async () => {
  assert.equal(MAX_COMMAND_OUTPUT_BYTES, 2 * 1024 * 1024);
  const collector = createCappedOutputCollector(64);
  collector.push('a'.repeat(40));
  collector.push('b'.repeat(40));
  collector.push('c'.repeat(100));
  assert.equal(collector.truncated, true);
  assert.equal(collector.bytes, 64);
  const out = collector.toString();
  assert.match(out, /^a{40}b{24}\n\.\.\.\[truncated/);
  assert.doesNotMatch(out, /c{5}/);

  const big = await runCommandWithTimeout(
    process.execPath,
    ['-e', 'process.stdout.write("x".repeat(300));'],
    { cwd: REPO_ROOT, collectStdout: true, maxOutputBytes: 128 },
  );
  assert.match(big, /^x{128}\n\.\.\.\[truncated/);
});

test('LOC-05 & LOC-06: .cmd wrappers avoid EINVAL safely and live-sync uses async execFile', () => {
  const winCmd = resolveWindowsCmdInvocation('C:\\Users\\dev\\bin\\custom.cmd', {
    platform: 'win32',
    env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' },
    exists: () => false,
    readShim: () => { throw new Error('missing'); },
  });
  assert.equal(winCmd.isCmdWrapper, true);
  assert.equal(winCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(winCmd.prefixArgs, ['/d', '/s', '/c']);

  const npmShim = resolveWindowsCmdInvocation('C:\\Users\\dev\\npm\\tool.cmd', {
    platform: 'win32',
    exists: p => p === 'C:\\Users\\dev\\npm\\node_modules\\pkg\\cli.js',
    readShim: () => '"%dp0%\\node.exe" "%dp0%\\node_modules\\pkg\\cli.js" %*\r\n',
  });
  assert.equal(npmShim.isCmdWrapper, false);
  assert.equal(npmShim.command, process.execPath);
  assert.deepEqual(npmShim.prefixArgs, ['C:\\Users\\dev\\npm\\node_modules\\pkg\\cli.js']);

  assert.throws(() => formatCmdExeCommandLine('C:\\bad&calc.cmd', ['--ok']), /Unsafe Windows cmd wrapper/);
  assert.throws(() => formatCmdExeCommandLine('C:\\good.cmd', ['%PATH%']), /Unsafe Windows cmd wrapper/);

  const dshInv = resolveDshInvocation({ DSH_BIN: 'C:\\Users\\dev\\dsh.cmd' }, p => p === 'C:\\Users\\dev\\dsh.cmd', 'win32');
  assert.equal(dshInv.isCmdWrapper, true);
  assert.deepEqual(dshInv.prefixArgs, ['/d', '/s', '/c']);

  const claudeInv = resolveClaudeInvocation({ CLAUDE_BIN: 'C:\\Users\\dev\\claude.cmd' }, p => p === 'C:\\Users\\dev\\claude.cmd', 'win32');
  assert.equal(claudeInv.isCmdWrapper, true);
  assert.deepEqual(claudeInv.prefixArgs, ['/d', '/s', '/c']);

  for (const rel of ['local/providers/dsh-bridge.mjs', 'local/providers/claude-bridge.mjs']) {
    const src = readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /spawnSync/, `${rel} must not use blocking spawnSync`);
    assert.match(src, /notifyLiveSyncAsync/, `${rel} must use non-blocking async live sync`);
  }
});

test('DX-01 & DX-05: bridge-doctor --demo exits 0 with no keys, prefers wrangler.local.jsonc, and init-selfhost requires Node >= 24', async t => {
  const repoDir = mkdtempSync(path.join(os.tmpdir(), 'w20c-doc-'));
  t.after(() => rmSync(repoDir, { recursive: true, force: true }));
  mkdirSync(path.join(repoDir, 'local', 'slack'), { recursive: true });
  copyFileSync(path.join(REPO_ROOT, 'wrangler.jsonc'), path.join(repoDir, 'wrangler.jsonc'));
  copyFileSync(path.join(REPO_ROOT, 'local', 'slack', 'manifest.json'), path.join(repoDir, 'local', 'slack', 'manifest.json'));

  // Prefer wrangler.local.jsonc when present.
  writeFileSync(path.join(repoDir, 'wrangler.local.jsonc'), JSON.stringify({
    name: 'local-override',
    main: 'src/worker.mjs',
    observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } },
  }), 'utf8');

  const demoRes = await runBridgeDoctor(['--demo'], { repoRoot: repoDir });
  assert.equal(demoRes.exitCode, 0);
  assert.equal(demoRes.checks.mode, 'demo');
  assert.equal(demoRes.checks.wranglerConfig, 'wrangler.local.jsonc');
  assert.equal(demoRes.checks.demo.keysRequired, false);

  const cliDemo = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'bridge-doctor.mjs'), '--demo'], {
    cwd: REPO_ROOT,
    env: { ...process.env, BRIDGE_WORKER_URL: '', BRIDGE_URL: '' },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cliDemo.status, 0, cliDemo.stderr || cliDemo.stdout);

  const initSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'init-selfhost.mjs'), 'utf8');
  assert.match(initSrc, /nodeMajor\s*>=\s*24/);
});
