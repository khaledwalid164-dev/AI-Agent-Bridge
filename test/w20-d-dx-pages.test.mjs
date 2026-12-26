import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { verifyA2aEndpoints } from '../scripts/verify-a2a.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('W20-D README.md: 100% English (zero Arabic), v3.20.0, Deploy button, $0 limits table, verify-a2a, and showcase links', () => {
  const readme = read('README.md');
  assert.equal(
    /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(readme),
    false,
    'README.md must have zero Arabic characters',
  );
  assert.equal(readme.includes('lang-%D8%A7%D9%84%D8%B9%D8%B1%D8%A8%D9%8A%D8%A9'), false, 'README.md must not include Arabic Shields badge');
  assert.ok(readme.includes('v3.20.0'), 'README.md missing v3.20.0');
  assert.equal(readme.includes('v3.15.0'), false, 'README.md still has stale v3.15.0');
  assert.ok(readme.includes('wrangler.selfhost.example.jsonc'), 'README.md missing wrangler.selfhost.example.jsonc');
  assert.ok(readme.includes('deploy.workers.cloudflare.com'), 'README.md missing Deploy to Cloudflare button');
  assert.ok(readme.includes('npm run verify-a2a'), 'README.md missing npm run verify-a2a');
  assert.ok(readme.includes('plugins/chemeng-core-mcp/README.md'), 'README.md missing ChemEng MCP showcase link');
  assert.ok(readme.includes('docs/PLUGIN-SDK.md'), 'README.md missing docs/PLUGIN-SDK.md');
  assert.ok(readme.includes('AGENTS.md'), 'README.md missing AGENTS.md');
  assert.ok(readme.includes('good first issue'), 'README.md missing good first issue guide');
  for (const limit of ['100k', '10ms', '5M', '5 GB', '64', 'BRIDGE_FEATURE_FLAGS_JSON', '20']) {
    assert.ok(readme.includes(limit), `README.md missing free-tier limit detail: ${limit}`);
  }
});

test('W20-D docs/index.html: valid dir="rtl", zero dir="ar", zero 3.0945, active default pane, no inline display:none, unique simulator dispatch', () => {
  const html = read('docs/index.html');
  assert.equal(/dir\s*=\s*["']ar["']/i.test(html), false, 'docs/index.html must not contain dir="ar"');
  assert.equal(html.includes('3.0945'), false, 'docs/index.html must not contain stale 3.0945 FX rate');
  assert.ok(html.includes('49.50 EGP'), 'docs/index.html missing realistic 49.50 EGP FX example');
  assert.match(html, /setAttribute\('dir',\s*target === 'ar' \? 'rtl' : 'ltr'\)/);
  assert.match(html, /setAttribute\('lang',\s*target\)/);
  assert.doesNotMatch(html, /id="closedPane"[^>]*style\s*=\s*["'][^"']*display\s*:\s*none/i);
  assert.match(html, /class="toggle-pane active"\s+id="onlinePane"/);
  assert.equal(html.includes("commands['/demo']"), false, 'simulator must not hardcode commands[\'/demo\']');
  assert.equal(html.includes('alert(`/${cmd}'), false, 'simulator must not emit double slash //cmd');
  assert.ok(html.includes('v3.20.0'), 'docs/index.html missing v3.20.0');
});

test('W20-D CONTRIBUTING.md, registry/agents.json, CLAIMS.md, ARCHITECTURE-STATUS.md, CHANGELOG.md, and workflows', () => {
  const contrib = read('CONTRIBUTING.md');
  assert.equal(contrib.includes('E:\\AI-Workspace'), false, 'CONTRIBUTING.md must not hardcode E:\\AI-Workspace');

  const reg = JSON.parse(read('registry/agents.json'));
  assert.equal(reg.agents.length, 42, 'registry/agents.json must preserve exact 42 entries');
  assert.ok(reg.note.includes('chatgpt-cloud'), 'registry/agents.json note must document chatgpt-cloud');
  assert.ok(reg.note.includes('/chatgpt'), 'registry/agents.json note must mention /chatgpt');

  const claims = read('docs/CLAIMS.md');
  assert.ok(claims.includes('v3.20.0'), 'docs/CLAIMS.md missing v3.20.0');
  assert.ok(claims.includes('/.well-known/agent.json'), 'docs/CLAIMS.md missing /.well-known/agent.json');

  const arch = read('docs/ARCHITECTURE-STATUS.md');
  assert.ok(arch.includes('v3.20.0'), 'docs/ARCHITECTURE-STATUS.md missing v3.20.0');
  assert.match(arch, /HTTP 200/);
  assert.equal(arch.includes('Deferred (not edited in W9-D)'), false, 'docs/ARCHITECTURE-STATUS.md must update deferred agent.json status');

  const changelog = read('CHANGELOG.md');
  assert.ok(changelog.includes('## [3.20.0] - 2026-12-26'), 'CHANGELOG.md missing [3.20.0] entry');
  assert.ok(changelog.includes('## [3.19.1] - 2026-12-25'), 'CHANGELOG.md missing [3.19.1] entry');
  assert.ok(changelog.includes('## [3.19.0] - 2026-12-25'), 'CHANGELOG.md missing [3.19.0] entry');
  assert.ok(changelog.includes('## [3.18.0] - 2026-12-25'), 'CHANGELOG.md missing [3.18.0] entry');

  const testYml = read('.github/workflows/test.yml');
  assert.match(testYml, /wrangler deploy --dry-run/);
  assert.match(testYml, /1024/);

  const surgicalYml = read('.github/workflows/surgical-audit.yml');
  assert.equal(surgicalYml.includes('drift-guardian.mjs'), false, 'surgical-audit.yml must not duplicate drift-guardian.mjs');
});

test('W20-D scripts/verify-a2a.mjs: passes on valid mock server (exit 0) and fails on broken endpoint (exit 1)', async () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['verify-a2a'], 'node scripts/verify-a2a.mjs');

  let failHealth = false;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/.well-known/agent-card.json' || req.url === '/.well-known/agent.json') {
      res.end(JSON.stringify({
        name: 'AI-Agent-Bridge',
        version: '1.0.0',
        supportedInterfaces: [{ url: 'https://example.test/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
      }));
      return;
    }
    if (req.url === '/.well-known/oauth-authorization-server') {
      res.end(JSON.stringify({
        issuer: 'https://example.test',
        authorization_endpoint: 'https://example.test/oauth/authorize',
        token_endpoint: 'https://example.test/oauth/token',
      }));
      return;
    }
    if (req.url === '/.well-known/oauth-protected-resource') {
      res.end(JSON.stringify({
        resource: 'https://example.test/mcp',
        authorization_servers: ['https://example.test'],
      }));
      return;
    }
    if (req.url === '/.well-known/jwks.json') {
      res.end(JSON.stringify({ keys: [] }));
      return;
    }
    if (req.url === '/health') {
      if (failHealth) {
        res.statusCode = 503;
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const passReport = await verifyA2aEndpoints(baseUrl);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.results.length, 5);

    const { stdout: out } = await execFileAsync(process.execPath, [path.join(ROOT, 'scripts/verify-a2a.mjs'), baseUrl], {
      encoding: 'utf8',
    });
    assert.match(out, /PASS\s+\/health/);

    failHealth = true;
    const failReport = await verifyA2aEndpoints(baseUrl);
    assert.equal(failReport.ok, false);
    await assert.rejects(
      execFileAsync(process.execPath, [path.join(ROOT, 'scripts/verify-a2a.mjs'), baseUrl], { encoding: 'utf8' }),
      (err) => err.code === 1,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
