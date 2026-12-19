// Agent-Video hardening primitives:
// 1. loop-checkpoint: bounded checkpoint persistence & resume for multi-step agent loops
// 2. trace persistence: durable trace_id propagation & bounded trace span recorder
// 3. JSON salvage: hardened recovery for truncated/fenced/prose-wrapped LLM JSON
// 4. calibration evaluator: deterministic offline precision/recall/F1 evaluation

import { detectFalseSuccessOutput } from './output-classifier.mjs';
import { sha256HexSync } from './resilience.mjs';
import { redactSensitiveText } from './security.mjs';
import {
  childSpan,
  deterministicSpanId,
  extractTraceparent,
  injectTraceHeaders,
  resolveDispatchTrace,
} from './trace-context.mjs';

const POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SECRET_SHAPED_RE = /(sk-[A-Za-z0-9]|Bearer\s|ghp_[A-Za-z0-9]|xox[bap]-|AKIA[0-9A-Z]{16}|-----BEGIN)/;
const VALID_CHECKPOINT_STATUSES = new Set(['in_progress', 'paused', 'completed', 'failed', 'aborted']);

export const DEFAULT_MAX_CHECKPOINT_BYTES = 16_384;
export const DEFAULT_MAX_CHECKPOINTS_PER_RUN = 32;
export const DEFAULT_MAX_TOTAL_CHECKPOINTS = 500;
export const DEFAULT_MAX_TRACE_SPANS = 500;
export const DEFAULT_MAX_SPAN_ATTR_BYTES = 2048;
export const DEFAULT_MAX_JSON_INPUT_CHARS = 262_144;
export const DEFAULT_MAX_JSON_DEPTH = 32;

const textEncoder = new TextEncoder();

function utf8Bytes(text) {
  return textEncoder.encode(String(text ?? '')).length;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeJsonValue(value, { secrets = [], maxStringLen = 8192, maxDepth = DEFAULT_MAX_JSON_DEPTH } = {}, depth = 0) {
  if (depth > maxDepth) return '[MAX_DEPTH_TRUNCATED]';
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    return secrets.length > 0 || SECRET_SHAPED_RE.test(value) || value.length > maxStringLen
      ? redactSensitiveText(value, secrets, maxStringLen)
      : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => sanitizeJsonValue(item, { secrets, maxStringLen, maxDepth }, depth + 1));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      if (POISON_KEYS.has(key)) continue;
      out[key] = sanitizeJsonValue(value[key], { secrets, maxStringLen, maxDepth }, depth + 1);
    }
    return out;
  }
  return String(value);
}

// ---- 1. Loop Checkpoint Persistence & Resume ---------------------------

export const LOOP_CHECKPOINTS_DDL = `CREATE TABLE IF NOT EXISTS loop_checkpoints (
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  phase TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'paused', 'completed', 'failed', 'aborted')),
  trace_id TEXT,
  fence_token TEXT,
  state_json TEXT NOT NULL,
  state_bytes INTEGER NOT NULL,
  checkpoint_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, step)
)`;

