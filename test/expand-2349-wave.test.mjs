// Expand-2349 proof: did-not-succeed / no-tests-passed / CI-red
// classifier escapes, trigger parity + marker rotation, ratchet held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
const INVALID = ['Did not succeed.','It did not succeed.','The task did not complete.','Did not complete.','Never completed.','Was not completed.','Has not completed.','Not yet completed.','No success.','Errors occurred.','Oops, something went wrong.','Checks failed.','Render failed.','Every test failed.','All checks failed.','No tests passed.','Zero tests passed.','0 tests passed.','None passed.','Nothing passed.','No checks passed.','Build broken.','CI is red.','CI red.','Pipeline is red.','Tests are red.','Suite is red.','Red build.','Broken build.','Failing build.','Build is failing.','Tests are failing.','CI is failing.','Still failing.','Keeps failing.','success: did not succeed','{"success":"did not succeed"}','<success>did not succeed</success>','success: not successful','success: not completed','<success>not successful</success>'];
const VALID = ['Did not succeed at first, but the retry passed.','No tests passed initially; after the fix all pass.','CI is red on the old branch, green on main.','The build is failing on Windows only; Linux passes.','0 tests failed.','All tests passed.','CI is green.','Build succeeded.','No errors.','Errors occurred in the old version and were fixed in this release.'];
test('2349 classifier: did-not/no-pass/red escapes rejected, discussion valid', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});
test('2349 trigger parity: new shapes rejected, discussion accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex', exit_code=0 WHERE id='j1'").run(JSON.stringify(r));
  for (const bad of ['Did not succeed.','Never completed.','No tests passed.','0 tests passed.','CI is red.','Build broken.','Checks failed.','success: did not succeed','{"success":"did not succeed"}','Build unsuccessful.'])
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Did not succeed at first, but the retry passed and all tests are green.');
  succeed('{"success":true}');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});
test('2349 ratchet held: classifier/worker/ingress caps unchanged', async () => {
  const lines = async (rel) => (await readFile(new URL(rel, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet');
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet');
});
