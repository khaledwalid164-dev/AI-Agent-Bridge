import test from 'node:test';
import assert from 'node:assert/strict';
import { detectFalseSuccessOutput, ERROR_TRIGGER_RE } from '../src/cloud-executor.mjs';

test('OMEGA-12 Bug A: {"success": false} in standalone, fenced, or embedded prose is rejected without requiring error key', () => {
  // Standalone JSON payloads
  assert.equal(detectFalseSuccessOutput('{"success": false}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success":false}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success": "false"}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success":"false"}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"foo": 1, "success": false}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success": false, "data": null}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{success: false}').invalid, true);
  assert.equal(detectFalseSuccessOutput('success: false').invalid, true);
  assert.equal(detectFalseSuccessOutput('success: false\n').invalid, true);

  // Cloud fallback prefix wrapping success: false
  assert.equal(detectFalseSuccessOutput('[Cloud fallback: workers-ai] {"success": false}').invalid, true);

  // Fenced block containing success: false
  assert.equal(detectFalseSuccessOutput('```json\n{"success": false}\n```').invalid, true);
  assert.equal(detectFalseSuccessOutput('```json\n{\n  "success": false,\n  "count": 0\n}\n```').invalid, true);
  assert.equal(detectFalseSuccessOutput('```\nsuccess: false\n```').invalid, true);

  // Embedded in prose
  assert.equal(detectFalseSuccessOutput('Task execution finished with: {"success": false}').invalid, true);
  assert.equal(detectFalseSuccessOutput('Response from backend was {"success": false, "code": 500}').invalid, true);
  assert.equal(detectFalseSuccessOutput('Result: success: false.').invalid, true);
  assert.equal(detectFalseSuccessOutput('Operation returned success: false, aborting.').invalid, true);

  // Valid success: true or explanatory texts remain valid
  assert.equal(detectFalseSuccessOutput('{"success": true}').invalid, false);
  assert.equal(detectFalseSuccessOutput('{"success": true, "data": [1, 2]}').invalid, false);
  assert.equal(detectFalseSuccessOutput('```json\n{"success": true}\n```').invalid, false);
  assert.equal(detectFalseSuccessOutput('This was a success: false alarms were eliminated.').invalid, false);
  assert.equal(detectFalseSuccessOutput('The test run was a success: 15 passed, 0 failed.').invalid, false);
});

test('OMEGA-12 Bug B: prose wrapping or preceding fenced code blocks with failure indicators is inspected and rejected', () => {
  // Prose preceding fenced failure block
  const proseBefore1 = 'Here is the execution result:\n```json\n{"status": "failed"}\n```';
  assert.equal(detectFalseSuccessOutput(proseBefore1).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseBefore1).reason, 'verdict_failed');

  const proseBefore2 = 'Task completed with error:\n```json\n{"error": "network timeout"}\n```';
  assert.equal(detectFalseSuccessOutput(proseBefore2).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseBefore2).reason, 'provider_error');

  const proseBefore3 = 'I ran the check:\n```json\n{"ok": false}\n```';
  assert.equal(detectFalseSuccessOutput(proseBefore3).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseBefore3).reason, 'rejected_or_not_ok');

  const proseBefore4 = 'Reviewer verdict:\n```json\n{"approved": false}\n```';
  assert.equal(detectFalseSuccessOutput(proseBefore4).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseBefore4).reason, 'rejected_or_not_ok');

  // Prose following fenced failure block
  const proseAfter1 = '```json\n{"error": "permission denied"}\n```\nPlease grant write access.';
  assert.equal(detectFalseSuccessOutput(proseAfter1).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseAfter1).reason, 'provider_error');

  const proseAfter2 = '```json\n{"status": "failure"}\n```\nExecution could not proceed.';
  assert.equal(detectFalseSuccessOutput(proseAfter2).invalid, true);

  // Prose wrapping fenced failure block
  const proseWrapping = 'Starting run...\n```json\n{"exit_code": 2}\n```\nFinished run.';
  assert.equal(detectFalseSuccessOutput(proseWrapping).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseWrapping).reason, 'nonzero_exit_code');

  // Fenced non-JSON failure block embedded in prose
  const proseNonJson1 = 'Output log:\n```text\nCRITICAL_FAILURE: heap out of memory\n```\nDone.';
  assert.equal(detectFalseSuccessOutput(proseNonJson1).invalid, true);
  assert.equal(detectFalseSuccessOutput(proseNonJson1).reason, 'explicit_error_indicator');

  const proseNonJson2 = 'Check details:\n```text\nSTATUS: REJECTED\n```\nEnd of report.';
  assert.equal(detectFalseSuccessOutput(proseNonJson2).invalid, true);

  // Multiple fenced blocks: one valid, one failed
  const multipleBlocks = 'Setup output:\n```json\n{"result": "OK"}\n```\nExecution output:\n```json\n{"status": "failed"}\n```';
  assert.equal(detectFalseSuccessOutput(multipleBlocks).invalid, true);

  // N118: example labels must NOT bypass the fenced scan
  assert.equal(detectFalseSuccessOutput('Example response:\n```json\n{"error":"requested task was not performed"}\n```').invalid, true);
  assert.equal(detectFalseSuccessOutput('Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```').invalid, false); // N118 refinement
  assert.equal(detectFalseSuccessOutput('```text\nERROR_CODE: E_WHOLE\n```').invalid, true);

  // Valid fenced output wrapped in prose remains valid
  const validProseFenced = 'Here is the summary of items:\n```json\n{"items": ["a", "b"], "count": 2}\n```\nAll items verified.';
  assert.equal(detectFalseSuccessOutput(validProseFenced).invalid, false);
});

