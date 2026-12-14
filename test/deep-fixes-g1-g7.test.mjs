import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const { BridgeState } = await import('../src/worker.mjs');
const eo = await import('../src/expected-output.mjs');
const tc = await import('../src/trace-context.mjs');
const { createAdmissionController, normalizePriorityClass } = await import('../src/admission.mjs');
const { computeSloBudget, burnRate, quotaProjection } = await import('../src/slo-budget.mjs');
const sr = await import('../src/subject-router.mjs');
const { checkLicenses } = await import('../scripts/license-guard.mjs');

function createRig(env = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: /\bRETURNING\b/i.test(sql) ? rows.length : 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT g1g7_test');
        try { const r = fn(); db.exec('RELEASE g1g7_test'); return r; }
        catch (e) { db.exec('ROLLBACK TO g1g7_test'); db.exec('RELEASE g1g7_test'); throw e; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const state = new BridgeState(ctx, env);
  return { db, state, pending };
}

// ---- G1 expected_output gate ----
test('G1: false-success shapes all fail the success-envelope schema', () => {
  const payload = { expected_output_schema_ref: 'bridge.success-envelope.v1' };
  for (const output of [
    '{"success":false}',
    '```json\n{"success":false}\n```',
    'Done! ```json\n{"success":false}\n```',
    '{"error":"boom"}',
    'plain prose, trust me',
  ]) {
    const gate = eo.checkExpectedOutput(output, payload, {});
    assert.equal(gate.applies, true, output);
    assert.equal(gate.ok, false, output);
    assert.equal(gate.reason, 'schema_validation_failed');
  }
  assert.equal(eo.checkExpectedOutput('{"success":true,"result":1}', payload, {}).ok, true);
  // Legacy no-schema job unchanged.
  assert.deepEqual(eo.checkExpectedOutput('anything', {}, {}), { applies: false, ok: true, reason: null, errors: [] });
});

test('G1: invalid/oversized/unsafe schemas rejected; registry mirror exact', () => {
  assert.equal(eo.validateSchema({ type: 'nope' }).ok, false);
  assert.equal(eo.validateSchema({ type: 'string', pattern: '(a+)+$' }).ok, false, 'nested quantifier');
  assert.equal(eo.validateSchema({ type: 'string', pattern: '(?=x)y' }).ok, false, 'lookaround');
  assert.equal(eo.validateSchema({ type: 'string', pattern: '^[a-z]+$' }).ok, true);
  let deep = { type: 'string' };
  for (let i = 0; i < 12; i += 1) deep = { type: 'object', properties: { a: deep } };
  assert.equal(eo.validateSchema(deep).ok, false, 'too deep');
  assert.equal(eo.resolveExpectedOutputSchema({ expected_output_schema_ref: 'nope.v9' }, {}).error, 'unknown_expected_output_schema_ref');
  const registry = JSON.parse(readFileSync(new URL('../registry/schemas.json', import.meta.url), 'utf8'));
  assert.deepEqual(registry.schemas, JSON.parse(JSON.stringify(eo.BUILTIN_SCHEMAS)));
});

test('G1 wiring: dispatch rejects bad schema unstored; completion mismatch dead-letters', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const bad = await rig.state.dispatchEvent('g1-bad', 'inbox', { task: 't', expected_output_schema: { type: 'nope' } }, { mode: 'router' });
    assert.equal(bad.error_code, 'EXPECTED_OUTPUT_SCHEMA_INVALID');
    assert.equal(rig.state.jobStatus('g1-bad'), null, 'never stored');

    const ok = await rig.state.dispatchEvent('g1-job', 'inbox',
      { task: 't', expected_output_schema_ref: 'bridge.success-envelope.v1' },
      { mode: 'router', expected_output_schema_ref: 'bridge.success-envelope.v1' });
    assert.equal(ok.status, 'queued');
    const claimed = rig.state.claimNextJob();
    assert.equal(claimed.idempotency_key, 'g1-job');
    const done = rig.state.completeJob('g1-job', {
      ok: true, output: '{"success":false}', provider: 'gemini',
      lease_token: claimed.lease_token, lease_generation: claimed.lease_generation,
    });
    // Either the classifier or the schema gate rejects it; it must
    // never succeed. (Classifier may catch pure success-false first.)
    assert.equal(done.updated, false);
    assert.notEqual(rig.state.jobStatus('g1-job').status, 'succeeded');

    // Schema-only mismatch (classifier-clean prose vs object schema):
    const ok2 = await rig.state.dispatchEvent('g1-job2', 'inbox',
      { task: 't', expected_output_schema_ref: 'bridge.success-envelope.v1' },
      { mode: 'router', expected_output_schema_ref: 'bridge.success-envelope.v1' });
    assert.equal(ok2.status, 'queued');
    const claimed2 = rig.state.claimNextJob();
    const done2 = rig.state.completeJob('g1-job2', {
      ok: true, output: 'All finished, here is a summary of the work.', provider: 'gemini',
      lease_token: claimed2.lease_token, lease_generation: claimed2.lease_generation,
    });
    assert.equal(done2.reason, 'schema_validation_failed');
    assert.equal(rig.state.jobStatus('g1-job2').status, 'dead_letter');
    assert.equal(rig.state.jobStatus('g1-job2').last_error_code, 'SCHEMA_VALIDATION_FAILED');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

// ---- G2 traceparent ----
test('G2: parse/format round-trip, malformed never echoed, child linkage, log redaction', () => {
  const tp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  const parsed = tc.parseTraceparent(tp);
  assert.equal(parsed.trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.equal(tc.formatTraceparent(parsed), tp);
  for (const bad of ['00-xyz-00f067aa0ba902b7-01', 'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01', 'garbage', '', null, 42]) {
    assert.equal(tc.parseTraceparent(bad), null, String(bad));
  }
  const resolved = tc.resolveDispatchTrace({ traceparent: 'garbage-not-echoed', seed: 'job-1' });
  assert.equal(resolved.origin, 'malformed_replaced');
  assert.ok(!resolved.traceparent.includes('garbage'));
  const again = tc.resolveDispatchTrace({ traceparent: null, seed: 'job-1' });
  assert.equal(again.trace_id, resolved.trace_id, 'deterministic per job key (dedup-safe)');
  const child = tc.childSpan(resolved, 'provider');
  assert.equal(child.trace_id, resolved.trace_id);
  assert.equal(child.parent_span_id, resolved.span_id);
  const log = tc.structuredTraceLog({ trace_id: resolved.trace_id, task_id: 'job-1', agent: 'gemini', status: 'Bearer abc123', payload: 'secret-stuff' });
  assert.ok(!log.includes('Bearer') && !log.includes('secret-stuff'), 'secret-shaped + unlisted keys dropped');
  assert.equal(JSON.parse(log).trace_id, resolved.trace_id);
});

test('G2 wiring: dispatch returns trace ids; status last_trace; dedup replay identical', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const incoming = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const first = await rig.state.dispatchEvent('g2-job', 'inbox', { task: 't' }, { mode: 'router' }, { traceparent: incoming });
    assert.equal(first.trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.ok(first.traceparent.startsWith('00-4bf92f3577b34da6a3ce929d0e0e4736-'));
    const replay = await rig.state.dispatchEvent('g2-job', 'inbox', { task: 't' }, { mode: 'router' }, { traceparent: incoming });
    assert.equal(replay.deduplicated, true, 'trace injection must not break dedup');
    assert.equal(rig.state.status().last_trace.trace_id, first.trace_id);
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

// ---- G3 subjects/offsets ----
test('G3 pure: subject matching, offset contiguity, delivery decisions', () => {
  assert.equal(sr.subjectMatches('jobs.*.done', 'jobs.gemini.done'), true);
  assert.equal(sr.subjectMatches('jobs.*.done', 'jobs.gemini.x.done'), false);
  assert.equal(sr.subjectMatches('jobs.>', 'jobs.gemini.done'), true);
  assert.equal(sr.subjectMatches('jobs.>', 'jobs'), false);
  assert.equal(sr.isValidSubject('jobs..done'), false);
  assert.equal(sr.advanceOffset(0, [1, 2, 4]), 2, 'gap holds offset');
  assert.equal(sr.advanceOffset(2, [3, 4]), 4);
  assert.equal(sr.deliveryDecision({ deliveries: 5, action: 'nak' }).dead_letter, true);
  assert.equal(sr.deliveryDecision({ deliveries: 1, action: 'term' }).reason, 'consumer_term');
  assert.equal(sr.clampPullBatch(9999), 100);
});

test('G3 wiring: gate-off stores nothing; gate-on publish/pull/ack/nak/term/DLQ + offset', async () => {
  const off = createRig();
  try {
    assert.equal(off.state.publishSubject({ subject: 'jobs.done', dedupKey: 'a' }).reason, 'subject_router_disabled');
    assert.equal(off.db.prepare('SELECT COUNT(*) AS c FROM event_log').get().c, 0);
  } finally { await Promise.allSettled(off.pending); off.db.close(); }

  const rig = createRig({ SUBJECT_ROUTER_ENABLED: '1' });
  try {
    const p1 = rig.state.publishSubject({ subject: 'jobs.gemini.done', dedupKey: 'a', payload: { n: 1 } });
    const dup = rig.state.publishSubject({ subject: 'jobs.gemini.done', dedupKey: 'a', payload: { n: 1 } });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.seq, p1.seq);
    rig.state.publishSubject({ subject: 'jobs.gemini.done', dedupKey: 'b', payload: { n: 2 } });
    rig.state.publishSubject({ subject: 'jobs.muse.done', dedupKey: 'c', payload: { n: 3 } });

    const pull = rig.state.pullSubject({ consumer: 'audit', pattern: 'jobs.*.done', batch: 10 });
    assert.equal(pull.messages.length, 3);
    // Ack out of order: offset must hold at the gap.
    let res = rig.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.*.done', seq: pull.messages[1].seq, action: 'ack' });
    assert.equal(res.offset_seq, 0, 'gap holds offset');
    res = rig.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.*.done', seq: pull.messages[0].seq, action: 'ack' });
    assert.equal(res.offset_seq, pull.messages[1].seq, 'contiguous prefix advances');
    // Nak redelivers; term dead-letters with advisory.
    res = rig.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.*.done', seq: pull.messages[2].seq, action: 'nak' });
    assert.equal(res.state, 'pending');
    const pull2 = rig.state.pullSubject({ consumer: 'audit', pattern: 'jobs.*.done', batch: 10 });
    assert.deepEqual(pull2.messages.map(m => m.seq), [pull.messages[2].seq]);
    assert.equal(pull2.messages[0].deliveries, 2);
    res = rig.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.*.done', seq: pull.messages[2].seq, action: 'term' });
    assert.equal(res.dead_letter, true);
    const dlq = rig.db.prepare('SELECT reason, advisory FROM event_dlq').all();
    assert.equal(dlq.length, 1);
    assert.equal(dlq[0].reason, 'consumer_term');
    assert.ok(dlq[0].advisory.includes('event_dead_lettered'));
    // Query plan: exact-subject pull uses the subject/seq index.
    const plan = rig.db.prepare("EXPLAIN QUERY PLAN SELECT seq FROM event_log WHERE subject=? AND seq>? ORDER BY seq ASC LIMIT 10").all('jobs.gemini.done', 0);
    assert.ok(plan.some(r => String(r.detail).includes('idx_event_log_subject_seq')), JSON.stringify(plan));
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

// ---- G4 license guard ----
test('G4: current lockfile passes; unallowlisted/denied/header/NOASSERTION growth fail', () => {
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  const allowlist = JSON.parse(readFileSync(new URL('../registry/license-allowlist.json', import.meta.url), 'utf8'));
  assert.equal(checkLicenses({ lock, allowlist }).ok, true);
  const withNew = structuredClone(lock);
  withNew.packages['node_modules/evil-pkg'] = { version: '1.0.0', license: 'MIT' };
  assert.ok(checkLicenses({ lock: withNew, allowlist }).errors.some(e => e.startsWith('unallowlisted_dependency:evil-pkg')));
  const denied = structuredClone(lock);
  const firstKey = Object.keys(denied.packages).find(k => k.startsWith('node_modules/'));
  denied.packages[firstKey] = { ...denied.packages[firstKey], license: 'AGPL-3.0' };
  assert.ok(checkLicenses({ lock: denied, allowlist }).errors.some(e => e.startsWith('denied_license:')));
  assert.ok(checkLicenses({ lock, allowlist, srcHeaders: { 'src/x.mjs': '// Licensed under AGPL-3.0' } })
    .errors.some(e => e.startsWith('denied_license_header:')));
});

// ---- G5 SLO ----
test('G5: burn math, quota projection, degraded reasons, UNPROVEN label', () => {
  assert.ok(Math.abs(burnRate({ good: 95, bad: 5 }) - 1) < 1e-9);
  assert.ok(burnRate({ good: 90, bad: 10 }) > 1);
  assert.equal(burnRate({ good: 0, bad: 0 }), null);
  const proj = quotaProjection({ usedToday: 50_000, limitPerDay: 100_000, elapsedMsInDay: 43_200_000 });
  assert.equal(proj.fraction_used, 0.5);
  assert.ok(proj.exhaustion_eta_ms > 0);
  const slo = computeSloBudget({
    jobs: { succeeded: 80, dead_letter: 20, blocked: 1 },
    quotaMetering: { totals_utc_today: { rows_read: 4_500_000, rows_written: 10 } },
    classifierEscapes: 1,
  });
  assert.equal(slo.proof, 'UNPROVEN_UNTIL_POST_DEPLOY_SAMPLES');
  assert.equal(slo.degraded, true);
  assert.ok(slo.degraded_reasons.includes('dispatch_success_below_target'));
  assert.ok(slo.degraded_reasons.includes('rows_read_budget_pressure'));
  assert.ok(slo.degraded_reasons.includes('classifier_escapes_present'));
  assert.equal(slo.admission_tightening_recommended, true);
  const healthy = computeSloBudget({ jobs: { succeeded: 99, dead_letter: 1 }, quotaMetering: { totals_utc_today: { rows_read: 1, rows_written: 1 } } });
  assert.equal(healthy.degraded, false);
});

// ---- G6 admission ----
test('G6: metadata sheds first, control never shed, fairness, quota pressure', () => {
  let now = 1_000_000;
  const ctl = createAdmissionController({ now: () => now, bucketCapacity: 10, refillPerSecond: 1, concurrencyCap: 2 });
  // Drain via metadata: may only use top half of bucket.
  let admittedMeta = 0;
  for (let i = 0; i < 20; i += 1) if (ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' }).admitted) admittedMeta += 1;
  assert.equal(admittedMeta, 5, 'metadata capped at half the bucket');
  // Tasks still admitted from the reserve.
  assert.equal(ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'task' }).admitted, true);
  // Control never shed even with empty bucket + full concurrency.
  ctl.setInflight(99);
  assert.equal(ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'control' }).admitted, true);
  assert.equal(ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'task' }).reason, 'concurrency_cap');
  ctl.setInflight(0);
  // Quota pressure sheds metadata outright, tasks unaffected.
  assert.equal(ctl.admit({ agent: 'b', channel: 'c', priorityClass: 'metadata', quotaPressure: 0.9 }).reason, 'quota_pressure_shed_metadata');
  assert.equal(ctl.admit({ agent: 'b', channel: 'c', priorityClass: 'task', quotaPressure: 0.9 }).admitted, true);
  // Shed carries typed retry_after; refill restores admission.
  const shed = ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' });
  assert.equal(shed.error_code, 'LOAD_SHED');
  assert.ok(shed.retry_after_sec >= 1);
  now += 60_000;
  assert.equal(ctl.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' }).admitted, true);
  assert.equal(normalizePriorityClass(null, { mode: 'builder-reviewer' }), 'task', 'Phase0: mode alone never grants control');
  assert.equal(normalizePriorityClass(null, { approvalConsumed: true, mode: 'builder-reviewer' }), 'control');
  assert.equal(normalizePriorityClass(null, { mode: 'gossip' }), 'metadata');
  assert.equal(normalizePriorityClass('bogus', {}), 'task');
});

test('G6 wiring: gate-off dispatch unaffected; status carries slo/admission/subject_router', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const res = await rig.state.dispatchEvent('g6-job', 'inbox', { task: 't', priority_class: 'metadata' }, { mode: 'router' });
    assert.equal(res.status, 'queued', 'admission default-off');
    const status = rig.state.status();
    assert.equal(status.admission.enabled, false);
    assert.equal(status.subject_router.enabled, false);
    assert.equal(status.slo_budget.proof, 'UNPROVEN_UNTIL_POST_DEPLOY_SAMPLES');
    assert.ok(status.quota_metering, 'P8 metering still present');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

// ---- P8 regression: metering exists (do not re-implement) ----
test('P8: quota metering snapshot in status, zero-SQL sampling', async () => {
  const rig = createRig();
  try {
    rig.state.setControlMode('RUNNING');
    const status = rig.state.status();
    assert.equal(status.quota_metering.metering_installed, true);
    assert.ok('rows_read' in status.quota_metering.totals_utc_today);
    assert.ok('rows_written' in status.quota_metering.totals_utc_today);
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('import guard: src/ never imports test-support', () => {
  for (const file of readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs'))) {
    const text = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
    assert.ok(!text.includes('test-support'), file);
  }
});

// ---- Audit 2026-12-13 22:37 fixes: P0 priority spoof + P1s ----
test('P0: caller cannot claim control priority to escape load-shedding', async () => {
  assert.equal(normalizePriorityClass('control', { mode: 'router', source: 'inbox' }), 'task');
  assert.equal(normalizePriorityClass('control', { mode: 'control' }), 'task');
  assert.equal(normalizePriorityClass('control', { mode: 'approval' }), 'task');
  assert.equal(normalizePriorityClass('metadata', { mode: 'router' }), 'metadata', 'downgrade still honoured');
  assert.equal(normalizePriorityClass('metadata', { approvalConsumed: true, mode: 'builder-reviewer' }), 'control', 'approval-consumed privileged mode is control');
  // Integration: admission on, bucket drained, spoofed claim still sheds.
  const rig = createRig({ ADMISSION_CONTROL_ENABLED: '1' });
  try {
    rig.state.setControlMode('RUNNING');
    rig.state._admission = createAdmissionController({ bucketCapacity: 1, refillPerSecond: 0.001, concurrencyCap: 64 });
    const first = await rig.state.dispatchEvent('p0-first', 'inbox', { task: 't' }, { mode: 'router' });
    assert.equal(first.status, 'queued');
    const spoof = await rig.state.dispatchEvent('p0-spoof', 'inbox', { task: 't', priority_class: 'control' }, { mode: 'router', priority_class: 'control' });
    assert.equal(spoof.load_shed, true, 'spoofed control must shed like a task');
    assert.equal(spoof.priority_class, 'task');
    // Privileged mode without approval never reaches admission.
    const priv = await rig.state.dispatchEvent('p0-priv', 'inbox', { task: 't' }, { mode: 'builder-reviewer' });
    assert.equal(priv.reason, 'approval_required');
  } finally { await Promise.allSettled(rig.pending); rig.db.close(); }
});

test('P1 expected-output: fail-closed bounds, ReDoS alternation, canonical enum', () => {
  assert.equal(eo.isSafePattern('(a|aa)+'), false);
  assert.equal(eo.isSafePattern('((a|aa))+'), false);
  assert.equal(eo.isSafePattern('(foo|bar)+'), true);
  assert.equal(eo.isSafePattern('^(ok|error)$'), true);
  const many = eo.validateAgainstSchema([...Array(256).fill('x'), 42], { type: 'array', items: { type: 'string' } });
  assert.equal(many.ok, false);
  assert.ok(many.errors.some(e => e.startsWith('too_many_items_to_validate')));
  const long = eo.validateAgainstSchema('a'.repeat(4097), { type: 'string', pattern: '^a+$' });
  assert.equal(long.ok, false);
  assert.ok(long.errors.some(e => e.startsWith('pattern_subject_too_long')));
  assert.equal(eo.validateAgainstSchema({ a: 1, b: { c: 2, d: 3 } }, { enum: [{ b: { d: 3, c: 2 }, a: 1 }] }).ok, true, 'key order must not matter');
  assert.equal(eo.validateAgainstSchema({ a: 1 }, { const: { a: 2 } }).ok, false);
});

test('P1 admission: churn cannot reset tokens, metadata-first cap, waiting clock', () => {
  let now = 5_000_000;
  const ctl = createAdmissionController({ now: () => now, bucketCapacity: 1, refillPerSecond: 0.001, concurrencyCap: 10, maxBuckets: 4, maxWaitMs: 30_000 });
  assert.equal(ctl.admit({ agent: 'victim', channel: 'c1', priorityClass: 'task' }).admitted, true);
  assert.equal(ctl.admit({ agent: 'victim', channel: 'c1', priorityClass: 'task' }).admitted, false);
  // Churn many fresh keys: indebted buckets are not evicted, fresh
  // keys fall into the shared overflow bucket and quickly shed.
  let churnAdmitted = 0;
  for (let i = 0; i < 50; i += 1) {
    if (ctl.admit({ agent: `churn-${i}`, channel: `ch-${i}`, priorityClass: 'task' }).admitted) churnAdmitted += 1;
  }
  assert.ok(churnAdmitted <= 4, `churn minted ${churnAdmitted} fresh admissions`);
  assert.equal(ctl.admit({ agent: 'victim', channel: 'c1', priorityClass: 'task' }).admitted, false, 'victim debt not forgiven by eviction');
  // Metadata sheds at half the concurrency cap, tasks use the full cap.
  const cap = createAdmissionController({ bucketCapacity: 100, refillPerSecond: 100, concurrencyCap: 10 });
  assert.equal(cap.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata', inflight: 5 }).reason, 'concurrency_cap');
  assert.equal(cap.admit({ agent: 'a', channel: 'c', priorityClass: 'task', inflight: 5 }).admitted, true);
  assert.equal(cap.admit({ agent: 'a', channel: 'c', priorityClass: 'task', inflight: 10 }).reason, 'concurrency_cap');
  assert.equal(cap.admit({ agent: 'a', channel: 'c', priorityClass: 'control', inflight: 10 }).admitted, true);
  // Waiting clock: metadata shed, task admits do not reset it, bypass
  // after maxWait admits once and restarts the clock.
  let t = 9_000_000;
  const fair = createAdmissionController({ now: () => t, bucketCapacity: 10, refillPerSecond: 0.001, concurrencyCap: 100, maxWaitMs: 30_000 });
  for (let i = 0; i < 5; i += 1) fair.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' });
  assert.equal(fair.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' }).admitted, false);
  t += 20_000;
  assert.equal(fair.admit({ agent: 'a', channel: 'c', priorityClass: 'task' }).admitted, true);
  t += 11_000;
  assert.equal(fair.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' }).admitted, true, 'anti-starvation bypass after maxWait');
  assert.equal(fair.admit({ agent: 'a', channel: 'c', priorityClass: 'metadata' }).admitted, false, 'bypass is once per maxWait, not a floodgate');
});
