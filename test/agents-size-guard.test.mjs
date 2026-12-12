import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Regression guard: docs commit 7e7cff5 grew AGENTS.md to 9151 B, breaking
// Drift Guardian (>= 8192 B) and therefore Test's `self-check --ci` step,
// which invokes the guardian. Fail in `npm test` before CI reaches either.
test('AGENTS.md stays under the 8 KB drift-guardian limit with required pointers', () => {
  const data = readFileSync(new URL('../AGENTS.md', import.meta.url));
  assert.ok(data.byteLength < 8192, `AGENTS.md is ${data.byteLength} B, must be < 8192 B`);
  const content = data.toString('utf8');
  for (const pointer of [
    '.agents/PROJECT_MEMORY.md',
    '.agents/target-invariants.json',
    'node scripts/drift-guardian.mjs --mode=stop',
  ]) {
    assert.ok(content.includes(pointer), `AGENTS.md missing required pointer: ${pointer}`);
  }
});