export const LOOP_CHECKPOINTS_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_loop_checkpoints_updated ON loop_checkpoints (updated_at, run_id)`;

function computeCheckpointHash({ runId, step, phase, status, traceId, stateJson }) {
  return sha256HexSync([
    String(runId),
    String(step),
    String(phase),
    String(status),
    String(traceId ?? ''),
    String(stateJson),
  ].join('\n'));
}

export function createLoopCheckpointer({
  sql = null,
  tx = null,
  maxBytes = DEFAULT_MAX_CHECKPOINT_BYTES,
  maxPerRun = DEFAULT_MAX_CHECKPOINTS_PER_RUN,
  maxTotal = DEFAULT_MAX_TOTAL_CHECKPOINTS,
  secrets = [],
  now = () => Date.now(),
} = {}) {
  const memoryStore = new Map();
  let ddlReady = false;

  function ensureSchema() {
    if (ddlReady || !sql || typeof sql.exec !== 'function') return;
    sql.exec(LOOP_CHECKPOINTS_DDL);
    sql.exec(LOOP_CHECKPOINTS_INDEX_DDL);
    ddlReady = true;
  }

  function runTx(fn) {
    return typeof tx === 'function' ? tx(fn) : fn();
  }

  function readLatestRow(runId) {
    if (sql && typeof sql.exec === 'function') {
      ensureSchema();
      return sql.exec(
        'SELECT * FROM loop_checkpoints WHERE run_id = ? ORDER BY step DESC LIMIT 1',
        runId,
      ).toArray()[0] ?? null;
    }
    const list = memoryStore.get(runId);
    if (!list || list.length === 0) return null;
    return list[list.length - 1];
  }

  function saveCheckpoint({
    runId,
    step,
    phase = 'step',
    status = 'in_progress',
    state = {},
    traceId = null,
    fenceToken = null,
    force = false,
    atMs = now(),
  } = {}) {
    const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
    if (!cleanRunId || cleanRunId.length > 128) {
      return { ok: false, reason: 'invalid_run_id' };
    }
    const stepInt = Number(step);
    if (!Number.isInteger(stepInt) || stepInt < 0) {
      return { ok: false, reason: 'invalid_step' };
    }
    if (!VALID_CHECKPOINT_STATUSES.has(status)) {
      return { ok: false, reason: 'invalid_status' };
    }
    if (traceId !== null && traceId !== undefined) {
      if (typeof traceId !== 'string') return { ok: false, reason: 'invalid_trace_id' };
      const normalizedTrace = traceId.trim().toLowerCase();
      if (!TRACE_ID_RE.test(normalizedTrace) || normalizedTrace === '0'.repeat(32)) {
        return { ok: false, reason: 'invalid_trace_id' };
      }
    }
    if (fenceToken !== null && fenceToken !== undefined) {
      if (typeof fenceToken !== 'string') return { ok: false, reason: 'invalid_fence_token' };
      const trimmedFence = fenceToken.trim();
      if (!trimmedFence || trimmedFence.length > 128 || /[\x00-\x1f\x7f]/.test(trimmedFence)) {
        return { ok: false, reason: 'invalid_fence_token' };
      }
    }
    const cleanPhase = String(phase || 'step').trim().slice(0, 64) || 'step';
    const cleanTraceId = traceId == null ? null : traceId.trim().toLowerCase();
    const cleanFence = fenceToken == null ? null : fenceToken.trim();

    const sanitized = sanitizeJsonValue(state ?? {}, { secrets });
    let stateJson;
    try {
      stateJson = JSON.stringify(sanitized);
    } catch {
      return { ok: false, reason: 'state_not_serializable' };
    }
    const stateBytes = utf8Bytes(stateJson);
    if (stateBytes > maxBytes) {
      return {
        ok: false,
        reason: 'checkpoint_payload_too_large',
        state_bytes: stateBytes,
        max_bytes: maxBytes,
      };
    }

    const checkpointHash = computeCheckpointHash({
      runId: cleanRunId,
      step: stepInt,
      phase: cleanPhase,
      status,
      traceId: cleanTraceId,
      stateJson,
    });

    const persist = () => {
      const latest = readLatestRow(cleanRunId);
      if (!force && latest) {
        if (stepInt < Number(latest.step)) {
          return {
            ok: false,
            reason: 'stale_checkpoint_step',
            latest_step: Number(latest.step),
            attempted_step: stepInt,
          };
        }
        if (latest.fence_token && cleanFence !== latest.fence_token) {
          return { ok: false, reason: 'checkpoint_fence_mismatch', latest_step: Number(latest.step) };
        }
        if (['completed', 'aborted'].includes(latest.status) && status !== latest.status) {
          return { ok: false, reason: 'run_already_terminal', terminal_status: latest.status };
        }
      }

      const record = {
        run_id: cleanRunId,
        step: stepInt,
        phase: cleanPhase,
        status,
        trace_id: cleanTraceId,
        fence_token: cleanFence,
        state_json: stateJson,
        state_bytes: stateBytes,
        checkpoint_hash: checkpointHash,
        created_at: latest && Number(latest.step) === stepInt ? Number(latest.created_at) : atMs,
        updated_at: atMs,
      };

      if (sql && typeof sql.exec === 'function') {
        ensureSchema();
        sql.exec(
          `INSERT INTO loop_checkpoints (
            run_id, step, phase, status, trace_id, fence_token, state_json, state_bytes, checkpoint_hash, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(run_id, step) DO UPDATE SET
            phase = excluded.phase,
            status = excluded.status,
            trace_id = excluded.trace_id,
            fence_token = excluded.fence_token,
            state_json = excluded.state_json,
            state_bytes = excluded.state_bytes,
            checkpoint_hash = excluded.checkpoint_hash,
            updated_at = excluded.updated_at`,
          record.run_id,
          record.step,
          record.phase,
          record.status,
          record.trace_id,
          record.fence_token,
          record.state_json,
          record.state_bytes,
          record.checkpoint_hash,
          record.created_at,
          record.updated_at,
        );
        if (Number.isFinite(maxPerRun) && maxPerRun > 0) {
          sql.exec(
            `DELETE FROM loop_checkpoints WHERE run_id = ? AND step IN (
              SELECT step FROM loop_checkpoints WHERE run_id = ? ORDER BY step ASC
              LIMIT MAX(0, (SELECT COUNT(*) FROM loop_checkpoints WHERE run_id = ?) - ?)
            )`,
            cleanRunId,
            cleanRunId,
            cleanRunId,
            Math.trunc(maxPerRun),
          );
        }
        if (Number.isFinite(maxTotal) && maxTotal > 0) {
          sql.exec(
            `DELETE FROM loop_checkpoints WHERE rowid IN (
              SELECT rowid FROM loop_checkpoints ORDER BY updated_at ASC, step ASC
              LIMIT MAX(0, (SELECT COUNT(*) FROM loop_checkpoints) - ?)
            )`,
            Math.trunc(maxTotal),
          );
        }
      } else {
        const list = memoryStore.get(cleanRunId) ?? [];
        const idx = list.findIndex(r => r.step === stepInt);
        if (idx >= 0) list[idx] = record;
        else {
          list.push(record);
          list.sort((a, b) => a.step - b.step);
        }
        while (list.length > Math.max(1, maxPerRun)) list.shift();
        memoryStore.set(cleanRunId, list);
        if (Number.isFinite(maxTotal) && maxTotal > 0) {
          let total = 0;
          for (const arr of memoryStore.values()) total += arr.length;
          while (total > maxTotal) {
            let oldestRun = null;
            let oldestTs = Number.POSITIVE_INFINITY;
            for (const [rid, arr] of memoryStore.entries()) {
              if (arr.length > 0 && arr[0].updated_at < oldestTs) {
                oldestTs = arr[0].updated_at;
                oldestRun = rid;
              }
            }
            if (!oldestRun) break;
            const arr = memoryStore.get(oldestRun);
            arr.shift();
            if (arr.length === 0) memoryStore.delete(oldestRun);
            total -= 1;
          }
        }
      }

      return {
        ok: true,
        run_id: cleanRunId,
        step: stepInt,
        phase: cleanPhase,
        status,
        trace_id: cleanTraceId,
        state_bytes: stateBytes,
        checkpoint_hash: checkpointHash,
        persistence: sql && typeof sql.exec === 'function' ? 'sqlite' : 'in_memory',
      };
    };

    return runTx(persist);
  }

  function decodeAndVerifyRow(row) {
    if (!row) return { ok: true, found: false, corrupted: false, checkpoint: null };
    const expectedHash = computeCheckpointHash({
      runId: row.run_id,
      step: row.step,
      phase: row.phase,
      status: row.status,
      traceId: row.trace_id,
      stateJson: row.state_json,
    });
    if (expectedHash !== row.checkpoint_hash) {
      return { ok: false, found: true, corrupted: true, reason: 'checkpoint_integrity_mismatch', checkpoint: null };
    }
    let parsedState = null;
    try {
      parsedState = sanitizeJsonValue(JSON.parse(row.state_json), { secrets: [] });
    } catch {
      return { ok: false, found: true, corrupted: true, reason: 'checkpoint_json_corrupted', checkpoint: null };
    }
    return {
      ok: true,
      found: true,
      corrupted: false,
      checkpoint: {
        run_id: row.run_id,
        step: Number(row.step),
        phase: row.phase,
        status: row.status,
        trace_id: row.trace_id ?? null,
        fence_token: row.fence_token ?? null,
        state: parsedState,
        state_bytes: Number(row.state_bytes),
        checkpoint_hash: row.checkpoint_hash,
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
      },
    };
  }

  function loadLatestCheckpoint(runId) {
    const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
    if (!cleanRunId) return { ok: false, found: false, corrupted: false, reason: 'invalid_run_id', checkpoint: null };
    const row = readLatestRow(cleanRunId);
    return decodeAndVerifyRow(row);
  }

  function resumeLoop(runId, { expectedTraceId = null, maxStep = null } = {}) {
    if (expectedTraceId !== null && expectedTraceId !== undefined) {
      if (typeof expectedTraceId !== 'string') {
        return { resumable: false, reason: 'invalid_trace_id', next_step: null, checkpoint: null };
      }
      const normExpected = expectedTraceId.trim().toLowerCase();
      if (!TRACE_ID_RE.test(normExpected) || normExpected === '0'.repeat(32)) {
        return { resumable: false, reason: 'invalid_trace_id', next_step: null, checkpoint: null };
      }
      expectedTraceId = normExpected;
    }
    const loaded = loadLatestCheckpoint(runId);
    if (!loaded.ok) {
      return { resumable: false, reason: loaded.reason, next_step: null, checkpoint: null };
    }
    if (!loaded.found) {
      return { resumable: true, reason: 'fresh_run', next_step: 0, checkpoint: null };
    }
    const cp = loaded.checkpoint;
    if (expectedTraceId && cp.trace_id !== expectedTraceId) {
      return { resumable: false, reason: 'trace_id_mismatch', next_step: null, checkpoint: cp };
    }
    if (cp.status === 'completed') {
      return { resumable: false, reason: 'already_completed', next_step: null, checkpoint: cp };
    }
    if (cp.status === 'aborted') {
      return { resumable: false, reason: 'run_aborted', next_step: null, checkpoint: cp };
    }
    const nextStep = cp.status === 'failed' ? cp.step : cp.step + 1;
    if (maxStep != null && Number.isFinite(Number(maxStep)) && nextStep > Number(maxStep)) {
      return { resumable: false, reason: 'max_steps_reached', next_step: null, checkpoint: cp };
    }
    return {
      resumable: true,
      reason: 'resumed_from_checkpoint',
      next_step: nextStep,
      checkpoint: cp,
    };
  }

  function listCheckpoints(runId, limit = 32) {
    const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
    if (!cleanRunId) return [];
    const bounded = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 32)));
    const rows = sql && typeof sql.exec === 'function'
      ? (ensureSchema(), sql.exec(
          'SELECT * FROM loop_checkpoints WHERE run_id = ? ORDER BY step ASC LIMIT ?',
          cleanRunId,
          bounded,
        ).toArray())
      : (memoryStore.get(cleanRunId) ?? []).slice(-bounded);
    return rows.map(decodeAndVerifyRow).filter(r => r.ok && r.found).map(r => r.checkpoint);
  }

  function clearCheckpoints(runId) {
    const cleanRunId = typeof runId === 'string' ? runId.trim() : '';
    if (!cleanRunId) return { cleared: 0 };
    if (sql && typeof sql.exec === 'function') {
      ensureSchema();
      const res = sql.exec('DELETE FROM loop_checkpoints WHERE run_id = ?', cleanRunId);
      return { cleared: Number(res?.rowsWritten ?? 0) };
    }
    const prev = memoryStore.get(cleanRunId)?.length ?? 0;
    memoryStore.delete(cleanRunId);
    return { cleared: prev };
  }

  return {
    saveCheckpoint,
    loadLatestCheckpoint,
    resumeLoop,
    listCheckpoints,
    clearCheckpoints,
  };
}

// ---- 2. Trace Propagation & Bounded Span Recorder --------------------

export const TRACE_SPANS_DDL = `CREATE TABLE IF NOT EXISTS trace_spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  run_id TEXT,
  hop TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  attrs_json TEXT NOT NULL
)`;

export const TRACE_SPANS_TRACE_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_trace_spans_trace ON trace_spans (trace_id, started_at)`;
export const TRACE_SPANS_STARTED_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_trace_spans_started ON trace_spans (started_at)`;

export function propagateTraceContext({ headers = null, payload = null, seed = '', hop = null } = {}) {
  const rawTraceparent = extractTraceparent(headers) ?? payload?.traceparent ?? null;
  const resolvedSeed = hop ? `${seed}:${hop}` : seed;
  const active = resolveDispatchTrace({ traceparent: rawTraceparent, seed: resolvedSeed });
  return {
    trace_id: active.trace_id,
    span_id: active.span_id,
    parent_span_id: active.parent_span_id,
    sampled: active.sampled,
    traceparent: active.traceparent,
    origin: active.origin,
    hop: hop ? String(hop).slice(0, 64) : null,
    headers: injectTraceHeaders(headers, active),
  };
}

function sanitizeSpanAttrs(attrs, secrets, maxAttrBytes) {
  const clean = {};
  if (isPlainObject(attrs)) {
    for (const [k, v] of Object.entries(attrs)) {
      if (POISON_KEYS.has(k) || v === undefined) continue;
      if (typeof v === 'number' && Number.isFinite(v)) {
        clean[k] = v;
        continue;
      }
      if (typeof v === 'boolean' || v === null) {
        clean[k] = v;
        continue;
      }
      const rawStr = typeof v === 'string' ? v : JSON.stringify(v);
      if (SECRET_SHAPED_RE.test(rawStr)) continue;
      const redacted = redactSensitiveText(rawStr, secrets, 256);
      if (redacted.includes('[REDACTED]') || redacted.includes('_REDACTED]')) continue;
      clean[k] = redacted;
    }
  }
  let json = JSON.stringify(clean);
  if (utf8Bytes(json) > maxAttrBytes) {
    json = JSON.stringify({ truncated: true, keys: Object.keys(clean).slice(0, 16) });
  }
  return json;
}

export function createTraceSpanRecorder({
  sql = null,
  tx = null,
  maxSpans = DEFAULT_MAX_TRACE_SPANS,
  batchSize = 8,
  maxPending = null,
  maxAttrBytes = DEFAULT_MAX_SPAN_ATTR_BYTES,
  secrets = [],
  now = () => Date.now(),
} = {}) {
  const pending = [];
  const memorySpans = [];
  const maxPendingSpans = Math.max(1, Math.trunc(Number(maxPending) || Math.max(maxSpans, batchSize, 1)));
  let ddlReady = false;
  let seq = 0;
  let totalRecorded = 0;
  let totalFlushed = 0;
  let totalTrimmed = 0;
  let totalDroppedOnOverflow = 0;

  function ensureSchema({ commitDdl = true } = {}) {
    if (ddlReady || !sql || typeof sql.exec !== 'function') return false;
    sql.exec(TRACE_SPANS_DDL);
    sql.exec(TRACE_SPANS_TRACE_INDEX_DDL);
    sql.exec(TRACE_SPANS_STARTED_INDEX_DDL);
    if (commitDdl) ddlReady = true;
    return true;
  }

  function restorePending(batch) {
    const newlyArrived = pending.splice(0, pending.length);
    const restored = [...batch, ...newlyArrived];
    const overflow = restored.length - maxPendingSpans;
    if (overflow > 0) {
      restored.splice(0, overflow);
      totalDroppedOnOverflow += overflow;
    }
    pending.push(...restored);
  }

  function flush() {
    if (pending.length === 0) return { flushed: false, count: 0 };
    const batch = pending.splice(0, pending.length);
    if (!sql || typeof sql.exec !== 'function') {
      for (const span of batch) memorySpans.push(span);
      if (memorySpans.length > maxSpans) {
        const drop = memorySpans.length - maxSpans;
        memorySpans.splice(0, drop);
        totalTrimmed += drop;
      }
      totalFlushed += batch.length;
      return { flushed: true, count: batch.length, persistence: 'in_memory' };
    }
    let ranSchema = false;
    let trimmedInTx = 0;
    const runBatch = () => {
      ranSchema = ensureSchema({ commitDdl: false });
      for (const s of batch) {
        sql.exec(
          `INSERT OR REPLACE INTO trace_spans (
            span_id, trace_id, parent_span_id, run_id, hop, status, started_at, duration_ms, attrs_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          s.span_id,
          s.trace_id,
          s.parent_span_id,
          s.run_id,
          s.hop,
          s.status,
          s.started_at,
          s.duration_ms,
          s.attrs_json,
        );
      }
      if (Number.isFinite(maxSpans) && maxSpans > 0) {
        const del = sql.exec(
          `DELETE FROM trace_spans WHERE rowid IN (
            SELECT rowid FROM trace_spans ORDER BY started_at ASC
            LIMIT MAX(0, (SELECT COUNT(*) FROM trace_spans) - ?)
          )`,
          Math.trunc(maxSpans),
        );
        trimmedInTx = Number(del?.rowsWritten ?? 0);
      }
    };
    try {
      if (typeof tx === 'function') tx(runBatch);
      else runBatch();
    } catch (err) {
      restorePending(batch);
      throw err;
    }
    if (ranSchema) ddlReady = true;
    totalFlushed += batch.length;
    totalTrimmed += trimmedInTx;
    return { flushed: true, count: batch.length, persistence: 'sqlite' };
  }

  function recordSpan({
    traceId,
    spanId = null,
    parentSpanId = null,
    runId = null,
    hop = 'step',
    status = 'ok',
    startedAt = now(),
    durationMs = 0,
    attrs = {},
  } = {}) {
    const cleanTraceId = typeof traceId === 'string' ? traceId.trim().toLowerCase() : '';
    if (!TRACE_ID_RE.test(cleanTraceId) || cleanTraceId === '0'.repeat(32)) {
      return { recorded: false, reason: 'invalid_trace_id' };
    }
    seq += 1;
    const cleanHop = String(hop || 'step').slice(0, 64);
    const cleanSpanId = typeof spanId === 'string' && /^[0-9a-f]{16}$/.test(spanId) && spanId !== '0'.repeat(16)
      ? spanId
      : deterministicSpanId(`${cleanTraceId}:${cleanHop}:${startedAt}:${seq}`);
    const span = {
      span_id: cleanSpanId,
      trace_id: cleanTraceId,
      parent_span_id: typeof parentSpanId === 'string' && /^[0-9a-f]{16}$/.test(parentSpanId) ? parentSpanId : null,
      run_id: typeof runId === 'string' && runId.trim() ? runId.trim().slice(0, 128) : null,
      hop: cleanHop,
      status: String(status || 'ok').slice(0, 32),
      started_at: Number.isFinite(Number(startedAt)) ? Math.trunc(Number(startedAt)) : now(),
      duration_ms: Math.max(0, Math.trunc(Number(durationMs) || 0)),
      attrs_json: sanitizeSpanAttrs(attrs, secrets, maxAttrBytes),
    };
    pending.push(span);
    totalRecorded += 1;
    let flushed = false;
    if (pending.length >= Math.max(1, batchSize)) {
      flushed = flush().flushed;
    }
    return { recorded: true, span_id: cleanSpanId, trace_id: cleanTraceId, flushed };
  }

  function startSpan({ trace = null, runId = null, hop = 'step', attrs = {}, startedAt = now() } = {}) {
    const derived = trace && TRACE_ID_RE.test(trace.trace_id ?? '')
      ? childSpan(trace, `${hop}:${seq + 1}`)
      : null;
    return {
      trace_id: derived?.trace_id ?? null,
      span_id: derived?.span_id ?? null,
      parent_span_id: derived?.parent_span_id ?? null,
      end({ status = 'ok', attrs: endAttrs = {}, finishedAt = now() } = {}) {
        return recordSpan({
          traceId: derived?.trace_id ?? trace?.trace_id,
          spanId: derived?.span_id ?? null,
          parentSpanId: derived?.parent_span_id ?? null,
          runId,
          hop,
          status,
          startedAt,
          durationMs: Math.max(0, Number(finishedAt) - Number(startedAt)),
          attrs: { ...attrs, ...endAttrs },
        });
      },
    };
  }

  function getTraceSpans(traceId, limit = 100) {
    const cleanTraceId = typeof traceId === 'string' ? traceId.trim().toLowerCase() : '';
    if (!TRACE_ID_RE.test(cleanTraceId)) return [];
    const bounded = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    const persisted = sql && typeof sql.exec === 'function'
      ? (ensureSchema(), sql.exec(
          'SELECT * FROM trace_spans WHERE trace_id = ? ORDER BY started_at ASC LIMIT ?',
          cleanTraceId,
          bounded,
        ).toArray())
      : memorySpans.filter(s => s.trace_id === cleanTraceId);
    const combined = [...persisted, ...pending.filter(s => s.trace_id === cleanTraceId)];
    const dedup = new Map();
    for (const s of combined) {
      dedup.set(s.span_id, { ...s, attrs: JSON.parse(s.attrs_json || '{}') });
    }
    return [...dedup.values()].sort((a, b) => a.started_at - b.started_at).slice(0, bounded);
  }

  function stats() {
    return {
      persistence: sql && typeof sql.exec === 'function' ? 'batched_sqlite' : 'in_memory_only',
      pending_spans: pending.length,
      total_recorded: totalRecorded,
      total_flushed: totalFlushed,
      total_trimmed: totalTrimmed,
      total_dropped_on_overflow: totalDroppedOnOverflow,
      max_spans: maxSpans,
      max_pending: maxPendingSpans,
    };
  }

  return {
    recordSpan,
    startSpan,
    flush,
    getTraceSpans,
    stats,
  };
}

