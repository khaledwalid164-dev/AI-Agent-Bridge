import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'init-selfhost.mjs');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

test('W14-C: init-selfhost.mjs --self-test passes cleanly', () => {
  const out = execFileSync(process.execPath, [SCRIPT, '--self-test'], { encoding: 'utf8' });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.ok, true);
  assert.ok(parsed.checked >= 4);
});

test('W14-C: init-selfhost.mjs --non-interactive writes clean config with zero owner IDs or emails', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'w14c-init-'));
  try {
    const outFile = path.join(dir, 'custom.local.jsonc');
    const out = execFileSync(
      process.execPath,
      [SCRIPT, '--non-interactive', '--name', 'acme-agent-bridge', '--out', outFile],
      { encoding: 'utf8' },
    );
    assert.match(out, /wrangler deploy -c/);
    const content = readFileSync(outFile, 'utf8');
    const json = JSON.parse(content);
    assert.equal(json.name, 'acme-agent-bridge');
    assert.doesNotMatch(content, /khaledwalid164|C0CML04BXS6|4271aa68f3c581|@gmail\.com/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('W14-C: init-selfhost.mjs rejects invalid worker names', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'w14c-bad-'));
  try {
    const outFile = path.join(dir, 'bad.jsonc');
    assert.throws(() => {
      execFileSync(process.execPath, [SCRIPT, '--non-interactive', '--name', 'INVALID_NAME!', '--out', outFile], {
        stdio: 'pipe',
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('W14-C: LAUNCH-KIT.md, README.md, and README.ar.md expose Showcase, Discussions, and npm run init', () => {
  const launch = read('docs/LAUNCH-KIT.md');
  assert.match(launch, /Show HN/i);
  assert.match(launch, /r\/selfhosted/i);
  assert.match(launch, /npm run init/);
  assert.doesNotMatch(launch, /@gmail\.com/i);

  for (const doc of ['README.md', 'README.ar.md']) {
    const txt = read(doc);
    assert.match(txt, /https:\/\/khaledwalid164-dev\.github\.io\/AI-Agent-Bridge\//, `${doc} showcase link`);
    assert.match(txt, /https:\/\/github\.com\/khaledwalid164-dev\/AI-Agent-Bridge\/discussions/, `${doc} discussions link`);
    assert.match(txt, /npm run init/, `${doc} npm run init`);
    assert.doesNotMatch(txt, /@gmail\.com/i, `${doc} no gmail`);
  }
});
