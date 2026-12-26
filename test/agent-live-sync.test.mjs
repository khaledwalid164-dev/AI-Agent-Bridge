import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { atomicWriteAndRename, resolveEdgeChatSyncConfig, runLiveSync, withFileMutex } from '../scripts/agent-live-sync.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
// P6-SCR-01: allow only this test suite's fixture root without weakening production confinement.
process.env.BRIDGE_ALLOWED_REPOS = [process.env.BRIDGE_ALLOWED_REPOS, tempRoot].filter(Boolean).join(path.delimiter);

function createFixtureRepo() {
  mkdirSync(tempRoot, { recursive: true });
  const repo = mkdtempSync(path.join(tempRoot, 'live-sync-'));
  const files = {
    '.agents/HANDOFF_LOG.md': '# Handoff Log\n\n- Initial handoff entry (codex)\n',
    '.agents/PROJECT_MEMORY.md': '| 1 | Edge | LIVE | ok |\n| 9 | OAuth | PARTIAL | pending |\n',
    '.agents/vault-manifest.json': JSON.stringify({ keys: [{ name: 'CLOUDFLARE_API_TOKEN', configured: true }] }),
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
  execFileSync('git', ['config', 'user.email', 'sync-test@example.invalid'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Sync Test'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'init fixture'], { cwd: repo, stdio: 'ignore', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return repo;
}

test('atomicWriteAndRename retries transient Windows rename failures and cleans its temporary file', async t => {
  const dir = mkdtempSync(path.join(tempRoot, 'live-sync-atomic-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'state.json');
  let attempts = 0;
  const waits = [];
  await atomicWriteAndRename(target, 'complete state', {
    platform: 'win32',
    wait: async ms => waits.push(ms),
    renameFile: async (from, to) => {
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('transient'), { code: attempts === 1 ? 'EPERM' : 'EBUSY' });
      return (await import('node:fs/promises')).rename(from, to);
    },
  });
  assert.equal(await readFile(target, 'utf8'), 'complete state');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [40, 80]);
});

test('withFileMutex reclaims a stale lock owned by a dead PID without waiting for timeout', async t => {
  const dir = mkdtempSync(path.join(tempRoot, 'live-sync-mutex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'HANDOFF_LOG.md.lock');
  writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_647, createdAt: Date.now(), harness: 'dsh' }));
  const before = Date.now();
  utimesSync(lockPath, before / 1000, before / 1000);

  const startedAt = Date.now();
  let ran = false;
  await withFileMutex(lockPath, async () => { ran = true; }, { harness: 'codex' });
  assert.equal(ran, true);
  assert.ok(Date.now() - startedAt < 2_000, 'stale lock should be reclaimed promptly');
});

test('session-start writes LIVE_WORKSPACE_STATE json/md with key names only and no secrets', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const res = await runLiveSync({ repo, mode: 'session-start', harness: 'antigravity', workspaceRoot: tempRoot });
  assert.equal(res.pass, true);
  assert.match(res.summary, /\[LIVE-SYNC antigravity\]/);
  assert.equal(res.state.wrangler.zero_cost_ok, true);
  assert.deepEqual(res.state.vault_keys, [{ name: 'CLOUDFLARE_API_TOKEN', configured: true }]);
  assert.equal(res.state.pending_tasks.length, 1);

  const writtenJson = JSON.parse(readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json'), 'utf8'));
  const writtenMd = readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.md'), 'utf8');
  assert.equal(writtenJson.harness, 'antigravity');
  assert.match(writtenMd, /CLOUDFLARE_API_TOKEN:SET/);
});

test('pre-tool blocks mutating operations when partner holds active lock and auto-expires stale locks after 30m', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const now = new Date();
  writeFileSync(path.join(repo, '.agents/ACTIVE_LOCKS.json'), JSON.stringify({
    locks: [
      { owner: 'codex', target: repo, task: 'oauth refactor', expires_at: new Date(now.getTime() + 10 * 60_000).toISOString() },
      { owner: 'codex', target: path.join(repo, 'stale'), task: 'stale task', expires_at: new Date(now.getTime() - 1000).toISOString() },
    ],
  }));

  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mode=pre-tool', '--harness=antigravity', `--repo=${repo}`], {
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'git commit -m test' } }),
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const out = JSON.parse(proc.stdout);
  assert.equal(out.allow_tool, false);
  assert.match(out.deny_reason, /LIVE-SYNC LOCK CONFLICT/);

  const afterExpiry = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'antigravity',
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'git commit -m test' } }),
    workspaceRoot: tempRoot,
    now: () => new Date(now.getTime() + 31 * 60_000),
  });
  assert.equal(afterExpiry.pass, true);
  assert.equal(afterExpiry.state.locks.length, 0);
});

