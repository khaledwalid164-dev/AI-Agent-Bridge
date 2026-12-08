import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildBridgeStatusRequest, classifyDaemonHealth, normalizeBridgeDaemonStatus, runSelfHeal } from '../scripts/lib/self-heal-controller.mjs';
import { writeAtomicReport } from '../scripts/self-heal.mjs';

test('Bridge status probe uses authenticated Streamable HTTP JSON-RPC headers', () => {
  const request = buildBridgeStatusRequest('fixture-bridge-secret');
  assert.equal(request.headers.authorization, 'Bearer fixture-bridge-secret');
  assert.equal(request.headers.accept, 'application/json, text/event-stream');
  assert.deepEqual(JSON.parse(request.body), {
    jsonrpc: '2.0', id: 'self-heal-status', method: 'tools/call', params: { name: 'bridge_status', arguments: {} },
  });
});

test('daemon reconnect repair is allowed only when its scheduled task is stopped', () => {
  assert.deepEqual(classifyDaemonHealth('Ready', { daemons_connected: 0 }), {
    id: 'daemon_stopped', repairable: true, detail: 'local scheduled daemon task is ready but not running',
  });
  assert.deepEqual(classifyDaemonHealth('Running', { daemons_connected: 0 }), {
    id: 'daemon_disconnected', repairable: false, detail: 'bridge reports zero connected daemons while the scheduled task is running',
  });
  assert.equal(classifyDaemonHealth('Running', { daemons_connected: 1 }), null);
  assert.deepEqual(classifyDaemonHealth('Ready', { daemons_connected: 1 }), {
    id: 'daemon_stopped', repairable: true, detail: 'local scheduled daemon task is ready but not running',
  });
});

test('check mode audits failures without invoking repair actions', async () => {
  let repairs = 0;
  const result = await runSelfHeal({
    mode: 'check',
    probe: async () => ({ ok: false, failures: [{ id: 'daemon_stopped', repairable: true }] }),
    repairs: { daemon_stopped: async () => { repairs += 1; return { ok: true }; } },
  });
  assert.equal(result.status, 'needs_action');
  assert.equal(repairs, 0);
});

test('repair mode applies an allowlisted action then reruns checks to green', async () => {
  let probes = 0;
  let repairs = 0;
  const result = await runSelfHeal({
    mode: 'repair',
    probe: async () => (++probes === 1
      ? { ok: false, failures: [{ id: 'daemon_stopped', repairable: true }] }
      : { ok: true, failures: [] }),
    repairs: { daemon_stopped: async () => { repairs += 1; return { ok: true }; } },
  });
  assert.equal(result.status, 'repaired');
  assert.equal(probes, 2);
  assert.equal(repairs, 1);
});

test('repair mode waits for the daemon reconnect probe before reporting disconnection', async () => {
  let probes = 0;
  const result = await runSelfHeal({ mode: 'repair', maxAttempts: 1,
    probe: async () => (++probes < 2
      ? { ok: false, failures: [{ id: 'daemon_stopped', repairable: true }] }
      : { ok: true, failures: [] }),
    repairs: { daemon_stopped: async () => ({ ok: true }) },
  });
  assert.equal(result.status, 'repaired');
  assert.equal(probes, 2);
});

test('unknown or unapproved failures never trigger repair and remain explicit', async () => {
  let repairs = 0;
  const result = await runSelfHeal({
    mode: 'repair',
    probe: async () => ({ ok: false, failures: [{ id: 'source_test_failure', repairable: false }] }),
    repairs: { source_test_failure: async () => { repairs += 1; return { ok: true }; } },
  });
  assert.equal(result.status, 'needs_action');
  assert.equal(result.failures[0].id, 'source_test_failure');
  assert.equal(repairs, 0);
});

test('repair loop stops at its deterministic attempt cap', async () => {
  let repairs = 0;
  const result = await runSelfHeal({
    mode: 'repair',
    maxAttempts: 2,
    probe: async () => ({ ok: false, failures: [{ id: 'workspace_dirs', repairable: true }] }),
    repairs: { workspace_dirs: async () => { repairs += 1; return { ok: true }; } },
  });
  assert.equal(result.status, 'needs_action');
  assert.equal(result.attempts, 2);
  assert.equal(repairs, 2);
});

test('duplicate failure IDs trigger one repair action per attempt', async () => {
  let repairs = 0;
  const result = await runSelfHeal({
    mode: 'repair', maxAttempts: 1,
    probe: async () => ({ ok: false, failures: [
      { id: 'daemon_stopped', repairable: true }, { id: 'daemon_stopped', repairable: true },
    ] }),
    repairs: { daemon_stopped: async () => { repairs += 1; return { ok: false, reason: 'fixture' }; } },
  });
  assert.equal(repairs, 1);
  assert.equal(result.actions.length, 1);
});

test('self-heal status rejects coercible but non-numeric daemon counts', () => {
  for (const daemons_connected of [null, '', '0', NaN, Infinity, -1, 1.5]) {
    assert.equal(normalizeBridgeDaemonStatus({ daemons_connected }), null);
  }
  assert.deepEqual(normalizeBridgeDaemonStatus({ daemons_connected: 0, control_mode: 'RUNNING' }), {
    daemons_connected: 0, control_mode: 'RUNNING',
  });
});

test('self-heal CLI entry loads without syntax errors and concurrent report writes serialize cleanly', async t => {
  const proc = spawnSync(process.execPath, ['scripts/self-heal.mjs', '--help'], { encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(proc.status, 0, proc.stderr);
  assert.match(proc.stdout, /Usage: node scripts\/self-heal\.mjs/);

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'self-heal-atomic-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, 'latest.json');
  await Promise.all([1, 2, 3, 4].map(n => writeAtomicReport(reportPath, { seq: n })));
  const parsed = JSON.parse(await readFile(reportPath, 'utf8'));
  assert.ok([1, 2, 3, 4].includes(parsed.seq));

  if (process.platform === 'win32') {
    const blocked = spawnSync(process.execPath, ['scripts/self-heal.mjs', '--mode', 'check'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: { ...process.env, AI_BRIDGE_WORKSPACE: 'C:\\outside-workspace' },
    });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /must be under E:\\AI-Workspace/);
  }
});

test('self-heal CI mode omits host-specific directory and secret-scan gates while keeping strict local mode', async () => {
  const source = await readFile(new URL('../scripts/self-heal.mjs', import.meta.url), 'utf8');
  assert.match(source, /--ci/);
  assert.match(source, /if \(!ci\)[\s\S]*workspace_dirs/);
  assert.match(source, /if \(!ci\)[\s\S]*gitleaksPath/);
  assert.match(source, /if \(!ci\)[\s\S]*\['tests', \['--test'\]/);
});
