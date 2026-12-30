// SPEC-4 step2 / SPEC-6 step1 / SPEC-7 Muse-safe wave tests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generateSbom } from '../scripts/generate-sbom.mjs';
import { validateAccessMatrix, canAccess } from '../src/registry.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('SPEC-4 A-02: OAuth omitted scope defaults to mcp:read only', () => {
  assert.match(read('src/oauth-mcp.mjs'), /const DEFAULT_SCOPE = 'mcp:read';/);
});

test('SPEC-4 A-04: /webhooks/email sender check is unconditional in source', () => {
  const ingress = read('src/ingress.mjs') + '\n' + read('src/ingress-webhooks.mjs');
  assert.match(ingress, /if \(!emailSenderCheck\.authorized\)/);
  assert.doesNotMatch(ingress, /hasEmailSender/);
});

test('SPEC-4 A-06: registry matrix valid, fail-closed, oauth_read cannot dispatch/control', () => {
  const matrix = JSON.parse(read('registry/access-matrix.json'));
  assert.equal(validateAccessMatrix(matrix).ok, true, JSON.stringify(validateAccessMatrix(matrix)));
  assert.equal(canAccess(matrix, 'oauth_read_client', 'dispatch'), false);
  assert.equal(canAccess(matrix, 'oauth_read_client', 'bridge_control'), false);
  assert.equal(canAccess(matrix, 'nobody', 'read_status'), false);
  assert.equal(canAccess(matrix, 'khaled', 'deploy'), true);
  // MCP scope table: control tool requires bridge:control, dispatch mcp:write
  const mcp = read('src/mcp.mjs');
  assert.match(mcp, /bridge_control: 'bridge:control'/);
  assert.match(mcp, /bridge_dispatch: 'mcp:write'/);
});

test('SPEC-6 R-10: verified rate-limit matrix doc cites enforcing code + gaps', () => {
  const doc = read('docs/security-asvs-mapping.md');
  for (const needle of ['checkOAuthPinRateLimit', 'registerOAuthClient', 'checkOAuthAuthorizeRate', 'CIMD', 'gap']) {
    assert.ok(doc.includes(needle), needle);
  }
  const worker = read('src/oauth-state-do.mjs');
  for (const needle of ['OAUTH_REG_BUCKET_LIMIT = 20', 'OAUTH_REG_GLOBAL_LIMIT = 60', 'MAX_OAUTH_CLIENTS = 100']) {
    assert.ok(worker.includes(needle), needle);
  }
});

test('SPEC-7 C-01/C-02: SBOM fixture exact + deterministic', () => {
  const lock = { name: 'x', version: '1.0.0', packages: {
    '': { devDependencies: { a: '^1' } },
    'node_modules/a': { version: '1.2.3', license: 'MIT' },
    'node_modules/b': { version: '2.0.0' },
  } };
  const sbom = generateSbom(lock);
  assert.equal(sbom.bomFormat, 'CycloneDX');
  assert.deepEqual(sbom.components.map(c => c.name), ['a', 'b']);
  assert.equal(sbom.components[0].properties[0].value, 'true');
  assert.equal(sbom.components[1].properties[0].value, 'false');
  assert.equal(sbom.components[1].licenses[0].license.id, 'NOASSERTION');
  assert.equal(JSON.stringify(generateSbom(lock)), JSON.stringify(sbom));
});

test('SPEC-7 C-03: SBOM dep set equals real package-lock.json', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const expected = Object.keys(lock.packages).filter(p => p.startsWith('node_modules/')).length;
  assert.equal(generateSbom(lock).components.length, expected);
});

test('SPEC-7 C-07: no SLSA L2/L3 claim before attestation evidence', () => {
  for (const p of ['docs/supply-chain.md', 'docs/CLAIMS.md']) {
    assert.doesNotMatch(read(p), /SLSA (Build )?L[23]\b(?![^\n]*no L2)/i, p);
  }
  assert.match(read('docs/supply-chain.md'), /SLSA ~L1/);
});

test('CLAIMS sweep: current wave counts pinned, stale 811/800 gone', () => {
  const claims = read('docs/CLAIMS.md');
  assert.match(claims, /878\/867\/0\/11/);
  assert.match(claims, /40b3e00[^\n]*825\/814\/0\/11/);
  assert.doesNotMatch(claims, /811 tests, 800 pass/);
  // Docs-honesty pin (2026-12-14): current main wave must be cited with its
  // exact SHA + suite + CI run IDs in all three owner-facing docs, and no doc
  // may present an older wave as current. Historical mentions stay labelled.
  for (const p of ['docs/CLAIMS.md', 'docs/roadmap-to-100.md', 'docs/khaled-actions.md']) {
    const doc = read(p);
    assert.match(doc, /31f4f3a/, p);
    assert.match(doc, /1023\/1012\/0\/11/, p);
    assert.match(doc, /49180001146/, p);
    assert.match(doc, /49180001083/, p);
    assert.match(doc, /49180001104/, p);
    assert.doesNotMatch(doc, /Current `main` is `8902faa`/, p);
    assert.doesNotMatch(doc, /Suite at `main` `7ef2112`/, p);
    assert.doesNotMatch(doc, /suite 998\/987\/0\/11 at 8902faa \(tests/, p);
    // Post-merge honesty (0a99960): PR #165 merged, aggregate ci on main.
    assert.match(doc, /0a99960/, p);
    assert.doesNotMatch(doc, /PR #165 still open/, p);
    assert.doesNotMatch(doc, /aggregate `ci` PR-only\)/, p);
    assert.doesNotMatch(doc, /Current `main` is `31f4f3a`/, p);
    // Wave a27fad8 honesty: exact SHA + suite + aggregate-ci run IDs.
    assert.match(doc, /a27fad8/, p);
    assert.match(doc, /1027\/1016\/0\/11/, p);
    assert.match(doc, /49209896832/, p);
    assert.doesNotMatch(doc, /Current `main` is `0a99960`/, p);
  }
  // Production honesty must survive every docs refresh.
  assert.match(claims, /v3\.19\.0/);
  assert.match(read('docs/khaled-actions.md'), /DOT-3 UNVERIFIED/);
  assert.match(read('docs/khaled-actions.md'), /Notion Resume HOLD/);
});
