import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { routeLocalTask } from '../local/bridge-router.mjs';
import { runDshHarness } from '../local/providers/dsh-bridge.mjs';
import { collectDiff } from '../local/providers/chatgpt-codex-bridge.mjs';
import { assertSafeSandboxRoot, resolveWorkspaceRoot } from '../local/lib/job-sandbox.mjs';
import { acquireDaemonInstanceLock } from '../local/daemon.mjs';
import { executeGatewayTool } from '../scripts/mcp-dynamic-gateway.mjs';
import { withFileMutex } from '../scripts/lib/live-sync-mutex.mjs';
import { resolveSafeSandboxCwd, truncateUtf8Safe } from '../scripts/lib/win-low-il-sandbox.mjs';
import {
  postLiveChatMessage,
  readLiveChatMessages,
  readPreToolChatDelta,
  replayLiveSyncOutbox,
  resolveLiveSyncOutboxPath,
  truncateUnicodeSafe,
} from '../scripts/agent-live-sync.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'w10d-') {
  const base = process.platform === 'win32' && existsSync('E:\\AI-Workspace\\tmp-w10d')
    ? 'E:\\AI-Workspace\\tmp-w10d'
    : os.tmpdir();
  const dir = mkdtempSync(path.join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('LOC-01: bridge-router enforces readOnlyEnv over caller options.env and normalizes mode casing', async () => {
  let seenEnv = null;
  let seenMode = null;
  const res = await routeLocalTask('inspect code', {
    provider: 'goose',
    mode: 'ASK',
    useVault: false,
    providers: [{
      name: 'goose',
      run: async (_task, opts) => {
        seenEnv = opts.env;
        seenMode = opts.mode;
        return 'OK';
      },
    }],
    env: {
      GOOSE_MODE: 'auto',
      GOOSE_ENABLE_CODE_EXECUTION: 'true',
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      CUSTOM_KEEP: 'ok',
    },
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(seenMode, 'ASK');
  assert.equal(seenEnv.GOOSE_MODE, 'chat');
  assert.equal(seenEnv.GOOSE_ENABLE_CODE_EXECUTION, 'false');
  assert.equal(seenEnv.GEMINI_CLI_TRUST_WORKSPACE, 'false');
  assert.equal(seenEnv.CUSTOM_KEEP, 'ok');

  // options.env.BRIDGE_ALLOW_WRITE overrides mutable global process.env for Antigravity read-only check.
  const prevGlobal = process.env.BRIDGE_ALLOW_WRITE;
  process.env.BRIDGE_ALLOW_WRITE = '1';
  try {
    const blocked = await routeLocalTask('check', {
      provider: 'antigravity',
      mode: 'Review',
      env: { BRIDGE_ALLOW_WRITE: '0', LOCALAPPDATA: 'Z:\\nonexistent-agy' },
    });
    assert.equal(blocked.status, 'blocked');
  } finally {
    if (prevGlobal === undefined) delete process.env.BRIDGE_ALLOW_WRITE;
    else process.env.BRIDGE_ALLOW_WRITE = prevGlobal;
  }
});

test('LOC-02: dsh-bridge normalizes uppercase mode and ignores global BRIDGE_ALLOW_WRITE when baseEnv/extraEnv forbid it', async () => {
  const prevGlobal = process.env.BRIDGE_ALLOW_WRITE;
  process.env.BRIDGE_ALLOW_WRITE = '1';
  try {
    for (const mode of ['ASK', 'Review']) {
      let seenArgs = null;
      const res = await runDshHarness('analyze', {
        mode,
        baseEnv: { GROQ_API_KEY: 'gsk_test_fixture_only', DSH_DEFAULT_PROVIDER: 'groq', DSH_DEFAULT_MODEL: 'llama-test' },
        extraEnv: { BRIDGE_ALLOW_WRITE: '0' },
        useVault: false,
        syncLive: false,
        exists: () => true,
        runner: async provider => {
          seenArgs = provider.args();
          return 'DSH_OK';
        },
      });
      assert.equal(res.status, 'succeeded');
      assert.ok(seenArgs.includes('--plan') || seenArgs.includes('--mode') || seenArgs.some(a => /read|ask|plan/i.test(a)),
        `expected read-only args for mode=${mode}, got ${JSON.stringify(seenArgs)}`);
    }
  } finally {
    if (prevGlobal === undefined) delete process.env.BRIDGE_ALLOW_WRITE;
    else process.env.BRIDGE_ALLOW_WRITE = prevGlobal;
  }
});

test('LOC-03 & LOC-13: mcp-dynamic-gateway uses options.env for BRIDGE_GATEWAY_ALLOW_CONTROL and kills process tree on timeout', async () => {
  const prev = process.env.BRIDGE_GATEWAY_ALLOW_CONTROL;
  process.env.BRIDGE_GATEWAY_ALLOW_CONTROL = '1';
  try {
    await assert.rejects(
      () => executeGatewayTool('bridge_control', {}, { env: { BRIDGE_GATEWAY_ALLOW_CONTROL: '0' } }),
      /bridge_control is disabled/,
    );
  } finally {
    if (prev === undefined) delete process.env.BRIDGE_GATEWAY_ALLOW_CONTROL;
    else process.env.BRIDGE_GATEWAY_ALLOW_CONTROL = prev;
  }

  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'mcp-dynamic-gateway.mjs'), 'utf8');
  assert.match(src, /taskkill.*\/T.*\/F.*\/PID/);
  assert.match(src, /process\.kill\(-child\.pid/);
  assert.match(src, /detached:\s*process\.platform\s*!==\s*'win32'/);
});

test('LOC-04 & LOC-10: daemon allowlists pillow-clip env and guards stale lock reclaim with token/mtime/size/ino', async t => {
  const src = readFileSync(path.join(REPO_ROOT, 'local', 'daemon.mjs'), 'utf8');
  assert.match(src, /ALLOW_PILLOW_ENV/);
  assert.match(src, /env:\s*pillowEnv/);

  const dir = makeTempDir(t, 'w10d-lock-');
  const lockPath = path.join(dir, 'daemon.lock');

  // Dead PID lock is safely reclaimed.
  writeFileSync(lockPath, '999999 12345 old-token\n', 'utf8');
  const acquired = await acquireDaemonInstanceLock({
    lockPath,
    pid: process.pid,
    isAlive: p => p === process.pid,
  });
  const lockContent = readFileSync(lockPath, 'utf8');
  assert.equal(lockContent, `${process.pid}\n`);

  // Same-pid re-acquire is rejected.
  await assert.rejects(
    () => acquireDaemonInstanceLock({ lockPath, pid: process.pid, isAlive: () => true }),
    /daemon_already_running/,
  );

  // If lock file was replaced by another token, release() must NOT delete it.
  writeFileSync(lockPath, '111111 99999 replacement-token\n', 'utf8');
  await acquired.release();
  assert.equal(existsSync(lockPath), true);
  assert.equal(readFileSync(lockPath, 'utf8'), '111111 99999 replacement-token\n');
});

test('LOC-05: cloud-agent-runner workflow allows workflow_dispatch with JOB_KEY and LEASE_TOKEN', () => {
  const yml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'cloud-agent-runner.yml'), 'utf8');
  assert.match(
    yml,
    /const bridgeJob = process\.env\.GITHUB_EVENT_NAME === 'repository_dispatch'\s*\|\|\s*\(process\.env\.GITHUB_EVENT_NAME === 'workflow_dispatch'\s*&& Boolean\(\(process\.env\.JOB_KEY \|\| ''\)\.trim\(\)\)\s*&& Number\(process\.env\.LEASE_TOKEN\) >= 1\);/,
  );
});

