import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('PowerShell bridge helpers derive their default repository from the script location', async () => {
  const source = await readFile(new URL('../scripts/pwsh-bridge-sync.ps1', import.meta.url), 'utf8');
  assert.match(source, /\$script:BridgeRepoRoot\s*=\s*Split-Path\s+-Parent\s+\$PSScriptRoot/);
  assert.doesNotMatch(source, /C:\\Users\\khale\\AI-Agent-Bridge/i);
});
