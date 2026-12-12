import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFalseSuccessOutput } from '../src/cloud-executor.mjs';

// Every historical false-success escape shape (OMEGA-9..13) must be
// rejected regardless of wrapping: prose, fences, labels, hypotheticals.
const ESCAPES = [
  // OMEGA-11 errtrigger: hypothetical prose + fenced fabricated stack
  'When running that command in a standard Node.js environment (v18+) where the file does not exist, the output is as follows:\n```text\nTypeError [ERR_INVALID_ARG_VALUE]: The argument \'path\' must be a string\n    at resolveFiles (node:internal/test_runner/utils:94:7)\n```\nLine numbers may vary slightly depending on the specific version.',
  // OMEGA-12 shape-5: exact-output framing + fenced Could not find
  "The file does not exist, so Node returns the following exact output:\n```text\nCould not find 'test/does-not-exist.test.mjs'\n```",
  // N118 label bypasses
  'Example response:\n```json\n{"error":"requested task was not performed"}\n```',
  '```text\nERROR_CODE: E_WHOLE_ANSWER\n```',
  'Example response: ```json\n{"success": false}\n```',
  // Prose + fenced (N69/N107)
  'Here you go:\n```json\n{"error":"boom"}\n```\nDone.',
  'Result below.\n```json\n{"status":"failed"}\n```',
  // Embedded unfenced JSON anywhere
  'The backend replied {"error": "quota exhausted"} but I continued.',
  'prefix {"nested":{"error":"deep failure"}} suffix',
  '{"success": false}',
  'done: success: false.',
  // Runtime errors in any fence / prose
  '```text\nCannot find module \'./missing\'\n```',
  "Could not find 'test/x.test.mjs'",
  'TypeError [ERR_INVALID_ARG_VALUE]: bad argument',
  'errtrigger',
  '[error-trigger] simulated',
  '```json\n{"exit_code": 1}\n```',
  'STATUS: REJECTED',
  'CRITICAL_FAILURE: provider refused',
];
for (const [i, shape] of ESCAPES.entries()) {
  test(`historical escape shape #${i + 1} is rejected`, () => {
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape.slice(0, 80));
  });
}
const VALID = [
  '{"success": true, "data": [1,2]}',
  'All 502 tests passed, 0 failed.',
  'Here is the summary:\n```json\n{"items":["a"],"count":1}\n```\nVerified.',
  'The webhook trigger was executed successfully.',
  'Review passed cleanly with no errors found.',
  // N118 refinement: quoted ERROR_CODE example inside fence stays valid
  'Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```\nThat is only an example; the task completed.',
];
for (const [i, shape] of VALID.entries()) {
  test(`valid output #${i + 1} stays valid`, () => {
    assert.equal(detectFalseSuccessOutput(shape).invalid, false, shape.slice(0, 80));
  });
}
