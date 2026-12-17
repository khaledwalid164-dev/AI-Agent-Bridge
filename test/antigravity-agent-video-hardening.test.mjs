import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import {
  createLoopCheckpointer,
  createTraceSpanRecorder,
  evaluateCalibrationDataset,
  parseJsonWithSalvage,
  propagateTraceContext,
  salvageJsonOutput,
} from '../src/agent-video-resilience.mjs';
import {
  createBatchedUsageLedger,
  createQuotaMeter,
  sqlLabel,
} from '../src/metering.mjs';

function createSqliteAdapter(db = new DatabaseSync(':memory:')) {
  const sqlLog = [];
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    sqlLog.push(sql);
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const tx = (fn) => {
    db.exec('SAVEPOINT av_test');
    try {
      const out = fn();
      db.exec('RELEASE av_test');
      return out;
    } catch (err) {
      db.exec('ROLLBACK TO av_test');
      db.exec('RELEASE av_test');
      throw err;
    }
  };
  return { db, sql: { exec }, tx, sqlLog };
}

test('loop-checkpoint: DO SQLite persistence, resume across eviction, monotonic fence, bounds & tamper check', () => {
  const rig = createSqliteAdapter();
  try {
    const secretVal = ['tok', 'runtime', 'secret999'].join('_');
    let nowMs = 1_700_000_000_000;
    const cp1 = createLoopCheckpointer({
      sql: rig.sql,
      tx: rig.tx,
      maxBytes: 1024,
      maxPerRun: 3,
      maxTotal: 10,
      secrets: [secretVal],
      now: () => nowMs,
    });

    const traceA = '0123456789abcdef0123456789abcdef';
    const r0 = cp1.saveCheckpoint({
      runId: 'loop-alpha',
      step: 0,
      phase: 'fetch',
      status: 'in_progress',
      traceId: traceA,
      fenceToken: 'fence-1',
      state: { cursor: 10, leaked: `prefix-${secretVal}-suffix` },
    });
    assert.equal(r0.ok, true);
    assert.equal(r0.persistence, 'sqlite');

    // Secret redaction verified on step 0 row before any overwrite
    const initialRows = cp1.listCheckpoints('loop-alpha');
    assert.equal(initialRows[0].state.leaked.includes(secretVal), false);
    assert.match(initialRows[0].state.leaked, /\[REDACTED\]/);

    // Fence mismatch / omitted fence rejected at same step and higher steps
    const stale = cp1.saveCheckpoint({ runId: 'loop-alpha', step: 0, fenceToken: 'fence-2', state: {} });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'checkpoint_fence_mismatch');

    const omittedFenceSameStep = cp1.saveCheckpoint({ runId: 'loop-alpha', step: 0, state: { cursor: 10 } });
    assert.equal(omittedFenceSameStep.ok, false);
    assert.equal(omittedFenceSameStep.reason, 'checkpoint_fence_mismatch');

    const omittedFenceHigherStep = cp1.saveCheckpoint({ runId: 'loop-alpha', step: 1, state: { cursor: 20 } });
    assert.equal(omittedFenceHigherStep.ok, false);
    assert.equal(omittedFenceHigherStep.reason, 'checkpoint_fence_mismatch');

    const wrongFenceHigherStep = cp1.saveCheckpoint({ runId: 'loop-alpha', step: 1, fenceToken: 'fence-wrong', state: { cursor: 20 } });
    assert.equal(wrongFenceHigherStep.ok, false);
    assert.equal(wrongFenceHigherStep.reason, 'checkpoint_fence_mismatch');

    const sameFence = cp1.saveCheckpoint({ runId: 'loop-alpha', step: 0, fenceToken: 'fence-1', state: { cursor: 10 } });
    assert.equal(sameFence.ok, true);
    assert.equal(cp1.saveCheckpoint({ runId: 'loop-alpha', step: 1, status: 'paused', traceId: traceA, fenceToken: 'fence-1', state: { cursor: 20 } }).ok, true);
    assert.equal(cp1.saveCheckpoint({ runId: 'loop-alpha', step: 0, status: 'in_progress', fenceToken: 'fence-1', state: {} }).reason, 'stale_checkpoint_step');

    // Oversized payload rejected without truncating state
    const oversized = cp1.saveCheckpoint({
      runId: 'loop-alpha',
      step: 2,
      fenceToken: 'fence-1',
      state: { big: 'x'.repeat(2000) },
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.reason, 'checkpoint_payload_too_large');

    // Simulated DO eviction: fresh checkpointer instance over same DB
    const cp2 = createLoopCheckpointer({ sql: rig.sql, tx: rig.tx, maxPerRun: 3, maxTotal: 10 });
    const resumed = cp2.resumeLoop('loop-alpha', { expectedTraceId: traceA });
    assert.equal(resumed.resumable, true);
    assert.equal(resumed.reason, 'resumed_from_checkpoint');
    assert.equal(resumed.next_step, 2);
    assert.deepEqual(resumed.checkpoint.state, { cursor: 20 });

    // Trace mismatch fails closed
    const badTrace = cp2.resumeLoop('loop-alpha', { expectedTraceId: 'ffffffffffffffffffffffffffffffff' });
    assert.equal(badTrace.resumable, false);
    assert.equal(badTrace.reason, 'trace_id_mismatch');

    // Bounded retention per run (maxPerRun=3)
    for (let s = 2; s <= 5; s += 1) {
      nowMs += 1000;
      assert.equal(cp2.saveCheckpoint({ runId: 'loop-alpha', step: s, status: s === 5 ? 'completed' : 'in_progress', traceId: traceA, fenceToken: 'fence-1', state: { s } }).ok, true);
    }
    const retained = cp2.listCheckpoints('loop-alpha');
    assert.equal(retained.length, 3);
    assert.deepEqual(retained.map(r => r.step), [3, 4, 5]);

    // Completed run is not resumable and blocks further non-completed writes
    assert.equal(cp2.resumeLoop('loop-alpha').reason, 'already_completed');
    assert.equal(cp2.saveCheckpoint({ runId: 'loop-alpha', step: 6, status: 'in_progress', fenceToken: 'fence-1', state: {} }).reason, 'run_already_terminal');

    // Tamper detection
    rig.db.prepare('UPDATE loop_checkpoints SET state_json = ? WHERE run_id = ? AND step = ?').run('{"tampered":true}', 'loop-alpha', 5);
    const tampered = cp2.loadLatestCheckpoint('loop-alpha');
    assert.equal(tampered.ok, false);
    assert.equal(tampered.corrupted, true);
    assert.equal(tampered.reason, 'checkpoint_integrity_mismatch');
  } finally {
    rig.db.close();
  }
});

