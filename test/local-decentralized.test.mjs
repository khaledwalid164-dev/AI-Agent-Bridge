import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  postLiveChatMessage,
  readLiveChatMessages,
  runLiveSync,
  withFileMutex,
} from '../scripts/agent-live-sync.mjs';
import { runCrossSessionSync } from '../scripts/cross-session-sync.mjs';
import { evaluate as evaluateDrift } from '../scripts/drift-guardian.mjs';
import { CLOUD_ONLY_TARGET_AGENTS, PROVIDER_LIMITS } from '../local/lib/resilience.mjs';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';
import { buildDshFailoverSequence, runDshHarness } from '../local/providers/dsh-bridge.mjs';
import { buildClaudeChildEnv } from '../local/providers/claude-bridge.mjs';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { processClaimedJob } from '../local/daemon.mjs';
import { selectProvidersForTarget } from '../scripts/bridge-router.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

function createGitFixture(prefix = 'decentralized-') {
  mkdirSync(tempRoot, { recursive: true });
  const repo = mkdtempSync(path.join(tempRoot, prefix));
  const files = {
    'AGENTS.md': 'Read .agents/PROJECT_MEMORY.md and .agents/target-invariants.json before edit; node scripts/drift-guardian.mjs --mode=stop',
    '.agents/HANDOFF_LOG.md': '# Handoff Log\n',
    '.agents/PROJECT_MEMORY.md': '# Memory\n',
    '.agents/target-invariants.json': readFileSync(path.join(repoRoot, '.agents/target-invariants.json'), 'utf8'),
    'wrangler.jsonc': JSON.stringify({
      observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } },
      durable_objects: { bindings: [{ class_name: 'BridgeState' }] },
    }),
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = path.join(repo, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text, 'utf8');
  }
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo, stdio: 'ignore', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return repo;
}