// ---- 3. Hardened JSON Salvage for LLM Outputs --------------------------

function normalizeJsonLike(src) {
  let out = '';
  let i = 0;
  let inDouble = false;
  let inSingle = false;
  let esc = false;

  const prevNonSpaceChar = () => {
    for (let j = out.length - 1; j >= 0; j -= 1) {
      if (!/\s/.test(out[j])) return out[j];
    }
    return '';
  };

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];

    if (inDouble) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }

    if (inSingle) {
      if (esc) {
        out += ch === "'" ? "'" : ch === '"' ? '\\"' : `\\${ch}`;
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === "'") {
        out += '"';
        inSingle = false;
      } else if (ch === '"') {
        out += '\\"';
      } else if (ch === '\n') {
        out += '\\n';
      } else if (ch === '\r') {
        out += '\\r';
      } else {
        out += ch;
      }
      i += 1;
      continue;
    }

    // Outside strings: strip // line comments and /* ... */ block comments.
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      out += '"';
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += '"';
      i += 1;
      continue;
    }

    // Strip trailing commas immediately before } or ].
    if (ch === ']' || ch === '}') {
      let j = out.length - 1;
      while (j >= 0 && /\s/.test(out[j])) j -= 1;
      if (j >= 0 && out[j] === ',') {
        out = out.slice(0, j) + out.slice(j + 1);
      }
      out += ch;
      i += 1;
      continue;
    }

    // Quote unquoted object keys after { or ,
    if (/[A-Za-z_$]/.test(ch) && (prevNonSpaceChar() === '{' || prevNonSpaceChar() === ',')) {
      const rest = src.slice(i);
      const keyMatch = /^([A-Za-z_$][A-Za-z0-9_$-]*)\s*:/.exec(rest);
      if (keyMatch) {
        out += `"${keyMatch[1]}":`;
        i += keyMatch[0].length;
        continue;
      }
    }

    // Normalize Pythonic literals outside strings when standalone tokens.
    if (ch === 'T' || ch === 'F' || ch === 'N') {
      const rest = src.slice(i);
      const pyMatch = /^(True|False|None)(?![A-Za-z0-9_$])/.exec(rest);
      if (pyMatch) {
        const mapped = pyMatch[1] === 'True' ? 'true' : pyMatch[1] === 'False' ? 'false' : 'null';
        out += mapped;
        i += pyMatch[1].length;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  // If an unclosed single-quoted string reached EOF, close it cleanly as double-quoted.
  if (inSingle) out += '"';
  return out;
}

function repairTruncatedJson(src, maxDepth = DEFAULT_MAX_JSON_DEPTH) {
  const stack = [];
  let inString = false;
  let esc = false;
  let tokenStart = -1;
  let maxSeenDepth = 0;

  const top = () => stack[stack.length - 1];

  const finishPrimitiveToken = (endIdx) => {
    if (tokenStart < 0) return true;
    const raw = src.slice(tokenStart, endIdx);
    tokenStart = -1;
    const valid = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(raw);
    if (valid && stack.length > 0) {
      top().lastSafeLen = endIdx;
      top().expect = 'comma_or_end';
    }
    return valid;
  };

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inString) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') {
        inString = false;
        if (stack.length > 0) {
          const frame = top();
          if (frame.type === '{' && frame.expect === 'key_or_end') {
            frame.expect = 'colon';
          } else {
            frame.lastSafeLen = i + 1;
            frame.expect = 'comma_or_end';
          }
        }
      }
      continue;
    }

    if (/\s/.test(ch)) {
      if (tokenStart >= 0) finishPrimitiveToken(i);
      continue;
    }

    if (ch === ',' || ch === ':' || ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === '"') {
      if (tokenStart >= 0) finishPrimitiveToken(i);
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{' || ch === '[') {
      stack.push({
        type: ch,
        lastSafeLen: i + 1,
        expect: ch === '{' ? 'key_or_end' : 'value_or_end',
      });
      if (stack.length > maxSeenDepth) maxSeenDepth = stack.length;
      if (maxSeenDepth > maxDepth) return { ok: false, error: 'max_depth_exceeded' };
      continue;
    }

    if (ch === '}' || ch === ']') {
      const expectedOpen = ch === '}' ? '{' : '[';
      if (stack.length === 0 || top().type !== expectedOpen) {
        return { ok: false, error: 'mismatched_delimiter' };
      }
      stack.pop();
      if (stack.length > 0) {
        top().lastSafeLen = i + 1;
        top().expect = 'comma_or_end';
      } else {
        // Complete balanced root object/array reached!
        return { ok: true, text: src.slice(0, i + 1), repaired: false };
      }
      continue;
    }

    if (ch === ':') {
      if (stack.length > 0 && top().type === '{') top().expect = 'value';
      continue;
    }

    if (ch === ',') {
      if (stack.length > 0) top().expect = top().type === '{' ? 'key_or_end' : 'value_or_end';
      continue;
    }

    if (tokenStart < 0) tokenStart = i;
  }

  if (stack.length === 0) {
    if (inString) {
      const trimmed = esc ? src.slice(0, -1) : src;
      return { ok: true, text: `${trimmed}"`, repaired: true };
    }
    return { ok: true, text: src, repaired: false };
  }

  let out = src;
  let repaired = false;

  if (inString) {
    const frame = top();
    if (frame.type === '{' && frame.expect === 'key_or_end') {
      out = out.slice(0, frame.lastSafeLen);
      repaired = true;
    } else {
      if (esc) out = out.slice(0, -1);
      out += '"';
      frame.lastSafeLen = out.length;
      frame.expect = 'comma_or_end';
      repaired = true;
    }
  } else if (tokenStart >= 0) {
    if (!finishPrimitiveToken(out.length)) {
      out = out.slice(0, top().lastSafeLen);
      repaired = true;
    }
  }

  if (out.length > top().lastSafeLen) {
    out = out.slice(0, top().lastSafeLen);
    repaired = true;
  }

  while (stack.length > 0) {
    const frame = stack.pop();
    out += frame.type === '{' ? '}' : ']';
    repaired = true;
  }

  return { ok: true, text: out, repaired };
}