test('trace persistence: W3C propagation, fail-closed malformed traceparent, batched bounded spans & zero-SQL stats', () => {
  const rig = createSqliteAdapter();
  try {
    const incomingTp = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const prop = propagateTraceContext({
      headers: { traceparent: incomingTp },
      seed: 'job-trace-1',
      hop: 'agent_step_1',
    });
    assert.equal(prop.trace_id, '4bf92f3577b34da6a3ce929d0e0e4736');
    assert.equal(prop.parent_span_id, '00f067aa0ba902b7');
    assert.equal(prop.origin, 'incoming');
    assert.match(prop.headers.traceparent, /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);

    // Malformed traceparent is replaced deterministically and never echoed
    const badProp = propagateTraceContext({ headers: { traceparent: '00-invalid-trace-01' }, seed: 'job-trace-2' });
    assert.equal(badProp.origin, 'malformed_replaced');
    assert.match(badProp.trace_id, /^[0-9a-f]{32}$/);
    assert.notEqual(badProp.headers.traceparent, '00-invalid-trace-01');

    let nowMs = 1_700_000_000_000;
    const recorder = createTraceSpanRecorder({
      sql: rig.sql,
      tx: rig.tx,
      maxSpans: 5,
      batchSize: 4,
      now: () => nowMs,
    });

    // Invalid trace_id fails closed
    assert.equal(recorder.recordSpan({ traceId: 'not-hex', hop: 'bad' }).recorded, false);

    // Secret-shaped attribute dropped; zero SQL until batch threshold
    const sqlBefore = rig.sqlLog.length;
    const fakeBearer = ['Bearer', 'topsecret1234567890'].join(' ');
    const spanHandle = recorder.startSpan({
      trace: prop,
      runId: 'run-trace-1',
      hop: 'llm_call',
      attrs: { provider: 'groq', auth_header: fakeBearer },
      startedAt: nowMs,
    });
    nowMs += 45;
    const ended = spanHandle.end({ status: 'ok', attrs: { tokens: 120 }, finishedAt: nowMs });
    assert.equal(ended.recorded, true);
    assert.equal(ended.flushed, false);
    assert.equal(rig.sqlLog.length, sqlBefore, 'must buffer without SQL write before batchSize');

    // Pure-memory stats() issues zero SQL
    const statsBefore = rig.sqlLog.length;
    assert.equal(recorder.stats().pending_spans, 1);
    assert.equal(rig.sqlLog.length, statsBefore);

    // Record 6 more spans -> triggers batch flush + rolling maxSpans=5 trim
    for (let i = 1; i <= 6; i += 1) {
      nowMs += 10;
      recorder.recordSpan({ traceId: prop.trace_id, runId: 'run-trace-1', hop: `step_${i}`, durationMs: i * 5 });
    }
    recorder.flush();

    const totalRows = rig.db.prepare('SELECT COUNT(*) AS c FROM trace_spans').get().c;
    assert.equal(totalRows, 5, 'rolling window must cap persisted spans at maxSpans=5');

    const spans = recorder.getTraceSpans(prop.trace_id);
    assert.equal(spans.length, 5);
    assert.equal(spans.every(s => !JSON.stringify(s.attrs).includes('topsecret1234567890')), true);
  } finally {
    rig.db.close();
  }
});

