import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BLOCKED_SECRET_NAMES,
  checkSecretAssignment,
  resolveHarness,
} from '../scripts/run-hook.mjs';
import { PURPOSE_TOKENS } from '../src/scoped-tokens.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN_HOOK = path.join(ROOT, 'scripts', 'run-hook.mjs');

test('hooks.json removes hardcoded --harness=antigravity and routes through run-hook.mjs', () => {
  const raw = readFileSync(path.join(ROOT, '.agents', 'hooks.json'), 'utf8');
  assert.doesNotMatch(raw, /--harness=antigravity/, 'hardcoded --harness=antigravity must be removed');
  const parsed = JSON.parse(raw);

  const secretCmd = parsed['secret-and-safety-gate']?.PreToolUse?.[0]?.hooks?.[0]?.command;
  assert.equal(secretCmd, 'node scripts/run-hook.mjs secret-guard');

  for (const mode of ['session-start', 'pre-tool', 'stop']) {
    const phase = mode === 'session-start' ? 'SessionStart' : mode === 'pre-tool' ? 'PreToolUse' : 'Stop';
    assert.equal(
      parsed['agent-live-sync']?.[phase]?.[0]?.hooks?.[0]?.command,
      `node scripts/run-hook.mjs agent-live-sync --mode=${mode}`,
    );
    assert.equal(
      parsed['drift-guardian']?.[phase]?.[0]?.hooks?.[0]?.command,
      `node scripts/run-hook.mjs drift-guardian --mode=${mode}`,
    );
  }
});

test('resolveHarness honors BRIDGE_HARNESS dynamically and refuses silent cli fallback for agent-live-sync', () => {
  assert.equal(resolveHarness('agent-live-sync', { env: {} }), null);
  assert.equal(resolveHarness('agent-live-sync', { env: { BRIDGE_HARNESS: 'unknown-evil' } }), null);
  assert.equal(resolveHarness('drift-guardian', { env: {} }), 'cli');
  assert.equal(resolveHarness('agent-live-sync', { env: { BRIDGE_HARNESS: '  CODEX  ' } }), 'codex');
  assert.equal(resolveHarness('drift-guardian', { env: { BRIDGE_HARNESS: 'dsh' } }), 'dsh');
  assert.equal(resolveHarness('agent-live-sync', { env: { BRIDGE_HARNESS: 'gemini' } }), 'gemini');
  // gemini is valid for agent-live-sync, not drift-guardian -> safe cli fallback.
  assert.equal(resolveHarness('drift-guardian', { env: { BRIDGE_HARNESS: 'gemini' } }), 'cli');
  assert.equal(resolveHarness('drift-guardian', { env: { BRIDGE_HARNESS: 'unknown-evil' } }), 'cli');
  assert.equal(
    resolveHarness('drift-guardian', { explicit: 'goose', env: { BRIDGE_HARNESS: 'codex' } }),
    'goose',
  );
});

test('secret guard covers all 8 scoped bridge tokens, FREELLMAPI_UNIFIED_KEY, and legacy keys', () => {
  const scopedEnvNames = Object.values(PURPOSE_TOKENS).map(spec => spec.envName);
  assert.equal(scopedEnvNames.length, 8);
  const legacyKeyNames = [['A2A', 'JWS', 'PRIVATE', 'JWK'].join('_'), ['CF', 'OAUTH', 'OWNER', 'PIN'].join('_')];
  for (const name of [...scopedEnvNames, 'FREELLMAPI_UNIFIED_KEY', ...legacyKeyNames]) {
    assert.ok(BLOCKED_SECRET_NAMES.includes(name), `missing secret name in guard: ${name}`);

    const dummy = ['unit', 'placeholder', 'val'].join('_');
    for (const cmd of [
      `${name}=${dummy} node script.mjs`,
      `${name}="${dummy}"`,
      `$env:${name}='${dummy}'`,
    ]) {
      const payload = JSON.stringify({ tool_name: 'run_command', tool_input: { command: cmd } });
      const res = checkSecretAssignment(payload);
      assert.equal(res.decision, 'deny', `expected deny for ${name} in ${cmd}`);
      assert.equal(res.reason, `Blocked inline secret assignment (${name})`);
      assert.ok(!res.reason.includes(dummy), 'reason must never echo secret value');
    }
  }
});

test('secret guard allows benign references and empty resets', () => {
  for (const cmd of [
    'node -e "console.log(process.env.BRIDGE_DAEMON_TOKEN)"',
    'grep -rn FREELLMAPI_UNIFIED_KEY scripts/',
    'BRIDGE_MASTER_TOKEN="" node scripts/drift-guardian.mjs --mode=brief',
    'BRIDGE_DAEMON_TOKEN=',
    'echo hello world',
  ]) {
    const payload = JSON.stringify({ tool_name: 'run_command', tool_input: { command: cmd } });
    assert.deepEqual(checkSecretAssignment(payload), { decision: 'allow' }, `unexpected deny for: ${cmd}`);
  }
});

test('run-hook.mjs CLI handles secret-guard and drift-guardian with dynamic BRIDGE_HARNESS', () => {
  const dummy = ['synthetic', 'canary', '1234'].join('-');
  const denied = spawnSync(process.execPath, [RUN_HOOK, 'secret-guard'], {
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: `FREELLMAPI_UNIFIED_KEY=${dummy} node a.mjs` } }),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(denied.status, 0, denied.stderr);
  const deniedJson = JSON.parse(denied.stdout);
  assert.equal(deniedJson.decision, 'deny');
  assert.match(deniedJson.reason, /FREELLMAPI_UNIFIED_KEY/);
  assert.ok(!denied.stdout.includes(dummy) && !denied.stderr.includes(dummy));

  const allowed = spawnSync(process.execPath, [RUN_HOOK, 'secret-guard'], {
    input: JSON.stringify({ tool_name: 'run_command', tool_input: { command: 'node --version' } }),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout), { decision: 'allow' });

  for (const harnessEnv of [{}, { BRIDGE_HARNESS: 'codex' }, { BRIDGE_HARNESS: 'unsupported-harness' }]) {
    const env = { ...process.env, ...harnessEnv };
    if (!('BRIDGE_HARNESS' in harnessEnv)) delete env.BRIDGE_HARNESS;
    const proc = spawnSync(process.execPath, [RUN_HOOK, 'drift-guardian', '--mode=brief'], {
      env,
      cwd: ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /\[DRIFT-GUARDIAN\] PASS/);
  }

  const missingIdentityEnv = { ...process.env };
  delete missingIdentityEnv.BRIDGE_HARNESS;
  const refused = spawnSync(process.execPath, [RUN_HOOK, 'agent-live-sync', '--mode=session-start'], {
    env: missingIdentityEnv,
    cwd: ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Explicit harness identity is required/);
});
