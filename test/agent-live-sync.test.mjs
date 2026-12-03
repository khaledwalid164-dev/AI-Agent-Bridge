import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runLiveSync } from '../scripts/agent-live-sync.mjs';
import { appendShellHistoryRecord } from '../scripts/live-workspace-state.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
const dummyOpenAi = ['sk-', 'testsecret123456'].join('');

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

test('session-start writes LIVE_WORKSPACE_STATE json/md with key names only and no secrets', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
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

test('workspace snapshots include at most ten re-scrubbed PowerShell history records', async t => {
  const repo = createFixtureRepo();
  const historyDir = mkdtempSync(path.join(tempRoot, 'powershell-history-'));
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(historyDir, { recursive: true, force: true }); });
  const historyFile = path.join(historyDir, 'user-shell-history.jsonl');
  for (let i = 0; i < 12; i += 1) {
    await appendShellHistoryRecord(historyFile, {
      timestamp_utc: `2026-12-03T00:00:${String(i).padStart(2, '0')}Z`,
      cwd: 'E:\\AI-Workspace',
      exit_ok: true,
      exit_code: 0,
      command: i === 11 ? `echo ${dummyOpenAi}` : `safe-command-${i}`,
    });
  }
  const result = await runLiveSync({ repo, mode: 'session-start', harness: 'codex', workspaceRoot: tempRoot, shellHistoryFile: historyFile });
  assert.equal(result.state.user_shell_history.length, 10);
  assert.match(result.state.user_shell_history[0].command, /safe-command-2/);
  assert.match(result.state.user_shell_history.at(-1).command, /\[REDACTED\]/);
  const json = readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json'), 'utf8');
  const markdown = readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.md'), 'utf8');
  assert.equal(json.includes(dummyOpenAi), false);
  assert.equal(markdown.includes(dummyOpenAi), false);
  assert.match(markdown, /Recent PowerShell Activity/);
});

test('PowerShell history writer redacts every configured credential format before JSONL persistence', async t => {
  const historyDir = mkdtempSync(path.join(tempRoot, 'powershell-redaction-'));
  t.after(() => rmSync(historyDir, { recursive: true, force: true }));
  const historyFile = path.join(historyDir, 'user-shell-history.jsonl');
  const credentials = [
    ['sk-', 'testsecret123456'].join(''),
    ['AIza', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'].join(''),
    ['github_pat_', 'abcdefghijklmnopqrstuv'].join(''),
    ['ghp_', 'abcdefghijklmnopqr'].join(''),
    ['re_', 'abcdefghijklm'].join(''),
    ['xoxb-', '1234567890'].join(''),
    ['Bearer', ' bearersecret'].join(''),
    ['CLOUDFLARE_API_TOKEN=', 'cloudsecret'].join(''),
    ['--token', ' commandsecret'].join(''),
  ];
  await appendShellHistoryRecord(historyFile, {
    timestamp_utc: '2026-12-03T00:00:00Z', cwd: 'E:\\AI-Workspace', exit_ok: true, exit_code: 0,
    command: `run ${credentials.join(' ')}`,
  });
  const raw = readFileSync(historyFile, 'utf8');
  for (const credential of credentials) assert.equal(raw.includes(credential), false, `raw credential persisted: ${credential.slice(0, 4)}`);
  assert.equal((raw.match(/\[REDACTED\]/g) || []).length, credentials.length);
});

test('stdio MCP exposes sync_read_partner_state with sanitized shell history', async t => {
  const repo = createFixtureRepo();
  const historyDir = mkdtempSync(path.join(tempRoot, 'powershell-mcp-history-'));
  t.after(() => { rmSync(repo, { recursive: true, force: true }); rmSync(historyDir, { recursive: true, force: true }); });
  const historyFile = path.join(historyDir, 'user-shell-history.jsonl');
  await appendShellHistoryRecord(historyFile, {
    timestamp_utc: '2026-12-03T00:00:00Z', cwd: 'E:\\AI-Workspace', exit_ok: true, exit_code: 0,
    command: `echo ${dummyOpenAi}`,
  });
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sync_read_partner_state', arguments: {} } },
  ].map(request => JSON.stringify(request)).join('\n') + '\n';
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/agent-live-sync.mjs'), '--mcp'], {
    cwd: repo,
    input: requests,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10_000,
    env: { ...process.env, BRIDGE_REPO_PATH: repo, BRIDGE_SHELL_HISTORY_PATH: historyFile, AI_WORKSPACE_ROOT: tempRoot },
  });
  assert.equal(proc.status, 0, proc.stderr);
  assert.equal(proc.stderr, '');
  assert.equal(proc.stdout.includes(dummyOpenAi), false);
  const messages = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.equal(messages.find(message => message.id === 2).result.tools[0].name, 'sync_read_partner_state');
  const call = messages.find(message => message.id === 3).result;
  assert.equal(call.isError, false);
  const state = JSON.parse(call.content[0].text).state;
  assert.match(state.user_shell_history[0].command, /\[REDACTED\]/);
  assert.equal(readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.json'), 'utf8').includes(dummyOpenAi), false);
  assert.equal(readFileSync(path.join(repo, '.agents/LIVE_WORKSPACE_STATE.md'), 'utf8').includes(dummyOpenAi), false);
});

test('pre-tool blocks mutating operations when partner holds active lock and auto-expires stale locks after 30m', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const now = new Date('2026-12-03T18:00:00Z');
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