test('JSON salvage: strict, fenced, unclosed fence, truncated structures, quirks, proto-safety & negatives', () => {
  // Strict JSON fast-path
  const strict = salvageJsonOutput('{"ok":true,"count":3}');
  assert.equal(strict.ok, true);
  assert.equal(strict.salvaged, false);
  assert.equal(strict.method, 'strict');
  assert.deepEqual(strict.value, { ok: true, count: 3 });

  // Fenced with trailing commas and prose
  const fenced = parseJsonWithSalvage('Here is output:\n```json\n{"items":["a","b",],"ok":true,}\n```\nDone.');
  assert.equal(fenced.ok, true);
  assert.equal(fenced.salvaged, true);
  assert.equal(fenced.truncated, false);
  assert.deepEqual(fenced.value, { items: ['a', 'b'], ok: true });

  // Unclosed fence + nested truncated array & object
  const truncNested = salvageJsonOutput('```json\n{"plan": {"steps": ["read", "edit", "test"');
  assert.equal(truncNested.ok, true);
  assert.equal(truncNested.truncated, true);
  assert.deepEqual(truncNested.value, { plan: { steps: ['read', 'edit', 'test'] } });

  // Truncated mid-string with trailing escape
  const truncEscape = salvageJsonOutput('{"msg": "hello\\');
  assert.equal(truncEscape.ok, true);
  assert.equal(truncEscape.truncated, true);
  assert.deepEqual(truncEscape.value, { msg: 'hello' });

  // Truncated dangling key and partial literal
  const truncDangling = salvageJsonOutput('{"a": 1, "b": "ok", "c": tr');
  assert.equal(truncDangling.ok, true);
  assert.equal(truncDangling.truncated, true);
  assert.deepEqual(truncDangling.value, { a: 1, b: 'ok' });

  // Apostrophe inside double quotes + comments + single-quoted values + Python literals
  const quirks = salvageJsonOutput(`// preamble\n{ note: "it's working", mode: 'fast', valid: True, extra: None, }`);
  assert.equal(quirks.ok, true);
  assert.deepEqual(quirks.value, { note: "it's working", mode: 'fast', valid: true, extra: null });

  // Prototype pollution stripped
  const protoPayload = JSON.stringify({ safe: 1 })
    .replace('}', ',"__proto__":{"evil":true},"constructor":{"bad":1},"prototype":{"x":2}}');
  const protoSafe = salvageJsonOutput(protoPayload);
  assert.equal(protoSafe.ok, true);
  assert.equal(Object.hasOwn(protoSafe.value, '__proto__'), false);
  assert.equal(Object.hasOwn(protoSafe.value, 'constructor'), false);
  assert.equal(Object.hasOwn(protoSafe.value, 'prototype'), false);
  assert.equal(({}).evil, undefined);

  // Negatives
  assert.equal(salvageJsonOutput('').ok, false);
  assert.equal(salvageJsonOutput(null).ok, false);
  assert.equal(salvageJsonOutput('Plain prose with no JSON payload.').ok, false);
  assert.equal(salvageJsonOutput('[WARN] timeout reached').ok, false);
  assert.equal(salvageJsonOutput('{"a":1}', { requiredKeys: ['a', 'b'] }).ok, false);
  assert.equal(salvageJsonOutput('['.repeat(40), { maxDepth: 8 }).ok, false);
  assert.equal(salvageJsonOutput('x'.repeat(100), { maxInputChars: 50 }).error, 'input_too_large');
});