function extractCandidates(text) {
  const candidates = [];
  const seen = new Set();
  const push = (str, source) => {
    const s = str.trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    candidates.push({ text: s, source });
  };

  // 1. Closed markdown code fences
  const closedFenceRe = /```(?:jsonc?|javascript|js)?[ \t]*(?:\r?\n)?([\s\S]*?)```/gi;
  let m;
  while ((m = closedFenceRe.exec(text)) !== null) {
    push(m[1], 'fenced');
  }

  // 2. Unclosed opening markdown fence (truncated output)
  const openFenceMatch = /```(?:jsonc?|javascript|js)?[ \t]*\r?\n([\s\S]+)$/i.exec(text);
  if (openFenceMatch && !/```/.test(openFenceMatch[1])) {
    push(openFenceMatch[1], 'unclosed_fence');
  }

  // 3. Whole trimmed text
  push(text, 'whole');

  // 4. First up to 8 '{' or '[' offsets in prose
  let foundStarts = 0;
  for (let i = 0; i < text.length && foundStarts < 8; i += 1) {
    if (text[i] === '{' || text[i] === '[') {
      push(text.slice(i), i === 0 ? 'whole' : 'prose_extract');
      foundStarts += 1;
    }
  }
  return candidates;
}

function validateValueConstraints(value, { expectedType = 'any', requiredKeys = null } = {}) {
  if (expectedType === 'object' && !isPlainObject(value)) return 'expected_object';
  if (expectedType === 'array' && !Array.isArray(value)) return 'expected_array';
  if (Array.isArray(requiredKeys) && requiredKeys.length > 0) {
    if (!isPlainObject(value)) return 'required_keys_need_object';
    for (const key of requiredKeys) {
      if (!Object.hasOwn(value, key)) return `missing_required_key:${key}`;
    }
  }
  return null;
}

