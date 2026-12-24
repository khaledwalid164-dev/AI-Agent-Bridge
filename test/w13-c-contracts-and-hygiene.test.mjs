import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createStandaloneMcpA2aHandler } from '../src/antigravity-adapter.mjs';
import { generateReleaseManifest } from '../scripts/generate-release-manifest.mjs';
import { routeSliceToHarness, validateOrchestrationPlan } from '../scripts/auto-orchestrate.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

test('FIX-16: local self-host config wrangler.local.jsonc is gitignored while the example stays tracked', () => {
  const ignored = spawnSync('git', ['check-ignore', '-q', 'wrangler.local.jsonc'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(ignored.status, 0, `Expected wrangler.local.jsonc to be ignored: ${ignored.stderr}`);
  const exampleIgnored = spawnSync('git', ['check-ignore', '-q', 'wrangler.selfhost.example.jsonc'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(exampleIgnored.status, 1, 'Expected wrangler.selfhost.example.jsonc not to be ignored');
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', 'wrangler.selfhost.example.jsonc'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(tracked.status, 0, 'Expected wrangler.selfhost.example.jsonc to remain tracked');
});

test('CodeQL config ignores test/** only and is wired into codeql-action/init with pinned SHA and no persisted credentials', () => {
  const config = read('.github/codeql/codeql-config.yml').trimEnd().split('\n');
  assert.equal(config[0], 'name: "AI-Agent-Bridge CodeQL Config"');
  assert.equal(config[1], 'paths-ignore:');
  assert.deepEqual(config.slice(2).map((line) => line.trim()), ['- "test/**"']);

  const workflow = read('.github/workflows/codeql.yml');
  const initSection = workflow.split('github/codeql-action/init@')[1]?.split('github/codeql-action/autobuild@')[0] ?? '';
  assert.match(initSection, /config-file:\s*\.\/\.github\/codeql\/codeql-config\.yml/);
  assert.match(workflow, /github\/codeql-action\/init@[0-9a-f]{40}\b/);
  assert.match(workflow, /github\/codeql-action\/autobuild@[0-9a-f]{40}\b/);
  assert.match(workflow, /github\/codeql-action\/analyze@[0-9a-f]{40}\b/);
  assert.match(workflow, /persist-credentials:\s*false/);
});

test('NEW-04: property suite fails loudly when BRIDGE_REQUIRE_PROPERTY_TESTS=1 and BRIDGE_FAST_CHECK_PATH is invalid', () => {
  const missingPath = path.join(ROOT, 'test', 'fixtures', 'missing-fast-check', 'fast-check.js');
  const result = spawnSync(NODE, ['--test', 'test/w12-property-fastcheck.test.mjs'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: childEnv({
      BRIDGE_REQUIRE_PROPERTY_TESTS: '1',
      BRIDGE_FAST_CHECK_PATH: missingPath,
      NODE_NO_WARNINGS: '1',
    }),
  });
  assert.notEqual(result.status, 0, 'Expected property test run to fail when fast-check is required but missing');
  const combined = `${result.stdout}\n${result.stderr}`;
  assert.match(combined, /fast-check is required when BRIDGE_REQUIRE_PROPERTY_TESTS=1/);
});

test('NEW-05: standalone Agent Card exposes bearer auth metadata for both well-known paths without leaking secrets', async () => {
  const canary = 'canary-standalone-token-value-never-serialize';
  const handler = createStandaloneMcpA2aHandler({ ANTIGRAVITY_STANDALONE_TOKEN: canary });
  for (const wellKnownPath of ['/.well-known/agent-card.json', '/.well-known/agent.json']) {
    const res = await handler(new Request(`https://bridge.test${wellKnownPath}`));
    assert.equal(res.status, 200);
    const card = await res.json();
    assert.equal(card.securitySchemes?.bearerAuth?.type, 'http');
    assert.equal(card.securitySchemes?.bearerAuth?.scheme, 'bearer');
    assert.match(card.securitySchemes?.bearerAuth?.description ?? '', /ANTIGRAVITY_STANDALONE_TOKEN/);
    assert.deepEqual(card.security, [{ bearerAuth: [] }]);
    assert.deepEqual(card.authentication, { schemes: ['bearer'] });
    assert.equal(JSON.stringify(card).includes(canary), false, 'Agent Card must never contain secret values');
  }
});

test('NEW-06: generateReleaseManifest returns deterministic valid SHA-256 attestation fields and supports atomic --out', () => {
  const manifest = generateReleaseManifest({ repoRoot: ROOT });
  assert.match(manifest.git_sha, /^([0-9a-f]{40}|unknown)$/);
  assert.equal(manifest.app_version, JSON.parse(read('package.json')).version);
  assert.match(manifest.mcp_protocol_version, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(manifest.a2a_protocol_version, '1.0');
  assert.match(manifest.package_lock_sha256, /^[0-9a-f]{64}$/);
  assert.equal(manifest.package_lock_sha256, sha256(fs.readFileSync(path.join(ROOT, 'package-lock.json'))));
  assert.match(manifest.wrangler_compatibility_date, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(manifest.src_tree_sha256, /^[0-9a-f]{64}$/);

  const srcEntries = fs.readdirSync(path.join(ROOT, 'src'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => (`src/${entry.name}:${sha256(fs.readFileSync(path.join(ROOT, 'src', entry.name)))}`))
    .sort()
    .map((line) => `${line}\n`)
    .join('');
  assert.equal(manifest.src_tree_sha256, sha256(srcEntries));

  const second = generateReleaseManifest({ repoRoot: ROOT });
  assert.deepEqual(second, manifest, 'Manifest must be deterministic');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w13c-manifest-'));
  try {
    const outPath = path.join(tmpDir, 'release-manifest.json');
    const cli = spawnSync(NODE, ['scripts/generate-release-manifest.mjs', '--out', outPath], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: childEnv(),
    });
    assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    const stdoutManifest = JSON.parse(cli.stdout);
    const fileManifest = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.deepEqual(stdoutManifest, manifest);
    assert.deepEqual(fileManifest, manifest);
    assert.deepEqual(fs.readdirSync(tmpDir), ['release-manifest.json']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auto-orchestrator: --self-test exits 0 and validate/route enforce every policy block', () => {
  const cli = spawnSync(NODE, ['scripts/auto-orchestrate.mjs', '--self-test'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
    env: childEnv(),
  });
  assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
  const selfTest = JSON.parse(cli.stdout.trim());
  assert.equal(selfTest.ok, true);
  assert.ok(Number.isInteger(selfTest.checked) && selfTest.checked >= 10, `Expected >= 10 self-test checks, got ${JSON.stringify(selfTest)}`);

  const overlap = validateOrchestrationPlan({
    slices: [
      { id: 'a', files: ['src/dup.mjs'] },
      { id: 'b', files: ['src/dup.mjs'] },
    ],
  });
  assert.equal(overlap.ok, false);
  assert.ok(overlap.errors.some((e) => /overlapping file ownership/i.test(e)));

  const cPath = validateOrchestrationPlan({ slices: [{ id: 'c', files: ['C:\\Users\\owner\\bridge.mjs'] }] });
  assert.equal(cPath.ok, false);
  assert.ok(cPath.errors.some((e) => /C:\\/i.test(e)));

  const muse = validateOrchestrationPlan({ slices: [{ id: 'm', files: ['src/m.mjs'], harness: 'muse' }] });
  assert.equal(muse.ok, false);
  assert.ok(muse.errors.some((e) => /paused_by_owner/.test(e)));

  const hex = validateOrchestrationPlan({ slices: [{ id: 'h', files: ['src/h.mjs'], harness: 'hex' }] });
  assert.equal(hex.ok, false);
  assert.ok(hex.errors.some((e) => /temp_mic_locked/.test(e)));

  const highModel = validateOrchestrationPlan({
    slices: [{ id: 'cx1', files: ['src/cx1.mjs'], harness: 'codex', model: 'gpt-6-ultra', reasoning_effort: 'low' }],
  });
  assert.equal(highModel.ok, false);
  assert.ok(highModel.errors.some((e) => /exceeds ceiling/i.test(e)));

  const highReasoning = validateOrchestrationPlan({
    slices: [{ id: 'cx2', files: ['src/cx2.mjs'], harness: 'codex', model: 'gpt-6-luna', reasoning_effort: 'high' }],
  });
  assert.equal(highReasoning.ok, false);
  assert.ok(highReasoning.errors.some((e) => /reasoning/i.test(e)));

  const allowedCodex = validateOrchestrationPlan({
    slices: [{ id: 'cx3', files: ['src/cx3.mjs'], harness: 'codex', model: 'gpt-6-luna', reasoning_effort: 'low' }],
  });
  assert.equal(allowedCodex.ok, true);

  const routed = routeSliceToHarness({ id: 's1', files: ['src/s1.mjs'] }, { opencode: false, goose: true });
  assert.equal(routed.ok, true);
  assert.equal(routed.harness, 'goose');
  assert.equal(routed.dry_run, true);
  assert.ok(['opencode', 'claude-free', 'goose', 'dsh', 'freefall'].includes(routed.harness));
  assert.throws(
    () => routeSliceToHarness({ id: 's2', files: ['src/s2.mjs'] }, {
      opencode: false,
      'claude-free': false,
      goose: false,
      dsh: false,
      freefall: false,
    }),
    /No healthy \$0 harness/,
  );
});