test('batched usage ledger: coalesces 50 increments into minimal DO SQLite writes + zero-SQL snapshot', () => {
  const rig = createSqliteAdapter();
  try {
    let nowMs = Date.UTC(2026, 11, 17, 4, 0, 0);
    const ledger = createBatchedUsageLedger({
      sql: rig.sql,
      tx: rig.tx,
      now: () => nowMs,
      maxPendingOps: 25,
      maxPendingKeys: 16,
      flushIntervalMs: 60_000,
      maxRows: 100,
    });

    // 24 calls before hitting maxPendingOps=25 -> ZERO SQL writes!
    for (let i = 0; i < 24; i += 1) {
      const res = ledger.recordUsage({
        provider: 'groq',
        model: 'openai/gpt-oss-120b',
        scope: 'cloud_exec',
        promptTokens: 100,
        completionTokens: 50,
        rowsRead: 2,
        rowsWritten: 1,
      });
      assert.equal(res.flushed, false);
    }
    assert.equal(rig.sqlLog.length, 0, 'no DO SQLite writes before batch threshold');

    // Pure-memory snapshot issues zero SQL
    const beforeSnap = rig.sqlLog.length;
    const midSnap = ledger.snapshot();
    assert.equal(rig.sqlLog.length, beforeSnap);
    assert.equal(midSnap.pending_ops, 24);
    assert.equal(midSnap.totals_since_boot.total_tokens, 24 * 150);

    // 25th call triggers first batched flush (25 ops -> 1 UPSERT!)
    const triggerRes = ledger.recordUsage({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      scope: 'cloud_exec',
      promptTokens: 100,
      completionTokens: 50,
      rowsRead: 2,
      rowsWritten: 1,
    });
    assert.equal(triggerRes.flushed, true);
    assert.equal(triggerRes.flush_result.writes, 1);

    // 25 more calls across 2 providers -> 26th triggers flush or explicit flush
    for (let i = 0; i < 25; i += 1) {
      ledger.recordUsage({
        provider: i % 2 === 0 ? 'groq' : 'zai',
        model: i % 2 === 0 ? 'openai/gpt-oss-120b' : 'glm-4.7-flash',
        scope: 'cloud_exec',
        promptTokens: 100,
        completionTokens: 50,
      });
    }
    ledger.flush();

    const snap = ledger.snapshot();
    assert.equal(snap.total_recorded_ops, 50);
    assert.ok(snap.total_writes <= 4, `expected <=4 SQL writes for 50 ops, got ${snap.total_writes}`);
    assert.ok(snap.coalesced_writes_saved >= 46, `expected >=46 saved writes, got ${snap.coalesced_writes_saved}`);

    const persisted = ledger.queryPersisted({ utcDay: '2026-12-17' });
    const totalCalls = persisted.reduce((acc, r) => acc + r.calls, 0);
    const totalTokens = persisted.reduce((acc, r) => acc + r.total_tokens, 0);
    assert.equal(totalCalls, 50);
    assert.equal(totalTokens, 50 * 150);

    // Existing createQuotaMeter + sqlLabel remain intact
    const meter = createQuotaMeter();
    assert.equal(sqlLabel('SELECT * FROM usage_ledger'), 'select:usage_ledger');
    assert.equal(meter.snapshot().persistence, 'in_memory_only_resets_on_eviction');
  } finally {
    rig.db.close();
  }
});