test('OMEGA-12 Bug C: short-text errtrigger and error-trigger outputs are cleanly rejected without false positives', () => {
  // Standalone errtrigger variants
  for (const trigger of [
    'errtrigger',
    'ERRTRIGGER',
    'err_trigger',
    'err-trigger',
    'error-trigger',
    'error_trigger',
    'error trigger',
    '[errtrigger]',
    '[error-trigger]',
    'trigger_error',
    'false-success-trigger',
    'false-error-trigger',
  ]) {
    const res = detectFalseSuccessOutput(trigger);
    assert.equal(res.invalid, true, `Expected invalid=true for trigger: "${trigger}"`);
    assert.equal(res.reason, 'explicit_error_indicator', `Expected reason explicit_error_indicator for "${trigger}"`);
  }

  // Cloud fallback prefixed errtrigger
  assert.equal(detectFalseSuccessOutput('[Cloud fallback: workers-ai] errtrigger').invalid, true);
  assert.equal(detectFalseSuccessOutput('[Cloud fallback: gemini] [error-trigger]').invalid, true);

  // errtrigger with colon or short message
  assert.equal(detectFalseSuccessOutput('errtrigger: simulated task failure').invalid, true);
  assert.equal(detectFalseSuccessOutput('error-trigger: failed to initialize container').invalid, true);
  assert.equal(detectFalseSuccessOutput('ERRTRIGGER - pipeline halted').invalid, true);
  assert.equal(detectFalseSuccessOutput('errtrigger\nsimulated error output').invalid, true);

  // Inside fenced block
  assert.equal(detectFalseSuccessOutput('```text\nerrtrigger\n```').invalid, true);
  assert.equal(detectFalseSuccessOutput('Failure:\n```text\n[error-trigger]\n```').invalid, true);

  // Regex export test
  assert.ok(ERROR_TRIGGER_RE instanceof RegExp);

  // Negative tests: ordinary valid replies must NOT trigger false positives
  assert.equal(detectFalseSuccessOutput('Review passed cleanly with no errors found.').invalid, false);
  assert.equal(detectFalseSuccessOutput('I recommend using Aspen for reactor simulation in chemical process engineering.').invalid, false);
  assert.equal(detectFalseSuccessOutput('Database trigger trg_no_false_success_update prevents invalid updates.').invalid, false);
  assert.equal(detectFalseSuccessOutput('The webhook trigger was executed successfully.').invalid, false);
  assert.equal(detectFalseSuccessOutput('I fixed the error trigger in the worker script and verified it.').invalid, false);
  assert.equal(detectFalseSuccessOutput('All unit tests passed with 0 errors.').invalid, false);
  assert.equal(detectFalseSuccessOutput('```bash\n# Simulated test run\necho "test"\n```\nAll unit tests passed.').invalid, false);
});
