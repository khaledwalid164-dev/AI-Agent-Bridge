import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  formatHarnessResult,
  loadInvariants,
  runGuardian,
  scanDiffText,
  validateForbiddenPaths,
  validateWranglerConfig,
} from '../scripts/drift-guardian.mjs';

const REPO_ROOT = path.resolve('.');
const TMP_BASE = process.platform === 'win32' ? 'E:\\AI-Workspace\\tmp' : os.tmpdir();

function makeTempFixture(wranglerOverride = null) {
  mkdirSync(TMP_BASE, { recursive: true });
  const dir = mkdtempSync(path.join(TMP_BASE, 'drift-guardian-test-'));
  mkdirSync(path.join(dir, '.agents'), { recursive: true });
  const invRaw = JSON.parse(JSON.stringify(loadInvariants(REPO_ROOT)));
  writeFileSync(path.join(dir, '.agents', 'target-invariants.json'), JSON.stringify(invRaw, null, 2));
  writeFileSync(path.join(dir, '.agents', 'PROJECT_MEMORY.md'), '# Memory\nOk.\n');
  writeFileSync(path.join(dir, 'AGENTS.md'), '# Contract\nRead .agents/PROJECT_MEMORY.md and .agents/target-invariants.json and run scripts/drift-guardian.mjs.\n');
  mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'scripts', 'drift-guardian.mjs'), '// placeholder\n');
  const wrangler = wranglerOverride ?? {
    name: 'ai-agent-bridge',
    observability: { enabled: true, logs: { enabled: true, invocation_logs: false }, traces: { enabled: false, persist: false } },
    durable_objects: { bindings: [{ name: 'BRIDGE_STATE', class_name: 'BridgeState' }] },
  };
  writeFileSync(path.join(dir, 'wrangler.jsonc'), JSON.stringify(wrangler, null, 2));
  return dir;
}

test('1. clean repository passes drift-guardian in brief, stop, and mocked ci modes', async () => {
  const brief = await runGuardian({ mode: 'brief', harness: 'cli', rootDir: REPO_ROOT, offline: true });
  assert.equal(brief.ok, true, JSON.stringify(brief.violations));

  const stop = await runGuardian({ mode: 'stop', harness: 'antigravity', rootDir: REPO_ROOT, offline: true });
  assert.equal(stop.ok, true, JSON.stringify(stop.violations));

  const ci = await runGuardian({
    mode: 'ci',
    harness: 'ci',
    rootDir: REPO_ROOT,
    offline: false,
    fetchImpl: async url => {
      if (String(url).endsWith('/health')) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return new Response(JSON.stringify({ keys: [{ kid: 'bridge-es256-2026-11' }] }), { status: 200 });
    },
  });
  assert.equal(ci.ok, true, JSON.stringify(ci.violations));
});

