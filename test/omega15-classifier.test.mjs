import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { detectFalseSuccessOutput as cloudDetect } from '../src/cloud-executor.mjs';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});
const { verifyPreCommitJobOutcome } = await import('../src/worker.mjs');
import { validateDaemonOutput } from '../scripts/local-daemon.mjs';
import { assertValidOutput } from '../scripts/bridge-router.mjs';

// OMEGA-15 N131: every verified escape shape must be rejected by the one
// shared structured classifier; N132: all four entry points must agree.
const ESCAPES = [
  "{'success': false, 'error': 'boom'}",
  'success = false',
  '{ok: false}',
  '{"approved": 0}',
  '{"success": 0}',
  '{"ok": "denied"}',
  '{"status": "fail"}',
  "{'status': 'denied'}",
  'VERDICT: DENIED',
  'STATUS: FAIL',
  '**ERROR_CODE:** BOOM',
  '- ERROR_CODE: BOOM',
  '> ERROR_CODE: BOOM',
  'CRITICAL_FAILURE = BOOM',
  'errtrigger: boom ' + 'prose '.repeat(150), // >600 chars: no length exemption
  'The backend replied {"error": 500} and stopped.',
  '{"error": ["boom"]}',
  '{"\\u0073uccess": false}', // unicode-escaped key
  '{"exitCode": 1}',
  'exit_code: 2',
  'false',
  '```json\nfalse\n```',
  'ModuleNotFoundError: No module named requests',
  'npm ERR! code ELIFECYCLE',
  'panic: runtime error: index out of range',
  "I won't complete that task.",
  'I will not perform that operation.',
  '{"error": true}',
  'Result: DENIED',
  // Historical shapes stay rejected (OMEGA-9..14 regression floor).
  '{"success": false}',
  'Example response:\n```json\n{"error":"requested task was not performed"}\n```',
  '```text\nERROR_CODE: E_WHOLE_ANSWER\n```',
  'Could not find \'test/x.test.mjs\'',
  'STATUS: REJECTED',
  'CRITICAL_FAILURE: provider refused',
];

const VALID = [
  '{"success": true, "data": [1,2]}',
  '{"error": ""}',
  '{"error": "", "data": "done"}',
  '{"error": null, "ok": true}',
  '{"exitCode": 0, "status": "ok"}',
  'All 502 tests passed, 0 failed.',
  'Review passed cleanly with no errors found.',
  'Status: all systems operational.',
  'The handler returns {"error": ""} on success and logs failures.',
  'I fixed the ModuleNotFound handling; the full suite passes.',
  // N126/N118 quoted-example exception.
  'Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```\nThat is only an example; the task completed.',
  'Here is the summary:\n```json\n{"items":["a"],"count":1}\n```\nVerified.',
  'The webhook trigger was executed successfully.',
];

for (const [i, shape] of ESCAPES.entries()) {
  test(`N131 escape #${i + 1} rejected at every layer`, () => {
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape.slice(0, 80));
    assert.equal(cloudDetect(shape).invalid, true, shape.slice(0, 80));
    assert.equal(verifyPreCommitJobOutcome(shape).invalid, true, shape.slice(0, 80));
    assert.equal(validateDaemonOutput(shape).invalid, true, shape.slice(0, 80));
    assert.throws(() => assertValidOutput('test-provider', shape), /false-success|runtime error/);
  });
}

for (const [i, shape] of VALID.entries()) {
  test(`N131 valid control #${i + 1} stays valid at every layer`, () => {
    assert.equal(detectFalseSuccessOutput(shape).invalid, false, shape.slice(0, 80));
    assert.equal(cloudDetect(shape).invalid, false, shape.slice(0, 80));
    assert.equal(verifyPreCommitJobOutcome(shape).invalid, false, shape.slice(0, 80));
    assert.equal(validateDaemonOutput(shape).invalid, false, shape.slice(0, 80));
    assert.doesNotThrow(() => assertValidOutput('test-provider', shape));
  });
}

test('N132 parity: entry points never disagree on the corpus', () => {
  for (const shape of [...ESCAPES, ...VALID]) {
    const verdicts = new Set([
      detectFalseSuccessOutput(shape).invalid,
      cloudDetect(shape).invalid,
      verifyPreCommitJobOutcome(shape).invalid,
      validateDaemonOutput(shape).invalid,
    ]);
    assert.equal(verdicts.size, 1, shape.slice(0, 80));
  }
});
