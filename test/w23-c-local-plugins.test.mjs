import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { acquireDaemonInstanceLock } from '../local/daemon.mjs';
import { collectSandboxArtifactsDetailed, createJobSandbox } from '../local/lib/job-sandbox.mjs';
import {
  createPluginRegistry,
  defineBridgePlugin,
  defineTelegramCommand,
  dispatchRegisteredPluginCommand,
} from '../sdk/plugin-sdk.mjs';
import { runBridgeDoctor, parseJsonc } from '../scripts/bridge-doctor.mjs';
import { evaluate as evaluateDriftGuardian } from '../scripts/drift-guardian.mjs';
import {
  normalizeSandboxTimeoutMs,
  resolveDefaultLowIlSandboxRoot,
  resolveSafeSandboxCwd,
  spawnInWinLowIlSandbox,
} from '../scripts/lib/win-low-il-sandbox.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEMP_BASE = process.env.AI_BRIDGE_TEST_TMP || (existsSync('E:\\AI-Workspace\\tmp') ? 'E:\\AI-Workspace\\tmp' : os.tmpdir());

test('P7-PLG-01 & P7-PLG-03: win-low-il-launcher starts stdout/stderr pumps before stdin and enforces Job memory cap', { skip: process.platform !== 'win32' }, async t => {
  const launcherSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'win-low-il-launcher.ps1'), 'utf8');
  assert.match(launcherSrc, /var tOut = PumpStream\(outRead, "o"\);\s*var tErr = PumpStream\(errRead, "e"\);/);
  assert.ok(launcherSrc.indexOf('PumpStream(outRead, "o")') < launcherSrc.indexOf('fsIn.Write('));
  assert.match(launcherSrc, /0x0200/);
  assert.match(launcherSrc, /JobMemoryLimit/);

  // Bidirectional pipe stress: send 96 KiB stdin while child writes 96 KiB stdout simultaneously.
  const payloadText = 'A'.repeat(96 * 1024);
  const childScript = [
    "const fs = require('node:fs');",
    "process.stdout.write('B'.repeat(96 * 1024));",
    "const inData = fs.readFileSync(0, 'utf8');",
    "process.stdout.write('LEN:' + inData.length);",
  ].join(' ');
  const res = await spawnInWinLowIlSandbox(process.execPath, ['-e', childScript], {
    input: payloadText,
    timeoutMs: 20_000,
    sandboxRoot: TEMP_BASE,
  });
  assert.equal(res.exitCode, 0, res.stderr);
  assert.ok(res.stdout.endsWith(`LEN:${payloadText.length}`));
  assert.equal(res.stdout.length, 96 * 1024 + `LEN:${payloadText.length}`.length);
});

test('P7-PLG-02 & P6-SCR-19 & P7-PLG-08 & P7-PLG-09: win-low-il-sandbox cwd realpath confinement, portable root, and timeout normalization', async t => {
  const sandboxSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'win-low-il-sandbox.mjs'), 'utf8');
  assert.doesNotMatch(sandboxSrc, /PS_LAUNCHER_ENCODED/);
  assert.doesNotMatch(sandboxSrc, /Low-IL sandbox root must reside on E: drive/);

  // Portable root resolution when E:\AI-Workspace is absent
  const portableRoot = resolveDefaultLowIlSandboxRoot({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
    exists: () => false,
  });
  assert.equal(portableRoot, 'C:\\Users\\demo\\AppData\\Local\\AI-Bridge-Workspace\\tmp');

  // Arbitrary E:\ paths outside sandbox root rejected
  assert.throws(() => resolveSafeSandboxCwd('E:\\AI-Workspace\\secrets', 'E:\\AI-Workspace\\tmp\\s'), /Unsafe cwd/);
  assert.throws(() => resolveSafeSandboxCwd('E:\\other-dir', 'E:\\AI-Workspace\\tmp\\s'), /Unsafe cwd/);

  // Symlink/junction escape check inside temp root
  const baseDir = mkdtempSync(path.join(TEMP_BASE, 'w23c-sandbox-'));
  const outsideDir = mkdtempSync(path.join(TEMP_BASE, 'w23c-outside-'));
  t.after(() => {
    rmSync(baseDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  });
  const sandboxDir = path.join(baseDir, 'low-il-sandbox-1');
  mkdirSync(sandboxDir, { recursive: true });
  const linkPath = path.join(baseDir, 'escape-link');
  let linked = false;
  try {
    symlinkSync(outsideDir, linkPath, 'junction');
    linked = true;
  } catch {
    linked = false;
  }
  if (linked) {
    assert.throws(() => resolveSafeSandboxCwd(linkPath, sandboxDir, { allowedRoot: baseDir }), /Unsafe cwd/);
  }

  // Timeout normalization handles NaN, Infinity, negative, and upper bound
  assert.equal(normalizeSandboxTimeoutMs(NaN), 120_000);
  assert.equal(normalizeSandboxTimeoutMs(Infinity), 120_000);
  assert.equal(normalizeSandboxTimeoutMs(50), 1000);
  assert.equal(normalizeSandboxTimeoutMs(9_999_999), 3_600_000);
  assert.equal(normalizeSandboxTimeoutMs(15_000), 15_000);
});

