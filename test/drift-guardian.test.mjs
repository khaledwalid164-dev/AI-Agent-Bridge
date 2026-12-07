import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { evaluate } from '../scripts/drift-guardian.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();
const slash = String.fromCharCode(92);

function fixture() {
  mkdirSync(tempRoot, { recursive: true });
  const repo = mkdtempSync(path.join(tempRoot, 'drift-guardian-'));
  const files = {
    'AGENTS.md': 'Read .agents/PROJECT_MEMORY.md and .agents/target-invariants.json before edit; node scripts/drift-guardian.mjs --mode=stop',
    '.agents/PROJECT_MEMORY.md': '# Project memory\n',
    '.agents/hooks.json': '{}',
    '.agents/plugins/drift-guardian/hooks/hooks.json': '{}',
    '.githooks/pre-commit': '#!/bin/sh\n',
    '.githooks/pre-push': '#!/bin/sh\n',
    '.github/workflows/drift-guardian.yml': 'name: guardian\n',
    'scripts/drift-guardian.mjs': '// fixture\n',
    'scripts/install-codex-guardian-hooks.ps1': '# fixture\n',
    'test/drift-guardian.test.mjs': '// fixture\n',
    'wrangler.jsonc': JSON.stringify({ observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } }, durable_objects: { bindings: [{ class_name: 'BridgeState' }] } }),
  };
  for (const [rel, text] of Object.entries(files)) {
    const dest = path.join(repo, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, text, 'utf8');
  }
  writeFileSync(path.join(repo, '.agents/target-invariants.json'), readFileSync(path.join(repoRoot, '.agents/target-invariants.json')));
  execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'guardian-test@example.invalid'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Guardian Test'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: repo, stdio: 'ignore', windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } });
  return repo;
}

function clean(repo) { rmSync(repo, { recursive: true, force: true }); }

test('clean repository passes the brief guardian gate', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const result = await evaluate({ repo, mode: 'brief', harness: 'cli' });
  assert.deepEqual(result, { errors: [], pass: true });
});

test('CI ignores an all-zero event-before SHA when choosing the diff base', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const result = await evaluate({ repo, mode: 'ci', env: { ...process.env, GITHUB_EVENT_BEFORE: '0'.repeat(40) }, fetchImpl: async () => ({ ok: true, body: { cancel: async () => {} } }) });
  assert.equal(result.pass, true, JSON.stringify(result.errors));
});

test('space separated CLI flags are consumed and .wrangler is excluded from path walking', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  mkdirSync(path.join(repo, '.wrangler', 'generated'), { recursive: true });
  writeFileSync(path.join(repo, '.wrangler', 'generated', 'ignored.txt'), 'ignored');
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/drift-guardian.mjs'), '--mode', 'brief', '--harness', 'cli', '--repo', repo], { encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(proc.status, 0, proc.stderr);
});

test('trace-enabled Wrangler config is detected', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const configPath = path.join(repo, 'wrangler.jsonc');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.observability.traces.enabled = true;
  writeFileSync(configPath, JSON.stringify(config));
  const result = await evaluate({ repo, mode: 'brief' });
  assert.ok(result.errors.some(error => error.includes('traces.enabled')));
});

test('secret-like content in a tracked diff blocks the guardian', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const canary = ['xo', 'xb-', 'canarysecretvalue1234567890'].join('');
  writeFileSync(path.join(repo, 'README.md'), `temporary marker ${canary}\n`);
  const result = await evaluate({ repo, mode: 'stop' });
  assert.ok(result.errors.some(error => error.includes('Forbidden diff pattern')));
  assert.ok(!JSON.stringify(result).includes(canary));
});

test('C-drive workspace drift is detected without echoing the path', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const pathText = `C:${slash}AI-Workspace${slash}cache`;
  writeFileSync(path.join(repo, 'README.md'), `bad path ${pathText}\n`);
  const result = await evaluate({ repo, mode: 'stop' });
  assert.ok(result.errors.some(error => error.includes('Forbidden diff pattern')));
  assert.ok(!JSON.stringify(result).includes(pathText));
});

test('Antigravity pre-tool denial uses safe JSON and exit zero', async t => {
  const repo = fixture();
  t.after(() => clean(repo));
  const command = `echo denied ${'C:' + slash + 'AI-Workspace'}`;
  const proc = spawnSync(process.execPath, [path.join(repoRoot, 'scripts/drift-guardian.mjs'), '--mode=pre-tool', '--harness=antigravity', `--repo=${repo}`], {
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command } }),
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000,
    env: { ...process.env, npm_config_cache: path.join(tempRoot, 'npm-cache') },
  });
  assert.equal(proc.status, 0, proc.stderr);
  const out = JSON.parse(proc.stdout);
  assert.equal(out.allow_tool, false);
  assert.match(out.deny_reason, /DRIFT-GUARDIAN BLOCKED/);
  assert.ok(!proc.stdout.includes(command));
});