test('stop mode appends 1-line timestamped handoff when working tree changed', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(path.join(repo, 'src-change.txt'), 'updated\n', 'utf8');
  const stopRes = await runLiveSync({ repo, mode: 'stop', harness: 'antigravity', workspaceRoot: tempRoot });
  assert.equal(stopRes.pass, true);
  assert.equal(stopRes.state.handoff_appended, true);
  const log = readFileSync(path.join(repo, '.agents/HANDOFF_LOG.md'), 'utf8');
  assert.match(log, /\(antigravity\) branch .*: modified src-change\.txt\./);
});

test('mcp stdio mode answers initialize, tools/list, and live_sync_status cleanly', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_status', arguments: { repo, harness: 'codex' } } }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, 'bridge-live-sync');
  assert.ok(responses[1].result.tools.some(tool => tool.name === 'live_sync_status'));
  const statusPayload = JSON.parse(responses[2].result.content[0].text);
  assert.equal(statusPayload.guardrails_zero_cost, true);
  assert.match(statusPayload.summary, /\[LIVE-SYNC codex\]/);
});

test('mcp stdio mode preserves dsh and powershell harness defaults and locks accurately', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_lock', arguments: { repo, target: repo, task: 'dsh sync test' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_status', arguments: { repo, harness: 'powershell' } } }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp', '--harness=dsh'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const locked = JSON.parse(responses[1].result.content[0].text);
  assert.equal(locked.locks[0].owner, 'dsh');
  const psStatus = JSON.parse(responses[2].result.content[0].text);
  assert.match(psStatus.summary, /\[LIVE-SYNC powershell\]/);
});

test('mcp stdio mode serves live_sync_project_brief, confined live_sync_read_doc, and live_sync_handoff', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  writeFileSync(path.join(repo, '.agents/SYSTEM_BLUEPRINT_A_TO_Z.md'), '# A-to-Z Blueprint\nLine two\nLine three\n');
  writeFileSync(path.join(repo, '.agents/SHORT.md'), 'only one line\n');
  for (const name of ['id_dsa', 'id_ecdsa', 'id_ed25519_sk', 'secret.ppk']) {
    writeFileSync(path.join(repo, name), 'private key material must not be readable\n');
  }
  writeFileSync(path.join(repo, '.env'), 'SECRET=never-expose\n');
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_project_brief', arguments: { repo } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo, path: '.agents/SYSTEM_BLUEPRINT_A_TO_Z.md', start_line: 1, max_lines: 2 } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo, path: '.env' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo, path: '../outside.txt' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'live_sync_handoff', arguments: { repo, message: 'DSH synced full project context' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo, path: '.agents/SHORT.md', start_line: 50, max_lines: 2 } } }),
    ...['id_dsa', 'id_ecdsa', 'id_ed25519_sk', 'secret.ppk'].map((keyPath, index) => JSON.stringify({ jsonrpc: '2.0', id: 8 + index, method: 'tools/call', params: { name: 'live_sync_read_doc', arguments: { repo, path: keyPath } } })),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp', '--harness=dsh'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(responses.length, 11);
  const toolNames = responses[0].result.tools.map(tool => tool.name);
  assert.ok(toolNames.includes('live_sync_project_brief'));
  assert.ok(toolNames.includes('live_sync_read_doc'));
  assert.ok(toolNames.includes('live_sync_handoff'));
  const brief = JSON.parse(responses[1].result.content[0].text);
  assert.match(brief.summary, /\[LIVE-SYNC dsh\]/);
  assert.match(brief.summary, /Goose/);
  assert.ok(brief.repo_map.agents_dir.includes('SYSTEM_BLUEPRINT_A_TO_Z.md'));
  const doc = JSON.parse(responses[2].result.content[0].text);
  assert.equal(doc.path, '.agents/SYSTEM_BLUEPRINT_A_TO_Z.md');
  assert.equal(doc.content, '# A-to-Z Blueprint\nLine two');
  assert.equal(doc.truncated, true);
  assert.ok(responses[3].error, 'must block reading .env');
  assert.ok(responses[4].error, 'must block path traversal');
  const handoff = JSON.parse(responses[5].result.content[0].text);
  assert.match(handoff.recorded, /\(dsh\).*DSH synced full project context/);
  const logText = readFileSync(path.join(repo, '.agents/HANDOFF_LOG.md'), 'utf8');
  assert.match(logText, /DSH synced full project context/);
  assert.equal(JSON.parse(responses[6].result.content[0].text).end_line, 2);
  for (const response of responses.slice(7)) assert.ok(response.error, 'must block SSH and PuTTY private key files');
});