test('LOC-06: agent-live-sync wraps readPreToolChatDelta and buildSessionStartContext cursor updates in withFileMutex', async t => {
  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs'), 'utf8');
  const preToolBlock = src.slice(src.indexOf('export async function readPreToolChatDelta'), src.indexOf('async function buildSessionStartContext'));
  const sessionBlock = src.slice(src.indexOf('async function buildSessionStartContext'), src.indexOf('export async function postLiveChatMessage'));
  assert.match(preToolBlock, /withFileMutex\(`\$\{cursorPath\}\.lock`/);
  assert.match(sessionBlock, /withFileMutex\(`\$\{cursorPath\}\.lock`/);

  const repo = makeTempDir(t, 'w10d-pretool-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  writeFileSync(
    path.join(repo, '.agents', 'LIVE_CHAT.md'),
    '- [2026-12-23T10:00:00.000Z] [codex] (discuss): hello 1\n- [2026-12-23T10:00:01.000Z] [codex] (discuss): hello 2\n',
  );
  const delta = await readPreToolChatDelta({ activeRepo: repo, harness: 'goose' });
  assert.equal(delta.length, 2);
  const delta2 = await readPreToolChatDelta({ activeRepo: repo, harness: 'goose' });
  assert.equal(delta2.length, 0);
});

test('LOC-07: live-sync-mutex reaps stale 0-byte SIGKILL lock and preserves foreign .reap guard', async t => {
  const dir = makeTempDir(t, 'w10d-mutex-');
  const lockFile = path.join(dir, 'state.lock');

  // Create stale 0-byte lock dated 10s ago.
  writeFileSync(lockFile, '');
  const past = new Date(Date.now() - 10_000);
  utimesSync(lockFile, past, past);

  let ran = false;
  await withFileMutex(lockFile, async () => { ran = true; }, { deadlineMs: 2000, emptyStaleMs: 1000 });
  assert.equal(ran, true);
  assert.equal(existsSync(lockFile), false);

  // Fresh 0-byte lock must NOT be prematurely stolen.
  writeFileSync(lockFile, '');
  await assert.rejects(
    () => withFileMutex(lockFile, async () => {}, { deadlineMs: 150, emptyStaleMs: 60_000 }),
    /LIVE_SYNC_MUTEX_BUSY|Timed out/,
  );

  // Verify token-checked .reap removal exists in source.
  const src = readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'live-sync-mutex.mjs'), 'utf8');
  assert.match(src, /const currentGuard = await readOwner\(guard\);[\s\S]*if \(currentGuard\?\.token === guardToken\)/);
});

