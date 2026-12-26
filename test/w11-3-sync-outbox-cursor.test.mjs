import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  postLiveChatMessage,
  readLiveChatMessages,
  redactSecrets,
  replayLiveSyncOutbox,
  resolveLiveSyncOutboxPath,
  runLiveSync,
} from '../scripts/agent-live-sync.mjs';
import {
  collectCodexSessions,
  collectCopilotSessions,
  runCrossSessionSync,
  sanitizeRedacted,
} from '../scripts/cross-session-sync.mjs';
import { evaluate as evaluateDrift } from '../scripts/drift-guardian.mjs';
import { normalizeCatchupResponse, parseCatchupQuery } from '../src/sync-catchup.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(t, prefix = 'w11-3-') {
  const base = process.platform === 'win32'
    ? (process.env.TMP || 'E:\\AI-Workspace\\tmp-w11-3')
    : os.tmpdir();
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function initGitRepo(dir, files = {}) {
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  const defaults = {
    'AGENTS.md': 'Read .agents/PROJECT_MEMORY.md and .agents/target-invariants.json before edit; node scripts/drift-guardian.mjs --mode=stop',
    '.agents/PROJECT_MEMORY.md': '# Memory\n',
    '.agents/HANDOFF_LOG.md': '# Handoff\n',
    '.agents/hooks.json': '{}',
    '.agents/plugins/drift-guardian/hooks/hooks.json': '{}',
    '.githooks/pre-commit': '#!/bin/sh\n',
    '.githooks/pre-push': '#!/bin/sh\n',
    '.github/workflows/drift-guardian.yml': 'name: guardian\n',
    'scripts/drift-guardian.mjs': '// fixture\n',
    'scripts/install-codex-guardian-hooks.ps1': '# fixture\n',
    'test/drift-guardian.test.mjs': '// fixture\n',
    'wrangler.jsonc': JSON.stringify({
      observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } },
      durable_objects: { bindings: [{ class_name: 'BridgeState' }] },
    }),
  };
  const merged = { ...defaults, ...files };
  for (const [rel, text] of Object.entries(merged)) {
    const dest = path.join(dir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text, 'utf8');
  }
  writeFileSync(
    path.join(dir, '.agents', 'target-invariants.json'),
    readFileSync(path.join(REPO_ROOT, '.agents', 'target-invariants.json')),
  );
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'w11-3@example.invalid'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'W11-3 Test'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'init'], {
    cwd: dir,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
}

test('OPS-01: updateLockFile backs up corrupt ACTIVE_LOCKS.json and fails closed instead of clobbering', async t => {
  const repo = makeTempDir(t, 'w11-3-ops01-');
  initGitRepo(repo);
  const lockPath = path.join(repo, '.agents', 'ACTIVE_LOCKS.json');
  const corruptContent = '{"locks":[{"owner":"codex", BROKEN';
  writeFileSync(lockPath, corruptContent, 'utf8');

  await assert.rejects(
    () => runLiveSync({ repo, mode: 'lock', harness: 'goose', target: repo, task: 'new lock' }),
    /ACTIVE_LOCKS\.json is corrupt/,
  );

  // Original corrupt file was not overwritten, and a .corrupt.<ts> backup was created.
  assert.equal(readFileSync(lockPath, 'utf8'), corruptContent);
  const backups = (await import('node:fs')).readdirSync(path.join(repo, '.agents')).filter(n => n.startsWith('ACTIVE_LOCKS.json.corrupt.'));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(path.join(repo, '.agents', backups[0]), 'utf8'), corruptContent);
});

test('OPS-02: detectLockConflict blocks out-of-repo targetPath when paired with mutating git/fs command', async t => {
  const repo = makeTempDir(t, 'w11-3-ops02-');
  initGitRepo(repo);
  await runLiveSync({ repo, mode: 'lock', harness: 'codex', target: repo, task: 'codex owns repo' });

  const outsidePath = path.join(os.tmpdir(), 'outside-note.txt');
  const mutating = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'goose',
    input: JSON.stringify({
      tool_name: 'run_command',
      tool_input: { path: outsidePath, command: 'git reset --hard' },
    }),
  });
  assert.equal(mutating.pass, false);
  assert.equal(mutating.conflict?.owner, 'codex');

  const benign = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'goose',
    input: JSON.stringify({
      tool_name: 'write_file',
      tool_input: { path: outsidePath, command: 'echo hi' },
    }),
  });
  assert.equal(benign.pass, true);
});

