// Wave 10-C regression tests: CR-08 (nested JSON in prose), CR-09 (history
// object unwrapping), CR-10 (TAP SQL trigger per-line TODO/SKIP + 1..0),
// and CR-14 (mid-line non-zero exit phrases), plus ratchet verification.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { detectFalseSuccessOutput, PROSE_RUNTIME_FAILURE_RE, validateProviderOutput } from '../src/output-classifier.mjs';
import { canonicalizeShapes } from '../src/output-normalize.mjs';
import { FALSE_SUCCESS_TRIGGER_MARKER, FALSE_SUCCESS_TRIGGER_STATEMENTS } from '../src/false-success-trigger.mjs';

function makeJobsDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)');
  for (const stmt of FALSE_SUCCESS_TRIGGER_STATEMENTS) db.exec(stmt);
  return db;
}

function trySucceed(db, id, resultValue) {
  db.prepare('INSERT INTO jobs VALUES (?, ?, ?, NULL, ?, 0)').run(id, 'running', '', 'codex');
  try {
    db.prepare('UPDATE jobs SET status=?, result_json=? WHERE id=?').run(
      'succeeded',
      typeof resultValue === 'string' ? JSON.stringify(resultValue) : JSON.stringify(resultValue),
      id,
    );
    return { blocked: false };
  } catch (err) {
    return { blocked: String(err.message).includes('FALSE_SUCCESS_REJECTED'), err: err.message };
  }
}

test('CR-08: mid-prose nested JSON failure envelopes are caught; passing/history controls stay valid', () => {
  for (const bad of [
    'Here is the result: {"ok": false}',
    'Here is the result: {"success": false}',
    'The check finished, result: {"ok": false}',
    'Summary result: {"success": false}',
    'Saw status: {"ok": false}',
    'See outcome: {"success": false}',
    'Output result: {"status": "failed"}',
    'Output result: {"result": "failed"}',
    'prefix {"a":{"status":"failed"}} suffix',
    'prefix {"status":{"result":"failed"}} suffix',
    'Done with result: {"ok": false, "x": 1}',
    'Check state: {"error": "boom"}',
    'Multi-level result: {"a": 1, "b": {"ok": false}}',
    'Array wrapped result: [{"ok": false}]',
    'Equal sign result: {ok=false}',
  ]) {
    assert.equal(detectFalseSuccessOutput(bad).invalid, true, `expected invalid: ${bad}`);
  }

  for (const good of [
    'Here is the result: {"ok": true}',
    'Summary result: {"success": true, "count": 3}',
    'Output result: {"status": "succeeded"}',
    'Here is the result: {"ok": true, "history": {"ok": false}}',
    'Here is the result: {"ok": true, "previous": {"success": false}}',
    'Mid-prose result: "ok" with passing summary.',
    'The docs discuss result: "false alarms are excluded" cleanly.',
  ]) {
    assert.equal(detectFalseSuccessOutput(good).invalid, false, `expected valid: ${good}`);
  }
});

test('CR-09: canonicalizeShapes never promotes nested history fields across commas', () => {
  const historyCases = [
    JSON.stringify({ history: { status: 'ok', exit_code: 1 } }),
    JSON.stringify({ status: 'ok', history: { status: 'ok', exit_code: 1 } }),
    JSON.stringify({ previous: { result: 'ok', exit_code: 1 } }),
    JSON.stringify({ prior: { state: 'ok', error: 'old failure' } }),
    JSON.stringify({ last_run: { status: 'ok', exit_code: 1 } }),
    JSON.stringify({ data: { status: 'ok', history: { exit_code: 1 } } }),
  ];
  for (const input of historyCases) {
    const out = canonicalizeShapes(input);
    assert.equal(out, input, `multi-key object must not be unwrapped: ${input}`);
    assert.equal(detectFalseSuccessOutput(input).invalid, false, `history must not fail current run: ${input}`);
  }

  // Single-key wrapper unwrapping still works for both failure and passing values.
  assert.equal(canonicalizeShapes('{"status":{"value":"failed"}}'), '{"status": "failed"}');
  assert.equal(canonicalizeShapes('{"success":{"value":false}}'), '{"success": false}');
  assert.equal(canonicalizeShapes('{"x":{"value":"ok, still ok"}}'), '{"x": "ok, still ok"}');
  assert.equal(canonicalizeShapes('wrap: {value: ok}'), 'wrap: ok');
  assert.equal(detectFalseSuccessOutput('{"status":{"value":"failed"}}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"success":{"value":false}}').invalid, true);
  assert.equal(detectFalseSuccessOutput('{"status":{"value":"ok"}}').invalid, false);
  // Real current failure beside clean history is still rejected.
  assert.equal(
    detectFalseSuccessOutput(JSON.stringify({ status: 'ok', exit_code: 1, history: { status: 'ok', exit_code: 0 } })).invalid,
    true,
  );
});