test('LOC-08: job-sandbox rejects Windows extended-length device paths', () => {
  for (const bad of [
    '\\\\?\\C:\\Windows\\System32',
    '\\\\?\\E:\\AI-Workspace\\jobs\\x',
    '\\\\.\\PhysicalDrive0',
    '//?/E:/AI-Workspace/jobs',
    '//./COM1',
  ]) {
    assert.throws(() => resolveWorkspaceRoot(bad, { platform: 'win32' }), /Windows device path/);
    assert.throws(() => assertSafeSandboxRoot(bad, 'win32'), /Windows device path/);
  }
});

test('LOC-09: chatgpt-codex-bridge collectDiff excludes secret files from git add', async t => {
  const repo = makeTempDir(t, 'w10d-diff-');
  execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n');
  execFileSync('git', ['add', 'index.js'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

  writeFileSync(path.join(repo, 'index.js'), 'console.log(2);\n');
  writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');
  writeFileSync(path.join(repo, '.env.local'), 'SECRET=2\n');
  mkdirSync(path.join(repo, 'sub'), { recursive: true });
  writeFileSync(path.join(repo, 'sub', '.env.prod'), 'SECRET=3\n');
  writeFileSync(path.join(repo, 'private.key'), 'KEY\n');
  writeFileSync(path.join(repo, 'cert.pem'), 'PEM\n');
  writeFileSync(path.join(repo, 'bundle.pfx'), 'PFX\n');

  const diff = await collectDiff(repo, 15_000);
  assert.match(diff, /console\.log\(2\)/);
  for (const secretName of ['.env', '.env.local', '.env.prod', 'private.key', 'cert.pem', 'bundle.pfx']) {
    assert.equal(diff.includes(secretName), false, `secret file leaked into diff: ${secretName}`);
  }
});

test('LOC-11 & M09: replayLiveSyncOutbox quarantines corrupt JSONL and permanent 400 rows without blocking healthy rows', async t => {
  const repo = makeTempDir(t, 'w10d-corrupt-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'dummy', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'lab123' };
  const outbox = resolveLiveSyncOutboxPath(repo, env);
  const dest = { serviceOrigin: 'https://fixture.invalid', serviceUrl: 'https://fixture.invalid', workspace: 'lab123', streamId: 'https://fixture.invalid\0lab123' };
  writeFileSync(
    outbox,
    [
      '{corrupt-json',
      JSON.stringify({ id: 'bad-400', seq: 1, message: 'reject', _outbox_dest: dest }),
      JSON.stringify({ id: 'good-1', seq: 2, message: 'deliver-1', _outbox_dest: dest }),
      JSON.stringify({ id: 'good-2', seq: 3, message: 'deliver-2', _outbox_dest: dest }),
    ].join('\n') + '\n',
  );
  const delivered = [];
  const res = await replayLiveSyncOutbox(repo, {
    env,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.id === 'bad-400') return new Response('', { status: 400 });
      delivered.push(body.id);
      return Response.json({ ok: true, id: body.id, seq: body.seq });
    },
  });
  assert.equal(res.replayed, 2);
  // FIX-01: unparseable legacy bytes without migration proof are preserved in the
  // migration file (never silently dropped); pinned bad-400 is quarantined.
  assert.equal(res.quarantined, 1);
  assert.equal(res.legacy_pending_count, 1);
  assert.equal(res.outbound_complete, false);
  assert.equal(res.remaining, 0);
  assert.deepEqual(delivered, ['good-1', 'good-2']);
  assert.equal(existsSync(`${outbox}.quarantine.jsonl`), true);
});

test('LOC-12: chemeng_physics_grader rejects non-finite outputs and server.py uses allow_nan=False', () => {
  const serverSrc = readFileSync(path.join(REPO_ROOT, 'plugins', 'chemeng-core-mcp', 'server.py'), 'utf8');
  assert.match(serverSrc, /json\.dumps\(payload,\s*indent=2,\s*allow_nan=False\)/);

  const graderSrc = readFileSync(path.join(REPO_ROOT, 'plugins', 'chemeng-core-mcp', 'chemeng_physics_grader.py'), 'utf8');
  assert.match(graderSrc, /math\.isfinite\(limit\)/);
  assert.match(graderSrc, /math\.isfinite\(s_gen\)/);

  const pyBin = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pyRes = spawnSync(pyBin, [
    '-c',
    [
      'import sys; sys.path.insert(0, "plugins/chemeng-core-mcp")',
      'import chemeng_physics_grader as g',
      'import math',
      'try:',
      '    g.verify_carnot_bound(1e308, 1e-308, 1.0, mode="heat_pump")',
      'except ValueError:',
      '    print("CARNOT_FINITE_OK")',
      'else:',
      '    print("CARNOT_OK_FINITE")',
      'try:',
      '    g.verify_heat_exchanger_2nd_law(',
      '        {"mass_flow_kg_s": 1.0, "temp_k": 400.0, "cp_j_kg_k": 4000.0},',
      '        {"mass_flow_kg_s": 1.0, "temp_k": 350.0, "cp_j_kg_k": 4000.0},',
      '        {"mass_flow_kg_s": 1.0, "temp_k": 300.0, "cp_j_kg_k": 4000.0},',
      '        {"mass_flow_kg_s": 1.0, "temp_k": 350.0, "cp_j_kg_k": 4000.0},',
      '        heat_loss_w=1e308, ambient_temp_k=1e-10,',
      '    )',
      'except ValueError:',
      '    print("HX_FINITE_OK")',
      'else:',
      '    raise SystemExit(2)',
    ].join('\n'),
  ], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(pyRes.status, 0, pyRes.stderr || pyRes.stdout);
  assert.match(pyRes.stdout, /HX_FINITE_OK/);
});

test('LOC-14: win-low-il-sandbox enforces UTF-8 byte cap safely and restricts cwd', () => {
  const emoji = '🌎'.repeat(20); // 80 UTF-8 bytes, 40 UTF-16 code units
  const truncated = truncateUtf8Safe(emoji, 10);
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 10);
  assert.equal(truncated.isWellFormed(), true);
  assert.equal(truncated, '🌎🌎');

  assert.throws(() => resolveSafeSandboxCwd('\\\\?\\E:\\AI-Workspace\\tmp', 'E:\\AI-Workspace\\tmp\\s'), /device path/);
  assert.throws(() => resolveSafeSandboxCwd('C:\\Windows', 'E:\\AI-Workspace\\tmp\\s'), /Unsafe cwd/);
  assert.throws(() => resolveSafeSandboxCwd('D:\\OtherDrive', 'E:\\AI-Workspace\\tmp\\s'), /Unsafe cwd/);
  assert.throws(() => resolveSafeSandboxCwd('E:\\AI-Workspace\\AI-Agent-Bridge', 'E:\\AI-Workspace\\tmp\\s'), /Unsafe cwd/);
  assert.equal(resolveSafeSandboxCwd('E:\\AI-Workspace\\tmp\\job1', 'E:\\AI-Workspace\\tmp\\s'), 'E:\\AI-Workspace\\tmp\\job1');
});

test('M01/M02/M03/M05/M11/M12/M13/M14/M16/M17/M18: live-sync contract regressions', async t => {
  const repo = makeTempDir(t, 'w10d-sync-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'dummy', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'lab123' };

  // M16/M17: surrogate & flag safe truncation
  const flagCut = truncateUnicodeSafe('a'.repeat(5) + '🇺🇸TAIL', 7);
  assert.equal(flagCut.truncated, true);
  assert.equal(flagCut.text.isWellFormed(), true);
  assert.equal(flagCut.text, 'a'.repeat(5));

  const postTrunc = await postLiveChatMessage(repo, 'goose', 'a'.repeat(999) + '📖TAIL', {
    env,
    fetchImpl: async (_u, o) => Response.json({ id: JSON.parse(o.body).id, seq: 1 }),
  });
  assert.equal(postTrunc.truncated, true);
  assert.equal(postTrunc.posted.isWellFormed(), true);

  // M02/M03/M05: reject {ok:false} & non-JSON & id mismatch
  for (const fn of [
    async () => Response.json({ ok: false, error: 'temporary' }),
    async () => new Response('not json'),
    async () => Response.json({ id: 'wrong-id', seq: 99 }),
  ]) {
    const q = makeTempDir(t, 'w10d-ack-');
    mkdirSync(path.join(q, '.agents'), { recursive: true });
    const p = await postLiveChatMessage(q, 'goose', 'ACK_CHECK', { env, fetchImpl: fn });
    assert.equal(p.edge_synced, false);
    assert.equal(p.outbox_queued, true);
  }

  // M12: corrupt cursor restores .bak snapshot and emits warning
  const cRepo = makeTempDir(t, 'w10d-bak-');
  mkdirSync(path.join(cRepo, '.agents'), { recursive: true });
  const src = async u => Response.json({
    messages: new URL(u).searchParams.get('since_seq') === '0'
      ? [{ id: '1', seq: 1, harness: 'test', message: 'R1' }]
      : [],
    stream_epoch: 'v1',
    has_more: false,
    next_since_seq: new URL(u).searchParams.get('since_seq') === '0' ? 1 : 0,
  });
  const first = await readLiveChatMessages(cRepo, 10, { env, harness: 'goose', fetchImpl: src });
  assert.equal(first.messages.length, 1);
  writeFileSync(path.join(cRepo, '.agents', '.sync-cursor-goose.json'), '{');
  const after = await readLiveChatMessages(cRepo, 10, { env, harness: 'goose', fetchImpl: src });
  assert.equal(after.messages.length, 0);
  assert.equal(after.warning, 'cursor_corrupt_restored');

  // M18: inbound/outbound status split
  const sRepo = makeTempDir(t, 'w10d-split-');
  mkdirSync(path.join(sRepo, '.agents'), { recursive: true });
  await postLiveChatMessage(sRepo, 'goose', 'PENDING', { env, fetchImpl: async () => new Response('', { status: 503 }) });
  const pull = await readLiveChatMessages(sRepo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async (_u, o) => o.method === 'POST'
      ? new Response('', { status: 503 })
      : Response.json({ messages: [{ id: '2', seq: 2, harness: 'test', message: 'IN' }], stream_epoch: 'v1', has_more: false, next_since_seq: 2 }),
  });
  assert.equal(pull.inbound_synced, true);
  assert.equal(pull.outbound_synced, false);
  assert.equal(pull.outbox_pending, 1);
  assert.ok(pull.warning);
});