export function salvageJsonOutput(rawText, {
  expectedType = 'any',
  requiredKeys = null,
  maxInputChars = DEFAULT_MAX_JSON_INPUT_CHARS,
  maxDepth = DEFAULT_MAX_JSON_DEPTH,
} = {}) {
  if (typeof rawText !== 'string') {
    return { ok: false, value: null, salvaged: false, truncated: false, method: null, repairs: [], error: 'non_string_input' };
  }
  if (rawText.length > maxInputChars) {
    return { ok: false, value: null, salvaged: false, truncated: false, method: null, repairs: [], error: 'input_too_large' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, value: null, salvaged: false, truncated: false, method: null, repairs: [], error: 'empty_input' };
  }

  // Fast path: strict JSON
  try {
    const strictVal = sanitizeJsonValue(JSON.parse(trimmed), { maxDepth });
    const constraintErr = validateValueConstraints(strictVal, { expectedType, requiredKeys });
    if (!constraintErr) {
      return { ok: true, value: strictVal, salvaged: false, truncated: false, method: 'strict', repairs: [], error: null };
    }
  } catch { /* fall through to salvage */ }

  const candidates = extractCandidates(trimmed);
  let lastError = 'unrecoverable_json';

  for (const cand of candidates) {
    const repairs = [];
    if (cand.source === 'fenced') repairs.push('strip_fence');
    if (cand.source === 'unclosed_fence') repairs.push('strip_unclosed_fence');
    if (cand.source === 'prose_extract') repairs.push('strip_prose_prefix');

    // Try strict parse of extracted candidate first
    try {
      const parsed = sanitizeJsonValue(JSON.parse(cand.text), { maxDepth });
      const constraintErr = validateValueConstraints(parsed, { expectedType, requiredKeys });
      if (!constraintErr) {
        return {
          ok: true,
          value: parsed,
          salvaged: cand.source !== 'whole',
          truncated: cand.source === 'unclosed_fence',
          method: cand.source === 'fenced' ? 'fenced' : 'prose_extract',
          repairs,
          error: null,
        };
      }
      lastError = constraintErr;
    } catch { /* try normalize + repair */ }

    const normalized = normalizeJsonLike(cand.text);
    if (normalized !== cand.text) repairs.push('normalize_json_quirks');

    try {
      const parsed = sanitizeJsonValue(JSON.parse(normalized), { maxDepth });
      const constraintErr = validateValueConstraints(parsed, { expectedType, requiredKeys });
      if (!constraintErr) {
        return {
          ok: true,
          value: parsed,
          salvaged: true,
          truncated: cand.source === 'unclosed_fence',
          method: cand.source === 'fenced' ? 'fenced' : 'normalized',
          repairs,
          error: null,
        };
      }
      lastError = constraintErr;
    } catch { /* try truncation repair */ }

    if (normalized.startsWith('{') || normalized.startsWith('[')) {
      const repaired = repairTruncatedJson(normalized, maxDepth);
      if (repaired.ok) {
        if (repaired.repaired) repairs.push('close_truncated_delimiters');
        try {
          const parsed = sanitizeJsonValue(JSON.parse(repaired.text), { maxDepth });
          const constraintErr = validateValueConstraints(parsed, { expectedType, requiredKeys });
          if (!constraintErr) {
            return {
              ok: true,
              value: parsed,
              salvaged: true,
              truncated: repaired.repaired || cand.source === 'unclosed_fence',
              method: repaired.repaired ? 'truncated_repair' : (cand.source === 'fenced' ? 'fenced' : 'prose_extract'),
              repairs,
              error: null,
            };
          }
          lastError = constraintErr;
        } catch (err) {
          lastError = err?.message || 'parse_failed';
        }
      } else {
        lastError = repaired.error;
      }
    }
  }

  return {
    ok: false,
    value: null,
    salvaged: false,
    truncated: false,
    method: null,
    repairs: [],
    error: lastError,
  };
}