test('OPS-03: cross-session-sync persists cursor only AFTER postChat succeeds', async t => {
  const sandbox = makeTempDir(t, 'w11-3-ops03-');
  const brainDir = path.join(sandbox, 'brain');
  const codexDir = path.join(sandbox, 'codex');
  const copilotDir = path.join(sandbox, 'copilot');
  const stateDir = path.join(sandbox, 'state');
  mkdirSync(path.join(brainDir, 'peer-1', '.system_generated', 'logs'), { recursive: true });
  writeFileSync(
    path.join(brainDir, 'peer-1', '.system_generated', 'logs', 'transcript.jsonl'),
    JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: new Date().toISOString(), content: 'Hello' }) + '\n',
  );

  const cursorPath = path.join(stateDir, 'LIVE_CROSS_SESSION_CURSOR.json');
  await assert.rejects(
    () => runCrossSessionSync({
      brainDir,
      codexSessionsDir: codexDir,
      copilotDir,
      stateDir,
      skipWorktrees: true,
      mirrorChat: true,
      postChat: async () => { throw new Error('delivery timed out'); },
    }),
    /delivery timed out/,
  );
  assert.equal(existsSync(cursorPath), false);

  let delivered = 0;
  const okRes = await runCrossSessionSync({
    brainDir,
    codexSessionsDir: codexDir,
    copilotDir,
    stateDir,
    skipWorktrees: true,
    mirrorChat: true,
    postChat: async () => { delivered += 1; },
  });
  assert.equal(okRes.mirrored, true);
  assert.equal(delivered, 1);
  assert.equal(existsSync(cursorPath), true);
});

