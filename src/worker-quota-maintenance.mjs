// Slice A maintenance, health, preflight, purge, and outbox-fairness helpers.
// Extracted from src/worker.mjs so the Worker monolith stays below its line/byte ratchets.

import { MESH_PROVIDER_CONFIGS } from './llm-mesh.mjs';
import { deriveBridgeHealth } from './resilience.mjs';
import { clampInt, safeJsonParse } from './worker-helpers.mjs';

export const ALLOWED_PURGE_STATUSES = Object.freeze(['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'dead_letter']);
const ALLOWED_PURGE_STATUS_SET = new Set(ALLOWED_PURGE_STATUSES);
const DEFAULT_PURGE_STATUSES = Object.freeze(['dead_letter', 'retry_wait', 'queued']);
export const DEFAULT_PREFLIGHT_WAIT_MS = 15 * 60_000;
export const DEFAULT_MAX_QUEUE_TTL_MS = 24 * 3_600_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;

const TEST_SOURCE_RE = /^(?:test|smoke|canary|fixture|eval|synthetic|dry[-_]?run)$/i;

export function escapeLikePrefix(prefix) {
  return String(prefix).replace(/[\\%_]/g, ch => `\\${ch}`);
}

export function parseStrictOlderThan({ olderThan = null, olderThanMs = null, now = Date.now() } = {}) {
  const hasMs = olderThanMs !== null && olderThanMs !== undefined;
  const hasRaw = olderThan !== null && olderThan !== undefined && olderThan !== '';

  if (hasMs) {
    if (typeof olderThanMs === 'boolean' || (typeof olderThanMs === 'string' && !olderThanMs.trim())) {
      return { ok: false, error: 'invalid_older_than_ms', message: 'olderThanMs must be a non-negative finite number' };
    }
    const ms = Number(olderThanMs);
    if (!Number.isFinite(ms) || ms < 0) {
      return { ok: false, error: 'invalid_older_than_ms', message: 'olderThanMs must be a non-negative finite number' };
    }
    return { ok: true, cutoffTs: Math.trunc(now - ms), explicit: true };
  }

  if (!hasRaw) {
    return { ok: true, cutoffTs: null, explicit: false };
  }

  if (typeof olderThan === 'number') {
    if (!Number.isFinite(olderThan) || olderThan < 0) {
      return { ok: false, error: 'invalid_older_than', message: 'olderThan numeric timestamp must be non-negative and finite' };
    }
    return { ok: true, cutoffTs: Math.trunc(olderThan), explicit: true };
  }

  if (typeof olderThan !== 'string') {
    return { ok: false, error: 'invalid_older_than', message: 'olderThan must be a duration string, ISO date, or non-negative timestamp' };
  }

  const trimmed = olderThan.trim();
  if (!trimmed) return { ok: true, cutoffTs: null, explicit: false };
  if (/^-/.test(trimmed)) {
    return { ok: false, error: 'invalid_older_than', message: 'olderThan must not be negative' };
  }

  const durationMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i);
  if (durationMatch) {
    const amount = Number(durationMatch[1]);
    const mult = { ms: 1, s: 1000, m: 60_000, h: HOUR_MS, d: DAY_MS }[durationMatch[2].toLowerCase()];
    const delta = amount * mult;
    if (!Number.isFinite(delta) || delta < 0) {
      return { ok: false, error: 'invalid_older_than', message: 'olderThan duration is out of range' };
    }
    return { ok: true, cutoffTs: Math.trunc(now - delta), explicit: true };
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ts = Number(trimmed);
    if (!Number.isFinite(ts) || ts < 0) {
      return { ok: false, error: 'invalid_older_than', message: 'olderThan numeric timestamp is invalid' };
    }
    return { ok: true, cutoffTs: Math.trunc(ts), explicit: true };
  }

  // ISO-8601 / RFC date strings only — reject partial garbage that Date.parse coerces weirdly in V8.
  if (!/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.test(trimmed)) {
    return { ok: false, error: 'invalid_older_than', message: 'olderThan could not be parsed as a valid duration, timestamp, or ISO date' };
  }
  const parsedTs = Date.parse(trimmed);
  if (!Number.isFinite(parsedTs) || parsedTs < 0) {
    return { ok: false, error: 'invalid_older_than', message: 'olderThan date is invalid' };
  }
  return { ok: true, cutoffTs: Math.trunc(parsedTs), explicit: true };
}

export function normalizePurgeFilter({
  statuses,
  prefixes,
  status,
  prefix,
  olderThan = null,
  olderThanMs = null,
  confirmAll = false,
  includeRunning = false,
  now = Date.now(),
} = {}) {
  const cutoff = parseStrictOlderThan({ olderThan, olderThanMs, now });
  if (!cutoff.ok) return { ok: false, error: cutoff.error, message: cutoff.message };

  const rawStatuses = statuses ?? (status !== undefined ? [status] : undefined);
  const hasExplicitStatusFilter = rawStatuses !== undefined;
  const requestedStatuses = rawStatuses ?? (confirmAll
    ? ALLOWED_PURGE_STATUSES.filter(s => includeRunning || s !== 'running')
    : [...DEFAULT_PURGE_STATUSES]);
  const validStatuses = (Array.isArray(requestedStatuses) ? requestedStatuses : [requestedStatuses])
    .filter(s => typeof s === 'string' && ALLOWED_PURGE_STATUS_SET.has(s));

  const excludeRunning = !includeRunning && !(hasExplicitStatusFilter && validStatuses.includes('running'));
  const finalStatuses = excludeRunning ? validStatuses.filter(s => s !== 'running') : validStatuses;

  const rawPrefixes = prefixes ?? (prefix !== undefined ? [prefix] : undefined);
  const hasExplicitPrefixFilter = rawPrefixes !== undefined;
  const safePrefixes = (Array.isArray(rawPrefixes) ? rawPrefixes : rawPrefixes !== undefined ? [rawPrefixes] : [])
    .filter(p => typeof p === 'string' && p.length > 0 && !/^[%_\\]+$/.test(p));

  const emptyFilter = (hasExplicitStatusFilter && finalStatuses.length === 0)
    || (hasExplicitPrefixFilter && safePrefixes.length === 0)
    || (!hasExplicitStatusFilter && finalStatuses.length === 0);

  const filterKey = JSON.stringify({
    statuses: [...finalStatuses].sort(),
    prefixes: [...safePrefixes].sort(),
    cutoff_ts: cutoff.cutoffTs,
    exclude_running: excludeRunning,
  });

  return {
    ok: true,
    statuses: finalStatuses,
    prefixes: safePrefixes,
    cutoffTs: cutoff.cutoffTs,
    cutoffExplicit: cutoff.explicit,
    excludeRunning,
    emptyFilter,
    filterKey,
  };
}

export function buildPurgeJobsWhere(filter, cursor = null) {
  const clauses = [];
  const params = [];

  if (filter.statuses.length > 0) {
    clauses.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
    params.push(...filter.statuses);
  }
  if (filter.prefixes.length > 0) {
    clauses.push(`(${filter.prefixes.map(() => "idempotency_key LIKE ? ESCAPE '\\'").join(' OR ')})`);
    params.push(...filter.prefixes.map(p => `${escapeLikePrefix(p)}%`));
  }
  if (filter.cutoffTs !== null) {
    clauses.push('updated_at <= ?');
    params.push(filter.cutoffTs);
  }
  if (cursor && cursor.updated_at !== undefined && cursor.updated_at !== null && typeof cursor.idempotency_key === 'string') {
    clauses.push('(updated_at > ? OR (updated_at = ? AND idempotency_key > ?))');
    params.push(Number(cursor.updated_at), Number(cursor.updated_at), cursor.idempotency_key);
  }

  return {
    where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

export function executePurgeJobs(state, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const actor = opts.actor || 'admin';
  const preview = opts.preview === true;
  const safeLimit = clampInt(opts.limit, 500, 1, 2000);
  const filter = normalizePurgeFilter({ ...opts, now });
  const auditId = crypto.randomUUID();

  if (!filter.ok) {
    return {
      ok: false,
      error: filter.error,
      message: filter.message,
      purged: 0,
      deleted: 0,
      audit_id: auditId,
      archived: [],
      has_more: false,
      next_cursor: null,
    };
  }

  if (opts.expectedCutoffTs !== undefined && opts.expectedCutoffTs !== null && Number(opts.expectedCutoffTs) !== Number(filter.cutoffTs)) {
    return {
      ok: false,
      error: 'preview_cutoff_mismatch',
      message: 'cutoff_ts does not match the previewed filter cutoff',
      purged: 0,
      audit_id: auditId,
      archived: [],
      has_more: false,
      next_cursor: null,
    };
  }
  if (opts.expectedFilterKey && opts.expectedFilterKey !== filter.filterKey) {
    return {
      ok: false,
      error: 'preview_filter_mismatch',
      message: 'filter parameters do not match the previewed filter',
      purged: 0,
      audit_id: auditId,
      archived: [],
      has_more: false,
      next_cursor: null,
    };
  }

  if (filter.emptyFilter) {
    return {
      ok: true,
      preview,
      purged: 0,
      count: 0,
      cutoff_ts: filter.cutoffTs,
      filter_key: filter.filterKey,
      exclude_running: filter.excludeRunning,
      audit_id: auditId,
      archived: [],
      has_more: false,
      next_cursor: null,
    };
  }

  const cursor = opts.cursor && typeof opts.cursor === 'object' ? opts.cursor : null;
  const { where, params } = buildPurgeJobsWhere(filter, cursor);
  const sql = state.ctx.storage.sql;

  const run = () => {
    // Push status/prefix/age/cursor strictly into SQL BEFORE LIMIT.
    const fetched = sql.exec(
      `SELECT idempotency_key, status, updated_at FROM jobs ${where} ORDER BY updated_at ASC, idempotency_key ASC LIMIT ?`,
      ...params,
      safeLimit + 1,
    ).toArray();
    const hasMore = fetched.length > safeLimit;
    const matched = hasMore ? fetched.slice(0, safeLimit) : fetched;
    const last = matched.length ? matched[matched.length - 1] : null;
    const nextCursor = hasMore && last
      ? { updated_at: Number(last.updated_at), idempotency_key: String(last.idempotency_key) }
      : null;

    if (preview) {
      const range = matched.length
        ? { min_updated_at: Number(matched[0].updated_at), max_updated_at: Number(last.updated_at) }
        : null;
      return {
        ok: true,
        preview: true,
        purged: 0,
        count: matched.length,
        cutoff_ts: filter.cutoffTs,
        filter_key: filter.filterKey,
        exclude_running: filter.excludeRunning,
        statuses: filter.statuses,
        prefixes: filter.prefixes,
        range,
        sample_keys: matched.slice(0, 20).map(r => r.idempotency_key),
        has_more: hasMore,
        next_cursor: nextCursor,
      };
    }

    const archived = [];
    for (const row of matched) {
      const del = sql.exec('DELETE FROM jobs WHERE idempotency_key=?', row.idempotency_key);
      if (del.rowsWritten) {
        state.trackJobStatusTransition?.(row.status, null);
        archived.push({ idempotency_key: row.idempotency_key, status: row.status });
      }
      // Keep inbound_events tombstones so purge cannot enable replay.
    }
    state.recordHopTelemetry?.(null, 'admin_purge', {
      agent: actor,
      status: 'completed',
      source: actor,
      extra: {
        audit_id: auditId,
        deleted_count: archived.length,
        filter: { statuses: filter.statuses, prefixes: filter.prefixes, older_than_cutoff: filter.cutoffTs, exclude_running: filter.excludeRunning },
        has_more: hasMore,
        ts: now,
      },
    }, now);
    return {
      ok: true,
      purged: archived.length,
      cutoff_ts: filter.cutoffTs,
      filter_key: filter.filterKey,
      exclude_running: filter.excludeRunning,
      audit_id: auditId,
      archived,
      has_more: hasMore,
      next_cursor: nextCursor,
    };
  };

  return preview ? run() : state.tx(run);
}

// B35: SQL-pushed eligible outbox query with channel fairness.
// Orphan intents (no matching job row, or no resolvable reply_target) are
// filtered out in SQL BEFORE LIMIT and left untouched (0 attempts burned).
export function selectEligibleOutboxBatch(sql, { cutoffMs, limit = 10 } = {}) {
  const safeLimit = clampInt(limit, 10, 1, 50);
  // Starts with SELECT (not WITH) so legacy sqlite test mocks checking /^(SELECT|PRAGMA)/i return rows.
  const rows = sql.exec(
    `SELECT id, job_key, channel, part, reply_target, status, attempts,
            artifacts_json, artifacts_fingerprint, text_sent, text_message_ids_json,
            payload_json, result_json, last_error, job_status, provider, target_agent, job_reply_target
     FROM (
       SELECT o.id, o.job_key, o.channel, o.part, o.reply_target, o.status, o.attempts, o.created_at,
              o.artifacts_json, o.artifacts_fingerprint, o.text_sent, o.text_message_ids_json,
              j.payload_json, j.result_json, j.last_error, j.status AS job_status,
              j.provider, j.target_agent, j.reply_target AS job_reply_target,
              ROW_NUMBER() OVER (PARTITION BY o.channel ORDER BY o.created_at ASC, o.id ASC) AS ch_rank
       FROM delivery_outbox o
       INNER JOIN jobs j ON j.idempotency_key = o.job_key
       WHERE o.status IN ('pending', 'failed')
         AND o.attempts < 3
         AND o.updated_at <= ?
         AND COALESCE(NULLIF(o.reply_target, ''), NULLIF(j.reply_target, '')) IS NOT NULL
     ) eligible
     ORDER BY ch_rank ASC, created_at ASC, id ASC
     LIMIT ?`,
    cutoffMs,
    safeLimit,
  ).toArray();

  // Only inspect orphan/ineligible count when the eligible batch didn't fill limit
  // (keeps steady-state quota burn near zero while preserving skipped telemetry).
  let orphanSkipped = 0;
  if (rows.length < safeLimit) {
    orphanSkipped = sql.exec(
      `SELECT COUNT(*) AS c FROM (
         SELECT 1 FROM delivery_outbox o
         WHERE o.status IN ('pending', 'failed')
           AND o.attempts < 3
           AND o.updated_at <= ?
           AND NOT EXISTS (
             SELECT 1 FROM jobs j
             WHERE j.idempotency_key = o.job_key
               AND COALESCE(NULLIF(o.reply_target, ''), NULLIF(j.reply_target, '')) IS NOT NULL
           )
         LIMIT ?
       )`,
      cutoffMs,
      safeLimit,
    ).toArray()[0]?.c ?? 0;
  }

  return { rows, orphanSkipped: Number(orphanSkipped) || 0 };
}

// B12: Pre-flight eligibility check for explicit target + fallback=false.
// Never returns secret values — only the missing condition / binding NAME.
export function evaluateDispatchPreflight({ targetAgent = null, fallback = true, env = {} } = {}) {
  if (fallback !== false) return { eligible: true, missing_condition: null, reason: null };
  const target = typeof targetAgent === 'string' ? targetAgent.trim().toLowerCase() : '';
  if (!target || target === 'auto') return { eligible: true, missing_condition: null, reason: null };

  if (target === 'workers-ai') {
    return env?.AI
      ? { eligible: true, missing_condition: null, reason: null }
      : { eligible: false, missing_condition: 'AI', reason: 'missing_binding', provider: target };
  }

  if (Object.hasOwn(MESH_PROVIDER_CONFIGS, target)) {
    const cfg = MESH_PROVIDER_CONFIGS[target];
    const hasKey = Boolean(cfg.envKey && typeof env?.[cfg.envKey] === 'string' && env[cfg.envKey].trim());
    const hasKeyless = Boolean(cfg.allowKeyless && cfg.keylessFlag && String(env?.[cfg.keylessFlag] || '') === '1');
    if (hasKey || hasKeyless) return { eligible: true, missing_condition: null, reason: null };
    return {
      eligible: false,
      missing_condition: cfg.envKey || `${target.toUpperCase()}_API_KEY`,
      reason: 'missing_provider_key',
      provider: target,
    };
  }

  if (target === 'gemini' || target === 'gemini-api' || target === 'antigravity-cloud') {
    if ((typeof env?.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()) || env?.AI) {
      return { eligible: true, missing_condition: null, reason: null };
    }
    return { eligible: false, missing_condition: 'GEMINI_API_KEY', reason: 'missing_provider_key', provider: target };
  }

  if (target === 'github-runner' || target === 'antigravity-runner' || target === 'chemeng-cloud') {
    if (!env?.GITHUB_DISPATCH_TOKEN) return { eligible: false, missing_condition: 'GITHUB_DISPATCH_TOKEN', reason: 'missing_provider_key', provider: target };
    if (!env?.GITHUB_REPO) return { eligible: false, missing_condition: 'GITHUB_REPO', reason: 'missing_binding', provider: target };
    return { eligible: true, missing_condition: null, reason: null };
  }

  return { eligible: true, missing_condition: null, reason: null };
}

const PREFLIGHT_CURSOR_KEY = 'preflight_sweep_cursor';

function readPreflightCursor(sql) {
  try {
    const raw = sql.exec('SELECT value FROM bridge_meta WHERE key=?', PREFLIGHT_CURSOR_KEY).toArray()[0]?.value;
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Number.isFinite(Number(parsed.sort_ts)) && typeof parsed.idempotency_key === 'string') {
      return { sort_ts: Number(parsed.sort_ts), idempotency_key: parsed.idempotency_key };
    }
  } catch { /* non-fatal: invalid/missing preflight cursor falls back to null */ }
  return null;
}

function writePreflightCursor(sql, cursor) {
  try {
    if (!cursor) {
      sql.exec('DELETE FROM bridge_meta WHERE key=?', PREFLIGHT_CURSOR_KEY);
    } else {
      sql.exec(
        'INSERT INTO bridge_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
        PREFLIGHT_CURSOR_KEY,
        JSON.stringify(cursor),
      );
    }
  } catch { /* non-fatal: cursor persistence failure will rescan next sweep */ }
}

export function sweepExpiredPreflightJobs(state, now = Date.now(), { maxQueueTtlMs = DEFAULT_MAX_QUEUE_TTL_MS, limit = 50 } = {}) {
  const sql = state.ctx.storage.sql;
  const legacyCutoff = now - Math.max(0, Number(maxQueueTtlMs) || DEFAULT_MAX_QUEUE_TTL_MS);
  const safeLimit = clampInt(limit, 50, 1, 200);
  const queryBatch = (cursor) => sql.exec(
    `SELECT idempotency_key, status, target_agent, decision_json,
            COALESCE(offline_deadline_at, created_at, updated_at) AS sort_ts
     FROM jobs
     WHERE status IN ('queued', 'retry_wait')
       AND (
         (offline_deadline_at IS NOT NULL AND offline_deadline_at <= ?)
         OR (offline_deadline_at IS NULL AND COALESCE(created_at, updated_at) <= ?)
       )
       AND (last_error_code = 'WAITING_MISSING_CONDITION' OR json_extract(decision_json, '$.fallback') = 0)
       AND (? IS NULL OR COALESCE(offline_deadline_at, created_at, updated_at) > ? OR (COALESCE(offline_deadline_at, created_at, updated_at) = ? AND idempotency_key > ?))
     ORDER BY sort_ts ASC, idempotency_key ASC
     LIMIT ?`,
    now,
    legacyCutoff,
    cursor ? cursor.sort_ts : null,
    cursor ? cursor.sort_ts : null,
    cursor ? cursor.sort_ts : null,
    cursor ? cursor.idempotency_key : '',
    safeLimit,
  ).toArray();

  const initialCursor = readPreflightCursor(sql);
  let rows = queryBatch(initialCursor);
  if (rows.length === 0 && initialCursor !== null) {
    rows = queryBatch(null);
  }
  const last = rows.length === safeLimit ? rows[rows.length - 1] : null;
  writePreflightCursor(sql, last ? { sort_ts: Number(last.sort_ts), idempotency_key: String(last.idempotency_key) } : null);

  let blocked = 0;
  for (const row of rows) {
    const decision = safeJsonParse(row.decision_json, {});
    const preflight = evaluateDispatchPreflight({
      targetAgent: decision?.target_agent ?? row.target_agent,
      fallback: decision?.fallback,
      env: state.env ?? {},
    });
    if (preflight.eligible) continue;
    const msg = `Blocked: missing ${preflight.missing_condition}`;
    const changed = sql.exec(
      "UPDATE jobs SET status='blocked', next_run_at=NULL, last_error=?, last_error_code='MISSING_CONDITION', updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')",
      msg, now, row.idempotency_key,
    );
    if (changed.rowsWritten) {
      state.trackJobStatusTransition?.(row.status, 'blocked');
      state.recordHopTelemetry?.(row.idempotency_key, 'preflight_blocked', {
        agent: preflight.provider ?? row.target_agent ?? 'bridge',
        status: 'blocked',
        source: 'bridge-preflight',
        extra: { missing_condition: preflight.missing_condition },
      }, now);
      blocked += 1;
    }
  }
  return { blocked, scanned: rows.length };
}

export function resumeBlockedJob(state, key, now = Date.now()) {
  return state.tx(() => {
    const sql = state.ctx.storage.sql;
    const row = sql.exec(
      'SELECT idempotency_key, status, target_agent, decision_json FROM jobs WHERE idempotency_key=?',
      String(key),
    ).toArray()[0];
    if (!row) return { ok: false, resumed: false, error: 'job_not_found' };
    if (row.status !== 'blocked') return { ok: false, resumed: false, error: 'job_not_blocked', status: row.status };
    const decision = safeJsonParse(row.decision_json, {});
    const preflight = evaluateDispatchPreflight({
      targetAgent: decision?.target_agent ?? row.target_agent,
      fallback: decision?.fallback,
      env: state.env ?? {},
    });
    if (!preflight.eligible) {
      return {
        ok: false,
        resumed: false,
        status: 'blocked',
        missing_condition: preflight.missing_condition,
        reason: preflight.reason,
      };
    }
    const upd = sql.exec(
      "UPDATE jobs SET status='queued', next_run_at=NULL, offline_deadline_at=NULL, last_error=NULL, last_error_code=NULL, updated_at=? WHERE idempotency_key=? AND status='blocked'",
      now, row.idempotency_key,
    );
    if (upd.rowsWritten) {
      state.trackJobStatusTransition?.('blocked', 'queued');
      state.recordHopTelemetry?.(row.idempotency_key, 'preflight_resumed', {
        agent: row.target_agent ?? 'auto',
        status: 'queued',
        source: 'bridge-preflight',
      }, now);
    }
    return { ok: true, resumed: upd.rowsWritten === 1, status: 'queued', idempotency_key: row.idempotency_key };
  });
}

// B11: Windowed 1h/24h/7d health metrics per channel and traffic type.
// Separates test traffic from real user traffic; old dead_letter does not keep
// live health permanently degraded; empty sample is 'no_data', never success.
function channelFromRow(row) {
  const rt = String(row.reply_target || '').toLowerCase();
  if (rt.startsWith('telegram:')) return 'telegram';
  if (rt.startsWith('slack:')) return 'slack';
  if (rt.startsWith('linear:')) return 'linear';
  if (rt.startsWith('github:')) return 'github';
  if (rt.startsWith('http')) return 'webhook';
  return 'internal';
}

function isTestTrafficRow(row) {
  if (row.is_test === 1 || row.is_test === true) return true;
  const src = String(row.source || '').trim();
  if (TEST_SOURCE_RE.test(src)) return true;
  const key = String(row.idempotency_key || '');
  return /^(?:test|smoke|canary|fixture|eval)[:_-]/i.test(key);
}

function finalizeBucket(b) {
  const terminal = b.succeeded + b.dead_letter;
  return {
    succeeded: b.succeeded,
    dead_letter: b.dead_letter,
    blocked: b.blocked,
    queued: b.queued,
    running: b.running,
    terminal,
    sample_status: terminal === 0 ? 'no_data' : 'sampled',
    success_ratio: terminal === 0 ? null : b.succeeded / terminal,
  };
}

function emptyMetricBucket() {
  return { succeeded: 0, dead_letter: 0, blocked: 0, queued: 0, running: 0 };
}

export function computeWindowedHealth(sql, {
  now = Date.now(),
  controlMode = 'RUNNING',
  daemonsConnected = 0,
  email = [],
  totalJobs = {},
  quotaState = 'normal',
  maxSampleRows = 2000,
} = {}) {
  const weekCutoff = now - WEEK_MS;
  const dayCutoff = now - DAY_MS;
  const hourCutoff = now - HOUR_MS;

  const recentRows = sql.exec(
    `SELECT idempotency_key, status, reply_target, updated_at, created_at,
            json_extract(payload_json, '$.is_test') AS is_test,
            json_extract(payload_json, '$.source') AS source
     FROM jobs
     WHERE updated_at >= ?
     ORDER BY updated_at DESC
     LIMIT ?`,
    weekCutoff,
    clampInt(maxSampleRows, 2000, 100, 10_000),
  ).toArray();

  const windowDefs = [['1h', hourCutoff], ['24h', dayCutoff], ['7d', weekCutoff]];
  const windows = {};
  for (const [label] of windowDefs) {
    windows[label] = {
      user: emptyMetricBucket(),
      test: emptyMetricBucket(),
      by_channel: {},
    };
  }

  for (const row of recentRows) {
    const ts = Number(row.updated_at || 0);
    const kind = isTestTrafficRow(row) ? 'test' : 'user';
    const ch = channelFromRow(row);
    const statusKey = row.status === 'succeeded' || row.status === 'dead_letter' || row.status === 'blocked' || row.status === 'running'
      ? row.status
      : 'queued';

    for (const [label, cutoff] of windowDefs) {
      if (ts < cutoff) continue;
      const w = windows[label];
      w[kind][statusKey] += 1;
      if (!w.by_channel[ch]) w.by_channel[ch] = { user: emptyMetricBucket(), test: emptyMetricBucket() };
      w.by_channel[ch][kind][statusKey] += 1;
    }
  }

  const finalizedWindows = {};
  for (const [label] of windowDefs) {
    const w = windows[label];
    const byChannel = {};
    for (const [ch, buckets] of Object.entries(w.by_channel)) {
      byChannel[ch] = { user: finalizeBucket(buckets.user), test: finalizeBucket(buckets.test) };
    }
    finalizedWindows[label] = {
      user: finalizeBucket(w.user),
      test: finalizeBucket(w.test),
      by_channel: byChannel,
    };
  }

  const oldestUnfinishedRow = sql.exec(
    "SELECT MIN(COALESCE(created_at, updated_at)) AS oldest_ts FROM jobs WHERE status IN ('queued','retry_wait','running')",
  ).toArray()[0];
  const oldestUnfinishedAgeMs = oldestUnfinishedRow?.oldest_ts != null
    ? Math.max(0, now - Number(oldestUnfinishedRow.oldest_ts))
    : null;

  let partialDeliveryFailures = 0;
  try {
    partialDeliveryFailures = Number(sql.exec(
      "SELECT COUNT(*) AS c FROM delivery_outbox WHERE status IN ('failed','ambiguous') AND updated_at >= ?",
      dayCutoff,
    ).toArray()[0]?.c ?? 0);
  } catch { /* table absent in legacy test rigs */ }

  const recentUserDeadLetter = finalizedWindows['24h'].user.dead_letter;
  const totalDeadLetter = Number(totalJobs?.dead_letter) || 0;
  const historicalDeadLetter = Math.max(0, totalDeadLetter - recentUserDeadLetter - finalizedWindows['24h'].test.dead_letter);

  const liveHealth = deriveBridgeHealth({
    controlMode,
    daemonsConnected,
    jobs: totalJobs,
    email,
    now,
    recentDeadLetter: recentUserDeadLetter,
    quotaState,
  });

  return {
    ...liveHealth,
    windows: finalizedWindows,
    oldest_unfinished_age_ms: oldestUnfinishedAgeMs,
    partial_delivery_failures_24h: partialDeliveryFailures,
    recent_dead_letter_24h: recentUserDeadLetter,
    historical_dead_letter_count: historicalDeadLetter,
    unresolved_incidents_alert: totalDeadLetter > 0,
    quota_state: quotaState,
  };
}

// B25: Durable privacy RPC helpers (delegated from BridgeState; matches src/client-privacy-store.mjs table names).
export function normalizeClientProfileRow(row) {
  if (!row) return null;
  const optIn = Number(row.memory_opt_in ?? 0) === 1 || row.memory_opt_in === true;
  const retentionDays = Number.isFinite(Number(row.retention_days)) && Number(row.retention_days) > 0
    ? Math.trunc(Number(row.retention_days))
    : 30;
  return { ...row, memory_opt_in: optIn, memory_enabled: optIn, retention_days: retentionDays };
}

export function getClientMemoryOptIn(sql, userId, chatId) {
  const u = String(userId ?? '').trim().slice(0, 128);
  const c = String(chatId ?? '').trim().slice(0, 128);
  if (!u || !c) return { user_id: u, chat_id: c, memory_opt_in: false, memory_enabled: false, retention_days: 30, memory_opt_in_at: null };
  const row = sql.exec('SELECT memory_opt_in, retention_days, memory_opt_in_at FROM client_profiles WHERE user_id=? AND chat_id=?', u, c).toArray()[0] ?? null;
  const optIn = Number(row?.memory_opt_in ?? 0) === 1;
  return {
    user_id: u,
    chat_id: c,
    memory_opt_in: optIn,
    memory_enabled: optIn,
    retention_days: Number.isFinite(Number(row?.retention_days)) && Number(row.retention_days) > 0 ? Math.trunc(Number(row.retention_days)) : 30,
    memory_opt_in_at: row?.memory_opt_in_at ?? null,
  };
}

export function setClientMemoryOptIn(sql, userId, chatId, enabled, { retentionDays = 30, now = Date.now() } = {}) {
  const u = String(userId ?? '').trim().slice(0, 128);
  const c = String(chatId ?? '').trim().slice(0, 128);
  if (!u || !c) throw new Error('user_id and chat_id are required');
  const flag = enabled ? 1 : 0;
  const days = clampInt(retentionDays, 30, 1, 365);
  const optInAt = flag ? now : null;
  if (flag) {
    sql.exec(
      `INSERT INTO client_profiles(user_id,chat_id,memory_opt_in,retention_days,memory_opt_in_at,updated_at)
       VALUES(?,?,?,?,?,?)
       ON CONFLICT(user_id,chat_id) DO UPDATE SET memory_opt_in=1,retention_days=excluded.retention_days,memory_opt_in_at=COALESCE(client_profiles.memory_opt_in_at,excluded.memory_opt_in_at),updated_at=excluded.updated_at`,
      u, c, 1, days, optInAt, now,
    );
  } else {
    const upd = sql.exec(
      `UPDATE client_profiles
       SET preferred_name=NULL,preferred_model=NULL,digest_enabled=0,memory_opt_in=0,retention_days=?,memory_opt_in_at=NULL,updated_at=?
       WHERE user_id=? AND chat_id=?`,
      days, now, u, c,
    );
    const updated = Number(upd?.rowsWritten ?? 0) > 0;
    if (!updated) {
      return {
        ok: true,
        user_id: u,
        chat_id: c,
        memory_opt_in: false,
        memory_enabled: false,
        retention_days: days,
        memory_opt_in_at: null,
        updated: false,
        created: false,
        persisted: true,
      };
    }
    return { ...getClientMemoryOptIn(sql, u, c), ok: true, updated: true, created: false, persisted: true };
  }
  return { ...getClientMemoryOptIn(sql, u, c), ok: true, persisted: true };
}

export { pruneExpiredReminders } from './client-privacy-store.mjs';

const EXPORT_REMINDERS_LIMIT_MAINT = 1000;
const EXPORT_TABLE_LIMIT_MAINT = 1000;

export function exportClientPrivacyData(sql, userId, chatId) {
  const u = String(userId ?? '').trim().slice(0, 128);
  const c = String(chatId ?? '').trim().slice(0, 128);
  if (!u || !c) return {};
  const isMissing = err => /no such table/i.test(String(err?.message ?? err ?? ''));
  const failedTables = [];
  const readTable = (table, q, ...args) => {
    try {
      return sql.exec(q, ...args).toArray();
    } catch (err) {
      if (isMissing(err)) return [];
      failedTables.push({ table, error: String(err?.message ?? err).slice(0, 200) });
      return null;
    }
  };
  const profileRows = readTable('client_profiles', 'SELECT * FROM client_profiles WHERE user_id=? AND chat_id=?', u, c);
  const profile = normalizeClientProfileRow(profileRows?.[0] ?? null);
  const telegram_user = readTable('telegram_users', 'SELECT user_id,chat_id,handle_masked,display_name,first_seen_at,last_seen_at,message_count,active_days_count,streak_days,activity_status FROM telegram_users WHERE user_id=? AND chat_id=?', u, c)?.[0] ?? null;
  const memory_notes = readTable('client_memory_notes', 'SELECT id,memory_type,content,confidence_score,is_verified,created_at,expires_at FROM client_memory_notes WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 200', u, c) ?? [];
  const conversation_turns = readTable('conversation_turns', 'SELECT id,role,content,provider,execution_plane,created_at FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT 200', u, c) ?? [];
  const chat_context = readTable('telegram_chat_context', 'SELECT summary_text,recent_turns_json,active_tasks_json,media_refs_json,turn_count,updated_at,expires_at FROM telegram_chat_context WHERE user_id=? AND chat_id=?', u, c)?.[0] ?? null;
  const rawReminders = readTable('telegram_reminders', "SELECT id,user_id,chat_id,text,due_at,created_at,is_guest,status,fired_at FROM telegram_reminders WHERE user_id=? AND chat_id=? ORDER BY CASE WHEN status IN ('pending','sending') THEN 0 ELSE 1 END ASC, due_at ASC LIMIT ?", u, c, EXPORT_REMINDERS_LIMIT_MAINT + 1) ?? [];
  const remindersHasMore = rawReminders.length > EXPORT_REMINDERS_LIMIT_MAINT;
  const reminders = remindersHasMore ? rawReminders.slice(0, EXPORT_REMINDERS_LIMIT_MAINT) : rawReminders;
  let remindersTotal = reminders.length;
  if (remindersHasMore) {
    const cnt = readTable('telegram_reminders', 'SELECT COUNT(*) AS n FROM telegram_reminders WHERE user_id=? AND chat_id=?', u, c);
    if (cnt?.[0]?.n != null) remindersTotal = Number(cnt[0].n) || reminders.length;
  }
  const telegram_user_events = readTable('telegram_user_events', 'SELECT id,user_id,chat_id,media_type,topics_json,created_at FROM telegram_user_events WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT ?', u, c, EXPORT_TABLE_LIMIT_MAINT) ?? [];
  const telegram_user_interests = readTable('telegram_user_interests', 'SELECT user_id,chat_id,topic,category,score,hit_count,last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY last_seen_at DESC LIMIT ?', u, c, EXPORT_TABLE_LIMIT_MAINT) ?? [];
  const client_plans = readTable('client_plans', 'SELECT id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,last_run_at,last_summary,created_at,updated_at FROM client_plans WHERE user_id=? AND chat_id=? ORDER BY created_at DESC LIMIT ?', u, c, EXPORT_TABLE_LIMIT_MAINT) ?? [];
  const sent_digests = readTable('sent_digests', 'SELECT id,user_id,chat_id,topic,summary,sent_at FROM sent_digests WHERE user_id=? AND chat_id=? ORDER BY sent_at DESC LIMIT ?', u, c, EXPORT_TABLE_LIMIT_MAINT) ?? [];

  const hasAny = Boolean(
    profile || telegram_user || memory_notes.length || conversation_turns.length || chat_context
    || reminders.length || telegram_user_events.length || telegram_user_interests.length || client_plans.length || sent_digests.length,
  );

  if (failedTables.length > 0) {
    const errOut = {
      ok: false,
      error: 'export_read_failed',
      partial: hasAny,
      failed_tables: [...new Set(failedTables.map(f => f.table))],
      details: failedTables,
      user_id: u,
      chat_id: c,
    };
    if (profile) errOut.profile = profile;
    if (telegram_user) errOut.telegram_user = telegram_user;
    if (memory_notes.length) errOut.memory_notes = memory_notes;
    if (conversation_turns.length) errOut.conversation_turns = conversation_turns;
    if (chat_context) errOut.chat_context = chat_context;
    if (reminders.length) errOut.reminders = reminders;
    if (telegram_user_events.length) errOut.telegram_user_events = telegram_user_events;
    if (telegram_user_interests.length) errOut.telegram_user_interests = telegram_user_interests;
    if (client_plans.length) errOut.client_plans = client_plans;
    if (sent_digests.length) errOut.sent_digests = sent_digests;
    return errOut;
  }

  if (!hasAny) {
    return {};
  }
  return {
    user_id: u,
    chat_id: c,
    memory_opt_in: Boolean(profile?.memory_opt_in),
    retention_days: profile?.retention_days ?? 30,
    profile,
    telegram_user,
    memory_notes,
    conversation_turns,
    chat_context,
    reminders,
    ...(remindersHasMore ? { has_more: true, truncated: true, reminders_has_more: true, reminders_total: remindersTotal } : {}),
    telegram_user_events,
    telegram_user_interests,
    client_plans,
    sent_digests,
  };
}

const PRIVACY_DELETE_TABLES_MAINT = Object.freeze([
  'telegram_reminders',
  'telegram_user_events',
  'telegram_user_interests',
  'client_memory_notes',
  'client_plans',
  'sent_digests',
  'conversation_turns',
  'telegram_chat_context',
  'telegram_users',
  'client_profiles',
]);

const ALLOWED_PRIVACY_DELETE_TABLES_MAINT = Object.freeze(new Set(PRIVACY_DELETE_TABLES_MAINT));

export function deleteClientPrivacyData(sql, userId, chatId) {
  const u = String(userId ?? '').trim().slice(0, 128);
  const c = String(chatId ?? '').trim().slice(0, 128);
  if (!u || !c) return { ok: false, deleted: false, partial: false, remaining: 0, counts: {} };
  const isMissing = err => /no such table/i.test(String(err?.message ?? err ?? ''));
  const counts = {};
  const failedTables = [];
  const remainingByTable = {};
  let lastError = null;
  let totalDeleted = 0;
  let remaining = 0;
  for (const table of PRIVACY_DELETE_TABLES_MAINT) {
    try {
      if (!ALLOWED_PRIVACY_DELETE_TABLES_MAINT.has(table)) {
        throw new Error(`Disallowed privacy SQL table: ${String(table)}`);
      }
      const deletedRows = Number(sql.exec(`DELETE FROM ${table} WHERE user_id=? AND chat_id=?`, u, c).rowsWritten) || 0;
      counts[table] = deletedRows;
      totalDeleted += deletedRows;
    } catch (err) {
      if (isMissing(err)) {
        counts[table] = 0;
        continue;
      }
      counts[table] = 0;
      failedTables.push(table);
      lastError = String(err?.message ?? err).slice(0, 200);
    }
    try {
      if (!ALLOWED_PRIVACY_DELETE_TABLES_MAINT.has(table)) {
        throw new Error(`Disallowed privacy SQL table: ${String(table)}`);
      }
      const left = Number(sql.exec(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id=? AND chat_id=?`, u, c).toArray()[0]?.n ?? 0) || 0;
      if (left > 0) {
        remainingByTable[table] = left;
        remaining += left;
      }
    } catch (err) {
      if (!isMissing(err)) {
        if (!failedTables.includes(table)) failedTables.push(table);
        lastError = lastError ?? String(err?.message ?? err).slice(0, 200);
      }
    }
  }
  const ok = failedTables.length === 0 && remaining === 0;
  return {
    ok,
    deleted: ok && totalDeleted > 0,
    partial: !ok && totalDeleted > 0,
    total_deleted: totalDeleted,
    remaining,
    counts,
    ...(failedTables.length ? { failed_tables: failedTables } : {}),
    ...(Object.keys(remainingByTable).length ? { remaining_by_table: remainingByTable } : {}),
    ...(lastError ? { error: lastError } : {}),
  };
}

export function executeUpsertClientProfile(state, profile = {}, {
  sanitizeExtractedMemory,
  onboardingStages,
  prototypePoisonKeys,
} = {}) {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('invalid client profile');
  const userId = String(profile.user_id || '').trim().slice(0, 128);
  const chatId = String(profile.chat_id || '').trim().slice(0, 128);
  if (!userId || !chatId) throw new Error('user_id and chat_id are required');
  const now = Date.now();
  const current = state.getClientProfile(userId, chatId);
  const explicitOptIn = profile.memory_opt_in !== undefined ? Boolean(profile.memory_opt_in) : (profile.memory_enabled !== undefined ? Boolean(profile.memory_enabled) : undefined);
  if (profile.guestGuard === true && !current?.memory_opt_in && explicitOptIn !== true) {
    return { skipped: true, reason: 'guest_mode_no_opt_in', memory_opt_in: false };
  }

  let preferredName = current?.preferred_name ?? null;
  if (profile.preferred_name !== undefined) {
    if (profile.preferred_name === null || profile.preferred_name === '') preferredName = null;
    else if (typeof profile.preferred_name !== 'string') throw new Error('invalid preferred_name');
    else {
      const cleanedName = sanitizeExtractedMemory(profile.preferred_name, 80)
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .trim()
        .slice(0, 80);
      preferredName = cleanedName || null;
    }
  }

  let preferredModel = current?.preferred_model ?? null;
  if (profile.preferred_model !== undefined) {
    if (profile.preferred_model === null || profile.preferred_model === '') preferredModel = null;
    else {
      const modelStr = typeof profile.preferred_model === 'string' ? profile.preferred_model.trim() : '';
      if (!modelStr || modelStr.length > 120 || prototypePoisonKeys.has(modelStr) || !/^[A-Za-z0-9._:/@-]{1,120}$/.test(modelStr)) {
        throw new Error('invalid preferred_model');
      }
      preferredModel = modelStr;
    }
  }

  const firstUseNotifiedAt = profile.first_use_notified_at !== undefined
    ? (profile.first_use_notified_at === null ? null : clampInt(profile.first_use_notified_at, now, 0, Number.MAX_SAFE_INTEGER))
    : (current?.first_use_notified_at ?? null);

  let onboardingStage = current?.onboarding_stage ?? 'new';
  if (profile.onboarding_stage !== undefined && profile.onboarding_stage !== null) {
    const stage = String(profile.onboarding_stage).trim();
    if (!onboardingStages.has(stage)) throw new Error('invalid onboarding_stage');
    onboardingStage = stage;
  }

  const digestEnabled = profile.digest_enabled !== undefined && profile.digest_enabled !== null
    ? (Number(profile.digest_enabled) ? 1 : 0)
    : (Number(current?.digest_enabled ?? 1) ? 1 : 0);

  const digestCadenceHours = clampInt(
    profile.digest_cadence_hours !== undefined ? profile.digest_cadence_hours : (current?.digest_cadence_hours ?? 24),
    24, 1, 720,
  );

  const timezoneOffsetMin = clampInt(
    profile.timezone_offset_min !== undefined ? profile.timezone_offset_min : (current?.timezone_offset_min ?? 0),
    0, -720, 840,
  );

  const lastDigestAt = profile.last_digest_at !== undefined
    ? (profile.last_digest_at === null ? null : clampInt(profile.last_digest_at, now, 0, Number.MAX_SAFE_INTEGER))
    : (current?.last_digest_at ?? null);

  const memoryOptIn = explicitOptIn !== undefined ? (explicitOptIn ? 1 : 0) : (current?.memory_opt_in ? 1 : 0);
  const retentionDays = clampInt(profile.retention_days ?? current?.retention_days ?? 30, 30, 1, 365);
  const memoryOptInAt = memoryOptIn ? (current?.memory_opt_in_at ?? now) : null;
  const values = [preferredName, preferredModel, firstUseNotifiedAt, onboardingStage, digestEnabled, digestCadenceHours, timezoneOffsetMin, lastDigestAt, memoryOptIn, retentionDays, memoryOptInAt];
  state.ctx.storage.sql.exec(
    'INSERT INTO client_profiles(user_id,chat_id,preferred_name,preferred_model,first_use_notified_at,onboarding_stage,digest_enabled,digest_cadence_hours,timezone_offset_min,last_digest_at,memory_opt_in,retention_days,memory_opt_in_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET preferred_name=excluded.preferred_name,preferred_model=excluded.preferred_model,first_use_notified_at=excluded.first_use_notified_at,onboarding_stage=excluded.onboarding_stage,digest_enabled=excluded.digest_enabled,digest_cadence_hours=excluded.digest_cadence_hours,timezone_offset_min=excluded.timezone_offset_min,last_digest_at=excluded.last_digest_at,memory_opt_in=excluded.memory_opt_in,retention_days=excluded.retention_days,memory_opt_in_at=excluded.memory_opt_in_at,updated_at=excluded.updated_at',
    userId, chatId, ...values, now,
  );
  const digestChanged = !current
    || Number(current.digest_enabled ?? 1) !== digestEnabled
    || Number(current.digest_cadence_hours ?? 24) !== digestCadenceHours
    || (current.last_digest_at ?? null) !== lastDigestAt;
  if (digestChanged) state.ctx.waitUntil?.(state.scheduleMaintenance(now).catch(() => {}));
  return state.getClientProfile(userId, chatId);
}