test('calibration dataset & file size/line ratchets pass', () => {
  const dataset = JSON.parse(readFileSync(new URL('../evals/calibration-dataset.json', import.meta.url), 'utf8'));
  const report = evaluateCalibrationDataset(dataset);
  assert.equal(report.ok, true, `calibration failures: ${JSON.stringify(report.failures)}`);
  assert.ok(report.total >= 25);
  assert.equal(report.precision, 1);
  assert.equal(report.recall, 1);
  assert.equal(report.f1, 1);
  for (const kind of ['classifier', 'json_salvage', 'loop_checkpoint']) {
    assert.ok(report.by_kind[kind].tp >= 2, `${kind} needs true positives`);
    assert.ok(report.by_kind[kind].tn >= 2, `${kind} needs true negatives`);
    assert.equal(report.by_kind[kind].precision, 1, `${kind} precision`);
    assert.equal(report.by_kind[kind].recall, 1, `${kind} recall`);
  }

  const ratchets = [
    ['../src/worker.mjs', 3841, 261784],
    ['../src/ingress.mjs', 2989, 194210],
    ['../src/mcp.mjs', 1020, null],
    ['../src/output-classifier.mjs', 902, null],
    ['../AGENTS.md', null, 8191],
  ];
  for (const [rel, maxLines, maxBytes] of ratchets) {
    const buf = readFileSync(new URL(rel, import.meta.url));
    const lines = buf.toString('utf8').split('\n').length - 1;
    if (maxLines !== null) assert.ok(lines <= maxLines, `${rel} lines ${lines} > ${maxLines}`);
    if (maxBytes !== null) assert.ok(buf.length <= maxBytes, `${rel} bytes ${buf.length} > ${maxBytes}`);
  }
});

test('trace persistence: transient SQLite failure restores spans in chronological order, bounds buffer, and retries cleanly', () => {
  const rig = createSqliteAdapter();
  try {
    let failWrites = true;
    const traceId = '0123456789abcdef0123456789abcdef';
    let recorder;
    const flakySql = {
      exec(query, ...params) {
        if (failWrites && /^\s*INSERT\b/i.test(query)) {
          // Simulate a new span arriving while flush is executing before SQLite fails
          recorder.recordSpan({ traceId, hop: 'mid_tx_arrival', startedAt: 1003 });
          throw new Error('SQLITE_BUSY: transient write failure');
        }
        return rig.sql.exec(query, ...params);
      },
    };
    recorder = createTraceSpanRecorder({
      sql: flakySql,
      tx: rig.tx,
      maxSpans: 10,
      batchSize: 8,
      maxPending: 3,
    });

    recorder.recordSpan({ traceId, hop: 'step_0', startedAt: 1000 });
    recorder.recordSpan({ traceId, hop: 'step_1', startedAt: 1001 });
    recorder.recordSpan({ traceId, hop: 'step_2', startedAt: 1002 });

    assert.throws(() => recorder.flush(), /SQLITE_BUSY/);
    // 3 original + 1 mid-tx arrival = 4, bounded by maxPending=3 (oldest step_0 dropped, step_1, step_2, mid_tx_arrival kept in order)
    const afterFailStats = recorder.stats();
    assert.equal(afterFailStats.pending_spans, 3);
    assert.equal(afterFailStats.total_flushed, 0);
    assert.equal(afterFailStats.total_dropped_on_overflow, 1);

    failWrites = false;
    const retryRes = recorder.flush();
    assert.equal(retryRes.flushed, true);
    assert.equal(retryRes.count, 3);
    assert.equal(recorder.stats().pending_spans, 0);
    assert.equal(recorder.stats().total_flushed, 3);

    const spans = recorder.getTraceSpans(traceId);
    assert.deepEqual(spans.map(s => s.hop), ['step_1', 'step_2', 'mid_tx_arrival']);
  } finally {
    rig.db.close();
  }
});

