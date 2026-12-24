// Structured verdict v1 (deep-audit 2026-12-13, Claude-review root fix).
//
// The false-success classifier (output-classifier.mjs) is a shape table:
// every new failure spelling needs a new row. This module is the exit
// from that arms race for agents that can emit structure: ONE strict
// schema, validated fail-closed. Rules:
//   - A verdict is only "structured" when it carries verdict_version: 1.
//     Plain prose keeps flowing through the existing classifier
//     unchanged (no valid legacy output breaks).
//   - Once the marker is present, ANY schema violation is invalid
//     (structured_verdict_invalid) — a half-structured claim must never
//     launder itself as prose success.
//   - status "succeeded" requires >=1 evidence ref; failed/blocked
//     require error.code; unknown/partial are never success.
//   - A valid structured "succeeded" does NOT bypass the classifier:
//     detectFalseSuccessOutput still scans the whole output, so an
//     embedded error anywhere still wins. Schema != authorization.

export const VERDICT_VERSION = 1;
export const VERDICT_STATUSES = Object.freeze(['succeeded', 'failed', 'blocked', 'partial', 'unknown']);
export const EVIDENCE_KINDS = Object.freeze(['commit', 'test', 'url', 'message_id', 'file', 'run_id']);

const ALLOWED_KEYS = new Set([
  'verdict_version', 'job_id', 'agent', 'status', 'evidence', 'error',
  'summary', 'trace_id', 'ts',
]);