export const parseJsonWithSalvage = salvageJsonOutput;

// ---- 4. Offline Calibration Dataset Evaluator ------------------------

function computeMetrics({ tp, fp, tn, fn }) {
  const total = tp + fp + tn + fn;
  const precision = tp + fp > 0 ? tp / (tp + fp) : (fn === 0 ? 1 : 0);
  const recall = tp + fn > 0 ? tp / (tp + fn) : (fp === 0 ? 1 : 0);
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const accuracy = total > 0 ? (tp + tn) / total : 1;
  return { total, tp, fp, tn, fn, precision, recall, f1, accuracy };
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}

export function evaluateCalibrationDataset(dataset) {
  if (!isPlainObject(dataset) || !Array.isArray(dataset.cases)) {
    throw new Error('Calibration dataset must be an object with a cases array');
  }
  const buckets = {
    classifier: { tp: 0, fp: 0, tn: 0, fn: 0, passed: 0, failed: 0 },
    json_salvage: { tp: 0, fp: 0, tn: 0, fn: 0, passed: 0, failed: 0 },
    loop_checkpoint: { tp: 0, fp: 0, tn: 0, fn: 0, passed: 0, failed: 0 },
  };
  const failures = [];
  const seenIds = new Set();

  for (const c of dataset.cases) {
    if (!c?.id || seenIds.has(c.id)) {
      throw new Error(`Invalid or duplicate calibration case id: ${c?.id}`);
    }
    seenIds.add(c.id);
    const bucket = buckets[c.kind];
    if (!bucket) throw new Error(`Unknown calibration case kind: ${c.kind}`);

    if (c.kind === 'classifier') {
      const actual = detectFalseSuccessOutput(c.input, c.options ?? {});
      const predPos = Boolean(actual.invalid);
      const expPos = Boolean(c.expected?.invalid);
      if (predPos && expPos) bucket.tp += 1;
      else if (predPos && !expPos) bucket.fp += 1;
      else if (!predPos && !expPos) bucket.tn += 1;
      else bucket.fn += 1;

      const reasonOk = c.expected?.reason == null || actual.reason === c.expected.reason;
      if (predPos === expPos && reasonOk) bucket.passed += 1;
      else {
        bucket.failed += 1;
        failures.push({ id: c.id, kind: c.kind, expected: c.expected, actual });
      }
      continue;
    }

    if (c.kind === 'json_salvage') {
      const actual = salvageJsonOutput(c.input, c.options ?? {});
      const predPos = Boolean(actual.ok);
      const expPos = Boolean(c.expected?.ok);
      if (predPos && expPos) bucket.tp += 1;
      else if (predPos && !expPos) bucket.fp += 1;
      else if (!predPos && !expPos) bucket.tn += 1;
      else bucket.fn += 1;

      const valueOk = !Object.hasOwn(c.expected ?? {}, 'value') || deepEqual(actual.value, c.expected.value);
      const truncOk = !Object.hasOwn(c.expected ?? {}, 'truncated') || actual.truncated === c.expected.truncated;
      const salvOk = !Object.hasOwn(c.expected ?? {}, 'salvaged') || actual.salvaged === c.expected.salvaged;
      if (predPos === expPos && valueOk && truncOk && salvOk) bucket.passed += 1;
      else {
        bucket.failed += 1;
        failures.push({ id: c.id, kind: c.kind, expected: c.expected, actual });
      }
      continue;
    }

    if (c.kind === 'loop_checkpoint') {
      const cp = createLoopCheckpointer(c.options ?? {});
      let lastRes = null;
      for (const act of c.actions ?? []) {
        if (act.op === 'save') lastRes = cp.saveCheckpoint(act.args);
        else if (act.op === 'resume') lastRes = cp.resumeLoop(act.runId, act.args);
        else if (act.op === 'load') lastRes = cp.loadLatestCheckpoint(act.runId);
        else throw new Error(`Unknown loop_checkpoint op: ${act.op}`);
      }
      const predPos = Boolean(lastRes?.ok ?? lastRes?.resumable);
      const expPos = Boolean(c.expected?.ok ?? c.expected?.resumable);
      if (predPos && expPos) bucket.tp += 1;
      else if (predPos && !expPos) bucket.fp += 1;
      else if (!predPos && !expPos) bucket.tn += 1;
      else bucket.fn += 1;

      const reasonOk = !Object.hasOwn(c.expected ?? {}, 'reason') || lastRes?.reason === c.expected.reason;
      const stepOk = !Object.hasOwn(c.expected ?? {}, 'next_step') || lastRes?.next_step === c.expected.next_step;
      if (predPos === expPos && reasonOk && stepOk) bucket.passed += 1;
      else {
        bucket.failed += 1;
        failures.push({ id: c.id, kind: c.kind, expected: c.expected, actual: lastRes });
      }
    }
  }

  const overallCounts = { tp: 0, fp: 0, tn: 0, fn: 0 };
  const byKind = {};
  let passed = 0;
  let failed = 0;
  for (const [kind, b] of Object.entries(buckets)) {
    overallCounts.tp += b.tp;
    overallCounts.fp += b.fp;
    overallCounts.tn += b.tn;
    overallCounts.fn += b.fn;
    passed += b.passed;
    failed += b.failed;
    byKind[kind] = { ...computeMetrics(b), passed: b.passed, failed: b.failed };
  }
  const overall = computeMetrics(overallCounts);
  return {
    version: dataset.version ?? '1.0',
    ok: failed === 0,
    total: overall.total,
    passed,
    failed,
    ...overall,
    by_kind: byKind,
    failures,
  };
}
