// W3C Trace Context propagation (traceparent), no OTel SDK.
// Correlation only: wrangler traces.enabled stays false ($0 invariant);
// this gives every hop (ingress -> DO -> provider -> delivery) a shared
// trace_id/span linkage in telemetry without paid tracing.
// Malformed traceparent fails closed to a fresh trace and is never
// echoed back unvalidated.

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;
const VERSION_RE = /^[0-9a-f]{2}$/;
const FLAGS_RE = /^[0-9a-f]{2}$/;

export function parseTraceparent(value) {
  if (typeof value !== 'string') return null;
  const parts = value.trim().toLowerCase().split('-');
  if (parts.length < 4) return null;
  const [version, traceId, spanId, flags] = parts;
  if (version === 'ff' || !VERSION_RE.test(version)) return null;
  if (!TRACE_ID_RE.test(traceId) || traceId === '0'.repeat(32)) return null;
  if (!SPAN_ID_RE.test(spanId) || spanId === '0'.repeat(16)) return null;
  if (!FLAGS_RE.test(flags)) return null;
  // Version 00 must have exactly 4 fields (W3C); future versions may
  // carry extra fields, which we ignore rather than echo.
  if (version === '00' && parts.length !== 4) return null;
  return { version, trace_id: traceId, span_id: spanId, sampled: (parseInt(flags, 16) & 1) === 1 };
}

export function formatTraceparent({ trace_id, span_id, sampled = true } = {}) {
  if (!TRACE_ID_RE.test(trace_id ?? '') || !SPAN_ID_RE.test(span_id ?? '')) return null;
  return `00-${trace_id}-${span_id}-${sampled ? '01' : '00'}`;
}

function randomHex(bytes) {
  const buf = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(buf);
  let hex = [...buf].map(b => b.toString(16).padStart(2, '0')).join('');
  if (/^0+$/.test(hex)) hex = hex.slice(0, -1) + '1';
  return hex;
}

// Deterministic ids from a seed (job key): dispatch retries with the
// same idempotency key derive the same trace, so trace injection can
// never turn a deduplicated replay into a payload conflict.
export function deterministicTraceId(seed) {
  let h1 = 0x811c9dc5; let h2 = 0x01000193; let h3 = 0xdeadbeef; let h4 = 0x41c64e6d;
  const text = String(seed ?? '');
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c ^ (i * 31)), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ (c + (i * 17)), 0x27d4eb2f) >>> 0;
  }
  const hex = [h1, h2, h3, h4].map(h => h.toString(16).padStart(8, '0')).join('');
  return hex === '0'.repeat(32) ? `${hex.slice(0, 31)}1` : hex;
}

export function deterministicSpanId(seed) {
  return deterministicTraceId(seed).slice(0, 16) === '0'.repeat(16)
    ? '0000000000000001'
    : deterministicTraceId(seed).slice(0, 16);
}

// Resolve the trace for a dispatch: valid incoming traceparent wins
// (child span for this hop); malformed/absent derives deterministically
// from the job key. Never echoes an unvalidated value.
export function resolveDispatchTrace({ traceparent = null, seed = '' } = {}) {
  const incoming = parseTraceparent(traceparent);
  if (incoming) {
    const spanId = deterministicSpanId(`${incoming.trace_id}:${seed}`);
    return {
      trace_id: incoming.trace_id,
      span_id: spanId,
      parent_span_id: incoming.span_id,
      sampled: incoming.sampled,
      traceparent: formatTraceparent({ trace_id: incoming.trace_id, span_id: spanId, sampled: incoming.sampled }),
      origin: 'incoming',
    };
  }
  const traceId = deterministicTraceId(seed);
  const spanId = deterministicSpanId(`${traceId}:${seed}`);
  return {
    trace_id: traceId,
    span_id: spanId,
    parent_span_id: null,
    sampled: true,
    traceparent: formatTraceparent({ trace_id: traceId, span_id: spanId, sampled: true }),
    origin: traceparent ? 'malformed_replaced' : 'derived',
  };
}

export function childSpan(trace, hop) {
  if (!trace?.trace_id || !TRACE_ID_RE.test(trace.trace_id)) return null;
  const spanId = deterministicSpanId(`${trace.trace_id}:${trace.span_id ?? ''}:${hop}`);
  return {
    trace_id: trace.trace_id,
    span_id: spanId,
    parent_span_id: trace.span_id ?? null,
    sampled: trace.sampled !== false,
    traceparent: formatTraceparent({ trace_id: trace.trace_id, span_id: spanId, sampled: trace.sampled !== false }),
    hop: String(hop ?? '').slice(0, 64),
  };
}

export function injectTraceHeaders(headers, trace) {
  const out = { ...(headers ?? {}) };
  const tp = trace?.traceparent ?? formatTraceparent(trace ?? {});
  if (tp) out.traceparent = tp;
  return out;
}

export function extractTraceparent(headers) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get('traceparent');
  return headers.traceparent ?? headers.Traceparent ?? null;
}

const LOG_SAFE_KEYS = ['trace_id', 'span_id', 'parent_span_id', 'task_id', 'agent', 'event', 'status', 'hop', 'latency_ms'];
const SECRET_SHAPED_RE = /(sk-[A-Za-z0-9]|Bearer\s|ghp_[A-Za-z0-9]|xox[bap]-|AKIA[0-9A-Z]{16}|-----BEGIN)/;

// Structured log line: allowlisted keys only, secret-shaped values are
// dropped whole (never partially emitted). Names/codes only.
export function structuredTraceLog(fields = {}) {
  const line = {};
  for (const key of LOG_SAFE_KEYS) {
    const value = fields[key];
    if (value == null) continue;
    if (typeof value === 'number' && Number.isFinite(value)) { line[key] = value; continue; }
    const text = String(value).slice(0, 128);
    if (SECRET_SHAPED_RE.test(text)) continue;
    line[key] = text;
  }
  return JSON.stringify(line);
}

export function newTrace() {
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return {
    trace_id: traceId, span_id: spanId, parent_span_id: null, sampled: true,
    traceparent: formatTraceparent({ trace_id: traceId, span_id: spanId, sampled: true }),
    origin: 'fresh',
  };
}