test('CR-10: SQLite trigger scopes # todo/# skip per line and rejects zero-plan 1..0', () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  const db = makeJobsDb();

  const mustBlock = [
    'TAP version 13\n1..2\nok 1 - a # skip reason\nnot ok 2 - real failure',
    'TAP version 13\n1..2\nok 1 - a # todo later\nnot ok 2 - real failure',
    'TAP version 13\n1..2\nnot ok 1 - known # TODO later\nnot ok 2 - real failure',
    'TAP version 13\n1..2\nok 1 - a\n# fail 1\n# todo 1',
    'TAP version 13\n1..2\nok 1 - a # skip\nBail out! crash',
    'TAP version 13\n1..2\nok 1 - a # skip\n# failures 2',
    'TAP version 13\n1..1\nnot ok 1 - errtrigger # todoist',
    'TAP version 13\n1..0',
    'TAP version 13\n1..0\n# tests 0',
    'ok 1 - a\n    not ok 2 - nested subtest\nok 3 - b # skip',
  ];
  for (const [i, tap] of mustBlock.entries()) {
    assert.equal(trySucceed(db, `blk-${i}`, tap).blocked, true, `SQL must block: ${tap.replace(/\n/g, '\\n')}`);
    assert.equal(detectFalseSuccessOutput(tap).invalid, true, `JS must reject: ${tap.replace(/\n/g, '\\n')}`);
  }

  const mustAllow = [
    'TAP version 13\n1..2\nok 1 - a\nnot ok 2 - b # TODO flaky',
    'TAP version 13\n1..1\nnot ok 1 - x # SKIP not ready',
    'TAP version 13\n1..2\nnot ok 1 - x # TODO known\nnot ok 2 - y # SKIP platform',
    'TAP version 13\n1..0 # SKIP no tests for this platform',
    '1..0 # SKIP no tests',
    'TAP version 13\n1..2\nok 1 - a\nok 2 - b',
    'The TAP format uses not ok lines to report failures; our suite passes.',
  ];
  for (const [i, tap] of mustAllow.entries()) {
    assert.equal(trySucceed(db, `ok-${i}`, tap).blocked, false, `SQL must allow: ${tap.replace(/\n/g, '\\n')}`);
    assert.equal(detectFalseSuccessOutput(tap).invalid, false, `JS must allow: ${tap.replace(/\n/g, '\\n')}`);
  }
});

test('CR-14: mid-line non-zero exit phrases classify as runtime failure without zero-exit false positives', () => {
  for (const bad of [
    'The command finished with exit code 1.',
    'Build finished with exit code 2',
    'Job finished with exit code 137.',
    'Task exited with exit code 1.',
    'Step completed with exit code 1.',
    'Process ended with exit status 127.',
    'Run finished with exit code -1.',
    'Worker stopped with exit code 01.',
    'Command terminated with status 143.',
  ]) {
    assert.equal(PROSE_RUNTIME_FAILURE_RE.test(bad), true, `PROSE_RUNTIME_FAILURE_RE must match: ${bad}`);
    assert.equal(detectFalseSuccessOutput(bad).invalid, true, `classifier must reject: ${bad}`);
    assert.equal(validateProviderOutput(bad).invalid, true, `validateProviderOutput must reject: ${bad}`);
  }

  for (const good of [
    'The command finished with exit code 0.',
    'The build finished with exit code 0',
    'Step completed with exit status 0.',
    'Process exited with code 0 and produced all outputs.',
    'Task finished cleanly with zero errors.',
  ]) {
    assert.equal(PROSE_RUNTIME_FAILURE_RE.test(good), false, `PROSE_RUNTIME_FAILURE_RE must not match: ${good}`);
    assert.equal(detectFalseSuccessOutput(good).invalid, false, `classifier must allow: ${good}`);
  }
});

test('Wave 10-C ratchets: modified monoliths remain strictly within LF line and byte caps', () => {
  const caps = [
    ['../src/output-classifier.mjs', 902, 138521],
    ['../src/output-normalize.mjs', 153, 11327],
    ['../src/false-success-trigger.mjs', 455, 73605],
  ];
  for (const [rel, maxLines, maxBytes] of caps) {
    const raw = readFileSync(new URL(rel, import.meta.url), 'utf8');
    const lf = raw.replace(/\r\n/g, '\n');
    const lines = lf.split('\n').length - 1;
    const bytes = Buffer.byteLength(lf, 'utf8');
    assert.ok(lines <= maxLines, `${rel} LF lines ${lines} > ${maxLines}`);
    assert.ok(bytes <= maxBytes, `${rel} LF bytes ${bytes} > ${maxBytes}`);
  }
});