test('batched usage ledger: transient SQLite failure retains coalesced deltas, merges mid-tx arrivals, and retries cleanly', () => {
  const rig = createSqliteAdapter();
  try {
    let failWrites = true;
    let ledger;
    const flakySql = {
      exec(query, ...params) {
        if (failWrites && /^\s*INSERT\b/i.test(query)) {
          // Simulate a new increment arriving mid-tx before the SQLite write throws
          ledger.recordUsage({
            provider: 'groq',
            model: 'openai/gpt-oss-120b',
            scope: 'retry_test',
            calls: 1,
            promptTokens: 30,
            completionTokens: 20,
          });
          throw new Error('SQLITE_BUSY: transient ledger write failure');
        }
        return rig.sql.exec(query, ...params);
      },
    };
    const fixedNow = Date.UTC(2026, 11, 17, 4, 15, 0);
    ledger = createBatchedUsageLedger({
      sql: flakySql,
      tx: rig.tx,
      now: () => fixedNow,
      maxPendingOps: 16,
      maxPendingKeys: 16,
    });

    ledger.recordUsage({
      provider: 'groq',
      model: 'openai/gpt-oss-120b',
      scope: 'retry_test',
      calls: 2,
      promptTokens: 100,
      completionTokens: 50,
      rowsRead: 4,
      rowsWritten: 1,
    });

    assert.throws(() => ledger.flush(), /SQLITE_BUSY/);
    const failSnap = ledger.snapshot();
    assert.equal(failSnap.total_flushes, 0);
    assert.equal(failSnap.total_writes, 0);
    assert.equal(failSnap.pending_ops, 2);
    assert.equal(failSnap.totals_since_boot.calls, 3);
    assert.equal(failSnap.totals_since_boot.total_tokens, 200);

    failWrites = false;
    const retryRes = ledger.flush();
    assert.equal(retryRes.flushed, true);
    assert.equal(retryRes.ops_coalesced, 2);
    assert.equal(retryRes.writes, 1);

    const okSnap = ledger.snapshot();
    assert.equal(okSnap.pending_ops, 0);
    assert.equal(okSnap.total_flushes, 1);
    const rows = ledger.queryPersisted({ utcDay: '2026-12-17', provider: 'groq' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].calls, 3);
    assert.equal(rows[0].total_tokens, 200);
    assert.equal(rows[0].rows_read, 4);
    assert.equal(rows[0].rows_written, 1);
  } finally {
    rig.db.close();
  }
});

