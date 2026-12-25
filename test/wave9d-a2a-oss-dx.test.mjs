import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { createStandaloneMcpA2aHandler } from '../src/antigravity-adapter.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const read = rel => readFileSync(resolve(ROOT, rel), 'utf8');

test('package.json contains OSS metadata and preserves version 3.19.1', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.version, '3.19.1');
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'git+https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git',
  });
  assert.equal(pkg.homepage, 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge#readme');
  assert.deepEqual(pkg.bugs, {
    url: 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge/issues',
  });
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length >= 6);
  for (const kw of ['ai-agents', 'mcp', 'a2a', 'cloudflare-workers', 'durable-objects', 'sqlite']) {
    assert.ok(pkg.keywords.includes(kw), `missing keyword: ${kw}`);
  }
});

test('docs/CLAIMS.md link to run-dsh-dpapi.ps1 resolves on disk', () => {
  const claims = read('docs/CLAIMS.md');
  assert.doesNotMatch(claims, /\]\(scripts\/run-dsh-dpapi\.ps1\)/);
  assert.match(claims, /\]\(\.\.\/scripts\/run-dsh-dpapi\.ps1\)/);
  assert.equal(existsSync(resolve(ROOT, 'docs', '../scripts/run-dsh-dpapi.ps1')), true);
});

test('.env.example documents required self-host env var names as empty placeholders with zero leaks', () => {
  const envExample = read('.env.example');
  const requiredNames = [
    'A2A_JWS_PRIVATE_JWK',
    'A2A_JWS_PUBLIC_JWK',
    'ADMISSION_CONTROL_ENABLED',
    'SUBJECT_ROUTER_ENABLED',
    'GEMINI_MODEL',
    'GROQ_MODEL',
    'NASA_API_KEY',
    'BRIDGE_ALLOW_FREEFALL_OBSERVE',
    'FREEFALL_DRIVE_ALLOWED',
    'BRIDGE_ALLOW_HEX_READ',
    'FREEFALL_ENABLED',
  ];
  for (const name of requiredNames) {
    const m = envExample.match(new RegExp(`^${name}=(.*)$`, 'm'));
    assert.ok(m, `missing ${name}= in .env.example`);
    assert.equal(m[1].trim(), '', `${name} must remain empty in .env.example`);
  }
  // Ensure no URLs, bearer tokens, or real-looking secrets are assigned on any env line.
  for (const line of envExample.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    assert.ok(eq > 0, `unexpected non-assignment line in .env.example: ${trimmed}`);
    const key = trimmed.slice(0, eq);
    const val = trimmed.slice(eq + 1);
    if (key === 'BRIDGE_ENV') {
      assert.equal(val, 'production');
    } else if (['CODEX_ENABLED', 'INSTINCT_ENABLED', 'GEMINI_ENABLED', 'ANTIGRAVITY_ENABLED'].includes(key)) {
      assert.equal(val, 'false');
    } else {
      assert.equal(val, '', `${key} must be empty placeholder in .env.example`);
    }
  }
  assert.doesNotMatch(envExample, /https?:\/\//i);
  assert.doesNotMatch(envExample, /sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}/);
});

test('docs/ARCHITECTURE-STATUS.md documents all unwired modules and A2A alias status', () => {
  const docPath = resolve(ROOT, 'docs/ARCHITECTURE-STATUS.md');
  assert.equal(existsSync(docPath), true);
  const doc = read('docs/ARCHITECTURE-STATUS.md');
  for (const mod of ['agent-mesh.mjs', 'providers.mjs', 'registry.mjs', 'skill-patterns.mjs', 'protocol.mjs']) {
    assert.ok(doc.includes(mod), `docs/ARCHITECTURE-STATUS.md missing ${mod}`);
  }
  assert.ok(doc.includes('/.well-known/agent.json'));
  assert.ok(doc.includes('src/ingress.mjs'));
  assert.ok(doc.includes('src/antigravity-adapter.mjs'));
});

test('standalone antigravity A2A handler aliases /.well-known/agent.json to /.well-known/agent-card.json', async () => {
  const handler = createStandaloneMcpA2aHandler({});
  const cardRes = await handler(new Request('https://agy.local/.well-known/agent-card.json'));
  const aliasRes = await handler(new Request('https://agy.local/.well-known/agent.json'));
  assert.equal(cardRes.status, 200);
  assert.equal(aliasRes.status, 200);
  assert.deepEqual(await aliasRes.json(), await cardRes.json());
});
