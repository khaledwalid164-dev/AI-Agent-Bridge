// SPEC-1 (a) contract fixtures + (b) seeded properties. Seed recorded:
// mulberry32(20261213). Absent-verdict prose succeeding is the documented
// pre-stage-(c) behaviour, asserted as-is — not a closure claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { validateStructuredVerdict } from '../src/verdict.mjs';

test('SPEC-1(a) verdict contract fixtures replay', () => {
  const dir = new URL('./verdict-contract-fixtures/', import.meta.url);
  const files = readdirSync(dir).filter(f => f.endsWith('.json')).sort();
  assert.ok(files.length >= 10, `fixtures: ${files.length}`);
  for (const f of files) {
    const c = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
    assert.equal(detectFalseSuccessOutput(c.output).invalid, c.expect_invalid, `${c.name} (${f})`);
  }
});

function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('SPEC-1(b) V-02 property: embedded error/success:false never succeeds (seed 20261213)', () => {
  const rand = mulberry32(20261213);
  const markers = ['{"error":"boom"}', '{"success":false}', '{"result":{"error":"down"}}', 'CRITICAL_FAILURE: x'];
  for (let i = 0; i < 200; i += 1) {
    const marker = markers[Math.floor(rand() * markers.length)];
    const wrap = Math.floor(rand() * 3);
    const output = wrap === 0 ? marker
      : wrap === 1 ? '```json\n' + marker + '\n```'
      : 'Report follows. ' + marker;
    assert.equal(detectFalseSuccessOutput(output).invalid, true, `case ${i}: ${output}`);
  }
});

test('SPEC-1 V-03/I1: succeeded without evidence rejected; V-05 malformed never throws', () => {
  assert.equal(validateStructuredVerdict({ verdict_version: 1, status: 'succeeded', evidence: [] }).ok, false);
  for (const bad of [null, 42, 'x', [], { verdict_version: '1', status: 'succeeded' }, { verdict_version: 1, status: 'nope' }]) {
    const r = validateStructuredVerdict(bad);
    assert.equal(r.ok, false);
    assert.ok(r.issues.length >= 1);
  }
});

test('SPEC-1 V-09/I7: replayed verdict for another job/agent never succeeds', () => {
  const out = JSON.stringify({ verdict_version: 1, job_id: 'other', agent: 'codex', status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }] });
  assert.equal(detectFalseSuccessOutput(out, { expectedJobId: 'j1' }).reason, 'structured_verdict_job_mismatch');
  assert.equal(detectFalseSuccessOutput(out, { expectedJobId: 'other', expectedAgent: 'muse' }).reason, 'structured_verdict_agent_mismatch');
  assert.equal(detectFalseSuccessOutput(out, { expectedJobId: 'other', expectedAgent: 'codex' }).invalid, false);
  assert.equal(detectFalseSuccessOutput(out).invalid, false, 'no context = legacy behaviour unchanged');
});

test('SPEC-1 V-10/I2: valid succeeded verdict + error marker in prose still invalid', () => {
  const verdict = JSON.stringify({ verdict_version: 1, status: 'succeeded', evidence: [{ kind: 'commit', ref: 'x' }] });
  assert.equal(detectFalseSuccessOutput('CRITICAL_FAILURE: boom\n' + verdict).invalid, true);
});
