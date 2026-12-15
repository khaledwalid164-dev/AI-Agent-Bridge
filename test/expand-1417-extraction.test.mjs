// Expand-1417 PR1: classifier verdict/flag tables extracted verbatim
// into src/classifier-tables.mjs (data module) and re-exported by
// output-classifier.mjs. No behavior change; byte ratchet tightened
// downward only (classifier 155140 -> 136723 bytes). Code-only,
// production 014b835 untouched, no deploy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as classifier from '../src/output-classifier.mjs';
import * as tables from '../src/classifier-tables.mjs';

test('1417 extraction: re-exported tables are identical objects', () => {
  for (const name of ['FLAG_KEYS', 'INVERTED_FLAG_KEYS', 'VERDICT_KEYS',
    'FLAG_FALSE', 'ERROR_BAREWORDS', 'PROSE_NOUN_CONTINUATIONS', 'VERDICT_FAIL']) {
    assert.equal(classifier[name], tables[name], name);
    assert.ok(tables[name] instanceof Set && tables[name].size > 0, name);
  }
  assert.ok(tables.VERDICT_FAIL.has('failed'));
  assert.ok(tables.VERDICT_KEYS.has('status'));
  assert.ok(tables.FLAG_FALSE.has('false'));
});

test('1417 extraction: classifier behavior unchanged on controls', () => {
  for (const s of ['status: failed', '{"success":false}', 'status: inconclusive'])
    assert.equal(classifier.detectFalseSuccessOutput(s).invalid, true, s);
  for (const s of ['All tests passed.', '{"success":true}', '{"status":"degraded"}'])
    assert.equal(classifier.detectFalseSuccessOutput(s).invalid, false, s);
});

test('1417 extraction: byte ratchet tightened to new actuals', async () => {
  const caps = [['../src/output-classifier.mjs', 902, 138472],
    ['../src/classifier-tables.mjs', 57, 21205],
    ['../src/worker.mjs', 3815, 259027],
    ['../src/ingress.mjs', 2943, 191648],
    ['../src/false-success-trigger.mjs', 455, 73419]];
  for (const [rel, maxLines, maxBytes] of caps) {
    const buf = await readFile(new URL(rel, import.meta.url));
    assert.ok(buf.toString('utf8').split('\n').length - 1 <= maxLines, `${rel} lines`);
    assert.ok(buf.length <= maxBytes, `${rel} bytes ${buf.length} > ${maxBytes}`);
  }
});