test('2. wrangler.jsonc trace-enabled or kv_namespaces drift fails loudly with harness exit codes', async () => {
  const dir = makeTempFixture({
    name: 'ai-agent-bridge',
    observability: { enabled: true, logs: { enabled: true, invocation_logs: true }, traces: { enabled: true, persist: true } },
    kv_namespaces: [{ binding: 'PAID_KV', id: 'abc' }],
    durable_objects: { bindings: [{ name: 'BRIDGE_STATE', class_name: 'BridgeState' }] },
  });
  try {
    const invariants = loadInvariants(dir);
    const v = validateWranglerConfig(dir, invariants);
    assert.ok(v.some(x => x.code === 'WRANGLER_TRACES_ENABLED_DRIFT'));
    assert.ok(v.some(x => x.code === 'WRANGLER_TRACES_PERSIST_DRIFT'));
    assert.ok(v.some(x => x.code === 'WRANGLER_INVOCATION_LOGS_DRIFT'));
    assert.ok(v.some(x => x.code === 'WRANGLER_FORBIDDEN_BINDING'));

    const res = await runGuardian({ mode: 'stop', harness: 'codex', rootDir: dir, offline: true });
    assert.equal(res.ok, false);
    const codexOut = formatHarnessResult(res);
    assert.equal(codexOut.exitCode, 2);
    assert.match(codexOut.stderr, /\[DRIFT-GUARDIAN REMINDER \/ BLOCKED\]/);

    const ciOut = formatHarnessResult({ ...res, harness: 'ci' });
    assert.equal(ciOut.exitCode, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. scanDiffText blocks secrets, paid proxies, C-drive workspace paths, and deprecated paths', () => {
  const invariants = loadInvariants(REPO_ROOT);
  const fakeGh = 'ghp_' + '1234567890abcdef1234567890abcdef1234';
  const fakeOr = ['openrouter', 'ai'].join('.');
  const fakeCPath = ['C:', 'AI-Workspace', 'logs'].join('\\');
  const fakeWf = ['.agents', 'workflows', 'legacy.md'].join('/');

  const diff = [
    'diff --git a/src/test.mjs b/src/test.mjs',
    '+++ b/src/test.mjs',
    `+const tok = "${fakeGh}";`,
    `+const url = "https://${fakeOr}/api/v1";`,
    `+const dir = "${fakeCPath.replaceAll('\\', '\\\\')}";`,
    `+const old = "${fakeWf}";`,
  ].join('\n');

  const v = scanDiffText(diff, invariants);
  assert.ok(v.some(x => x.message.includes('github_token')));
  assert.ok(v.some(x => x.message.includes('paid_openrouter_drift')));
  assert.ok(v.some(x => x.message.includes('c_drive_workspace_leak')));
  assert.ok(v.some(x => x.message.includes('deprecated_workflows_path')));

  const pathViolations = validateForbiddenPaths(['.env.example', '.codex/auth.json', 'vault.dpapi', `${fakeWf}`], invariants);
  assert.equal(pathViolations.some(x => x.message.includes('.env.example')), false);
  assert.ok(pathViolations.some(x => x.message.includes('.codex/auth.json')));
  assert.ok(pathViolations.some(x => x.message.includes('vault.dpapi')));
  assert.ok(pathViolations.some(x => x.message.includes(fakeWf)));
});

test('4. Antigravity pre-tool returns exit 0 JSON allow_tool false/true and drains stdin cleanly', async () => {
  const denyCmd = ['wrangler', 'kv', 'key', 'put', '--force'].join(' ');
  const denied = spawnSync(
    process.execPath,
    ['scripts/drift-guardian.mjs', '--harness=antigravity', '--mode=pre-tool'],
    {
      cwd: REPO_ROOT,
      shell: false,
      input: JSON.stringify({ tool_input: { command: denyCmd } }),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(denied.status, 0);
  const denyJson = JSON.parse(denied.stdout);
  assert.equal(denyJson.allow_tool, false);
  assert.match(denyJson.deny_reason, /\[DRIFT-GUARDIAN REMINDER \/ BLOCKED\]/);

  const allowed = spawnSync(
    process.execPath,
    ['scripts/drift-guardian.mjs', '--harness=antigravity', '--mode=pre-tool'],
    {
      cwd: REPO_ROOT,
      shell: false,
      input: JSON.stringify({ tool_input: { command: 'node --test' } }),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(allowed.status, 0);
  assert.deepEqual(JSON.parse(allowed.stdout), { allow_tool: true });

  const codexDenied = spawnSync(
    process.execPath,
    ['scripts/drift-guardian.mjs', '--harness=codex', '--mode=pre-tool'],
    {
      cwd: REPO_ROOT,
      shell: false,
      input: JSON.stringify({ command: ['Get-ChildItem', ['C:', 'AI-Workspace'].join('\\')].join(' ') }),
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  assert.equal(codexDenied.status, 2);
  assert.match(codexDenied.stderr, /\[DRIFT-GUARDIAN REMINDER \/ BLOCKED\]/);
});
