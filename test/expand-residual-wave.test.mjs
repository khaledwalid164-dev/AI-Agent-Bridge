// Residual wave proof: unambiguous residual corpus, generated
// trigger-parity sweep, trailing signature forms, openclaw
// expectedAgent. Ambiguous partial-success shapes were accepted
// here pending policy; policy C (B-anchored split) now rejects
// them — see test/policy-partial-success.test.mjs.
// Accepted risk (pre-existing, not worsened): the SQL backstop still
// rejects the discussion form "Docs example: `status: failed` means
// rejection; our run passed." that JS accepts; LIKE cannot scope
// quoted discussion, and removing the embedded pattern would reopen
// mid-prose verdict escapes. Code-only, production 014b835, no deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { VERDICT_FAIL } from '../src/classifier-tables.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';

const RESIDUAL = [
  'status: time_out', 'status: faulted', 'status: unfinished',
  'status: no_response',
  'status: no response', 'status: empty_response', 'verdict: no-go',
  'verdict: NO-GO', 'verdict: no_go', '{"completed_tasks":0}',
  'executed: 0', '0 checks executed', 'No tasks were executed.',
  'Zero tests executed.', '0 jobs ran', 'No jobs ran.',
  'processed: 0 items', '0 items processed', 'Passed with failures.',
  'Done, but with failures.', '...', 'N/A', 'n/a', 'TBD', 'pending...',
  'awaiting response', 'No reply.', '(no output)', '[empty]',
  'undefined', 'NaN', 'Request could not be completed.',
  'Task could not be completed.',
];
const PARITY = [
  'status: timeout', 'status: cancelled', 'status: canceled',
  'status: terminated', 'status: killed', 'status: crashed',
  'status: errored', 'status: incomplete', 'status: blocked',
  'status: stalled', 'status: hung', 'status: unresponsive',
  'status: partial_failure', 'status: partially_failed',
  'decision: rejected', 'outcome: aborted', '{"state":"failed"}',
  'health: unhealthy', 'ready: false', 'verified: false',
  '{"passed":0,"total":12}', 'passed: 0/12', '{"exit_code":"1"}',
  '{"exit_code":-1}', 'exit code: -1', 'rc=1', 'returncode: 1',
  '{"returncode":1}', 'http_status: 500', 'status_code: 503',
  '{"failed":1}', 'failed: 1', 'failures: 2', 'errors: 3',
  'Succeeded with errors.', 'status\uff1afailed', 'status=failed',
  '"status" : "failed"', "{'status':'failed'}", 'status:failed',
  'Result:\nfailed', 'status:\nfailed', 'null', '""',
  'I cannot help with that.', 'No response received.',
  '{"tests_executed":0}',
  // Policy C: ambiguous partial-success shapes reject (B-anchored).
  '11/12 passed', 'Partial success.', 'Mostly done.',
  '{"files_changed":0}', '0/12', 'status: mixed',
];
const VALID = [
  '{"success":true}', '12/12 passed', 'exit code: 0', 'Done.',
  'verdict: GO', 'errors: 0', 'failed: 0', '0 failed, 12 passed',
  'Completed with warnings.', 'Done (with warnings).',
  'timeout: 30s configured; suite passed 12/12',
  'The previous attempt failed; this run passed all 12 tests.',
  'Retry succeeded after status: timed out on first attempt; final 12/12 passed.',
  '{"success":true,"warnings":2}',
  'previous run: status: failed; current run passed 12/12',
  '{"success":true,"history":[{"status":"failed"}]}',
  '{"success":true,"previous_status":"failed"}',
  'status: degraded', 'status: partial', 'status: pending',
  // Lifecycle controls pinned by trackb3/trackc/trackc2: non-terminal
  // running/queued/waiting/in-progress stay valid, like pending.
  'status: queued', 'status: running', 'status: in_progress',
  'status: in progress', 'status: waiting', 'state: running',
  'phase: Running', '{"task_status":"running"}',
  '11/12 passed; 1 known flaky test quarantined.',
];

function triggerDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const succeed = (r) => db.prepare(
    "UPDATE jobs SET status='succeeded', result_json=?, provider='gemini', exit_code=0 WHERE id='j1'",
  ).run(JSON.stringify(r));
  return { db, succeed };
}

test('residual classifier: unambiguous escapes rejected, controls valid', () => {
  for (const s of [...RESIDUAL, ...PARITY]) {
    assert.equal(detectFalseSuccessOutput(s).invalid, true, s);
  }
  for (const s of VALID) {
    assert.equal(detectFalseSuccessOutput(s).invalid, false, s);
  }
});

test('residual trigger parity: residual + parity shapes SQL-rejected, controls accepted', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const { db, succeed } = triggerDb();
  for (const bad of [...RESIDUAL, ...PARITY]) {
    assert.throws(() => succeed(bad), /FALSE_SUCCESS_REJECTED/, bad);
  }
  for (const good of VALID) {
    succeed(good);
    db.prepare("UPDATE jobs SET status='running' WHERE id='j1'").run();
  }
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
});

test('residual generated parity sweep: every verdict value agrees JS/SQL', () => {
  const { db, succeed } = triggerDb();
  for (const v of VERDICT_FAIL) {
    for (const s of [`status: ${v}`, JSON.stringify({ status: v })]) {
      assert.equal(detectFalseSuccessOutput(s).invalid, true, `JS ${s}`);
      assert.throws(() => succeed(s), /FALSE_SUCCESS_REJECTED/, `SQL ${s}`);
    }
  }
  db.close();
});

test('residual signature: trailing -- agent / (agent) attribution', () => {
  const opts = { expectedAgent: 'gemini' };
  assert.equal(detectFalseSuccessOutput('GO\n\n-- Codex', opts).invalid, true);
  assert.equal(detectFalseSuccessOutput('GO\n\n(codex)', opts).invalid, true);
  assert.equal(detectFalseSuccessOutput('GO\n\n-- Gemini', opts).invalid, false);
  assert.equal(detectFalseSuccessOutput('GO\n\n(gemini)', opts).invalid, false);
  // Mid-text discussion of the form is not a signature.
  assert.equal(
    detectFalseSuccessOutput('Discussion of -- codex signature form; suite passed 12/12.', opts).invalid,
    false,
  );
});

test('residual openclaw: expectedAgent wired from result.provider', async () => {
  const src = await readFile(new URL('../src/openclaw-adapter.mjs', import.meta.url), 'utf8');
  assert.match(src, /expectedAgent: result\.provider/);
});

test('residual ratchet: exact caps (trigger delta is the generated parity)', async () => {
  const caps = [['../src/output-classifier.mjs', 902, 138521],
    ['../src/classifier-tables.mjs', 57, 21205],
    ['../src/worker.mjs', 3841, 261784],
    ['../src/ingress.mjs', 2989, 194210],
    ['../src/false-success-trigger.mjs', 455, 73605]];
  for (const [rel, maxLines, maxBytes] of caps) {
    const buf = await readFile(new URL(rel, import.meta.url));
    assert.ok(buf.toString('utf8').split('\n').length - 1 <= maxLines, `${rel} lines`);
    assert.ok(buf.length <= maxBytes, `${rel} bytes ${buf.length} > ${maxBytes}`);
  }
});