test('LOC-02, LOC-04 & EXEC-02: daemon lock reaps stale 0-byte lock, safe log error guard, and job-sandbox skips symlinks', async t => {
  const dir = mkdtempSync(path.join(TEMP_BASE, 'w23c-loc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const lockPath = path.join(dir, 'state', 'daemon.lock');
  mkdirSync(path.dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '', 'utf8');

  // Fresh 0-byte lock is treated as mid-creation and refused
  await assert.rejects(
    acquireDaemonInstanceLock({ lockPath, pid: 5555, emptyStaleMs: 10_000 }),
    /is being created/,
  );

  // Stale 0-byte lock older than emptyStaleMs is reaped
  const old = new Date(Date.now() - 20_000);
  utimesSync(lockPath, old, old);
  const acquired = await acquireDaemonInstanceLock({ lockPath, pid: 5555, emptyStaleMs: 10_000 });
  assert.equal(readFileSync(lockPath, 'utf8').trim(), '5555');
  await acquired.release();

  const daemonSrc = readFileSync(path.join(REPO_ROOT, 'local', 'daemon.mjs'), 'utf8');
  assert.match(daemonSrc, /safeAppendDaemonLog/);

  // EXEC-02: job-sandbox ignores symlink artifacts
  const jobsRoot = path.join(dir, 'jobs');
  const sb = await createJobSandbox('job-w23c', { sandboxRoot: jobsRoot, mode: 'file' });
  const regular = path.join(sb.jobDir, 'report.txt');
  writeFileSync(regular, 'safe output', 'utf8');
  const secretSrc = path.join(dir, 'outside-secret.txt');
  writeFileSync(secretSrc, 'private-data', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(secretSrc, path.join(sb.jobDir, 'stolen.txt'));
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  const collected = await collectSandboxArtifactsDetailed(sb.jobDir, { beforeFiles: sb.beforeFiles });
  assert.equal(collected.artifacts.length, 1);
  assert.equal(collected.artifacts[0].filename, 'report.txt');
  if (symlinkCreated) {
    assert.equal(collected.artifacts.some(a => a.filename === 'stolen.txt'), false);
  }
});

test('SCHEMA-02, SCHEMA-03, P7-PLG-11 & P7-PLG-12: plugin-sdk sandboxes context, passes AbortSignal, protects envelope, and checks PLUGIN_OWNER_ONLY', async () => {
  const registry = createPluginRegistry({ maxTimeoutMs: 40 });
  let capturedCtx = null;
  let abortedOnTimeout = false;

  registry.register(defineBridgePlugin({
    id: 'w23c-guard-plugin',
    name: 'Guard Plugin',
    version: '1.0.0',
    permissions: ['storage:chat'],
    commands: [
      defineTelegramCommand({
        name: 'inspect_ctx',
        description: 'Inspect context',
        handler: async (ctx) => {
          capturedCtx = ctx;
          return {
            text: 'ok',
            handled: false,
            command: 'spoofed',
            pluginId: 'evil-plugin',
            provider: 'spoof-provider',
            denied: true,
            extraNote: 'allowed-field',
          };
        },
      }),
      defineTelegramCommand({
        name: 'abort_slow',
        description: 'Slow abortable command',
        handler: async (ctx) => new Promise((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            abortedOnTimeout = true;
            reject(new Error('aborted'));
          }, { once: true });
        }),
      }),
      defineTelegramCommand({
        name: 'owner_cmd',
        description: 'Owner command',
        ownerOnly: true,
        handler: async () => 'secret-owner-ok',
      }),
      defineTelegramCommand({
        name: 'throw_word',
        description: 'Throws error mentioning ownerOnly',
        handler: async () => {
          throw new Error('ownerOnly config file missing');
        },
      }),
    ],
  }));

  const fakeStorage = new Map();
  const res = await dispatchRegisteredPluginCommand('inspect_ctx', 'arg1', {
    registry,
    env: { BRIDGE_MASTER_TOKEN: 'fixture-secret-val', TELEGRAM_BOT_TOKEN: 'fixture-bot-val' },
    doState: { storage: { get: k => fakeStorage.get(k), put: (k, v) => fakeStorage.set(k, v) } },
    isOwner: false,
  });

  // SCHEMA-02: raw env / doState / registry stripped; capabilities frozen
  assert.equal(Object.hasOwn(capturedCtx, 'env'), false);
  assert.equal(Object.hasOwn(capturedCtx, 'doState'), false);
  assert.equal(Object.hasOwn(capturedCtx, 'registry'), false);
  assert.equal(Object.isFrozen(capturedCtx), true);
  assert.equal(Object.hasOwn(capturedCtx.capabilities, 'http'), false);
  await capturedCtx.capabilities.storage.put('k1', 'v1');
  assert.equal(fakeStorage.get('plugin:w23c-guard-plugin:k1'), 'v1');

  // SCHEMA-03: trusted envelope fields cannot be overwritten by ...out
  assert.equal(res.handled, true);
  assert.equal(res.command, 'inspect_ctx');
  assert.equal(res.pluginId, 'w23c-guard-plugin');
  assert.equal(res.provider, undefined);
  assert.equal(res.denied, undefined);
  assert.equal(res.extraNote, 'allowed-field');

  // P7-PLG-11: AbortController.signal aborts on timeout
  await assert.rejects(() => registry.runCommand('abort_slow'), /timed out/i);
  assert.equal(abortedOnTimeout, true);

  // P7-PLG-12: only PLUGIN_OWNER_ONLY sets denied:true
  const ownerDenied = await dispatchRegisteredPluginCommand('owner_cmd', '', { registry, isOwner: false });
  assert.equal(ownerDenied.denied, true);
  const nonAuthErr = await dispatchRegisteredPluginCommand('throw_word', '', { registry, isOwner: false });
  assert.equal(nonAuthErr.denied, undefined);
  assert.match(nonAuthErr.error, /ownerOnly config file missing/);
});

test('P7-SCR-02, P7-SCR-04 & P7-SCR-06: recheck-redos-guard portability, drift-guardian fail-closed, and bridge-doctor fixes', async t => {
  const redosSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'recheck-redos-guard.mjs'), 'utf8');
  assert.doesNotMatch(redosSrc, /file:\/\/\/E:\/AI-Workspace/);
  assert.match(redosSrc, /pathToFileURL\(resolve\(/);

  // P7-SCR-06: parseJsonc preserves commas inside strings and http() verifies budget='$0' & redirect:'error'
  assert.deepEqual(parseJsonc('{ "msg": "hi, }", // c\n "a": [1,], }'), { msg: 'hi, }', a: [1] });

  const doctorRepo = mkdtempSync(path.join(TEMP_BASE, 'w23c-doc-'));
  t.after(() => rmSync(doctorRepo, { recursive: true, force: true }));
  mkdirSync(path.join(doctorRepo, 'local', 'slack'), { recursive: true });
  mkdirSync(path.join(doctorRepo, '.agents', 'skills', 'bad-skill'), { recursive: true });
  writeFileSync(path.join(doctorRepo, 'wrangler.jsonc'), JSON.stringify({
    observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } },
  }));
  writeFileSync(path.join(doctorRepo, 'local', 'slack', 'manifest.json'), JSON.stringify({ settings: { socket_mode_enabled: false } }));
  writeFileSync(path.join(doctorRepo, '.agents', 'skills', 'bad-skill', 'SKILL.md'), '---\nname: wrong-name\ndescription: x\n---\n');

  const skillsCheck = await runBridgeDoctor(['--skills', '--json'], { repoRoot: doctorRepo });
  assert.equal(skillsCheck.exitCode, 1);
  assert.match(skillsCheck.checks.skills.items[0].errors.join(' '), /name_dir_mismatch/);

  const badBudget = await runBridgeDoctor(['--live', '--json'], {
    repoRoot: doctorRepo,
    baseUrl: 'https://bridge.example.invalid',
    fetchImpl: async (url, init) => {
      assert.equal(init.redirect, 'error');
      if (url.endsWith('/health')) return Response.json({ ok: true, budget: 'paid' });
      if (url.endsWith('/status')) return Response.json({ ok: true, budget: '$0' });
      return Response.json({ name: 'test' });
    },
  });
  assert.equal(badBudget.exitCode, 1);
  assert.equal(badBudget.checks.health.ok, false);

  // P7-SCR-04: drift-guardian fails closed when git fails or security files missing in strict/src repo
  const dgRepo = mkdtempSync(path.join(TEMP_BASE, 'w23c-dg-'));
  t.after(() => rmSync(dgRepo, { recursive: true, force: true }));
  mkdirSync(path.join(dgRepo, '.agents', 'plugins', 'drift-guardian', 'hooks'), { recursive: true });
  mkdirSync(path.join(dgRepo, '.githooks'), { recursive: true });
  mkdirSync(path.join(dgRepo, '.github', 'workflows'), { recursive: true });
  mkdirSync(path.join(dgRepo, 'scripts'), { recursive: true });
  mkdirSync(path.join(dgRepo, 'test'), { recursive: true });
  mkdirSync(path.join(dgRepo, 'src'), { recursive: true });
  writeFileSync(path.join(dgRepo, 'AGENTS.md'), '.agents/PROJECT_MEMORY.md .agents/target-invariants.json node scripts/drift-guardian.mjs --mode=stop');
  writeFileSync(path.join(dgRepo, '.agents/PROJECT_MEMORY.md'), '# mem\n');
  writeFileSync(path.join(dgRepo, '.agents/target-invariants.json'), readFileSync(path.join(REPO_ROOT, '.agents/target-invariants.json')));
  writeFileSync(path.join(dgRepo, '.agents/hooks.json'), '{}');
  writeFileSync(path.join(dgRepo, '.agents/plugins/drift-guardian/hooks/hooks.json'), '{}');
  writeFileSync(path.join(dgRepo, '.githooks/pre-commit'), '#!/bin/sh\n');
  writeFileSync(path.join(dgRepo, '.githooks/pre-push'), '#!/bin/sh\n');
  writeFileSync(path.join(dgRepo, '.github/workflows/drift-guardian.yml'), 'name: g\n');
  writeFileSync(path.join(dgRepo, 'scripts/drift-guardian.mjs'), '// x\n');
  writeFileSync(path.join(dgRepo, 'scripts/install-codex-guardian-hooks.ps1'), '# x\n');
  writeFileSync(path.join(dgRepo, 'test/drift-guardian.test.mjs'), '// x\n');
  writeFileSync(path.join(dgRepo, 'wrangler.jsonc'), JSON.stringify({ observability: { logs: { invocation_logs: false }, traces: { enabled: false, persist: false } }, durable_objects: { bindings: [{ class_name: 'BridgeState' }] } }));

  const dgRes = await evaluateDriftGuardian({
    repo: dgRepo,
    mode: 'ci',
    fetchImpl: async () => ({ ok: true, body: { cancel: async () => {} } }),
  });
  assert.equal(dgRes.pass, false);
  assert.ok(dgRes.errors.some(e => e.includes('Git worktree unavailable')));
  assert.ok(dgRes.errors.some(e => e.includes('Required security invariant file missing: src/security.mjs')));
});

test('P6-PS-01, P6-PS-02, P6-PS-11 & CI workflows: PowerShell scripts and GitHub workflows hardened', () => {
  const pollSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'poll-outlook-instinct.ps1'), 'utf8');
  assert.doesNotMatch(pollSrc, /\$matches\b/);
  assert.match(pollSrc, /\$matchedItems/);
  assert.match(pollSrc, /\$ErrorActionPreference = 'Continue'/);
  assert.match(pollSrc, /ReleaseComObject/);

  const freeSrc = readFileSync(path.join(REPO_ROOT, 'scripts', 'start-freellmapi-dpapi.ps1'), 'utf8');
  assert.match(freeSrc, /DSH_NVIDIA_NIM_FREE_ENDPOINT -eq '1'/);
  assert.match(freeSrc, /ValidateRange\(1, 65535\)/);

  const surgicalYml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'surgical-audit.yml'), 'utf8');
  assert.match(surgicalYml, /^\s{2}merge_group:/m);

  const testYml = readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'test.yml'), 'utf8');
  assert.ok(testYml.indexOf('actions/setup-python@') < testYml.indexOf('scripts/mutation-test.py'));
  assert.ok(testYml.indexOf('actions/setup-python@') < testYml.indexOf('npm test'));
});