test('mcp stdio mode supports live_sync_chat_post and live_sync_chat_read with secret redaction', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const sampleSecret = ['sk', '1234567890abcdef'].join('-');
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_sync_chat_post', arguments: { repo, harness: 'antigravity', topic: 'pr44', status: 'propose', message: `Fix duplicate import and hide ${sampleSecret}` } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_chat_post', arguments: { repo, harness: 'dsh', topic: 'pr44', status: 'agree', message: 'Confirmed duplicate import on line 10' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_chat_read', arguments: { repo, limit: 10 } } }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(responses.length, 3);
  const readBack = JSON.parse(responses[2].result.content[0].text);
  assert.equal(readBack.total_messages, 2);
  assert.doesNotMatch(readBack.messages[0], new RegExp(sampleSecret));
  assert.match(readBack.messages[0], /\[REDACTED\]/);
  assert.match(readBack.messages[1], /\[dsh\] \(agree\)/);
});

test('mcp stdio mode supports live_sync_team_split and multi-harness locks block across goose, dsh, codex, and antigravity', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const sampleSecret = ['nvapi', 'a'.repeat(16)].join('-');
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_sync_lock', arguments: { repo, harness: 'goose', target: repo, task: 'goose slice' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_team_split', arguments: { repo, harness: 'codex', goal: `Split audit without ${sampleSecret}`, assignments: [{ agent: 'antigravity', task: 'check src/', target: 'src/' }, { agent: 'codex', task: 'check scripts/', target: 'scripts/' }, { agent: 'dsh', task: 'check docs/', target: 'docs/' }, { agent: 'goose', task: 'verify plugins/', target: 'plugins/' }] } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'live_sync_chat_read', arguments: { repo, limit: 5 } } }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp', '--harness=codex'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(responses.length, 3);
  const splitOut = JSON.parse(responses[1].result.content[0].text);
  assert.match(splitOut.posted, /\[codex\] \(propose\) `task-split`: TEAM SPLIT by codex/);
  assert.doesNotMatch(splitOut.posted, new RegExp(sampleSecret));
  const chatOut = JSON.parse(responses[2].result.content[0].text);
  assert.match(chatOut.messages[0], /goose \(plugins\/\): verify plugins\//);

  const blocked = await runLiveSync({
    repo,
    mode: 'pre-tool',
    harness: 'codex',
    input: JSON.stringify({ tool_name: 'exec_command', tool_input: { command: 'git commit -m test' } }),
    workspaceRoot: tempRoot,
  });
  assert.equal(blocked.pass, false);
  assert.equal(blocked.conflict.owner, 'goose');

  const cliSplit = spawnSync(process.execPath, [
    path.join(repoRoot, 'scripts/agent-live-sync.mjs'),
    '--mode=team-split',
    '--harness=powershell',
    `--repo=${repo}`,
    '--task=Verify stdin task split',
  ], {
    input: JSON.stringify([{ agent: 'goose', task: 'run verification', target: 'test/' }]),
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(cliSplit.status, 0, cliSplit.stderr);
  assert.match(cliSplit.stdout, /\[powershell\] \(propose\) `task-split`: TEAM SPLIT by powershell/);
});

test('team split preserves all five long assignments by posting bounded numbered messages', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const assignments = Array.from({ length: 5 }, (_, index) => ({
    agent: ['antigravity', 'codex', 'dsh', 'goose', 'powershell'][index],
    task: `work-unit-${index}: ${'inspect the isolated fixture and report only verified findings '.repeat(3)}`,
    target: 'src/',
  }));
  const requests = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'live_sync_team_split', arguments: { repo, harness: 'codex', goal: 'G'.repeat(240), assignments } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'live_sync_chat_read', arguments: { repo, limit: 10 } } }),
  ].join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp', '--harness=codex'], {
    input: requests, encoding: 'utf8', shell: false, windowsHide: true, timeout: 10_000,
  });
  assert.equal(proc.status, 0, proc.stderr);
  const responses = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const split = JSON.parse(responses[0].result.content[0].text);
  const chat = JSON.parse(responses[1].result.content[0].text);
  assert.equal(split.assignments_posted, assignments.length);
  assert.ok(split.messages_posted > 1);
  assert.equal(split.truncated, false);
  for (let index = 0; index < assignments.length; index += 1) {
    assert.match(split.posted, new RegExp(`work-unit-${index}:`));
  }
  assert.equal(chat.messages.filter(message => /TEAM SPLIT by codex \| Part \d+\//.test(message)).length, split.messages_posted);
});

