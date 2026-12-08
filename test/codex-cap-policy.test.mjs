import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';

test('shared Codex cap pins the approved model and reasoning effort', () => {
  assert.deepEqual([...CODEX_CAP_ARGS], ['-c', 'model="gpt-6-luna"', '-c', 'model_reasoning_effort="low"']);
});

test('BRIDGE-005 applies the Codex cap to its actual invocation', async () => {
  const script = await readFile(new URL('../scripts/bridge-005.sh', import.meta.url), 'utf8');
  const invocation = script.match(/timeout 240s codex([\s\\\S]*?)>"\$evidence_dir\/events\.jsonl"/);
  assert.ok(invocation, 'expected the bounded Codex invocation');
  assert.match(invocation[1], /-m gpt-6-luna/);
  assert.match(invocation[1], /-c model_reasoning_effort="low"/);
});
