// Partial-success policy C (owner-delegated, B-anchored split):
// every ambiguous partial shape rejects as false-success; the split
// is anchoring scope only, so explained fractions, explicit no-op
// success, history-scoped mixed, and lifecycle partial/degraded
// stay valid. Telemetry is the reason enum + non-enumerable
// partial_success_shape: shape class only, never output content.
// Code-only, production 014b835, no deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { detectFalseSuccessOutput, PARTIAL_SUCCESS_SHAPES } from '../src/output-classifier.mjs';
import { FALSE_SUCCESS_TRIGGER_SQL, FALSE_SUCCESS_TRIGGER_MARKER } from '../src/false-success-trigger.mjs';

function triggerDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT, result_json TEXT, last_error TEXT, provider TEXT, exit_code INTEGER)`);
  db.exec(FALSE_SUCCESS_TRIGGER_SQL);
  db.prepare("INSERT INTO jobs VALUES ('j1','running',NULL,NULL,NULL,NULL)").run();
  const sqlInvalid = (s) => {
    try {
      db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='gemini', exit_code=0 WHERE id='j1'")
        .run(JSON.stringify(s));
      db.prepare("UPDATE jobs SET status='running' WHERE id='j1'").run();
      return false;
    } catch (err) {
      assert.match(String(err.message), /FALSE_SUCCESS_REJECTED/, s);
      return true;
    }
  };
  return { db, sqlInvalid };
}

function assertParity(sqlInvalid, shape, expectedInvalid) {
  assert.equal(detectFalseSuccessOutput(shape).invalid, expectedInvalid, `JS ${shape}`);
  assert.equal(sqlInvalid(shape), expectedInvalid, `SQL ${shape}`);
}

test('policy C generated sweep: fraction forms agree JS/SQL by arithmetic', () => {
  const { db, sqlInvalid } = triggerDb();
  for (const n of [0, 1, 5, 11, 12, 13]) {
    for (const m of [1, 12]) {
      for (const s of [`${n}/${m} passed`, `${n}/${m} tests passed.`, `passed: ${n}/${m}`,
        `passed:${n}/${m}.`, `passed = ${n}/${m}`, `${n} of ${m} passed`,
        JSON.stringify({ passed: n, total: m })]) {
        assertParity(sqlInvalid, s, n < m);
      }
      // Bare fraction split: only zero numerator rejects; a bare
      // nonzero fraction makes no pass claim and stays valid.
      assertParity(sqlInvalid, `${n}/${m}`, n === 0);
    }
  }
  for (const s of ['11 / 12 passed', '11/ 12 passed', '0 / 12', '0/12.']) {
    assertParity(sqlInvalid, s, true);
  }
  // Malformed fractions are not the shape at either layer.
  for (const s of ['11a/12 passed', '11/12a passed', '1.5/12 passed', '0/0', '0/0 passed']) {
    assertParity(sqlInvalid, s, false);
  }
  // Explained near-miss stays valid: quarantine accounts for the gap.
  assertParity(sqlInvalid, '11/12 passed; 1 known flaky test quarantined.', false);
  db.close();
});

test('policy C prose and zero-delta shapes reject; no-op controls valid', () => {
  const { db, sqlInvalid } = triggerDb();
  for (const s of ['Partial success.', 'partial success', 'PARTIALLY DONE.',
    'partially successful', 'Mostly done.', 'mostly finished', 'mostly complete.']) {
    assertParity(sqlInvalid, s, true);
  }
  for (const s of ['{"files_changed":0}', '{ "files_changed" : 0 }', '{"filesChanged":0}',
    'files_changed: 0', 'files changed = 0']) {
    assertParity(sqlInvalid, s, true);
  }
  // Split controls: explicit success/summary makes zero-delta a
  // legitimate no-op; nonzero delta and embedded claim stay valid.
  for (const s of ['{"files_changed":0,"success":true}',
    '{"files_changed":0,"summary":"already up to date"}', '{"files_changed":1}',
    'Done. {"files_changed":0}', 'mostly passing', 'partially passing']) {
    assertParity(sqlInvalid, s, false);
  }
  db.close();
});

test('policy C mixed verdict rejects in pair/JSON/XML; lifecycle valid', () => {
  const { db, sqlInvalid } = triggerDb();
  for (const key of ['status', 'verdict', 'result', 'outcome', 'state']) {
    assertParity(sqlInvalid, `${key}: mixed`, true);
    assertParity(sqlInvalid, JSON.stringify({ [key]: 'mixed' }), true);
    assertParity(sqlInvalid, `<${key}>mixed</${key}>`, true);
  }
  assertParity(sqlInvalid, 'status:mixed', true);
  assertParity(sqlInvalid, 'result: mixed_results', true);
  assertParity(sqlInvalid, 'status: mixed results', true);
  for (const s of ['status: partial', 'status: degraded', 'status: pending',
    '{"success":true,"history":[{"status":"mixed"}]}']) {
    assertParity(sqlInvalid, s, false);
  }
  db.close();
});

test('policy C telemetry: reason enum + shape only, no content leakage', () => {
  assert.deepEqual(PARTIAL_SUCCESS_SHAPES, ['fraction_passed', 'bare_zero_fraction',
    'partial_success_prose', 'mostly_done', 'zero_files_changed', 'mixed_status']);
  const cases = [['11/12 passed', 'partial_success_fraction_passed', 'fraction_passed'],
    ['0/12', 'partial_success_bare_zero_fraction', 'bare_zero_fraction'],
    ['Partial success.', 'partial_success_partial_success_prose', 'partial_success_prose'],
    ['Mostly done.', 'partial_success_mostly_done', 'mostly_done'],
    ['{"files_changed":0}', 'partial_success_zero_files_changed', 'zero_files_changed'],
    ['status: mixed', 'verdict_mixed', 'mixed_status']];
  for (const [shape, reason, telemetry] of cases) {
    const r = detectFalseSuccessOutput(shape);
    assert.equal(r.invalid, true, shape);
    assert.equal(r.reason, reason, shape);
    assert.equal(r.partial_success_shape, telemetry, shape);
    // Non-enumerable: enumerable result contract is unchanged.
    assert.deepEqual(Object.keys(r).sort(), ['invalid', 'reason'], shape);
  }
  // A secret riding alongside a mixed verdict never reaches the
  // telemetry surface (reason enum + shape class only).
  const secret = 'status: mixed token=SECRETVALUE123';
  const r = detectFalseSuccessOutput(secret);
  assert.equal(r.invalid, true);
  assert.equal(r.partial_success_shape, 'mixed_status');
  assert.ok(!JSON.stringify(r).includes('SECRETVALUE123'));
  assert.ok(!String(r.reason).includes('SECRETVALUE123'));
  assert.equal(detectFalseSuccessOutput('12/12 passed').partial_success_shape, null);
});

test('policy C marker rotation, stamp, exact ratchets', async () => {
  assert.equal(FALSE_SUCCESS_TRIGGER_MARKER, '<status>mixedresults</status>');
  assert.ok(FALSE_SUCCESS_TRIGGER_SQL.includes(FALSE_SUCCESS_TRIGGER_MARKER));
  const worker = await readFile(new URL('../src/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /TRIGGER_SCHEMA_STAMP = 'ctor-schema-v17-workerd-triggers'/);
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