test('pre-tool permits a known path disjoint from another harness lock and blocks overlap or unknown scope', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  writeFileSync(path.join(repo, '.agents/ACTIVE_LOCKS.json'), JSON.stringify({ locks: [
    { owner: 'goose', target: path.join(repo, 'docs'), task: 'edit docs', expires_at: new Date(Date.now() + 60_000).toISOString() },
  ] }));
  const options = { repo, mode: 'pre-tool', harness: 'codex', workspaceRoot: tempRoot };
  const disjoint = await runLiveSync({ ...options, input: JSON.stringify({ tool_name: 'edit_file', tool_input: { path: 'src/task.mjs' } }) });
  assert.equal(disjoint.pass, true);
  const overlap = await runLiveSync({ ...options, input: JSON.stringify({ tool_name: 'edit_file', tool_input: { path: 'docs/guide.md' } }) });
  assert.equal(overlap.pass, false);
  assert.equal(overlap.conflict.owner, 'goose');
  const unknownScope = await runLiveSync({ ...options, input: JSON.stringify({ tool_name: 'exec_command', tool_input: { command: 'git commit -m fixture' } }) });
  assert.equal(unknownScope.pass, false);
  assert.equal(unknownScope.conflict.owner, 'goose');
});

test('resolveDefaultRepo ignores non-git stray .dsh profiles directories', async t => {
  const strayParent = mkdtempSync(path.join(tempRoot, 'fake-home-'));
  t.after(() => rmSync(strayParent, { recursive: true, force: true }));
  const strayDsh = path.join(strayParent, '.dsh', 'profiles', 'desktop', 'AI-Agent-Bridge');
  mkdirSync(path.join(strayDsh, '.agents'), { recursive: true });
  writeFileSync(path.join(strayDsh, '.agents', 'LIVE_WORKSPACE_STATE.json'), '{}', 'utf8');
  const res = await runLiveSync({ repo: strayDsh, mode: 'brief', harness: 'dsh', workspaceRoot: tempRoot });
  assert.notEqual(res.state.active_repo.toLowerCase(), strayDsh.toLowerCase());
  assert.equal(res.state.git.branch !== 'detached' || existsSyncLikeRepo(res.state.active_repo), true);
});

test('agent-live-sync recognizes copilot and github-copilot harnesses and partners with antigravity', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const resCopilot = await runLiveSync({ repo, mode: 'session-start', harness: 'copilot', workspaceRoot: tempRoot });
  assert.equal(resCopilot.state.harness, 'copilot');
  assert.match(resCopilot.summary, /\[LIVE-SYNC copilot\]/);
  assert.match(resCopilot.summary, /Copilot/);

  const resGithub = await runLiveSync({ repo, mode: 'brief', harness: 'github-copilot', workspaceRoot: tempRoot });
  assert.equal(resGithub.state.harness, 'github-copilot');
  assert.match(resGithub.summary, /\[LIVE-SYNC github-copilot\]/);
});

function existsSyncLikeRepo(dir) {
  return readFileSync(path.join(dir, '.agents', 'PROJECT_MEMORY.md'), 'utf8').length > 0;
}

test('N125: edge chat sync never falls back to the shared secret', () => {
  const env = { BRIDGE_URL: 'https://example.workers.dev', CF_WEBHOOK_SHARED_SECRET: 'shared-only', BRIDGE_SECRET: 'legacy' };
  assert.equal(resolveEdgeChatSyncConfig(env, { platform: 'linux' }), null);
  const cfg = resolveEdgeChatSyncConfig({ ...env, BRIDGE_MASTER_TOKEN: 'master' }, { platform: 'linux' });
  assert.equal(cfg.token, 'master');
});