test('trace persistence: ensureSchema sets ddlReady after getTraceSpans so repeated reads do not re-run DDL', () => {
  const rig = createSqliteAdapter();
  try {
    const recorder = createTraceSpanRecorder({ sql: rig.sql, tx: rig.tx });
    const traceId = '0123456789abcdef0123456789abcdef';
    recorder.getTraceSpans(traceId);
    const ddlAfterFirstRead = rig.sqlLog.filter(q => /^CREATE\s+(?:TABLE|INDEX)/i.test(q)).length;
    assert.equal(ddlAfterFirstRead, 3, 'first read initializes table + 2 indexes');

    recorder.getTraceSpans(traceId);
    recorder.getTraceSpans(traceId);
    const ddlAfterRepeatedReads = rig.sqlLog.filter(q => /^CREATE\s+(?:TABLE|INDEX)/i.test(q)).length;
    assert.equal(ddlAfterRepeatedReads, 3, 'repeated reads must not re-run schema DDL');
  } finally {
    rig.db.close();
  }
});

test('loop-checkpoint: invalid/overlong traceId & fenceToken rejected, and resumeLoop fails closed on missing trace_id', () => {
  const cp = createLoopCheckpointer();
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, traceId: 'not-hex', state: {} }).reason, 'invalid_trace_id');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, traceId: '0'.repeat(32), state: {} }).reason, 'invalid_trace_id');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, traceId: 'a'.repeat(33), state: {} }).reason, 'invalid_trace_id');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, traceId: 12345, state: {} }).reason, 'invalid_trace_id');

  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, fenceToken: '   ', state: {} }).reason, 'invalid_fence_token');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, fenceToken: 'f'.repeat(129), state: {} }).reason, 'invalid_fence_token');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, fenceToken: 'bad\nfence', state: {} }).reason, 'invalid_fence_token');
  assert.equal(cp.saveCheckpoint({ runId: 'r-val', step: 0, fenceToken: 99, state: {} }).reason, 'invalid_fence_token');

  // Stored checkpoint without trace_id must fail closed when expectedTraceId is required at resume
  assert.equal(cp.saveCheckpoint({ runId: 'r-notrace', step: 0, status: 'paused', state: { x: 1 } }).ok, true);
  const res = cp.resumeLoop('r-notrace', { expectedTraceId: '0123456789abcdef0123456789abcdef' });
  assert.equal(res.resumable, false);
  assert.equal(res.reason, 'trace_id_mismatch');

  assert.equal(cp.resumeLoop('r-notrace', { expectedTraceId: 'bad' }).reason, 'invalid_trace_id');
});

