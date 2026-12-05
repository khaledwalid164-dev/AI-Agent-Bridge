import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runLiveSync } from '../scripts/agent-live-sync.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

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

test('pre-tool blocks mutating operations when partner holds active lock and auto-expires stale locks after 30m', async t => {
  const repo = createFixtureRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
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