export const VERDICT_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'ai-agent-bridge/verdict-v1',
  type: 'object',
  additionalProperties: false,
  required: ['verdict_version', 'status'],
  properties: {
    verdict_version: { const: 1 },
    job_id: { type: 'string', minLength: 1, maxLength: 200 },
    agent: { type: 'string', minLength: 1, maxLength: 64 },
    status: { enum: [...VERDICT_STATUSES] },
    evidence: {
      type: 'array', maxItems: 32,
      items: {
        type: 'object', additionalProperties: false,
        required: ['kind', 'ref'],
        properties: {
          kind: { enum: [...EVIDENCE_KINDS] },
          ref: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
    error: {
      type: 'object', additionalProperties: false,
      required: ['code'],
      properties: {
        code: { type: 'string', minLength: 1, maxLength: 128 },
        retryable: { type: 'boolean' },
        message: { type: 'string', maxLength: 2000 },
      },
    },
    summary: { type: 'string', maxLength: 2000 },
    trace_id: { type: 'string', maxLength: 128 },
    ts: { type: 'string', maxLength: 64 },
  },
});

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Validate a parsed object as a verdict v1. Returns { ok, issues[] }.
// Never throws; unknown keys are issues (strict, fail-closed).
export function validateStructuredVerdict(value) {
  const issues = [];
  if (!isPlainObject(value)) return { ok: false, issues: ['not_an_object'] };
  for (const key of Object.keys(value)) {
    if (!ALLOWED_KEYS.has(key)) issues.push(`unknown_key:${key}`);
  }
  if (value.verdict_version !== VERDICT_VERSION) issues.push('verdict_version_not_1');
  if (!VERDICT_STATUSES.includes(value.status)) issues.push('status_not_in_enum');
  if (value.job_id !== undefined && (typeof value.job_id !== 'string' || !value.job_id.trim() || value.job_id.length > 200)) issues.push('job_id_invalid');
  if (value.agent !== undefined && (typeof value.agent !== 'string' || !value.agent.trim() || value.agent.length > 64)) issues.push('agent_invalid');
  if (value.summary !== undefined && (typeof value.summary !== 'string' || value.summary.length > 2000)) issues.push('summary_invalid');
  if (value.trace_id !== undefined && (typeof value.trace_id !== 'string' || value.trace_id.length > 128)) issues.push('trace_id_invalid');
  if (value.ts !== undefined && (typeof value.ts !== 'string' || value.ts.length > 64)) issues.push('ts_invalid');

  let evidenceCount = 0;
  if (value.evidence !== undefined) {
    if (!Array.isArray(value.evidence) || value.evidence.length > 32) {
      issues.push('evidence_invalid');
    } else {
      for (const item of value.evidence) {
        if (!isPlainObject(item)
          || Object.keys(item).some(k => k !== 'kind' && k !== 'ref')
          || !EVIDENCE_KINDS.includes(item.kind)
          || typeof item.ref !== 'string' || !item.ref.trim() || item.ref.length > 500) {
          issues.push('evidence_item_invalid');
        } else {
          evidenceCount += 1;
        }
      }
    }
  }
  if (value.error !== undefined) {
    const e = value.error;
    if (!isPlainObject(e)
      || Object.keys(e).some(k => !['code', 'retryable', 'message'].includes(k))
      || typeof e.code !== 'string' || !e.code.trim() || e.code.length > 128
      || (e.retryable !== undefined && typeof e.retryable !== 'boolean')
      || (e.message !== undefined && (typeof e.message !== 'string' || e.message.length > 2000))) {
      issues.push('error_invalid');
    }
  }
  // Cross-field honesty rules.
  if (value.status === 'succeeded' && evidenceCount < 1) issues.push('succeeded_without_evidence');
  if (value.status === 'succeeded' && value.error !== undefined) issues.push('succeeded_with_error');
  if ((value.status === 'failed' || value.status === 'blocked') && value.error === undefined) issues.push('failure_without_error_code');
  return { ok: issues.length === 0, issues };
}

const MARKER_RE = /["']?verdict_version["']?\s*[:=]/;

// Extract a structured verdict from raw agent output.
// Returns { kind: 'absent' } when no marker is present (legacy path),
// { kind: 'structured', verdict } when a valid verdict object is found
// (bare JSON, fenced JSON, or a JSON object embedded in prose), and
// { kind: 'malformed', issues } when the marker is present but no valid
// verdict can be extracted — callers must fail closed on malformed.
export function parseStructuredVerdict(output) {
  const text = String(output ?? '');
  if (!MARKER_RE.test(text)) return { kind: 'absent' };

  const candidates = [];
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  let m;
  while ((m = fence.exec(text)) !== null) candidates.push(m[1]);
  candidates.push(text.trim());
  // Embedded object: O(n) single-pass stack-based balanced {...} extractor.
  const markerMatch = MARKER_RE.exec(text);
  const firstMarkerIdx = markerMatch ? markerMatch.index : -1;
  if (firstMarkerIdx >= 0 && text.includes('{') && text.includes('}')) {
    const openStack = [];
    let inStr = false;
    let esc = false;
    for (let i = 0; i < text.length && candidates.length < 64; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') openStack.push(i);
      else if (ch === '}' && openStack.length > 0) {
        const start = openStack.pop();
        if (i < firstMarkerIdx) continue;
        const span = text.slice(start, i + 1);
        if (MARKER_RE.test(span)) candidates.push(span);
      }
    }
  }

  let lastIssues = ['unparseable'];
  const valid = [];
  for (const candidate of candidates) {
    let parsed;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    if (!isPlainObject(parsed) || !('verdict_version' in parsed)) continue;
    const { ok, issues } = validateStructuredVerdict(parsed);
    if (ok) valid.push(parsed); else lastIssues = issues;
  }
  // Authority requires exactly one distinct verdict; quoted/example/
  // replayed second verdicts must not launder non-execution.
  const distinct = [...new Map(valid.map(v => [JSON.stringify([v.job_id ?? null, v.agent ?? null, v.status]), v])).values()];
  if (distinct.length > 1) return { kind: 'malformed', issues: ['multiple_structured_verdicts'] };
  if (distinct.length === 1) {
    if (/\b(example|template|sample|quoted)\b[^\n]{0,80}$/im.test(text.slice(Math.max(0, firstMarkerIdx - 200), firstMarkerIdx))) {
      return { kind: 'malformed', issues: ['example_verdict_not_authoritative'] };
    }
    return { kind: 'structured', verdict: distinct[0] };
  }
  return { kind: 'malformed', issues: lastIssues };
}

// ---- Bridge Review v1 schema (bridge.review.v1) ----------------------
export const BRIDGE_REVIEW_SCHEMA_ID = 'bridge.review.v1';
export const BRIDGE_REVIEW_VERDICTS = Object.freeze(['approve', 'request_changes', 'reject', 'blocked', 'needs_human']);

const BRIDGE_REVIEW_ALLOWED_KEYS = new Set([
  'schema', 'job_id', 'agent', 'verdict', 'confidence', 'findings', 'evidence',
  'summary', 'trace_id', 'ts',
]);

export const BRIDGE_REVIEW_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: BRIDGE_REVIEW_SCHEMA_ID,
  type: 'object',
  additionalProperties: false,
  required: ['schema', 'verdict'],
  properties: {
    schema: { const: BRIDGE_REVIEW_SCHEMA_ID },
    job_id: { type: 'string', minLength: 1, maxLength: 200 },
    agent: { type: 'string', minLength: 1, maxLength: 64 },
    verdict: { enum: [...BRIDGE_REVIEW_VERDICTS] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    findings: {
      type: 'array', maxItems: 64,
      items: {
        type: 'object', additionalProperties: false,
        required: ['severity', 'message'],
        properties: {
          severity: { enum: ['critical', 'high', 'medium', 'low', 'info'] },
          message: { type: 'string', minLength: 1, maxLength: 1000 },
          ref: { type: 'string', maxLength: 500 },
        },
      },
    },
    evidence: {
      type: 'array', maxItems: 32,
      items: {
        type: 'object', additionalProperties: false,
        required: ['kind', 'ref'],
        properties: {
          kind: { enum: [...EVIDENCE_KINDS] },
          ref: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
    },
    summary: { type: 'string', maxLength: 2000 },
    trace_id: { type: 'string', maxLength: 128 },
    ts: { type: 'string', maxLength: 64 },
  },
});

export function validateBridgeReviewVerdict(value) {
  const issues = [];
  if (!isPlainObject(value)) return { ok: false, issues: ['not_an_object'] };
  for (const key of Object.keys(value)) {
    if (!BRIDGE_REVIEW_ALLOWED_KEYS.has(key)) issues.push(`unknown_key:${key}`);
  }
  if (value.schema !== BRIDGE_REVIEW_SCHEMA_ID) issues.push('schema_not_bridge_review_v1');
  if (!BRIDGE_REVIEW_VERDICTS.includes(value.verdict)) issues.push('verdict_not_in_enum');
  if (value.job_id !== undefined && (typeof value.job_id !== 'string' || !value.job_id.trim() || value.job_id.length > 200)) issues.push('job_id_invalid');
  if (value.agent !== undefined && (typeof value.agent !== 'string' || !value.agent.trim() || value.agent.length > 64)) issues.push('agent_invalid');
  if (value.confidence !== undefined && (typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1)) issues.push('confidence_invalid');
  if (value.summary !== undefined && (typeof value.summary !== 'string' || value.summary.length > 2000)) issues.push('summary_invalid');
  if (value.trace_id !== undefined && (typeof value.trace_id !== 'string' || value.trace_id.length > 128)) issues.push('trace_id_invalid');
  if (value.ts !== undefined && (typeof value.ts !== 'string' || value.ts.length > 64)) issues.push('ts_invalid');

  let evidenceCount = 0;
  if (value.evidence !== undefined) {
    if (!Array.isArray(value.evidence) || value.evidence.length > 32) {
      issues.push('evidence_invalid');
    } else {
      for (const item of value.evidence) {
        if (!isPlainObject(item)
          || Object.keys(item).some(k => k !== 'kind' && k !== 'ref')
          || !EVIDENCE_KINDS.includes(item.kind)
          || typeof item.ref !== 'string' || !item.ref.trim() || item.ref.length > 500) {
          issues.push('evidence_item_invalid');
        } else {
          evidenceCount += 1;
        }
      }
    }
  }
  let findingsCount = 0;
  if (value.findings !== undefined) {
    if (!Array.isArray(value.findings) || value.findings.length > 64) {
      issues.push('findings_invalid');
    } else {
      for (const item of value.findings) {
        if (!isPlainObject(item)
          || Object.keys(item).some(k => !['severity', 'message', 'ref'].includes(k))
          || !['critical', 'high', 'medium', 'low', 'info'].includes(item.severity)
          || typeof item.message !== 'string' || !item.message.trim() || item.message.length > 1000
          || (item.ref !== undefined && (typeof item.ref !== 'string' || item.ref.length > 500))) {
          issues.push('finding_item_invalid');
        } else {
          findingsCount += 1;
        }
      }
    }
  }
  if (value.verdict === 'approve' && evidenceCount < 1) issues.push('approve_without_evidence');
  if ((value.verdict === 'reject' || value.verdict === 'request_changes' || value.verdict === 'blocked')
    && findingsCount < 1 && !(typeof value.summary === 'string' && value.summary.trim())) {
    issues.push('rejection_without_reason');
  }
  return { ok: issues.length === 0, issues };
}

const BRIDGE_REVIEW_MARKER_RE = /["']?schema["']?\s*:\s*["']bridge\.review\.v1["']/;

export function parseBridgeReviewVerdict(output) {
  const text = String(output ?? '');
  if (!BRIDGE_REVIEW_MARKER_RE.test(text)) return { kind: 'absent' };
  const candidates = [];
  const fence = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi;
  let m;
  while ((m = fence.exec(text)) !== null) candidates.push(m[1]);
  candidates.push(text.trim());
  const markerMatch = BRIDGE_REVIEW_MARKER_RE.exec(text);
  const firstMarkerIdx = markerMatch ? markerMatch.index : -1;
  if (firstMarkerIdx >= 0 && text.includes('{') && text.includes('}')) {
    const openStack = [];
    let inStr = false;
    let esc = false;
    for (let i = 0; i < text.length && candidates.length < 64; i += 1) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') openStack.push(i);
      else if (ch === '}' && openStack.length > 0) {
        const start = openStack.pop();
        if (i < firstMarkerIdx) continue;
        const span = text.slice(start, i + 1);
        if (BRIDGE_REVIEW_MARKER_RE.test(span)) candidates.push(span);
      }
    }
  }
  let lastIssues = ['unparseable'];
  const valid = [];
  for (const candidate of candidates) {
    let parsed;
    try { parsed = JSON.parse(candidate); } catch { continue; }
    if (!isPlainObject(parsed) || parsed.schema !== BRIDGE_REVIEW_SCHEMA_ID) continue;
    const { ok, issues } = validateBridgeReviewVerdict(parsed);
    if (ok) valid.push(parsed); else lastIssues = issues;
  }
  const distinct = [...new Map(valid.map(v => [JSON.stringify([v.job_id ?? null, v.agent ?? null, v.verdict]), v])).values()];
  if (distinct.length > 1) return { kind: 'malformed', issues: ['multiple_review_verdicts'] };
  if (distinct.length === 1) {
    if (firstMarkerIdx >= 0 && /\b(example|template|sample|quoted)\b[^\n]{0,80}$/im.test(text.slice(Math.max(0, firstMarkerIdx - 200), firstMarkerIdx))) {
      return { kind: 'malformed', issues: ['example_verdict_not_authoritative'] };
    }
    return { kind: 'structured', verdict: distinct[0] };
  }
  return { kind: 'malformed', issues: lastIssues };
}

// ---- Arabic negative rejection corpus (MSA + Egyptian) --------------
function normalizeArabicForVerdict(text) {
  return String(text ?? '')
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .toLowerCase();
}

export const ARABIC_REJECTION_CORPUS = Object.freeze([
  'التعديل مرفوض',
  'التعديلات مرفوضة',
  'الطلب مرفوض',
  'المراجعة مرفوضة',
  'الاختبارات فشلت',
  'فشلت الاختبارات',
  'فشل الاختبار',
  'لم تنجح الاختبارات',
  'اختبارات فاشلة',
  'غير موافق',
  'لا أوافق',
  'أرفض التعديل',
  'رفض التعديل',
  'طلب تعديلات',
  'فشل البناء',
  'البناء فشل',
  'غير مقبول',
  'التعديل غير مقبول',
  'مش موافق',
  'مش مقبول',
  'ماتقبلش',
  'الحل مش شغال',
  'الاختبار مش شغال',
  'يحتاج مراجعة بشرية',
  'مطلوب تدخل بشري',
  'توقف بسبب خطأ حرج',
  'فشلت العملية',
  'لم يكتمل التحقق',
]);

const ARABIC_REJECTION_NORMALIZED = Object.freeze(
  ARABIC_REJECTION_CORPUS.map(phrase => Object.freeze({
    phrase,
    norm: normalizeArabicForVerdict(phrase),
  })),
);

export function detectArabicRejection(output) {
  const raw = String(output ?? '');
  if (!/[\u0600-\u06FF]/u.test(raw)) return { rejected: false, matches: [] };
  const norm = normalizeArabicForVerdict(raw);
  const matches = [];
  for (const entry of ARABIC_REJECTION_NORMALIZED) {
    if (norm.includes(entry.norm)) matches.push(entry.phrase);
  }
  return { rejected: matches.length > 0, matches };
}

// ---- Privileged unmarked verdict-shaped gate (resilience wave) -------
// Union dedup: one verdict implementation, two triggers. In privileged
// modes (builder-reviewer / autonomous-pipeline) a structured verdict
// envelope present WITHOUT the verdict_version:1 marker that is
// unrecognized or self-conflicting must not read as approval. Absent
// verdicts (ordinary prose/code) stay valid; non-privileged modes keep
// legacy behaviour for unmarked shapes.
const VERDICT_APPROVE = new Set(['approved', 'approve', 'accepted', 'accept', 'passed', 'pass', 'succeeded', 'success', 'ok', 'true', 'yes', 'completed', 'complete', 'done', 'green']);
const VERDICT_REJECT = new Set(['rejected', 'reject', 'denied', 'deny', 'failed', 'fail', 'failure', 'blocked', 'error', 'false', 'no', 'cancelled', 'canceled', 'aborted', 'timeout', 'timed_out', 'dead_letter', 'invalid', 'unsuccessful', 'not_ok', 'request_changes']);
const VERDICT_NEEDS_HUMAN = new Set(['needs_human', 'escalate', 'manual_review', 'human_review']);
const VERDICT_KEYS = new Set(['verdict', 'decision', 'disposition', 'review_verdict', 'review_status', 'approval', 'approved', 'approval_status']);

export function extractStructuredVerdicts(output) {
  const text = String(output ?? '');
  const candidates = [];
  const whole = text.trim();
  if (whole.startsWith('{')) candidates.push(whole);
  for (const match of text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/g)) {
    if (match[1].trim().startsWith('{')) candidates.push(match[1].trim());
  }
  const verdicts = [];
  const collect = (obj, depth) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return;
    for (const [rawKey, rawValue] of Object.entries(obj)) {
      const key = rawKey.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().replace(/[- ]/g, '_');
      if (VERDICT_KEYS.has(key) && (typeof rawValue === 'string' || typeof rawValue === 'boolean')) {
        const value = String(rawValue).trim().toLowerCase().replace(/[- ]/g, '_');
        const polarity = VERDICT_APPROVE.has(value) ? 'approve'
          : VERDICT_REJECT.has(value) ? 'reject'
            : VERDICT_NEEDS_HUMAN.has(value) ? 'needs_human'
              : 'unknown';
        verdicts.push({ key, value, polarity });
      } else if (rawValue && typeof rawValue === 'object' && !Array.isArray(rawValue)
        && ['review', 'verdict', 'result', 'outcome'].includes(key)) {
        collect(rawValue, depth + 1);
      }
    }
  };
  for (const candidate of candidates) {
    try { collect(JSON.parse(candidate), 0); } catch { /* unparseable envelope: classifier owns that class */ }
  }
  return verdicts;
}

function privilegedUnmarkedVerdictGate(output, mode) {
  if (!['builder-reviewer', 'autonomous-pipeline'].includes(String(mode ?? '').toLowerCase())) return null;
  const verdicts = extractStructuredVerdicts(output);
  if (verdicts.length === 0) {
    if (detectArabicRejection(output).rejected) return 'structured_verdict_rejected';
    // Builder-reviewer is an approval mode: a deleted/absent verdict
    // must never pass as legacy prose (external-review finding #4).
    // Autonomous-pipeline is read-only prose, so it stays legacy here;
    // its unknown/conflict/reject verdicts still fail closed below.
    return String(mode).toLowerCase() === 'builder-reviewer'
      ? 'structured_verdict_missing' : null;
  }
  if (verdicts.some(x => x.polarity === 'unknown')) return 'structured_verdict_unknown';
  if (verdicts.some(x => x.polarity === 'needs_human')) return 'needs_human';
  if (new Set(verdicts.map(x => x.polarity)).size > 1) return 'structured_verdict_conflict';
  // A single explicit rejection in a privileged mode is a rejection,
  // never a legacy pass.
  if (verdicts.some(x => x.polarity === 'reject')) return 'structured_verdict_rejected';
  if (detectArabicRejection(output).rejected) return 'structured_verdict_rejected';
  return null;
}

// Gate for the classifier: null = no structured claim (legacy path
// decides); otherwise a failure reason string, or 'structured_ok' when
// a valid succeeded verdict is present (legacy scan still runs
// on top — this gate only ever adds rejections, never approvals).
export const REQUIRE_STRUCTURED_VERDICT_ENV = 'REQUIRE_STRUCTURED_VERDICT';
export function isStructuredVerdictRequired(env) {
  return Boolean(env) && typeof env === 'object' && env[REQUIRE_STRUCTURED_VERDICT_ENV] === '1';
}

// Track A prose gate: with REQUIRE_STRUCTURED_VERDICT=1 the structured
// requirement binds execution modes only. Discussion modes (solo /
// council / parallel-research) keep legacy prose — requiring a verdict
// envelope there would break ordinary conversation. An explicit
// requireStructured with no mode supplied keeps the old strict
// behaviour (caller opted in without naming a mode).
export const STRUCTURED_VERDICT_EXECUTION_MODES = Object.freeze(['ops', 'code', 'router', 'builder-reviewer', 'autonomous-pipeline']);
export function structuredVerdictGate(output, { mode = null, expectedJobId = null, expectedAgent = null, requireStructured = false } = {}) {
  const parsed = parseStructuredVerdict(output);
  const review = parseBridgeReviewVerdict(output);
  const isPrivileged = ['builder-reviewer', 'autonomous-pipeline'].includes(String(mode ?? '').toLowerCase());

  if (parsed.kind !== 'absent' && review.kind !== 'absent') {
    if (parsed.kind === 'malformed' || review.kind === 'malformed') return 'structured_verdict_conflict';
    const vOk = parsed.verdict.status === 'succeeded';
    const rOk = review.verdict.verdict === 'approve';
    if (vOk !== rOk) return 'structured_verdict_conflict';
  }
  if (review.kind === 'malformed') {
    return review.issues.includes('multiple_review_verdicts') ? 'structured_verdict_conflict' : 'structured_verdict_invalid';
  }
  if (review.kind === 'structured') {
    if (expectedJobId != null && review.verdict.job_id !== expectedJobId) return 'structured_verdict_job_mismatch';
    if (expectedAgent != null && review.verdict.agent !== expectedAgent) return 'structured_verdict_agent_mismatch';
    if (review.verdict.verdict === 'needs_human') return 'needs_human';
    if (review.verdict.verdict === 'reject' || review.verdict.verdict === 'request_changes' || review.verdict.verdict === 'blocked') {
      return 'review_rejected';
    }
    if (detectArabicRejection(output).rejected) return 'structured_verdict_rejected';
    if (parsed.kind === 'absent') return 'structured_ok';
  }
  if (parsed.kind === 'absent' && requireStructured === true
    && (mode == null || STRUCTURED_VERDICT_EXECUTION_MODES.includes(String(mode).toLowerCase()))) {
    return detectArabicRejection(output).rejected ? 'structured_verdict_rejected' : 'structured_verdict_required';
  }
  if (parsed.kind === 'malformed') return 'structured_verdict_invalid';
  if (parsed.kind === 'structured') {
    // SPEC-1 I7: a verdict replayed for another job/agent is never a
    // success for this one. Only enforced when caller supplies context.
    if (expectedJobId != null && parsed.verdict.job_id !== expectedJobId) return 'structured_verdict_job_mismatch';
    if (expectedAgent != null && parsed.verdict.agent !== expectedAgent) return 'structured_verdict_agent_mismatch';
    const { status } = parsed.verdict;
    if (status === 'failed' || status === 'blocked') return 'structured_verdict_failed';
    if (status === 'unknown') return 'structured_verdict_unknown';
    if (status === 'partial') return 'structured_verdict_partial';
    if (isPrivileged && detectArabicRejection(output).rejected) return 'structured_verdict_rejected';
    return 'structured_ok';
  }
  return privilegedUnmarkedVerdictGate(output, mode);
}

// Strict fail-closed evaluator returning explicit decision enum:
// 'pass' | 'reject' | 'needs_human'. Missing or conflicting verdicts
// in strict/privileged mode always escalate to 'needs_human'.
export function evaluateStrictVerdictGate(output, {
  mode = null,
  strict = false,
  expectedJobId = null,
  expectedAgent = null,
  requireStructured = false,
} = {}) {
  const modeLower = String(mode ?? '').toLowerCase();
  const isPrivileged = strict || ['builder-reviewer', 'autonomous-pipeline'].includes(modeLower);
  const arabic = detectArabicRejection(output);
  const parsed = parseStructuredVerdict(output);
  const review = parseBridgeReviewVerdict(output);
  const unmarked = extractStructuredVerdicts(output);
  const gate = structuredVerdictGate(output, {
    mode,
    expectedJobId,
    expectedAgent,
    requireStructured: strict ? true : requireStructured,
  });

  if (gate === 'structured_verdict_conflict'
    || (review.kind === 'malformed' && review.issues.includes('multiple_review_verdicts'))
    || (parsed.kind === 'malformed' && parsed.issues.includes('multiple_structured_verdicts'))) {
    return {
      decision: 'needs_human',
      reason: 'needs_human:verdict_conflict',
      gate,
      schema: review.kind !== 'absent' ? BRIDGE_REVIEW_SCHEMA_ID : (parsed.kind !== 'absent' ? 'verdict_v1' : 'unmarked'),
      arabicRejection: arabic.rejected ? arabic.matches : [],
    };
  }
  if (gate === 'needs_human') {
    return {
      decision: 'needs_human',
      reason: 'needs_human:explicit',
      gate,
      schema: review.kind === 'structured' ? BRIDGE_REVIEW_SCHEMA_ID : 'unmarked',
      verdict: review.verdict ?? null,
      arabicRejection: arabic.rejected ? arabic.matches : [],
    };
  }
  if (gate === 'structured_verdict_missing' || gate === 'structured_verdict_required') {
    return {
      decision: isPrivileged ? 'needs_human' : 'reject',
      reason: isPrivileged ? 'needs_human:verdict_missing' : gate,
      gate,
      schema: 'absent',
      arabicRejection: arabic.rejected ? arabic.matches : [],
    };
  }
  if (gate === 'structured_verdict_invalid' || gate === 'structured_verdict_unknown'
    || gate === 'structured_verdict_job_mismatch' || gate === 'structured_verdict_agent_mismatch') {
    return {
      decision: isPrivileged ? 'needs_human' : 'reject',
      reason: isPrivileged ? `needs_human:${gate}` : gate,
      gate,
      schema: review.kind !== 'absent' ? BRIDGE_REVIEW_SCHEMA_ID : (parsed.kind !== 'absent' ? 'verdict_v1' : 'unmarked'),
      arabicRejection: arabic.rejected ? arabic.matches : [],
    };
  }
  if (gate === 'review_rejected' || gate === 'structured_verdict_rejected'
    || gate === 'structured_verdict_failed' || gate === 'structured_verdict_partial') {
    return {
      decision: 'reject',
      reason: arabic.rejected ? 'arabic_review_rejected' : gate,
      gate,
      schema: review.kind === 'structured' ? BRIDGE_REVIEW_SCHEMA_ID : (parsed.kind === 'structured' ? 'verdict_v1' : 'unmarked'),
      verdict: review.verdict ?? parsed.verdict ?? null,
      arabicRejection: arabic.rejected ? arabic.matches : [],
    };
  }
  if (arabic.rejected && isPrivileged) {
    return {
      decision: 'reject',
      reason: 'arabic_review_rejected',
      gate: gate ?? 'arabic_rejection',
      schema: review.kind === 'structured' ? BRIDGE_REVIEW_SCHEMA_ID : (parsed.kind === 'structured' ? 'verdict_v1' : 'prose'),
      arabicRejection: arabic.matches,
    };
  }
  if (gate === null && isPrivileged && unmarked.length === 0) {
    return {
      decision: 'needs_human',
      reason: 'needs_human:verdict_missing',
      gate: 'structured_verdict_missing',
      schema: 'absent',
      arabicRejection: [],
    };
  }
  return {
    decision: 'pass',
    reason: gate ?? 'legacy_pass',
    gate,
    schema: review.kind === 'structured' ? BRIDGE_REVIEW_SCHEMA_ID : (parsed.kind === 'structured' ? 'verdict_v1' : (unmarked.length ? 'unmarked' : 'prose')),
    verdict: review.verdict ?? parsed.verdict ?? null,
    arabicRejection: [],
  };
}