test('OPS-11 & OPS-22: bounded reads for multi-MB Codex transcripts and plan.md, plus strict 12h Copilot retention', async t => {
  const sandbox = makeTempDir(t, 'w11-3-ops11-');
  const codexDir = path.join(sandbox, 'codex');
  const copilotDir = path.join(sandbox, 'copilot');
  mkdirSync(codexDir, { recursive: true });

  // Multi-MB Codex transcript: session_meta in head, padding in middle, task_complete in tail.
  const codexFile = path.join(codexDir, 'big-rollout.jsonl');
  const head = JSON.stringify({ timestamp: '2026-12-24T01:00:00Z', type: 'session_meta', payload: { session_id: 'codex-big-1', cwd: 'E:\\AI-Workspace\\lab' } }) + '\n';
  const fillerLine = JSON.stringify({ timestamp: '2026-12-24T01:00:01Z', type: 'debug', data: 'x'.repeat(2000) }) + '\n';
  const tail = JSON.stringify({ timestamp: '2026-12-24T01:05:00Z', type: 'event_msg', payload: { type: 'user_message', message: 'Latest bounded prompt' } }) + '\n'
    + JSON.stringify({ timestamp: '2026-12-24T01:06:00Z', type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Done bounded' } }) + '\n';
  writeFileSync(codexFile, head + fillerLine.repeat(1200) + tail, 'utf8');
  assert.ok(statSync(codexFile).size > 2_000_000);

  const nowMs = statSync(codexFile).mtimeMs;
  const codexSessions = await collectCodexSessions({ codexSessionsDir: codexDir, nowMs });
  assert.equal(codexSessions.length, 1);
  assert.equal(codexSessions[0].session_id, 'codex-big-1');
  assert.equal(codexSessions[0].last_user_instruction, 'Latest bounded prompt');
  assert.equal(codexSessions[0].last_agent_message, 'Done bounded');

  // OPS-22: Old Copilot session (>12h) must NOT be returned even when no fresh sessions exist.
  const oldSessDir = path.join(copilotDir, 'session-state', 'old-copilot-1');
  mkdirSync(oldSessDir, { recursive: true });
  writeFileSync(path.join(oldSessDir, 'plan.md'), 'Old plan line\n' + 'z'.repeat(10_000), 'utf8');
  const staleTime = new Date(Date.now() - 20 * 60 * 60 * 1000);
  utimesSync(oldSessDir, staleTime, staleTime);
  const oldOnly = await collectCopilotSessions({ copilotDir, nowMs: Date.now() });
  assert.deepEqual(oldOnly, []);

  // Fresh Copilot session caps plan.md read and parses first line.
  const freshSessDir = path.join(copilotDir, 'session-state', 'fresh-copilot-1');
  mkdirSync(freshSessDir, { recursive: true });
  writeFileSync(path.join(freshSessDir, 'plan.md'), 'First bounded plan line\n' + 'p'.repeat(20_000), 'utf8');
  const freshRes = await collectCopilotSessions({ copilotDir, nowMs: Date.now() });
  assert.equal(freshRes.length, 1);
  assert.equal(freshRes[0].last_agent_message, 'First bounded plan line');
});

test('OPS-12: shared secret redactor covers hf_, cpat_, Bearer, JWT, JSON fields, and KEY=value patterns', async t => {
  const hf = ['HF', 'AbCd' + 'EfGh' + '1234' + '5678' + '90'].join('_');
  const cpat = ['cpat', '1234' + '5678' + '90ab' + 'cdef'].join('_');
  const jwt = ['eyJhbG' + 'ciOiJI' + 'UzI1NiJ9', 'eyJzdW' + 'IiOiIx' + 'MjM0NT' + 'Y3ODkwIn0', 'sigVal' + 'ue123456'].join('.');
  const bearer = `Bearer ${['tok', 'abcd' + 'ef12' + '3456' + '7890'].join('_')}`;
  const jsonField = JSON.stringify({ password: ['my', 'secret', 'value'].join('-'), api_key: ['rawval', '123'].join('') });
  const kv = `${['MY', 'API', 'KEY'].join('_')}=${['supersecret', '999'].join('')} ${['tok', 'en'].join('')}=${['tokval', '12345'].join('')}`;

  for (const sample of [hf, cpat, jwt, bearer]) {
    assert.equal(redactSecrets(sample).includes(sample), false);
    assert.equal(sanitizeRedacted(sample), '[REDACTED]');
  }
  const redJson = redactSecrets(jsonField);
  assert.equal(redJson.includes('my-secret-value'), false);
  assert.equal(redJson.includes('rawval123'), false);
  const redKv = redactSecrets(kv);
  assert.equal(redKv.includes('supersecret999'), false);
  assert.equal(redKv.includes('tokval12345'), false);

  const repo = makeTempDir(t, 'w11-3-ops12-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const posted = await postLiveChatMessage(repo, 'goose', `Check ${cpat} and ${jwt}`, { env: {} });
  assert.equal(posted.posted.includes(cpat), false);
  assert.equal(posted.posted.includes(jwt), false);
  assert.match(posted.posted, /\[REDACTED\]/);
});

test('OPS-13: MCP live_sync_read_doc streams large (>256 KiB) docs without loading whole file', async t => {
  const repo = makeTempDir(t, 'w11-3-ops13-');
  initGitRepo(repo);
  const bigLines = Array.from({ length: 6000 }, (_, i) => `Line ${i + 1}: ${'A'.repeat(60)}`);
  writeFileSync(path.join(repo, '.agents', 'LARGE_DOC.md'), bigLines.join('\n') + '\n', 'utf8');

  const req = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'live_sync_read_doc', arguments: { repo, path: '.agents/LARGE_DOC.md', start_line: 2, max_lines: 3 } },
  }) + '\n';
  const proc = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs'), '--mcp'], {
    input: req,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    env: { ...process.env, BRIDGE_ALLOWED_REPOS: repo },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const doc = JSON.parse(JSON.parse(proc.stdout.trim()).result.content[0].text);
  assert.equal(doc.start_line, 2);
  assert.equal(doc.end_line, 4);
  assert.equal(doc.truncated, true);
  assert.match(doc.content, /^Line 2: /);
  assert.match(doc.content, /Line 4: /);
});

