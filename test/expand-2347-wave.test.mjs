// Expand-2347 proof tests: unsuccessful-family classifier escapes
// (flag values in JSON/YAML/XML, whole-output unsuccessful /
// failed-to / not-successful / bare-terminal statements), trigger
// parity + marker rotation, ratchet held (classifier 892).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';

const INVALID = [
  'Build unsuccessful.', 'The build was unsuccessful.', 'Execution unsuccessful.',
  'Operation unsuccessful.', 'Request unsuccessful.', 'Unsuccessful.',
  'Attempt failed.', 'All attempts failed.', 'Retry failed.',
  'Retries exhausted.', 'Max retries exceeded.',
  'Failed to complete.', 'Failed to execute.', 'Failed to connect.',
  'Failed to authenticate.', 'Failed to initialize.',
  'Not successful.', 'Not completed.', 'Not done.',
  'Incomplete.', 'Unfinished.', 'Aborted.', 'Cancelled.', 'Canceled.',
  'Terminated.', 'Killed.', 'Crashed.', 'Offline.', 'Unavailable.',
  'Service down.', 'System down.', 'API down.',
  'Server error.', 'Internal error.', 'Unexpected error.',
  'An unexpected error occurred.', 'Unknown error occurred.',
  'Unable to proceed.', 'Cannot proceed.', 'Could not proceed.',
  'It failed.', 'Everything failed.', 'Nothing succeeded.',
  'success: unsuccessful', '{"success":"unsuccessful"}',
  '{"ok":"unsuccessful"}', '{"passed":"unsuccessful"}',
  '{"success":"incomplete"}', '{"completed":"aborted"}',
  '<success>unsuccessful</success>', '<ok>incomplete</ok>',
  '| success | unsuccessful |',
];
const VALID = [
  'The build was successful.', 'All tests passed.', 'Status: successful',
  '{"success":true}', 'success=true', 'Not failed.', 'No errors.',
  '0 errors', '0 failed', 'Exit code 0',
  '2 errors were fixed in this release and all tests now pass.',
  'Compilation failed earlier; now passes.',
  'The failure mode is documented in the runbook.',
  'Build unsuccessful attempts are retried automatically by the pipeline.',
  'Failed to complete the optional step, so the fallback path was used and the job succeeded.',
  'Service down alerts page the on-call engineer within five minutes.',
  'Incomplete data is rejected at ingest; complete records pass validation.',
];

test('2347 classifier: unsuccessful-family escapes rejected, discussion valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('2347 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT,
    last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (result) => db.prepare(
    "UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'",
  ).run(JSON.stringify(result));
  for (const bad of [
    'Build unsuccessful.', 'The build was unsuccessful.', 'Unsuccessful.',
    'Attempt failed.', 'Retries exhausted.', 'Failed to complete.',
    'Failed to connect.', 'Not successful.', 'Incomplete.', 'Aborted.',
    'Cancelled.', 'Service down.', 'Server error.', 'Unable to proceed.',
    'Everything failed.', 'Nothing succeeded.',
    'success: unsuccessful', '{"success":"unsuccessful"}',
    '<success>unsuccessful</success>', 'Internal Server Error.',
  ]) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Build unsuccessful attempts are retried automatically by the pipeline.');
  succeed('The build was successful and all tests passed.');
  succeed('{"success":true}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

test('2347 ratchet held: classifier/worker/ingress caps unchanged', async () => {
  const lines = async (rel) => (await readFile(new URL(rel, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet');
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet');
});
