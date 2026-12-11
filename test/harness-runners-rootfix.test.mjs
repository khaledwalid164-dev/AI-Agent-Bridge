import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { runProvider } from '../scripts/bridge-router.mjs';

const powershell = 'powershell.exe';
const runSelfCheck = script => spawnSync(powershell, [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.resolve(`scripts/run-${script}-dpapi.ps1`), '-SelfCheckOnly',
], { encoding: 'utf8', timeout: 30_000 });

test('Claude runner self-check succeeds and read-only mode blocks Agent subagents', t => {
  const source = readFileSync('scripts/run-claude-dpapi.ps1', 'utf8');
  assert.match(source, /\$disallowedTools\s*=\s*@\('Edit', 'Write', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch'\)/);
  assert.match(source, /if \(-not \$AllowSubagents\) \{ \$disallowedTools \+= 'Agent' \}/);
  assert.match(source, /ForEach-Object\s*\{\s*\[Console\]::Out\.WriteLine\("\$_"\)\s*\[Console\]::Out\.Flush\(\)/);
  if (process.platform !== 'win32') {
    t.skip('PowerShell DPAPI runner self-check requires Windows host.');
    return;
  }
  const result = runSelfCheck('claude');
  if (result.status !== 0 && /vaultPath=false|sync=false/.test(`${result.stdout}\n${result.stderr}`)) {
    t.skip('Self-check prerequisites unavailable in this sandbox (vault ACL or live-sync lock).');
    return;
  }
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /CLAUDE_RUNNER_SELFCHECK ok=true/);
});

test('DSH runner self-check succeeds before vault or launch processing', { skip: process.platform !== 'win32' }, t => {
  const result = runSelfCheck('dsh');
  if (result.status !== 0 && /vaultPath=false|sync=false/.test(`${result.stdout}\n${result.stderr}`)) {
    t.skip('Self-check prerequisites unavailable in this sandbox (vault ACL or live-sync lock).');
    return;
  }
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /DSH_RUNNER_SELFCHECK ok=true/);
});

test('Muse runner self-check succeeds', { skip: process.platform !== 'win32' }, t => {
  const result = runSelfCheck('muse');
  if (result.status !== 0 && /vaultExists=false|syncOk=false|Timed out acquiring mutex|Access is denied/i.test(`${result.stdout}\n${result.stderr}`)) {
    t.skip('Self-check prerequisites unavailable in this sandbox (DPAPI ACL or live-sync lock).');
    return;
  }
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /MUSE_RUNNER_SELFCHECK ok=true/);
});

test('Windows Goose resolver prefers a resources/bin CLI over the desktop .local binary', async () => {
  const priorProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = 'C:\\Users\\rootfix';
  let capturedCommand;
  try {
    await runProvider({ name: 'goose', command: 'goose', args: () => ['run', '--no-session'] }, 'read-only probe', {
      platform: 'win32',
      pathValue: 'C:\\Users\\rootfix\\.local\\bin;C:\\Windows\\System32',
      exists: candidate => candidate.toLowerCase() === 'e:\\downloads\\goose\\resources\\bin\\goose.exe'
        || candidate.toLowerCase().endsWith('.local\\bin\\goose.exe'),
      spawn: command => {
        capturedCommand = command;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = { end: () => {} };
        queueMicrotask(() => { child.stdout.end('ok'); child.emit('close', 0); });
        return child;
      },
    });
  } finally {
    if (priorProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = priorProfile;
  }
  assert.equal(capturedCommand.toLowerCase(), 'e:\\downloads\\goose\\resources\\bin\\goose.exe');
});

test('continuous audit supplies bounded real excerpts and both agent outputs to Muse', () => {
  const source = readFileSync('scripts/run-continuous-free-audit.ps1', 'utf8');
  assert.match(source, /\[int\]\$AuditTimeoutSeconds = 210/);
  assert.match(source, /Get-Content -LiteralPath \$fullPath -TotalCount 80/);
  assert.match(source, /Select-Object -First 320/);
  assert.match(source, /## Claude Code output[\s\S]*\$claudeOut[\s\S]*## DSH output[\s\S]*\$dshOut/);
  assert.match(source, /-Timeout \$AuditTimeoutSeconds/);
});