test('OPS-14 & OPS-15: drift-guardian skips >1 MiB/binary untracked files and parseJsonc preserves ",}" inside strings', async t => {
  const repo = makeTempDir(t, 'w11-3-ops14-');
  const wranglerWithStringCommas = `{
  // comment with ,}
  "name": "test-worker",
  "vars": {
    "REGEX_STR": "foo,}",
    "ARR_STR": "bar,]",
  },
  "observability": {
    "logs": { "invocation_logs": false },
    "traces": { "enabled": false, "persist": false, },
  },
  "durable_objects": {
    "bindings": [{ "class_name": "BridgeState", }],
  },
}
`;
  initGitRepo(repo, { 'wrangler.jsonc': wranglerWithStringCommas });

  // Verify agent-live-sync parseJsonc handles trailing commas without corrupting string literals.
  const syncRes = await runLiveSync({ repo, mode: 'brief', harness: 'cli' });
  assert.equal(syncRes.state.wrangler.zero_cost_ok, true);

  // Untracked >1 MiB file containing a forbidden pattern (skipped) + untracked binary NUL file (skipped).
  const secretToken = ['xo', 'xb-', 'giant', 'file', '1234', '5678', '90'].join('');
  writeFileSync(path.join(repo, 'huge.txt'), secretToken + 'a'.repeat(1_100_000), 'utf8');
  writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, ...Buffer.from(secretToken)]));

  const driftRes = await evaluateDrift({ repo, mode: 'stop', harness: 'cli' });
  assert.equal(driftRes.pass, true, JSON.stringify(driftRes.errors));
});

