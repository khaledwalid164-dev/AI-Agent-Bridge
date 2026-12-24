import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

test('W14-A/W17-C: requirements.txt bumps fastmcp>=3.4.10 to clear OSV advisories (incl. GHSA-7xgj-8392-5q4r)', () => {
  const req = read('plugins/chemeng-core-mcp/requirements.txt');
  assert.match(req, /^fastmcp>=3\.4\.10/m);
  assert.doesNotMatch(req, /^fastmcp>=2\./m);
});

test('W14-A: CI lockfiles pin npm prop-tools and Python tools with SHA-256 hashes', () => {
  assert.equal(existsSync(path.join(ROOT, '.github/ci-locks/prop-tools/package.json')), true);
  const propLock = JSON.parse(read('.github/ci-locks/prop-tools/package-lock.json'));
  assert.equal(propLock.packages['node_modules/fast-check']?.version, '3.23.2');
  assert.match(propLock.packages['node_modules/fast-check']?.integrity || '', /^sha512-/);

  for (const file of ['.github/ci-locks/requirements-audit.txt', '.github/ci-locks/requirements-chemeng-cloud.txt']) {
    const txt = read(file);
    assert.match(txt, /==\S+\s+\\/);
    assert.match(txt, /--hash=sha256:[0-9a-f]{64}/);
  }

  const surgical = read('.github/workflows/surgical-audit.yml');
  assert.match(surgical, /npm --prefix \.github\/ci-locks\/prop-tools ci --ignore-scripts/);
  assert.match(surgical, /pip install --no-cache-dir --require-hashes -r \.github\/ci-locks\/requirements-audit\.txt/);

  const runner = read('.github/workflows/cloud-agent-runner.yml');
  assert.match(runner, /pip install --no-cache-dir --retries 3 --timeout 60 --require-hashes -r \.github\/ci-locks\/requirements-chemeng-cloud\.txt/);
});

test('W14-A: general_question.md issue template exists and wrangler >= 4.176.0', () => {
  const tmpl = read('.github/ISSUE_TEMPLATE/general_question.md');
  assert.match(tmpl, /^---[\s\S]*name:\s*General question/m);
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.init, 'node scripts/init-selfhost.mjs');
  assert.match(pkg.devDependencies.wrangler, /^\^4\.17[6-9]\./);
});
