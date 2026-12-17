// Expand-0051 proof: terminal-predicate whole-output grammar (subject
// enumeration was the escape root: any new subject + known failure
// predicate passed as success), multiword verdict values, generic
// zero/failing count keys, bare XML inverted/count shapes, refusal kin.
// Trigger parity + marker rotation, ratchet held. Code-only, prod 014b835.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
const INVALID = ['Tests did not pass.','Checks did not pass.',"It didn't work.",'Not working.','It is not working.','Service is not responding.','No response from server.','Server not responding.','Request was rejected.','Access was denied.','Operation was cancelled.','Job was aborted.','Run was terminated.','Process was killed.','Deployment rolled back.','Rollback required.','Needs rollback.','Could not connect.','Cannot connect to database.','Unable to connect.','Network unreachable.','DNS resolution failed.','Certificate expired.','Out of memory.','Disk full.','No space left on device.','500','Internal server error occurred.','Something broke.','Zero passed.','None of the tests passed.','No passing tests.','Result: 0/5 passed','0/5 tests passed','Command failed with exit code 1','npm test failed','Build error.','Compilation error.','Syntax error.','Runtime error.','Stack overflow.','Segfault.','Core dumped.','OOM killed.','Timeout.','Timed out after 30s.','Deadline exceeded.','Rate limited.','Quota exceeded.','Insufficient quota.','Billing required.','Unauthorized access.','Invalid credentials.','Invalid API key.','Model unavailable.','Database down.','Server crashed.','Crash loop.','Health check failed.','Unhealthy.','Partial outage.','Major outage.','Incident ongoing.','Still broken.','Still not working.','Not fixed.','Fix did not work.','Patch failed.','Merge conflict.','Conflicts remain.','CI failed.','Workflow failed.','Checks are failing.','Deploy failed.','Assertion failed.','Snapshot mismatch.','Checksum mismatch.','Signature invalid.','Missing dependency.','Dependency not found.','Module not found.','File not found.','No such file.','Parse error.','Parsing failed.','Encoding error.','success - false','[success] false','(success) false','success... false','success\nfalse','false success','<failed>true</failed>','<errors>3</errors>','status: not ok','result: did not succeed','{"result":"did not succeed"}','{"status":"not ok"}','passed_count: 0','{"passed_count":0}','success_count: 0','failing_tests: 3','{"failing_tests":3}','all_skipped: true','{"all_skipped":true}','tests_run: 0','{"tests_run":0}','checks_run: 0',"I'm unable to help with that.","I don't have access to tools.",'No tools available.','Tool unavailable.','Function call failed.','Tool error.','Provider error.','TLS handshake failed.','Widget frobnicate failed.','Quantum flux unavailable.','Zebra subsystem crashed.'];
const VALID = ['Did not succeed at first, but the retry passed.','No tests passed initially; after the fix all pass.','CI is red on the old branch, green on main.','0 tests failed.','All tests passed.','CI is green.','Build succeeded.','No errors.','Not failed.','0 failed','All 502 tests passed, 0 failed.','The test run was a success: 15 passed, 0 failed.','Fixed the error.','Resolved the timeout.','Error handling is robust.','Failure modes are documented.','Compilation failed earlier; now it passes.','Database down earlier, recovered and healthy now.','Server crashed yesterday but the fix is deployed and verified.','No errors occurred.','Never failed.','All systems operational.','Tests: 42 passed, 0 failed.','status: ok','{"success":true}','{"passed_count":5}','{"failing_tests":0}','{"tests_run":12}','<failed>false</failed>','<errors>0</errors>','success: true','The build is failing on Windows only; Linux passes.','Timeout handling coverage is complete.','Missing dependency handling is documented.','Invalid input handling is documented.','result 0','result 1'];
test('0051 classifier: terminal-predicate/multiword/count/XML escapes rejected, discussion valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});
test('0051 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of ['Tests did not pass.','Checks did not pass.',"It didn't work.",'Not working.','Database down.','Server crashed.','Health check failed.','CI failed.','Tool error.','Disk full.','Out of memory.','Timeout.','Segfault.','Unhealthy.','Not fixed.','Merge conflict.','Crash loop.','Rollback required.','No response from server.','Zero passed.','None of the tests passed.','500','status: not ok','result: did not succeed','passed_count: 0','tests_run: 0','all_skipped: true','<failed>true</failed>','<errors>3</errors>','Widget frobnicate failed.','{"passed_count":0}','{"failing_tests":3}','{"all_skipped":true}','{"tests_run":0}','{"status":"not ok"}','{"result":"did not succeed"}','Did not succeed.','Build unsuccessful.'])
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Compilation failed earlier; now it passes and all tests are green.');
  succeed('0 tests failed.');
  succeed('{"success":true}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});
test('0051 ratchet held: classifier/worker/ingress/normalize caps unchanged', async () => {
  const lines = async (rel) => (await readFile(new URL(rel, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet');
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet');
  assert.ok(await lines('../src/output-normalize.mjs') <= 153, 'output-normalize cap');
});