test('pre-tool skips state writes and lockfiles unless --write-state is passed', async t => {
  const repo = createGitFixture('live-sync-fast-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  const start = performance.now();
  const fastRes = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'edit_file', tool_input: { path: 'src/index.mjs' } }),
    workspaceRoot: tempRoot,
  });
  const elapsedMs = performance.now() - start;
  assert.equal(fastRes.pass, true);
  assert.ok(elapsedMs < 200, `expected fast in-process pre-tool, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json')), false);
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.lock')), false);
  assert.equal(existsSync(path.join(repo, '.agents/ACTIVE_LOCKS.json.lock')), false);

  const writeRes = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'edit_file', tool_input: { path: 'src/index.mjs' } }),
    workspaceRoot: tempRoot,
    writeState: true,
  });
  assert.equal(writeRes.pass, true);
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json')), true);
});

test('withFileMutex preserves live-PID lockfiles regardless of age and reclaims dead-PID lockfiles cleanly', async t => {
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(path.join(tempRoot, 'mutex-evict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

  const liveAgeLock = path.join(dir, 'live-age.lock');
  const liveOwner = JSON.stringify({ pid: process.pid, ts: Date.now() - 8500 });
  writeFileSync(liveAgeLock, liveOwner, 'utf8');
  const oldTime = new Date(Date.now() - 8500);
  utimesSync(liveAgeLock, oldTime, oldTime);
  await assert.rejects(
    withFileMutex(liveAgeLock, async () => 'should-not-evict', { deadlineMs: 100 }),
    { code: 'LIVE_SYNC_MUTEX_BUSY' },
  );
  assert.equal(existsSync(liveAgeLock), true);
  assert.equal(readFileSync(liveAgeLock, 'utf8'), liveOwner);

  const deadPidLock = path.join(dir, 'deadpid.lock');
  writeFileSync(deadPidLock, JSON.stringify({ pid: 999999, ts: Date.now() }), 'utf8');
  const deadRan = await withFileMutex(deadPidLock, async () => 'deadpid-evicted');
  assert.equal(deadRan, 'deadpid-evicted');
  assert.equal(existsSync(deadPidLock), false);
});

test('BRIDGE_SKIP_SYNC_HOOK=1 skips duplicate session-start/stop CLI sync hooks', async t => {
  const repo = createGitFixture('skip-sync-hook-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mode=session-start', '--harness=claude-code', `--repo=${repo}`], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, BRIDGE_SKIP_SYNC_HOOK: '1' },
    timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /skipped \(BRIDGE_SKIP_SYNC_HOOK=1\)/);
  assert.equal(existsSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json')), false);
});

test('edge gossip fallback mirrors/syncs POST and GET /chat/sync when configured and stays silent offline', async t => {
  const repo = createGitFixture('edge-gossip-');
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));

  // Offline / unset env never throws
  const offlinePost = await postLiveChatMessage(repo, 'dsh', 'offline hello', { topic: 'sync', status: 'discuss', env: {} });
  assert.match(offlinePost.posted, /\[dsh\] \(discuss\) `sync`: offline hello/);
  assert.equal(offlinePost.edge_synced, undefined);
  const offlineRead = await readLiveChatMessages(repo, 10, { env: {} });
  assert.equal(offlineRead.total_messages, 1);

  // Configured env mirrors POST /chat/sync and merges GET /chat/sync without duplicates
  const calls = [];
  const edgeEnv = { BRIDGE_URL: 'https://bridge.example.workers.dev', BRIDGE_MASTER_TOKEN: 'edge-token-123' };
  const onlinePost = await postLiveChatMessage(repo, 'antigravity', 'gossip online', {
    topic: 'mesh',
    status: 'propose',
    env: edgeEnv,
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(init.body);
      calls.push({ url: String(url), method: init.method, auth: init.headers.authorization, body: parsed });
      return { ok: true, json: async () => ({ ok: true, id: parsed.id, seq: 1 }) };
    },
  });
  assert.equal(onlinePost.edge_synced, true);
  assert.equal(calls[0].url, 'https://bridge.example.workers.dev/chat/sync');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].auth, 'Bearer edge-token-123');
  assert.equal(calls[0].body.harness, 'antigravity');

  const onlineRead = await readLiveChatMessages(repo, 20, {
    env: edgeEnv,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'https://bridge.example.workers.dev/chat/sync?mode=catchup&limit=20&since_seq=0');
      assert.equal(init.method, 'GET');
      return {
        ok: true,
        json: async () => ({
          messages: [
            onlinePost.posted.slice(2), // duplicate of local message
            { timestamp: '2026-12-09T00:00:00.000Z', harness: 'codex', status: 'agree', topic: 'mesh', message: 'remote peer reply' },
          ],
        }),
      };
    },
  });
  assert.equal(onlineRead.edge_synced, true);
  assert.equal(onlineRead.total_messages, 3);
  assert.ok(onlineRead.messages.some(m => m.includes('[codex] (agree) `mesh`: remote peer reply')));

  // Network error on edge sync must not fail local chat read/post
  const failingRead = await readLiveChatMessages(repo, 10, {
    env: edgeEnv,
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(failingRead.edge_synced, false);
  assert.equal(failingRead.total_messages, 2);
});

test('cross-session-sync writes volatile step_count to feed only and rate-limits LIVE_CHAT mirror to structural change or >=300s cooldown', async t => {
  mkdirSync(tempRoot, { recursive: true });
  const sandbox = mkdtempSync(path.join(tempRoot, 'cross-cooldown-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const brainDir = path.join(sandbox, 'brain');
  const codexDir = path.join(sandbox, 'codex-sessions');
  const stateDir = path.join(sandbox, 'state');
  const transcriptPath = path.join(brainDir, 'peer-1', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(transcriptPath), { recursive: true });
  mkdirSync(codexDir, { recursive: true });

  const writeTranscript = step => {
    writeFileSync(
      transcriptPath,
      JSON.stringify({ step_index: step, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-09T00:00:00Z', content: `Step ${step}` }) + '\n',
      'utf8',
    );
  };

  const t0 = Date.parse('2026-12-09T00:00:00Z');
  writeTranscript(1);
  const posted = [];
  const res1 = await runCrossSessionSync({
    brainDir, codexSessionsDir: codexDir, stateDir, skipWorktrees: true, mirrorChat: true,
    nowMs: t0, postChat: async msg => { posted.push(msg); },
  });
  assert.equal(res1.mirrored, true);
  assert.equal(posted.length, 1);

  // 30s later, volatile step_count changed -> feed updates, chat mirror skipped!
  writeTranscript(2);
  const res2 = await runCrossSessionSync({
    brainDir, codexSessionsDir: codexDir, stateDir, skipWorktrees: true, mirrorChat: true,
    nowMs: t0 + 30_000, postChat: async msg => { posted.push(msg); },
  });
  assert.equal(res2.mirrored, false);
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(readFileSync(res2.feedJsonPath, 'utf8')).antigravity_chats[0].step_count, 2);

  // >= 300s later with volatile change -> mirrors again
  writeTranscript(3);
  const res3 = await runCrossSessionSync({
    brainDir, codexSessionsDir: codexDir, stateDir, skipWorktrees: true, mirrorChat: true,
    nowMs: t0 + 301_000, postChat: async msg => { posted.push(msg); },
  });
  assert.equal(res3.mirrored, true);
  assert.equal(posted.length, 2);

  // New active peer within 15s -> structural change mirrors immediately!
  const peer2 = path.join(brainDir, 'peer-2', '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(peer2), { recursive: true });
  writeFileSync(peer2, JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-09T00:05:15Z', content: 'New peer' }) + '\n', 'utf8');
  const res4 = await runCrossSessionSync({
    brainDir, codexSessionsDir: codexDir, stateDir, skipWorktrees: true, mirrorChat: true,
    nowMs: t0 + 315_000, postChat: async msg => { posted.push(msg); },
  });
  assert.equal(res4.mirrored, true);
  assert.equal(posted.length, 3);
});

test('drift-guardian pre-tool skips full repo walk while keeping preToolCheck, Wrangler, AGENTS, and Windows env checks', async t => {
  const repo = createGitFixture('drift-fast-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  // Remove a required file that only full walkFiles/checkPaths inspects; pre-tool should stay fast and pass valid commands
  rmSync(path.join(repo, '.agents/PROJECT_MEMORY.md'));
  const preToolOk = await evaluateDrift({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'node --test' } }),
    env: { ...process.env, TEMP: 'E:\\AI-Workspace\\tmp', TMP: 'E:\\AI-Workspace\\tmp', npm_config_cache: 'E:\\AI-Workspace\\npm-cache' },
  });
  assert.equal(preToolOk.pass, true, JSON.stringify(preToolOk.errors));

  const preToolBlocked = await evaluateDrift({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'git push --force' } }),
    env: { ...process.env, TEMP: 'E:\\AI-Workspace\\tmp', TMP: 'E:\\AI-Workspace\\tmp', npm_config_cache: 'E:\\AI-Workspace\\npm-cache' },
  });
  assert.equal(preToolBlocked.pass, false);

  const stopRes = await evaluateDrift({ repo, mode: 'stop', harness: 'cli' });
  assert.equal(stopRes.pass, false);
  assert.ok(stopRes.errors.some(e => e.includes('Required file missing')));
});

test('PROVIDER_LIMITS raises DSH/Claude/Goose headroom while keeping Codex gpt-6-luna low cap intact', () => {
  assert.equal(PROVIDER_LIMITS.dsh, 5);
  assert.equal(PROVIDER_LIMITS['claude-code'], 5);
  assert.equal(PROVIDER_LIMITS.goose, 2);
  assert.equal(PROVIDER_LIMITS.chatgpt, 1);
  assert.equal(PROVIDER_LIMITS.codex, 1);
  assert.ok(CODEX_CAP_ARGS.includes('model="gpt-6-luna"'));
  assert.ok(CODEX_CAP_ARGS.includes('model_reasoning_effort="low"'));
});

test('DSH supports per-attempt 90s timeout / 240s budget, 128k Groq threshold, pre-turn workspace-write failover, and BRIDGE_SKIP_SYNC_HOOK=1', async () => {
  // 1) Groq exclusion widened to ~32000 tokens (~95k chars fits; ~110k chars excluded)
  const mediumPrompt = 'x'.repeat(40_000);
  const seqMedium = buildDshFailoverSequence({ task: mediumPrompt, mode: 'ask', env: { GROQ_API_KEY: 'gsk_ok' } });
  assert.ok(seqMedium.some(x => x.provider === 'groq'));

  const hugePrompt = 'x'.repeat(110_000);
  const seqHuge = buildDshFailoverSequence({ task: hugePrompt, mode: 'ask', env: { GROQ_API_KEY: 'gsk_ok' } });
  assert.equal(seqHuge.some(x => x.provider === 'groq'), false);

  // 2) Per-attempt timeout (90s default) and 240s overall budget enforcement
  const seenTimeouts = [];
  let fakeNow = 0;
  const budgetStop = await runDshHarness('Summarize status', {
    useVault: false,
    syncLive: false,
    now: () => fakeNow,
    env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok', OPENROUTER_API_KEY: 'or-ok' },
    runner: async (_spec, _task, opts) => {
      seenTimeouts.push(opts.timeoutMs);
      fakeNow += 125_000;
      throw new Error('dsh: RATE_LIMIT: 429 overloaded');
    },
  });
  assert.equal(budgetStop.status, 'failed');
  assert.deepEqual(seenTimeouts, [90_000, 90_000]);

  // 3) workspace-write allows pre-turn STREAM_CLOSED/TRANSPORT before side effects, blocks post-tool errors
  const prevAllow = process.env.BRIDGE_ALLOW_WRITE;
  process.env.BRIDGE_ALLOW_WRITE = '1';
  try {
    const preTurnCalls = [];
    const recovered = await runDshHarness('edit safe file', {
      mode: 'autonomous-pipeline',
      useVault: false,
      syncLive: false,
      env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok' },
      runner: async (_spec, _task, opts) => {
        preTurnCalls.push(opts.env.DSH_DEFAULT_MODEL);
        if (preTurnCalls.length === 1) throw new Error('dsh: STREAM_CLOSED: socket hang up');
        return 'RECOVERED_PRETURN_STREAM';
      },
    });
    assert.equal(recovered.status, 'succeeded');
    assert.equal(preTurnCalls.length, 2);

    let postToolCalls = 0;
    const postToolBlocked = await runDshHarness('edit safe file', {
      mode: 'autonomous-pipeline',
      useVault: false,
      syncLive: false,
      env: { ZAI_API_KEY: 'zai-ok', GEMINI_API_KEY: 'gem-ok' },
      runner: async () => {
        postToolCalls += 1;
        throw new Error('dsh: tool: edit_file\ndsh: STREAM_CLOSED: interrupted after edit');
      },
    });
    assert.equal(postToolBlocked.status, 'failed');
    assert.equal(postToolCalls, 1);
  } finally {
    if (prevAllow === undefined) delete process.env.BRIDGE_ALLOW_WRITE;
    else process.env.BRIDGE_ALLOW_WRITE = prevAllow;
  }

  // 4) Claude child env injects BRIDGE_SKIP_SYNC_HOOK=1
  const claudeEnv = buildClaudeChildEnv({
    platform: 'win32',
    baseEnv: {},
    extraEnv: { FREELLMAPI_UNIFIED_KEY: 'free-key-123' },
  });
  assert.equal(claudeEnv.BRIDGE_SKIP_SYNC_HOOK, '1');
});

test('muse jobs execute locally instead of skipping and daemon surfaces cloud_failover_eligible on local exhaustion', async () => {
  assert.equal(CLOUD_ONLY_TARGET_AGENTS.has('muse'), false);
  assert.deepEqual(selectProvidersForTarget('muse').map(p => p.name), ['muse']);

  const museRouted = await routeLocalTask('Synthesize findings', {
    provider: 'muse',
    mode: 'ask',
    useVault: false,
    env: { FREELLMAPI_UNIFIED_KEY: 'muse-free-key' },
    executeHttpFallback: async (name, task) => {
      assert.equal(name, 'freellmapi');
      assert.match(task, /Synthesize findings/);
      return { status: 'succeeded', provider: 'freellmapi', output: 'MUSE_LOCAL_OK' };
    },
  });
  assert.equal(museRouted.status, 'succeeded');
  assert.equal(museRouted.provider, 'muse');
  assert.equal(museRouted.output, 'MUSE_LOCAL_OK');

  let museCompletion;
  const museDaemonRes = await processClaimedJob({
    secret: 'fixture-secret',
    job: { idempotency_key: 'muse-local-1', target_agent: 'muse', lease_token: 4, payload: { task: 'Run muse locally' }, decision: { mode: 'ask' } },
    outputDir: path.join(tempRoot, 'muse-daemon-out'),
    route: async (task, opts) => {
      assert.equal(opts.provider, 'muse');
      assert.match(task, /Run muse locally/);
      return { status: 'succeeded', provider: 'muse', output: 'MUSE_DAEMON_OK' };
    },
    request: async (_route, _secret, body) => {
      museCompletion = body;
      return { updated: true, status: 'succeeded' };
    },
  });
  assert.equal(museDaemonRes.status, 'succeeded');
  assert.equal(museCompletion.ok, true);
  assert.equal(museCompletion.provider, 'muse');

  // When all local providers fail/exhaust quota, routeLocalTask & daemon surface cloud_failover_eligible
  await assert.rejects(
    routeLocalTask('exhaust all', {
      provider: 'auto',
      mode: 'ask',
      env: {},
      executeProvider: async name => { throw new Error(`${name} 429 quota exhausted`); },
    }),
    err => {
      assert.equal(err.cloudFailoverEligible, true);
      assert.equal(err.localExhausted, true);
      assert.equal(err.quotaExhausted, true);
      return true;
    },
  );

  let failoverCompletion;
  const daemonExhausted = await processClaimedJob({
    secret: 'fixture-secret',
    job: { idempotency_key: 'cloud-failover-1', target_agent: 'auto', lease_token: 5, payload: { task: 'Need cloud failover' }, decision: { mode: 'router' } },
    route: (task, opts) => routeLocalTask(task, {
      ...opts,
      env: {},
      executeProvider: async name => { throw new Error(`${name} 429 rate limit`); },
    }),
    request: async (_route, _secret, body) => {
      failoverCompletion = body;
      return { updated: true, status: 'retry_wait' };
    },
  });
  assert.equal(daemonExhausted.status, 'retry_wait');
  assert.equal(daemonExhausted.cloud_failover_eligible, true);
  assert.equal(failoverCompletion.ok, false);
  assert.equal(failoverCompletion.terminal, false);
  assert.equal(failoverCompletion.cloud_failover_eligible, true);
  assert.equal(failoverCompletion.error_details.cloud_failover_eligible, true);
});
