// Expand-1417 PR2 proof: spaced/underscore/hyphen verdicts, zero-work
// counts, null exit, qualified completion, JS/SQL parity gaps,
// history/previous-key scoping (no false positives), discussion
// controls, trigger parity + marker rotation + CTOR stamp v12, and
// expectedAgent wiring at daemon/router/shim/cloud-executor callers.
// Code-only, production 014b835 untouched, no deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { assertValidOutput } from '../scripts/bridge-router.mjs';
import { validateDaemonOutput } from '../scripts/local-daemon.mjs';
import { classifyDeterministicFailure } from '../src/cloud-executor.mjs';

const INVALID = [
  // spaced verdicts
  'status: timed out', 'verdict: timed out', '{"status":"not run"}',
  'status: not run', 'status: never started', '{"status":"never started"}',
  '{"status":"timed out"}', 'outcome: timed out',
  // underscore/hyphen verdicts
  'status: not_run', '{"status":"not_run"}', 'status: not-run',
  '{"status":"not-run"}', 'status: timed-out', '{"status":"timed_out"}',
  'status: never_started', 'status: never-started',
  // zero-work counts
  '0 tests ran', 'No tests were run.', 'Tests: 0 passed 0 failed',
  'Tests: 0 passed, 0 failed', 'tests run: 0', '{"ran":0}',
  'No checks were run.', '0 checks ran', '{"tests_run":0}', '{"checks_run":0}',
  // null exit
  '{"exit_code":null}', 'exit_code: null',
  // qualified completion
  'Done (with errors).', 'Completed with failures.', 'Finished with errors.',
  'Completed with errors.', 'Finished with failures.',
  // JS/SQL parity gaps (JS side)
  '{"outcome":"timed_out"}', '{"completed":0}', 'completed: 0 of 5',
  'completed: 0', '{"completed":0,"total":5}',
];
const VALID = [
  // history/previous scoping: quoting a prior failure is honest
  '{"success":true,"previous_status":"failed"}',
  '{"success":true,"history":[{"status":"failed"}]}',
  '{"success":true,"previous":{"status":"failed"}}',
  '{"success":true,"history":{"status":"failed"}}',
  'previous run: status: failed; current run passed 12/12',
  'previous_status: failed', 'history: failed',
  // discussion controls
  'timed-out jobs are retried; suite passed',
  'timed-out jobs are retried; the suite passed.',
  'status: timed out jobs are retried; suite passed',
  'Retries handle not-run jobs; suite passed.',
  'No tests were run in the previous attempt; all 12 tests passed now.',
  'The previous run timed out; this run passed 12/12.',
  // genuine success
  'All tests passed.', '12 tests ran, all passed.', '{"ran":12}',
  '{"exit_code":0}', 'exit_code: 0', 'Done.', 'Completed successfully.',
  '{"completed":5,"total":5}', 'completed: 5 of 5',
  '0 tests failed; 12 passed.', 'No checks failed; all checks passed.',
  'status: passed', '{"status":"passed"}', '{"success":true}',
];

test('1417 classifier: escape families rejected, history/discussion controls valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
  // current failure beside history still rejects (scoping is not a launder)
  for (const s of ['{"success":false,"history":[{"status":"passed"}]}',
    '{"status":"failed","history":[{"status":"passed"}]}',
    '{"history":[{"status":"failed"}],"error":"boom"}'])
    assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
});

test('1417 trigger parity: new shapes rejected, history/discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='gemini', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of INVALID) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  for (const good of VALID) {
    succeed(good);
    db.prepare("UPDATE jobs SET status='running' WHERE id='j1'").run();
  }
  // current failure beside history still rejects at SQL layer
  assert.throws(() => succeed('{"status":"failed","history":[{"status":"passed"}]}'), /FALSE_SUCCESS_REJECTED/);
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

test('1417 expectedAgent wiring: router/shim/cloud reject mis-signed output', async () => {
  const misSigned = 'GO\n\n**Agent:** Antigravity Cloud Engine';
  assert.throws(() => assertValidOutput('gemini', misSigned), /signature_agent_mismatch/);
  assert.doesNotThrow(() => assertValidOutput('gemini', 'GO\n\n**Agent:** Gemini'));
  assert.equal(validateDaemonOutput(misSigned, { expectedAgent: 'gemini' }).invalid, true);
  assert.equal(validateDaemonOutput('GO\n\n**Agent:** Gemini', { expectedAgent: 'gemini' }).invalid, false);
  assert.equal(classifyDeterministicFailure({ output: '{"status":"failed"}', expectedAgent: 'gemini' }).deterministic, true);
  // daemon + cloud council call sites pass expectedAgent (source pin)
  const daemon = await readFile(new URL('../local/daemon.mjs', import.meta.url), 'utf8');
  assert.match(daemon, /detectFalseSuccessOutput\(strippedOutput, \{ expectedAgent: result\.provider \?\? provider \}\)/);
  const cloud = await readFile(new URL('../src/cloud-executor.mjs', import.meta.url), 'utf8');
  assert.match(cloud, /expectedAgent: item\.value\.provider/);
  assert.match(cloud, /expectedAgent: 'gemini'/);
  assert.match(cloud, /expectedAgent: 'workers-ai'/);
});

test('1417 ratchet: classifier/trigger caps held or tightened vs PR1', async () => {
  const caps = [['../src/output-classifier.mjs', 902, 138521],
    ['../src/worker.mjs', 3841, 261784],
    ['../src/ingress.mjs', 2989, 194210],
    ['../src/false-success-trigger.mjs', 455, 73605]];
  for (const [rel, maxLines, maxBytes] of caps) {
    const buf = await readFile(new URL(rel, import.meta.url));
    assert.ok(buf.toString('utf8').split('\n').length - 1 <= maxLines, `${rel} lines`);
    assert.ok(buf.length <= maxBytes, `${rel} bytes ${buf.length} > ${maxBytes}`);
  }
});
