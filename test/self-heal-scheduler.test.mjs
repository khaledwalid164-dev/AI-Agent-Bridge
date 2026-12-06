import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const installer = await readFile(new URL('../scripts/register-self-heal-task.ps1', import.meta.url), 'utf8');

test('scheduled self-heal is bounded to a safe interactive user task and refuses worktrees by default', () => {
  assert.match(installer, /ValidateRange\(5, 1440\)/);
  assert.match(installer, /\[switch\]\$AllowWorktree/);
  assert.match(installer, /Refusing to register scheduled self-heal task against an isolated worktree/);
  assert.match(installer, /New-ScheduledTaskPrincipal[^\r\n]*-LogonType Interactive[^\r\n]*-RunLevel Limited/);
  assert.match(installer, /New-ScheduledTaskSettingsSet[^\r\n]*-MultipleInstances IgnoreNew/);
  assert.match(installer, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(installer, /-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries/);
  assert.match(installer, /E:\\AI-Workspace\\logs\\self-heal/);
  assert.match(installer, /scripts\\self-heal\.mjs/);
  assert.match(installer, /\[switch\]\$Remove/);
  assert.match(installer, /-RepetitionInterval \(New-TimeSpan -Minutes \$IntervalMinutes\)/);
  assert.match(installer, /-RepetitionDuration \(New-TimeSpan -Days 3650\)/);
  assert.doesNotMatch(installer, /Invoke-Expression|Start-Process\s+.*-Verb\s+RunAs/i);
});

test('scheduled repair cannot modify source or deployment state', async () => {
  const docs = await readFile(new URL('../docs/self-healing.md', import.meta.url), 'utf8');
  assert.match(docs, /does not perform source edits, install packages, rotate credentials, send external messages, or deploy a Worker/);
});