test('FND-01, FND-07, FND-08, FND-09: outbox pinning, per-destination FIFO on 429/503, correlated ACK, and outage recovery', async t => {
  const repo = makeTempDir(t, 'w11-3-fnd01-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const envA = { BRIDGE_URL: 'https://fixture-a.invalid', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'wsA' };
  const envB = { BRIDGE_URL: 'https://fixture-a.invalid', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'wsB' };
  const envOtherOrigin = { BRIDGE_URL: 'https://fixture-b.invalid', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'wsA' };

  await postLiveChatMessage(repo, 'codex', 'PINNED_A', { env: envA, fetchImpl: async () => new Response('', { status: 503 }) });
  const sent = [];
  const okFetch = async (u, o) => {
    const body = JSON.parse(o.body);
    sent.push({ host: new URL(u).hostname, ws: new Headers(o.headers).get('x-bridge-workspace'), msg: body.message });
    return Response.json({ ok: true, id: body.id, seq: 1 });
  };

  const skipB = await replayLiveSyncOutbox(repo, { env: envB, fetchImpl: okFetch });
  assert.equal(skipB.replayed, 0);
  assert.equal(skipB.destination_mismatch, 1);
  assert.equal(skipB.remaining, 1);

  const skipOrigin = await replayLiveSyncOutbox(repo, { env: envOtherOrigin, fetchImpl: okFetch });
  assert.equal(skipOrigin.replayed, 0);
  assert.equal(skipOrigin.destination_mismatch, 1);

  const deliverA = await replayLiveSyncOutbox(repo, { env: envA, fetchImpl: okFetch });
  assert.equal(deliverA.replayed, 1);
  assert.equal(deliverA.remaining, 0);
  assert.deepEqual(sent, [{ host: 'fixture-a.invalid', ws: 'wsA', msg: 'PINNED_A' }]);
});

test('FND-02 & FND-06 & FND-19: atomic quarantine write before outbox removal, failure preservation, and 409 quarantine', async t => {
  // 1. If quarantine path cannot be written (directory blocks file rename), outbox items MUST NOT be lost.
  const repoFail = makeTempDir(t, 'w11-3-fnd02-fail-');
  mkdirSync(path.join(repoFail, '.agents'), { recursive: true });
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'wsQ' };
  const outboxFail = resolveLiveSyncOutboxPath(repoFail, env);
  writeFileSync(outboxFail, [
    JSON.stringify({ id: 'bad-400', message: 'reject-me', _outbox_dest: { serviceOrigin: 'https://fixture.invalid', serviceUrl: 'https://fixture.invalid', workspace: 'wsQ', streamId: 'https://fixture.invalid\0wsQ' } }),
    JSON.stringify({ id: 'good-1', message: 'deliver-me', _outbox_dest: { serviceOrigin: 'https://fixture.invalid', serviceUrl: 'https://fixture.invalid', workspace: 'wsQ', streamId: 'https://fixture.invalid\0wsQ' } }),
  ].join('\n') + '\n');
  mkdirSync(`${outboxFail}.quarantine.jsonl`, { recursive: true });

  const failDrain = await replayLiveSyncOutbox(repoFail, {
    env,
    fetchImpl: async (_u, o) => {
      const b = JSON.parse(o.body);
      if (b.id === 'bad-400') return new Response('', { status: 400 });
      return Response.json({ ok: true, id: b.id, seq: 1 });
    },
  });
  // FIX-03: quarantine write failure halts the same lane FIFO so good-1 never bypasses bad-400.
  assert.equal(failDrain.replayed, 0);
  assert.equal(failDrain.quarantined, undefined);
  assert.equal(failDrain.quarantine_failed, true);
  assert.equal(failDrain.remaining, 2);
  assert.match(readFileSync(outboxFail, 'utf8'), /bad-400/);

  // 2. Successful 409 conflict quarantine + isolated-failure signal in replay and readLiveChatMessages.
  const repoOk = makeTempDir(t, 'w11-3-fnd06-');
  mkdirSync(path.join(repoOk, '.agents'), { recursive: true });
  const outboxOk = resolveLiveSyncOutboxPath(repoOk, env);
  writeFileSync(outboxOk, [
    JSON.stringify({ id: 'conflict-409', message: 'conflicting-body', _outbox_dest: { serviceOrigin: 'https://fixture.invalid', serviceUrl: 'https://fixture.invalid', workspace: 'wsQ', streamId: 'https://fixture.invalid\0wsQ' } }),
    JSON.stringify({ id: 'healthy-1', message: 'ok-body', _outbox_dest: { serviceOrigin: 'https://fixture.invalid', serviceUrl: 'https://fixture.invalid', workspace: 'wsQ', streamId: 'https://fixture.invalid\0wsQ' } }),
  ].join('\n') + '\n');

  const readRes = await readLiveChatMessages(repoOk, 10, {
    env,
    harness: 'goose',
    fetchImpl: async (_u, o) => {
      if (o?.method === 'POST') {
        const b = JSON.parse(o.body);
        if (b.id === 'conflict-409') return Response.json({ ok: false, error: 'live_chat_seq_conflict' }, { status: 409 });
        return Response.json({ ok: true, id: b.id, seq: 1 });
      }
      return Response.json({ messages: [], stream_epoch: 'v1', has_more: false, next_since_seq: 0 });
    },
  });
  assert.equal(readRes.inbound_synced, true);
  assert.equal(readRes.outbound_synced, false);
  assert.equal(readRes.outbox_quarantined, 1);
  assert.match(readRes.warning, /outbox_quarantined: 1/);
  assert.equal(existsSync(outboxOk), false);
  assert.match(readFileSync(`${outboxOk}.quarantine.jsonl`, 'utf8'), /permanent_http_409/);
});

