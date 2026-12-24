import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const logDir = 'E:\\AI-Workspace\\logs\\muse-tasks';

test('run-muse-dpapi.ps1 & run-continuous-free-audit.ps1 preserve E:-only paths and loopback safety invariants', () => {
  const museScript = readFileSync(path.join(process.cwd(), 'scripts', 'run-muse-dpapi.ps1'), 'utf8');
  const auditScript = readFileSync(path.join(process.cwd(), 'scripts', 'run-continuous-free-audit.ps1'), 'utf8');
  assert.match(museScript, /127\.0\.0\.1|localhost|::1/);
  assert.match(museScript, /E:\\AI-Workspace\\logs\\muse-tasks/);
  assert.match(auditScript, /IncludeMuse/);
});

test('run-muse-dpapi.ps1 -SelfCheckOnly validates Muse runner', { skip: process.platform !== 'win32' }, async () => {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\run-muse-dpapi.ps1', '-SelfCheckOnly'],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.match(stdout, /MUSE_RUNNER_SELFCHECK ok=true/);
  assert.ok(stdout.includes('syncOk=true'), 'Muse sync validation failed');
  assert.ok(stdout.includes('vaultExists=true'), 'DPAPI vault check failed');
  assert.ok(stdout.includes('dirOk=true'), 'Log directory creation failed');
});

test('run-continuous-free-audit.ps1 -SelfCheckOnly remains green with IncludeMuse support', { skip: process.platform !== 'win32' }, async () => {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\run-continuous-free-audit.ps1', '-SelfCheckOnly'],
    { cwd: process.cwd(), encoding: 'utf8' },
  );
  assert.match(stdout, /CONTINUOUS_AUDIT_SELFCHECK/);
  assert.ok(stdout.includes('drift=True'), 'Drift-guardian self-check failed');
});

test('run-muse-dpapi.ps1 executes loopback completion, rejects non-loopback host, and archives output cleanly', { skip: process.platform !== 'win32' }, async () => {
  mkdirSync(logDir, { recursive: true });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer test-unified-key');
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, 'auto');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: 'MUSE_OK: verified mock loopback response' } }],
      }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\run-muse-dpapi.ps1',
        '-Prompt', 'Smoke test Muse synthesis',
        '-Slice', 'security',
        '-ApiBase', `http://127.0.0.1:${port}`,
      ],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, FREELLMAPI_UNIFIED_KEY: 'test-unified-key', MUSE_SKIP_CHAT_POST: '1' },
      },
    );
    assert.match(stdout, /MUSE_OK: verified mock loopback response/);
    const latestPath = path.join(logDir, 'latest.md');
    assert.ok(existsSync(latestPath));
    const latest = readFileSync(latestPath, 'utf8');
    assert.match(latest, /Smoke test Muse synthesis/);
    assert.match(latest, /MUSE_OK: verified mock loopback response/);

    await assert.rejects(
      execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'scripts\\run-muse-dpapi.ps1', '-Prompt', 'ssrf', '-ApiBase', 'https://evil.example.com'],
        { cwd: process.cwd(), encoding: 'utf8' },
      ),
      /loopback HTTP\/HTTPS FreeLLMAPI URI/,
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
