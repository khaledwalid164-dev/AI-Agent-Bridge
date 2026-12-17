// Expand-2323 proof tests: classifier corpus escapes (dotted bare
// keys, YAML tag/anchor values, space flag keys, markdown-table
// transpose, bare HTTP reason / failure count / exit-status
// statements), trigger parity + marker rotation, monolith
// extraction (ingress-helpers, output-normalize) with lowered
// ratchet caps.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';
import { resolveValidMode, validateTargetAgent, truncateUtf8, escapeSlackMrkdwn } from '../src/ingress-helpers.mjs';
import { canonicalizeShapes } from '../src/output-normalize.mjs';

const INVALID = [
  'result.success: false', 'result.status: failed', 'meta.error: boom',
  'data.ok: false', 'a.success=false', '"result.success": false',
  'success: !!bool false', 'ok: !!bool false', 'status: !!str failed',
  'status: &x failed', 'failed: !!bool true', 'error: !!str boom',
  'success flag: false', 'success flag = false', 'ok flag: false',
  'health check: failed',
  '| success | error |\n| --- | --- |\n| false | boom |',
  '| status | ok |\n|---|---|---|\n| failed | false |',
  'Internal Server Error.', 'service unavailable!', 'Bad Gateway',
  'Gateway Timeout', 'Too Many Requests', 'Forbidden', 'Not Found',
  'Conflict', '2 errors.', '1 failure!', '3 failures',
  'exit status 1', 'return code 1', 'exit code 2',
];
const VALID = [
  'result.success: true', 'success: !!bool true', 'status: !!str passed',
  'success flag: true', 'health check: passed',
  '| success | status |\n|---|---|\n| true | passed |',
  '0 errors', '0 failures', 'no errors', 'exit status 0', 'return code 0',
  'Internal server error handling is documented in the runbook for on-call engineers.',
  'Service unavailable responses should be retried with exponential backoff per the API guide.',
  '2 errors were fixed in this release and all tests now pass successfully in CI.',
  'The function returned 1 item from the cache as expected.',
  'config.timeout: 30', 'server.port: 8080',
];

test('2323 classifier: dotted/YAML/space-flag/table/whole-output escapes', () => {
  for (const s of INVALID) assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of VALID) assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
});

test('2323 trigger parity: new shapes rejected, discussion accepted', async () => {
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
    'result.success: false', 'success: !!bool false', 'status: !!str failed',
    'success flag: false', 'health check: failed',
    '| success | error |\n| --- | --- |\n| false | boom |',
    'Internal Server Error.', 'Service unavailable', 'Bad Gateway',
    '2 errors.', '1 failure!', 'exit status 1', 'return code 1',
    'Compilation failed.',
  ]) assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  succeed('Internal server error handling is documented in the runbook for on-call engineers.');
  succeed('2 errors were fixed in this release and all tests now pass.');
  succeed('result.success: true');
  succeed('exit status 0');
  assert.equal(db.prepare("SELECT status FROM jobs WHERE id='j1'").get().status, 'succeeded');
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

test('2323 monolith extraction: helpers verbatim + lowered ratchet', async () => {
  assert.equal(resolveValidMode(null, 'code'), 'router');
  assert.equal(resolveValidMode('solo', null), 'solo');
  assert.throws(() => resolveValidMode('bogus', null), /Invalid mode/);
  assert.equal(validateTargetAgent('codex'), 'codex');
  assert.throws(() => validateTargetAgent('antigravity'), /Invalid target_agent/);
  assert.equal(truncateUtf8('abcdef', 3), 'abc');
  assert.equal(escapeSlackMrkdwn('<a>&`'), '&lt;a&gt;&amp;\'');
  assert.match(canonicalizeShapes('result.success: false'), /success: false/);
  const lines = async (rel) => (await readFile(new URL(rel, import.meta.url), 'utf8')).split('\n').length - 1;
  assert.ok(await lines('../src/worker.mjs') <= 3841, 'worker ratchet');
  assert.ok(await lines('../src/ingress.mjs') <= 2989, 'ingress ratchet lowered');
  assert.ok(await lines('../src/output-classifier.mjs') <= 902, 'classifier ratchet lowered');
  assert.ok(await lines('../src/ingress-helpers.mjs') <= 215, 'ingress-helpers cap');
  assert.ok(await lines('../src/output-normalize.mjs') <= 153, 'output-normalize cap');
  assert.ok(await lines('../src/mcp.mjs') <= 1020, 'mcp ratchet');
  assert.ok(await lines('../src/oauth-mcp.mjs') <= 1000, 'oauth ratchet');
});