test('FND-03, FND-10, FND-22: gap_detected/history_truncated warning, missing/empty cursor .bak restore, and unordered/incomplete page handling', async t => {
  const repo = makeTempDir(t, 'w11-3-fnd03-');
  mkdirSync(path.join(repo, '.agents'), { recursive: true });
  const env = { BRIDGE_URL: 'https://fixture.invalid', BRIDGE_MASTER_TOKEN: 'tok', BRIDGE_AUTO_DPAPI: '0', BRIDGE_WORKSPACE_ID: 'wsGap' };
  const cursorPath = path.join(repo, '.agents', '.sync-cursor-goose.json');

  // Seed cursor at seq 2 + .bak.
  const first = await readLiveChatMessages(repo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async () => Response.json({
      messages: [
        { id: 'm1', seq: 1, harness: 'codex', message: 'ONE' },
        { id: 'm2', seq: 2, harness: 'codex', message: 'TWO' },
      ],
      stream_epoch: 'e1',
      has_more: false,
      next_since_seq: 2,
    }),
  });
  assert.equal(first.edge_synced, true);
  assert.equal(first.gap_detected, undefined);

  // FND-10: Delete primary cursor file -> restores from .bak and heals primary file.
  rmSync(cursorPath);
  const afterMissing = await readLiveChatMessages(repo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async u => {
      assert.match(String(u), /since_seq=2/);
      return Response.json({ messages: [], stream_epoch: 'e1', has_more: false, next_since_seq: 2 });
    },
  });
  assert.equal(afterMissing.warning, 'cursor_missing_restored');
  assert.equal(existsSync(cursorPath), true);

  // FND-10: Empty primary cursor file -> restores from .bak and heals primary file.
  writeFileSync(cursorPath, '   \n', 'utf8');
  const afterEmpty = await readLiveChatMessages(repo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async u => {
      assert.match(String(u), /since_seq=2/);
      return Response.json({ messages: [], stream_epoch: 'e1', has_more: false, next_since_seq: 2 });
    },
  });
  assert.equal(afterEmpty.warning, 'cursor_empty_restored');

  // FND-03 & FND-22: Out-of-order page with explicit server-reported truncation (cursor=2, pruned_floor_seq=4, [6, 5]).
  const gapRes = await readLiveChatMessages(repo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async () => Response.json({
      messages: [
        { id: 'm6', seq: 6, harness: 'codex', message: 'SIX' },
        { id: 'm5', seq: 5, harness: 'codex', message: 'FIVE' },
      ],
      stream_epoch: 'e1',
      has_more: false,
      next_since_seq: 6,
      gap_detected: true,
      history_truncated: true,
      pruned_floor_seq: 4,
    }),
  });
  assert.equal(gapRes.gap_detected, true);
  assert.equal(gapRes.history_truncated, true);
  assert.equal(gapRes.page_reordered, true);
  assert.match(gapRes.warning, /gap_detected: history_truncated/);
  assert.ok(gapRes.messages[0].includes('FIVE'));
  assert.ok(gapRes.messages[1].includes('SIX'));

  // FND-22: has_more=true without advancing next_since_seq must fail as incomplete_catchup_page.
  const stalled = await readLiveChatMessages(repo, 10, {
    env,
    harness: 'goose',
    fetchImpl: async () => Response.json({
      messages: [{ id: 'm7', seq: 7, harness: 'codex', message: 'SEVEN' }],
      stream_epoch: 'e1',
      has_more: true,
      next_since_seq: 6,
    }),
  });
  assert.equal(stalled.edge_synced, false);
  assert.equal(stalled.error, 'incomplete_catchup_page');
  assert.match(stalled.warning, /catchup_incomplete_page/);

  // Shared src/sync-catchup.mjs ordering & explicit-floor gap signaling (FIX-04).
  const q = parseCatchupQuery(new URLSearchParams('mode=catchup&since_seq=2&limit=10'));
  const noGap = normalizeCatchupResponse({
    messages: [{ seq: 6, message: 'b' }, { seq: 5, message: 'a' }],
    next_since_seq: 6,
    stream_epoch: 'e1',
  }, q);
  assert.deepEqual(noGap.messages.map(m => m.seq), [5, 6]);
  assert.equal(noGap.gap_detected, undefined);
  assert.equal(noGap.history_truncated, undefined);

  const norm = normalizeCatchupResponse({
    messages: [{ seq: 6, message: 'b' }, { seq: 5, message: 'a' }],
    next_since_seq: 6,
    stream_epoch: 'e1',
    pruned_floor_seq: 4,
  }, q);
  assert.deepEqual(norm.messages.map(m => m.seq), [5, 6]);
  assert.equal(norm.gap_detected, true);
  assert.equal(norm.history_truncated, true);
  assert.equal(norm.pruned_floor_seq, 4);
});