test('batched usage ledger: non-atomic rollback prevents double-counting without tx and overflow preserves exact pendingOps', () => {
  // 1. Multi-key batch without tx uses BEGIN IMMEDIATE / ROLLBACK on partial failure -> zero double-counting on retry
  const rig = createSqliteAdapter();
  try {
    let insertCount = 0;
    let failSecondInsert = true;
    const flakyNoTxSql = {
      exec(query, ...params) {
        if (/^\s*INSERT\s+INTO\s+usage_ledger/i.test(query)) {
          insertCount += 1;
          if (failSecondInsert && insertCount === 2) {
            throw new Error('SQLITE_IOERR: mid-batch failure on second key');
          }
        }
        return rig.sql.exec(query, ...params);
      },
    };
    const fixedNow = Date.UTC(2026, 11, 17, 4, 30, 0);
    const ledger = createBatchedUsageLedger({
      sql: flakyNoTxSql,
      now: () => fixedNow,
      maxPendingOps: 16,
      maxPendingKeys: 16,
      maxBufferKeys: 2,
    });

    assert.equal(ledger.recordUsage({ provider: 'groq', model: 'm1', scope: 's1', calls: 2, promptTokens: 10, completionTokens: 5 }).recorded, true);
    assert.equal(ledger.recordUsage({ provider: 'zai', model: 'm2', scope: 's2', calls: 3, promptTokens: 20, completionTokens: 10 }).recorded, true);

    // 3rd distinct key exceeds maxBufferKeys=2 -> cleanly refused without incrementing totals or dropping existing keys
    const overflowRefused = ledger.recordUsage({ provider: 'cohere', model: 'm3', scope: 's3', calls: 1, promptTokens: 99, completionTokens: 1 });
    assert.equal(overflowRefused.recorded, false);
    assert.equal(overflowRefused.reason, 'pending_buffer_full');
    assert.equal(ledger.snapshot().pending_ops, 2);
    assert.equal(ledger.snapshot().totals_since_boot.calls, 5);

    // Partial failure on 2nd INSERT rolls back 1st INSERT atomically
    assert.throws(() => ledger.flush(), /SQLITE_IOERR/);
    assert.equal(ledger.snapshot().pending_ops, 2);
    assert.equal(ledger.snapshot().pending_keys, 2);

    // Retry succeeds cleanly with EXACT 1x totals (zero double-counting!)
    failSecondInsert = false;
    const retryRes = ledger.flush();
    assert.equal(retryRes.flushed, true);
    assert.equal(retryRes.writes, 2);
    const persisted = ledger.queryPersisted({ utcDay: '2026-12-17' });
    assert.equal(persisted.length, 2);
    const byProv = Object.fromEntries(persisted.map(r => [r.provider, r]));
    assert.equal(byProv.groq.calls, 2);
    assert.equal(byProv.groq.total_tokens, 15);
    assert.equal(byProv.zai.calls, 3);
    assert.equal(byProv.zai.total_tokens, 30);
  } finally {
    rig.db.close();
  }

  // 2. Without tx AND without BEGIN/COMMIT support, flush fails closed before any INSERT
  let attemptedInsert = false;
  const noTxNoBeginSql = {
    exec(query) {
      if (/^\s*BEGIN\b/i.test(query)) throw new Error('cannot start a transaction within a transaction');
      if (/^\s*INSERT\b/i.test(query)) attemptedInsert = true;
      return { toArray: () => [] };
    },
  };
  const strictLedger = createBatchedUsageLedger({ sql: noTxNoBeginSql, maxPendingOps: 16 });
  strictLedger.recordUsage({ provider: 'groq', model: 'm1', scope: 's1', calls: 1, promptTokens: 5, completionTokens: 5 });
  assert.throws(() => strictLedger.flush(), /usage_ledger_transaction_required/);
  assert.equal(attemptedInsert, false);
  assert.equal(strictLedger.snapshot().pending_ops, 1);

  // 3. Overflow during restorePending (mid-tx new key arrival beyond maxBufferKeys) recomputes pendingOps accurately
  const rig3 = createSqliteAdapter();
  try {
    let fail = true;
    let l3;
    const midTxOverflowSql = {
      exec(query, ...params) {
        if (fail && /^\s*INSERT\s+INTO\s+usage_ledger/i.test(query)) {
          l3.recordUsage({ provider: 'new_p', model: 'm_new', scope: 's', calls: 1, promptTokens: 5, completionTokens: 5 });
          throw new Error('SQLITE_BUSY');
        }
        return rig3.sql.exec(query, ...params);
      },
    };
    l3 = createBatchedUsageLedger({ sql: midTxOverflowSql, tx: rig3.tx, maxPendingOps: 16, maxPendingKeys: 16, maxBufferKeys: 2 });
    l3.recordUsage({ provider: 'p1', model: 'm1', scope: 's', calls: 1, promptTokens: 1, completionTokens: 1 });
    l3.recordUsage({ provider: 'p1', model: 'm1', scope: 's', calls: 1, promptTokens: 1, completionTokens: 1 });
    l3.recordUsage({ provider: 'p2', model: 'm2', scope: 's', calls: 1, promptTokens: 2, completionTokens: 2 });
    assert.throws(() => l3.flush(), /SQLITE_BUSY/);
    const snap = l3.snapshot();
    // p1 had 2 ops (evicted oldest), p2 had 1 op, new_p had 1 op -> retained pending_ops === 2, dropped_overflow_ops === 2
    assert.equal(snap.pending_keys, 2);
    assert.equal(snap.pending_ops, 2);
    assert.equal(snap.dropped_overflow_keys, 1);
    assert.equal(snap.dropped_overflow_ops, 2);
  } finally {
    rig3.db.close();
  }
});
