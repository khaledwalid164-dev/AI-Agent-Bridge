import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('PowerShell bridge helpers derive their default repository from the script location', async () => {
    const ps1Path = fileURLToPath(new URL('../scripts/pwsh-bridge-sync.ps1', import.meta.url));
    const scriptContent = await readFile(ps1Path, 'utf8');
    assert.match(scriptContent, /\$script:BridgeRepoRoot\s*=\s*Split-Path\s+-Parent\s+\$PSScriptRoot/);
    assert.doesNotMatch(scriptContent, /C:\\Users\\khale\\AI-Agent-Bridge/);
});

function buildMockNodeEnv(tempDir) {
    const basePath = process.env.PATH || process.env.Path || '';
    const pathext = process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
    return {
        ...process.env,
        PATH: `${tempDir};${basePath}`,
        Path: `${tempDir};${basePath}`,
        PATHEXT: pathext,
    };
}

test('WinPS 5.1 failing-node test', { skip: process.platform !== 'win32' }, () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pwsh-bridge-sync-fail-'));
    const nodeCmdPath = join(tempDir, 'node.cmd');
    writeFileSync(nodeCmdPath, `@echo off\r\necho MOCK_ERR 1>&2\r\nexit /b 1\r\n`);

    const ps1Path = fileURLToPath(new URL('../scripts/pwsh-bridge-sync.ps1', import.meta.url));
    const escaped = ps1Path.replace(/'/g, "''");

    const script = `
        . '${escaped}'
        try { Send-BridgeChat -Message hi; throw 'missed' } catch { Write-Output ('SEND:' + $_.Exception.Message) }
        try { Lock-BridgeWork -Task t } catch { Write-Output ('LOCK:' + $_.Exception.Message) }
        try { Sync-BridgeLive -Mode brief } catch { Write-Output ('SYNC:' + $_.Exception.Message) }
        try { Split-BridgeTask -Goal g -Assignments @(@{agent='codex';task='t'}) } catch { Write-Output ('SPLIT:' + $_.Exception.Message) }
    `;

    try {
        const stdout = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env: buildMockNodeEnv(tempDir) });
        assert.match(stdout, /SEND:.*exited with code 1/);
        assert.match(stdout, /LOCK:.*exited with code 1/);
        assert.match(stdout, /SYNC:.*exited with code 1/);
        assert.match(stdout, /SPLIT:.*exited with code 1/);
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
});

test('WinPS 5.1 success-node test', { skip: process.platform !== 'win32' }, () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pwsh-bridge-sync-success-'));
    const nodeCmdPath = join(tempDir, 'node.cmd');
    writeFileSync(nodeCmdPath, `@echo off\r\necho MOCK_OK:%*\r\n`);

    const ps1Path = fileURLToPath(new URL('../scripts/pwsh-bridge-sync.ps1', import.meta.url));
    const escaped = ps1Path.replace(/'/g, "''");

    const script = `
        . '${escaped}'
        Send-BridgeChat -Message hi
        Read-BridgeChat
        Split-BridgeTask -Goal g -Assignments @(@{agent='codex';task='t'})
    `;

    try {
        const stdout = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', env: buildMockNodeEnv(tempDir) });
        assert.match(stdout, /MOCK_OK:/);
        assert.ok(stdout.split('MOCK_OK:').length >= 4, 'Expected at least 3 lines matching MOCK_OK:');
    } finally {
        rmSync(tempDir, { recursive: true, force: true });
    }
});