// Cloudflare Durable Object SQLite quota optimizer.
// Cuts free-tier rowsWritten/day (100k limit) via:
// 1. In-memory coalescing of non-critical status/command user activity updates.
// 2. Event-id deduplication across duplicate recordTelegramUserActivity -> recordCrossChannelActivity calls.
// 3. No-op SQL guards for unchanged profiles, preferences, and capped interests.
// 4. Idle alarm noop detection (skips bridge_meta throttle writes when 0 rows/work occurred).
// 5. Noisy audit metadata pruning + low-priority maintenance telemetry coalescing.
// 6. Optional $0 offload hook (R2 / KV / Turso / gated local daemon) when configured.

import { pruneExpiredReminders } from './client-privacy-store.mjs';
import { withConsolidatedFlags } from './feature-flags.mjs';
import { assertPublicUrl } from './security.mjs';
import { resolveWorkspaceDoName } from './sync-catchup.mjs';
import { clampInt, maskPhone, safeJsonParse } from './worker-helpers.mjs';

export const DEFAULT_USER_STATS_COALESCE_MS = 5 * 60_000;
export const DEFAULT_CROSS_CHANNEL_DEDUP_MS = 10 * 60_000;
export const DEFAULT_CAPPED_INTEREST_WINDOW_MS = 6 * 3600_000;
export const DEFAULT_TELEMETRY_COALESCE_MS = 60_000;
export const DEFAULT_JOBS_STATUS_TTL_MS = 60_000;
export const DEFAULT_STATUS_DETAIL_TTL_MS = 60_000;
export const DEFAULT_QUOTA_BACKOFF_BASE_MS = 30_000;
export const DEFAULT_QUOTA_BACKOFF_MAX_MS = 15 * 60_000;
export const DEFAULT_QUOTA_RESERVE_RATIO = 0.15;
export const DEFAULT_PRUNE_BATCH_LIMIT = 500;

export const CRITICAL_ROUTE_CLASSES = new Set([
  'sync',
  'chat_sync',
  'complete',
  'fail',
  'heartbeat',
  'health',
  'result_ack',
  'alarm_critical',
]);

export const RETENTION_POLICY = Object.freeze({
  jobs_terminal_ms: 14 * 86_400_000,
  delivery_outbox_sent_ms: 14 * 86_400_000,
  delivery_outbox_failed_ms: 30 * 86_400_000,
  live_chat_messages_ms: 14 * 86_400_000,
  inbound_events_tombstone_ms: 30 * 86_400_000,
  slack_inbox_ms: 14 * 86_400_000,
  email_send_log_ms: 14 * 86_400_000,
  telegram_album_dead_letter_ms: 14 * 86_400_000,
  telegram_inbox_dead_letter_ms: 14 * 86_400_000,
  hitl_approvals_ms: 14 * 86_400_000,
  provider_health_ms: 14 * 86_400_000,
  scheduled_timers_ms: 14 * 86_400_000,
  reminders_terminal_ms: 30 * 86_400_000,
  staged_artifacts_ms: 24 * 3_600_000,
  audit_events_max_rows: 1000,
});

const QUOTA_EXHAUSTED_RE = /(?:rows?\s*read|rowsread|rows_read|quota\s+exceeded|exceeded\s+.*(?:limit|quota|rows)|daily\s+limit|sqlite_full|storage\s+limit|too\s+many\s+rows)/i;

export function isQuotaExhaustedError(err) {
  const msg = String(err?.message ?? err ?? '');
  return QUOTA_EXHAUSTED_RE.test(msg);
}

export function computeQuotaBackoffMs(attempt = 1, {
  baseMs = DEFAULT_QUOTA_BACKOFF_BASE_MS,
  maxMs = DEFAULT_QUOTA_BACKOFF_MAX_MS,
  random = Math.random,
} = {}) {
  const exp = Math.max(0, Math.min(10, Math.trunc(Number(attempt) || 1) - 1));
  const raw = Math.min(maxMs, baseMs * (2 ** exp));
  const jitter = 0.5 + (Math.max(0, Math.min(1, Number(random()) || 0)) * 0.5);
  return Math.max(1000, Math.round(raw * jitter));
}

export const JOB_STATUS_COUNTS_DDL = `
CREATE TABLE IF NOT EXISTS job_status_counts (
  status TEXT PRIMARY KEY,
  n INTEGER NOT NULL CHECK(n >= 0)
);
CREATE TRIGGER IF NOT EXISTS trg_job_status_counts_insert
AFTER INSERT ON jobs
BEGIN
  INSERT INTO job_status_counts (status, n) VALUES (NEW.status, 1)
  ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;
CREATE TRIGGER IF NOT EXISTS trg_job_status_counts_delete
AFTER DELETE ON jobs
BEGIN
  UPDATE job_status_counts SET n = MAX(0, n - 1) WHERE status = OLD.status;
END;
CREATE TRIGGER IF NOT EXISTS trg_job_status_counts_update
AFTER UPDATE OF status ON jobs
WHEN OLD.status <> NEW.status
BEGIN
  UPDATE job_status_counts SET n = MAX(0, n - 1) WHERE status = OLD.status;
  INSERT INTO job_status_counts (status, n) VALUES (NEW.status, 1)
  ON CONFLICT(status) DO UPDATE SET n = n + 1;
END;`;

export function ensureJobStatusCountsTable(sql) {
  sql.exec(JOB_STATUS_COUNTS_DDL);
  const existing = sql.exec('SELECT COUNT(*) AS c FROM job_status_counts').toArray()[0]?.c ?? 0;
  if (Number(existing) === 0) {
    const hasJobs = sql.exec('SELECT 1 AS x FROM jobs LIMIT 1').toArray().length > 0;
    if (hasJobs) reconcileJobStatusCounts(sql);
  }
}

export function reconcileJobStatusCounts(sql) {
  sql.exec('DELETE FROM job_status_counts');
  sql.exec('INSERT INTO job_status_counts (status, n) SELECT status, COUNT(*) FROM jobs GROUP BY status');
  return sql.exec('SELECT status, n AS count FROM job_status_counts WHERE n > 0').toArray();
}

export function seedJobsStatusCounts(rows, now = Date.now()) {
  const data = {};
  for (const row of rows ?? []) {
    if (row?.status) data[row.status] = Number(row.count) || 0;
  }
  return { data, seededAt: now, at: now, dirty: false };
}

export function applyJobStatusTransition(cache, oldStatus, newStatus) {
  if (!cache || cache.dirty) return cache;
  if (oldStatus === undefined || oldStatus === 'unknown' || (oldStatus !== null && typeof oldStatus !== 'string') || (newStatus !== null && typeof newStatus !== 'string')) {
    cache.dirty = true;
    return cache;
  }
  if (oldStatus === newStatus) return cache;
  if (typeof oldStatus === 'string') {
    const prev = Number(cache.data?.[oldStatus] ?? 0);
    if (prev < 1) { cache.dirty = true; return cache; }
    if (prev === 1) delete cache.data[oldStatus];
    else cache.data[oldStatus] = prev - 1;
  }
  if (typeof newStatus === 'string') {
    cache.data[newStatus] = Number(cache.data?.[newStatus] ?? 0) + 1;
  }
  return cache;
}

const ALLOWED_COUNTER_METRICS = Object.freeze(new Set([
  'audit_row_count',
  'oauth_audit_row_count',
  'mesh_envelope_count',
]));

const ALLOWED_COUNTER_TABLES = Object.freeze(new Set([
  'audit_events',
  'oauth_audit_events',
  'mesh_envelopes',
]));

const ALLOWED_PRUNE_TABLE_COLS = Object.freeze({
  telegram_user_events: 'created_at',
  sent_digests: 'sent_at',
  proactive_recommendations: 'created_at',
  conversation_turns: 'created_at',
});
const ALLOWED_PRUNE_TABLES = Object.freeze(new Set(Object.keys(ALLOWED_PRUNE_TABLE_COLS)));
const ALLOWED_PRUNE_COLS = Object.freeze(new Set(Object.values(ALLOWED_PRUNE_TABLE_COLS)));

export function ensureDurableCounterMetrics(sql) {
  const defs = [
    ['audit_row_count', 'audit_events'],
    ['oauth_audit_row_count', 'oauth_audit_events'],
    ['mesh_envelope_count', 'mesh_envelopes'],
  ];
  for (const [metric, table] of defs) {
    if (!ALLOWED_COUNTER_METRICS.has(metric) || !ALLOWED_COUNTER_TABLES.has(table)) {
      throw new Error(`Disallowed counter metric or table: ${String(metric)} / ${String(table)}`);
    }
    try {
      const exists = sql.exec('SELECT 1 AS x FROM bridge_metrics WHERE name=?', metric).toArray().length > 0;
      if (!exists) {
        if (!ALLOWED_COUNTER_TABLES.has(table)) throw new Error(`Disallowed counter table: ${String(table)}`);
        const count = sql.exec(`SELECT COUNT(*) AS c FROM ${table}`).toArray()[0]?.c ?? 0;
        sql.exec('INSERT OR IGNORE INTO bridge_metrics(name, value) VALUES (?, ?)', metric, Number(count) || 0);
      }
      if (!ALLOWED_COUNTER_METRICS.has(metric) || !ALLOWED_COUNTER_TABLES.has(table)) {
        throw new Error(`Disallowed counter metric or table: ${String(metric)} / ${String(table)}`);
      }
      sql.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_${metric}_ai AFTER INSERT ON ${table}
        BEGIN
          INSERT INTO bridge_metrics(name, value) VALUES ('${metric}', 1)
          ON CONFLICT(name) DO UPDATE SET value = value + 1;
        END;
        CREATE TRIGGER IF NOT EXISTS trg_${metric}_ad AFTER DELETE ON ${table}
        BEGIN
          UPDATE bridge_metrics SET value = MAX(0, value - 1) WHERE name = '${metric}';
        END;
      `);
    } catch { /* non-fatal: optional counter table or trigger absent in partial test schemas */ }
  }
}

export const METRIC_FALLBACK_TTL_MS = 60_000;
const metricFallbackCaches = new WeakMap();
const metricTelemetry = {
  readErrors: 0,
  writeErrors: 0,
  countErrors: 0,
  fallbackCacheHits: 0,
  lastError: null,
  lastErrorAt: 0,
};

function getMetricFallbackCache(sql) {
  if (!sql || typeof sql !== 'object') return null;
  let cache = metricFallbackCaches.get(sql);
  if (!cache) {
    cache = new Map();
    metricFallbackCaches.set(sql, cache);
  }
  return cache;
}

function recordMetricDegradation(stage, metric, table, error, now, onDegraded) {
  const message = String(error?.message ?? error ?? 'unknown').slice(0, 160);
  if (stage === 'read') metricTelemetry.readErrors += 1;
  else if (stage === 'write') metricTelemetry.writeErrors += 1;
  else if (stage === 'count') metricTelemetry.countErrors += 1;
  metricTelemetry.lastError = { stage, metric, table, message };
  metricTelemetry.lastErrorAt = now;
  if (typeof onDegraded === 'function') {
    try { onDegraded({ stage, metric, table, error: message, at: now }); } catch { /* non-fatal: degradation callback failure must not break metric reads */ }
  } else if (typeof console?.warn === 'function') {
    console.warn(JSON.stringify({ event: 'bridge_metric_degraded', stage, metric, table, error: message }));
  }
}

export function getMetricFallbackTelemetry() {
  return { ...metricTelemetry, lastError: metricTelemetry.lastError ? { ...metricTelemetry.lastError } : null };
}

export function resetMetricFallbackCache(sql) {
  if (sql && typeof sql === 'object') metricFallbackCaches.delete(sql);
  metricTelemetry.readErrors = 0;
  metricTelemetry.writeErrors = 0;
  metricTelemetry.countErrors = 0;
  metricTelemetry.fallbackCacheHits = 0;
  metricTelemetry.lastError = null;
  metricTelemetry.lastErrorAt = 0;
}

export function readDurableMetricCount(sql, metric, table, { now = Date.now(), ttlMs = METRIC_FALLBACK_TTL_MS, onDegraded = null } = {}) {
  if (!ALLOWED_COUNTER_TABLES.has(table)) {
    throw new Error(`Disallowed metric table: ${String(table)}`);
  }
  const cache = getMetricFallbackCache(sql);
  try {
    const row = sql.exec('SELECT value FROM bridge_metrics WHERE name=?', metric).toArray()[0];
    if (row && row.value != null) {
      cache?.delete(metric);
      return Math.max(0, Number(row.value) || 0);
    }
  } catch (err) {
    const cached = cache?.get(metric);
    if (cached && (now - cached.at) < ttlMs) {
      metricTelemetry.fallbackCacheHits += 1;
      return cached.value;
    }
    recordMetricDegradation('read', metric, table, err, now, onDegraded);
  }
  const cached = cache?.get(metric);
  if (cached && (now - cached.at) < ttlMs) {
    metricTelemetry.fallbackCacheHits += 1;
    return cached.value;
  }
  try {
    if (!ALLOWED_COUNTER_TABLES.has(table)) {
      throw new Error(`Disallowed metric table: ${String(table)}`);
    }
    const count = Number(sql.exec(`SELECT COUNT(*) AS c FROM ${table}`).toArray()[0]?.c ?? 0) || 0;
    try {
      sql.exec('INSERT INTO bridge_metrics(name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value=excluded.value', metric, count);
      cache?.delete(metric);
    } catch (writeErr) {
      cache?.set(metric, { value: count, at: now });
      recordMetricDegradation('write', metric, table, writeErr, now, onDegraded);
    }
    return count;
  } catch (countErr) {
    cache?.set(metric, { value: 0, at: now });
    recordMetricDegradation('count', metric, table, countErr, now, onDegraded);
    return 0;
  }
}

export function buildQuotaExhaustedResponse(guard, now = Date.now()) {
  const snap = guard?.snapshot?.(now) ?? {};
  const retryAfter = Math.max(1, Number(snap.retry_after_sec) || Math.ceil(DEFAULT_QUOTA_BACKOFF_BASE_MS / 1000));
  return Response.json(
    {
      ok: false,
      error: 'quota_exhausted',
      quota_state: snap.quota_state || 'exhausted',
      retry_after_sec: retryAfter,
    },
    { status: 429, headers: { 'Retry-After': String(retryAfter) } },
  );
}

export function resolveStatusCaches(state, now = Date.now(), { light = false } = {}) {
  const guard = state._quotaGuard;
  const sql = state.ctx.storage.sql;
  const quotaState = guard?.currentQuotaState?.(now) ?? 'normal';
  if (quotaState === 'exhausted') {
    guard?.recordRowsReadCacheHit?.();
    const retryAfterSec = Math.max(1, Number(guard?.snapshot?.(now)?.retry_after_sec) || Math.ceil(DEFAULT_QUOTA_BACKOFF_BASE_MS / 1000));
    const cachedAudits = state._statusDetailCache?.audits ?? [];
    const cachedEmail = state._statusDetailCache?.email ?? [];
    const retained = state._auditRowCount ?? 0;
    return {
      jobCounts: { ...(state._jobsStatusCounts?.data ?? {}) },
      email: cachedEmail,
      audits: light ? [] : cachedAudits,
      auditTotalRetained: retained,
      auditTotalEver: state._statusDetailCache?.auditTotalEver ?? state._auditTotalEver ?? retained,
      quotaBackoff: true,
      retryAfterSec,
      cached: Boolean(state._jobsStatusCounts || state._statusDetailCache),
    };
  }
  let jobsCache = state._jobsStatusCounts;
  if (!jobsCache || jobsCache.dirty || (now - (jobsCache.at ?? jobsCache.seededAt ?? 0)) >= DEFAULT_JOBS_STATUS_TTL_MS) {
    let rows;
    if (state._hasJobStatusCountsTable !== false) {
      try {
        rows = sql.exec('SELECT status, n AS count FROM job_status_counts WHERE n > 0').toArray();
        state._hasJobStatusCountsTable = true;
      } catch {
        state._hasJobStatusCountsTable = false;
        rows = sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
      }
    } else {
      rows = sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
    }
    jobsCache = seedJobsStatusCounts(rows, now);
    state._jobsStatusCounts = jobsCache;
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  const jobCounts = { ...jobsCache.data };
  if (light) {
    return { jobCounts, email: state._statusDetailCache?.email ?? [], audits: [], auditTotalRetained: state._auditRowCount ?? 0, auditTotalEver: state._auditTotalEver ?? state._auditRowCount ?? 0 };
  }
  let detailCache = state._statusDetailCache;
  if (!detailCache || (now - detailCache.at) >= DEFAULT_STATUS_DETAIL_TTL_MS) {
    const email = sql.exec('SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider', now - 86400000).toArray();
    const audits = sql.exec('SELECT seq, event_type, source, detail, recorded_at, prev_hash, entry_hash FROM audit_events ORDER BY seq DESC LIMIT 5').toArray();
    const metricRow = sql.exec("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").toArray()[0];
    let metricVal = metricRow?.value;
    if (metricVal == null) {
      metricVal = sql.exec('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM audit_events').toArray()[0]?.max_seq ?? 0;
    }
    const auditTotalEver = Math.max(state._auditTotalEver ?? 0, Number(metricVal) || 0) || null;
    detailCache = { at: now, email, audits, auditTotalEver };
    state._statusDetailCache = detailCache;
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  if (state._auditRowCount == null) {
    state._auditRowCount = readDurableMetricCount(sql, 'audit_row_count', 'audit_events');
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  const auditTotalRetained = state._auditRowCount;
  const auditTotalEver = detailCache.auditTotalEver ?? auditTotalRetained;
  return { jobCounts, email: detailCache.email, audits: detailCache.audits, auditTotalRetained, auditTotalEver };
}

const COALESCEABLE_TELEMETRY_EVENTS = new Set([
  'alarm_handler_error',
  'alarm_error',
  'alarm_rearm_error',
  'scheduled_timer_unknown',
  'scheduled_timer_error',
]);

function boundedSet(map, key, value, maxSize) {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function compactAuditExtra(extra, { maxKeys = 16, maxArrayItems = 5, maxDepth = 2 } = {}) {
  const seen = new WeakSet();
  const state = { pruned: 0 };
  const safeMaxDepth = Math.max(0, Math.trunc(Number(maxDepth) || 0));

  function compactNode(node, depth) {
    if (!node || typeof node !== 'object') return node ?? null;
    if (seen.has(node)) { state.pruned += 1; return undefined; }
    seen.add(node);
    if (Array.isArray(node)) {
      if (node.length === 0) { state.pruned += 1; return undefined; }
      if (depth >= safeMaxDepth) { state.pruned += 1; return undefined; }
      if (node.length > maxArrayItems) state.pruned += node.length - maxArrayItems;
      const items = [];
      for (const item of node.slice(0, maxArrayItems)) {
        if (item && typeof item === 'object') {
          const compactedItem = compactNode(item, depth + 1);
          if (compactedItem !== undefined) items.push(compactedItem);
        } else {
          items.push(item);
        }
      }
      return items.length ? items : undefined;
    }
    const entries = Object.entries(node);
    if (entries.length === 0) { state.pruned += 1; return undefined; }
    if (depth > safeMaxDepth) { state.pruned += 1; return undefined; }
    const out = {};
    let kept = 0;
    for (const [key, val] of entries) {
      if (kept >= maxKeys) { state.pruned += 1; continue; }
      if (val === null || val === undefined || val === '') { state.pruned += 1; continue; }
      if (Array.isArray(val)) {
        if (val.length === 0) { state.pruned += 1; continue; }
        if (val.length > maxArrayItems) state.pruned += val.length - maxArrayItems;
        const items = [];
        for (const item of val.slice(0, maxArrayItems)) {
          if (item && typeof item === 'object') {
            if (depth >= safeMaxDepth) { state.pruned += 1; continue; }
            const compactedItem = compactNode(item, depth + 1);
            if (compactedItem !== undefined) items.push(compactedItem);
          } else {
            items.push(item);
          }
        }
        if (!items.length) { state.pruned += 1; continue; }
        out[key] = items;
        kept += 1;
        continue;
      }
      if (typeof val === 'object') {
        if (Object.keys(val).length === 0) { state.pruned += 1; continue; }
        if (depth >= safeMaxDepth) { state.pruned += 1; continue; }
        const compactedObj = compactNode(val, depth + 1);
        if (compactedObj === undefined) { state.pruned += 1; continue; }
        out[key] = compactedObj;
        kept += 1;
        continue;
      }
      out[key] = val;
      kept += 1;
    }
    return kept ? out : undefined;
  }

  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return { compacted: extra ?? null, pruned: 0 };
  const compacted = compactNode(extra, 0) ?? null;
  return { compacted, pruned: state.pruned };
}

export function isProfileWriteNoop(existingProfile, {
  extractedName = null,
  recommendedModel = null,
} = {}) {
  if (!existingProfile) return false;
  const nameUnchanged = Boolean(existingProfile.preferred_name) || !extractedName;
  const modelUnchanged = Boolean(existingProfile.preferred_model) || !recommendedModel;
  const notifiedSet = existingProfile.first_use_notified_at != null;
  const stageSettled = existingProfile.onboarding_stage && existingProfile.onboarding_stage !== 'new';
  return Boolean(nameUnchanged && modelUnchanged && notifiedSet && stageSettled);
}

export function createDoQuotaGuard({
  userStatsCoalesceMs = DEFAULT_USER_STATS_COALESCE_MS,
  crossChannelDedupMs = DEFAULT_CROSS_CHANNEL_DEDUP_MS,
  cappedInterestWindowMs = DEFAULT_CAPPED_INTEREST_WINDOW_MS,
  telemetryCoalesceMs = DEFAULT_TELEMETRY_COALESCE_MS,
  quotaReserveRatio = DEFAULT_QUOTA_RESERVE_RATIO,
  quotaBackoffBaseMs = DEFAULT_QUOTA_BACKOFF_BASE_MS,
  quotaBackoffMaxMs = DEFAULT_QUOTA_BACKOFF_MAX_MS,
  initialBackoffUntil = 0,
  initialConsecutiveErrors = 0,
  onQuotaTransition = null,
  random = Math.random,
} = {}) {
  const userStatsAt = new Map();
  const crossChannelSeen = new Map();
  const throttledAt = new Map();
  const telemetrySeen = new Map();
  let consecutiveQuotaErrors = Math.max(0, Math.trunc(Number(initialConsecutiveErrors) || 0));
  let quotaBackoffUntil = Math.max(0, Number(initialBackoffUntil) || 0);
  let lastQuotaErrorAt = null;
  let quotaState = quotaBackoffUntil > Date.now() ? 'exhausted' : 'normal';
  const stats = {
    coalesced_user_stats: 0,
    coalesced_cross_channel: 0,
    skipped_profile_noop: 0,
    skipped_pref_noop: 0,
    skipped_capped_interest: 0,
    idle_noop_alarms: 0,
    coalesced_telemetry: 0,
    compacted_audit_fields: 0,
    offloaded_batches: 0,
    estimated_rows_written_saved: 0,
    rows_read_cache_hits: 0,
    quota_exhausted_events: 0,
    skipped_non_critical_polls: 0,
    critical_routes_allowed: 0,
  };

  function isCriticalRoute(routeClass = '') {
    return CRITICAL_ROUTE_CLASSES.has(String(routeClass || '').trim().toLowerCase());
  }

  function recordQuotaError(err, now = Date.now()) {
    if (!isQuotaExhaustedError(err)) return { quota_error: false, retry_after_sec: 0, backoff_until: quotaBackoffUntil };
    const wasExhausted = quotaState === 'exhausted' && quotaBackoffUntil > now;
    const prevBackoff = quotaBackoffUntil;
    consecutiveQuotaErrors += 1;
    stats.quota_exhausted_events += 1;
    lastQuotaErrorAt = now;
    quotaState = 'exhausted';
    const delayMs = computeQuotaBackoffMs(consecutiveQuotaErrors, {
      baseMs: quotaBackoffBaseMs,
      maxMs: quotaBackoffMaxMs,
      random,
    });
    quotaBackoffUntil = Math.max(quotaBackoffUntil, now + delayMs);
    if (!wasExhausted || (quotaBackoffUntil - prevBackoff) >= 15_000) {
      try {
        onQuotaTransition?.({
          backoff_until: quotaBackoffUntil,
          consecutive_quota_errors: consecutiveQuotaErrors,
          last_quota_error_at: lastQuotaErrorAt,
        });
      } catch { /* non-fatal: caller persistence hook failed */ }
    }
    return {
      quota_error: true,
      retry_after_sec: Math.max(1, Math.ceil((quotaBackoffUntil - now) / 1000)),
      backoff_until: quotaBackoffUntil,
      consecutive_quota_errors: consecutiveQuotaErrors,
    };
  }

  function recordQuotaSuccess(now = Date.now()) {
    if (now >= quotaBackoffUntil) {
      const changed = quotaBackoffUntil !== 0 || consecutiveQuotaErrors !== 0 || quotaState !== 'normal';
      consecutiveQuotaErrors = 0;
      quotaBackoffUntil = 0;
      quotaState = 'normal';
      if (changed) {
        try {
          onQuotaTransition?.({
            backoff_until: quotaBackoffUntil,
            consecutive_quota_errors: consecutiveQuotaErrors,
            last_quota_error_at: lastQuotaErrorAt,
          });
        } catch { /* non-fatal: caller persistence hook failed */ }
      }
    }
  }

  function currentQuotaState(now = Date.now(), { rowsReadUsed = 0, rowsReadLimit = 0 } = {}) {
    if (quotaBackoffUntil > now) return 'exhausted';
    if (quotaState === 'exhausted' && now >= quotaBackoffUntil) {
      quotaState = 'normal';
      consecutiveQuotaErrors = 0;
    }
    if (rowsReadLimit > 0 && rowsReadUsed >= rowsReadLimit * (1 - quotaReserveRatio)) {
      return 'pressure';
    }
    return quotaState;
  }

  function shouldAllowRoute(routeClass, now = Date.now(), usage = {}) {
    if (isCriticalRoute(routeClass)) {
      stats.critical_routes_allowed += 1;
      return { allowed: true, critical: true, quota_state: currentQuotaState(now, usage), retry_after_sec: 0 };
    }
    const stateName = currentQuotaState(now, usage);
    if (stateName === 'exhausted') {
      stats.skipped_non_critical_polls += 1;
      return {
        allowed: false,
        critical: false,
        quota_state: 'exhausted',
        retry_after_sec: Math.max(1, Math.ceil((quotaBackoffUntil - now) / 1000)),
      };
    }
    if (stateName === 'pressure') {
      stats.skipped_non_critical_polls += 1;
      return {
        allowed: false,
        critical: false,
        quota_state: 'pressure',
        retry_after_sec: 60,
      };
    }
    return { allowed: true, critical: false, quota_state: 'normal', retry_after_sec: 0 };
  }

  function shouldCoalesceUserStats({
    userId,
    chatId,
    now = Date.now(),
    isEmptyText = false,
    hasMedia = false,
    hasNameOrPhone = false,
    isNewDay = false,
    isNewUser = false,
  } = {}) {
    if (!isEmptyText || hasMedia || hasNameOrPhone || isNewDay || isNewUser) return false;
    const key = `${String(userId)}:${String(chatId)}`;
    const last = userStatsAt.get(key);
    if (last != null && (now - last) < userStatsCoalesceMs) {
      stats.coalesced_user_stats += 1;
      stats.estimated_rows_written_saved += 3;
      return true;
    }
    return false;
  }

  function markUserStatsWritten(userId, chatId, now = Date.now()) {
    boundedSet(userStatsAt, `${String(userId)}:${String(chatId)}`, now, 512);
  }

  function shouldCoalesceCrossChannel(channel, userId, eventId, now = Date.now()) {
    if (!eventId) return false;
    const key = `${String(channel)}:${String(userId)}:${String(eventId)}`;
    const last = crossChannelSeen.get(key);
    if (last != null && (now - last) < crossChannelDedupMs) {
      stats.coalesced_cross_channel += 1;
      stats.estimated_rows_written_saved += 4;
      return true;
    }
    return false;
  }

  function markCrossChannelWritten(channel, userId, eventId, now = Date.now()) {
    if (!eventId) return;
    boundedSet(crossChannelSeen, `${String(channel)}:${String(userId)}:${String(eventId)}`, now, 1024);
  }

  function shouldSkipCappedInterest({ score = 0, lastSeenAt = null, now = Date.now(), cap = 5 } = {}) {
    if (Number(score) < cap || lastSeenAt == null) return false;
    const lastMs = typeof lastSeenAt === 'number' ? lastSeenAt : Date.parse(String(lastSeenAt));
    if (!Number.isFinite(lastMs) || (now - lastMs) >= cappedInterestWindowMs) return false;
    stats.skipped_capped_interest += 1;
    stats.estimated_rows_written_saved += 1;
    return true;
  }

  function recordProfileNoop() {
    stats.skipped_profile_noop += 1;
    stats.estimated_rows_written_saved += 1;
  }

  function recordPrefNoop() {
    stats.skipped_pref_noop += 1;
    stats.estimated_rows_written_saved += 1;
  }

  function shouldRunIdleThrottled(key, dbLastAt = 0, intervalMs = 60_000, now = Date.now()) {
    const memLast = throttledAt.get(key) ?? 0;
    const last = Math.max(Number(dbLastAt) || 0, memLast);
    return (now - last) >= intervalMs;
  }

  function markIdleThrottled(key, now = Date.now(), { didWork = false, persistFn = null } = {}) {
    boundedSet(throttledAt, key, now, 64);
    if (didWork) {
      if (typeof persistFn === 'function') persistFn();
      return { persisted: true, idle_noop: false };
    }
    stats.idle_noop_alarms += 1;
    stats.estimated_rows_written_saved += 1;
    return { persisted: false, idle_noop: true };
  }

  function shouldCoalesceTelemetry({ event, jobId = null, status = '', source = '', now = Date.now() } = {}) {
    if (!COALESCEABLE_TELEMETRY_EVENTS.has(String(event ?? ''))) return false;
    const key = `${event}\u0000${jobId ?? ''}\u0000${status}\u0000${source}`;
    const last = telemetrySeen.get(key);
    if (last != null && (now - last) < telemetryCoalesceMs) {
      stats.coalesced_telemetry += 1;
      stats.estimated_rows_written_saved += 1;
      return true;
    }
    boundedSet(telemetrySeen, key, now, 256);
    return false;
  }

  function pruneAuditExtra(extra) {
    const { compacted, pruned } = compactAuditExtra(extra);
    if (pruned > 0) stats.compacted_audit_fields += pruned;
    return compacted;
  }

  function recordOffloadBatch() {
    stats.offloaded_batches += 1;
  }

  function recordRowsReadCacheHit(count = 1) {
    stats.rows_read_cache_hits += Number(count) || 1;
  }

  function snapshot(now = Date.now()) {
    return {
      ...stats,
      quota_state: currentQuotaState(now),
      consecutive_quota_errors: consecutiveQuotaErrors,
      backoff_until: quotaBackoffUntil || null,
      retry_after_sec: quotaBackoffUntil > now ? Math.max(1, Math.ceil((quotaBackoffUntil - now) / 1000)) : 0,
      last_quota_error_at: lastQuotaErrorAt,
      reserve_ratio: quotaReserveRatio,
      cached_user_stats_keys: userStatsAt.size,
      cached_cross_channel_keys: crossChannelSeen.size,
      cached_throttles: throttledAt.size,
    };
  }

  return {
    shouldCoalesceUserStats,
    markUserStatsWritten,
    shouldCoalesceCrossChannel,
    markCrossChannelWritten,
    shouldSkipCappedInterest,
    recordProfileNoop,
    recordPrefNoop,
    shouldRunIdleThrottled,
    markIdleThrottled,
    shouldCoalesceTelemetry,
    pruneAuditExtra,
    recordOffloadBatch,
    recordRowsReadCacheHit,
    isCriticalRoute,
    recordQuotaError,
    recordQuotaSuccess,
    currentQuotaState,
    shouldAllowRoute,
    snapshot,
  };
}

function safeOffloadUrl(rawUrl, allowLocal = false) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (allowLocal && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
      return u.toString();
    }
    return assertPublicUrl(trimmed);
  } catch {
    return null;
  }
}

// Optional $0 offload hook for non-critical telemetry/audit batches (R2, KV, Turso, or gated local daemon).
// Returns { offloaded: false, reason: 'not_configured' } with zero I/O when unconfigured.
export async function offloadTelemetryBatch({
  env = {},
  records = [],
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  guard = null,
} = {}) {
  const batch = Array.isArray(records) ? records.slice(0, 100) : [];
  if (!batch.length) return { offloaded: false, reason: 'empty_batch', count: 0 };

  const key = `telemetry/${new Date(now).toISOString().slice(0, 10)}/${now}-${Math.random().toString(36).slice(2, 8)}.json`;
  const body = JSON.stringify({ exported_at: new Date(now).toISOString(), count: batch.length, records: batch });
  let attempted = 0;

  if (env.QUOTA_OFFLOAD_R2 && typeof env.QUOTA_OFFLOAD_R2.put === 'function') {
    attempted += 1;
    try {
      await env.QUOTA_OFFLOAD_R2.put(key, body, { httpMetadata: { contentType: 'application/json' } });
      guard?.recordOffloadBatch?.();
      return { offloaded: true, target: 'r2', key, count: batch.length };
    } catch { /* fall through */ }
  }

  if (env.QUOTA_OFFLOAD_KV && typeof env.QUOTA_OFFLOAD_KV.put === 'function') {
    attempted += 1;
    try {
      await env.QUOTA_OFFLOAD_KV.put(key, body, { expirationTtl: 7 * 86400 });
      guard?.recordOffloadBatch?.();
      return { offloaded: true, target: 'kv', key, count: batch.length };
    } catch { /* fall through */ }
  }

  const rawTursoUrl = String(env.TURSO_DATABASE_URL ?? '').trim();
  const normalizedTursoUrl = rawTursoUrl.replace(/^libsql:\/\//i, 'https://');
  const tursoUrl = safeOffloadUrl(normalizedTursoUrl);
  if (tursoUrl && env.TURSO_AUTH_TOKEN && typeof fetchImpl === 'function') {
    attempted += 1;
    try {
      let tursoHttps = tursoUrl;
      while (tursoHttps.endsWith('/')) tursoHttps = tursoHttps.slice(0, -1);
      const endpoint = tursoHttps + '/v2/pipeline';
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${env.TURSO_AUTH_TOKEN}`,
        },
        body: JSON.stringify({
          requests: [{
            type: 'execute',
            stmt: { sql: 'INSERT INTO bridge_telemetry_archive(key, payload_json, created_at) VALUES (?, ?, ?)', args: [{ type: 'text', value: key }, { type: 'text', value: body }, { type: 'integer', value: String(now) }] },
          }, { type: 'close' }],
        }),
        signal: AbortSignal.timeout(5000),
      });
      await res?.body?.cancel?.().catch(() => {});
      if (res.ok) {
        guard?.recordOffloadBatch?.();
        return { offloaded: true, target: 'turso', key, count: batch.length };
      }
    } catch { /* fall through */ }
  }

  const localUrl = safeOffloadUrl(env.LOCAL_QUOTA_OFFLOAD_URL, env.ALLOW_LOCAL_QUOTA_OFFLOAD === '1');
  if (localUrl && typeof fetchImpl === 'function') {
    attempted += 1;
    try {
      const res = await fetchImpl(localUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(3000),
      });
      await res?.body?.cancel?.().catch(() => {});
      if (res.ok) {
        guard?.recordOffloadBatch?.();
        return { offloaded: true, target: 'local-daemon', key, count: batch.length };
      }
    } catch { /* fall through */ }
  }

  return { offloaded: false, reason: attempted > 0 ? 'all_targets_failed' : 'not_configured', count: batch.length };
}

function isOptionalSchemaMissingError(err) {
  return /no such table|no such column/i.test(String(err?.message ?? err ?? ''));
}

export function executePruneExpired(sql, {
  now = Date.now(),
  retentionMs = RETENTION_POLICY.jobs_terminal_ms,
  tombstoneRetentionMs = null,
  outboxSentRetentionMs = null,
  outboxFailedRetentionMs = null,
  liveChatRetentionMs = null,
  albumDeadLetterRetentionMs = RETENTION_POLICY.telegram_album_dead_letter_ms,
  inboxDeadLetterRetentionMs = RETENTION_POLICY.telegram_inbox_dead_letter_ms,
  maxAuditRows = RETENTION_POLICY.audit_events_max_rows,
  batchLimit = null,
  syncEmailInflight,
  invalidateJobsStatusCounts,
  checkpointAuditPrune,
  pruneOAuthStorage,
  pruneDurableChatContext,
} = {}) {
  const limit = clampInt(batchLimit ?? DEFAULT_PRUNE_BATCH_LIMIT, DEFAULT_PRUNE_BATCH_LIMIT, 1, 5000);
  const extraLimit = clampInt(batchLimit ?? 200, 200, 1, 5000);
  const cutoff = now - retentionMs;
  // Separate dedup tombstone TTL from content TTL so pruned jobs cannot be replayed.
  const effectiveTombstoneMs = tombstoneRetentionMs ?? Math.max(retentionMs, RETENTION_POLICY.inbound_events_tombstone_ms);
  const tombstoneCutoff = now - effectiveTombstoneMs;
  const outboxSentCutoff = now - (outboxSentRetentionMs ?? retentionMs);
  const outboxFailedCutoff = now - (outboxFailedRetentionMs ?? Math.max(retentionMs, RETENTION_POLICY.delivery_outbox_failed_ms));
  const liveChatCutoff = now - (liveChatRetentionMs ?? retentionMs);
  const nowIso = new Date(now).toISOString();
  syncEmailInflight(now);
  sql.exec('DELETE FROM notion_verification WHERE rowid IN (SELECT rowid FROM notion_verification WHERE expires_at <= ? LIMIT ?)', now, limit);
  const inbound = sql.exec('DELETE FROM inbound_events WHERE rowid IN (SELECT rowid FROM inbound_events WHERE received_at < ? LIMIT ?)', tombstoneCutoff, limit).rowsWritten;
  const effectiveAlbumDeadLetterMs = Number.isFinite(Number(albumDeadLetterRetentionMs)) && albumDeadLetterRetentionMs !== null && albumDeadLetterRetentionMs !== ''
    ? Number(albumDeadLetterRetentionMs)
    : RETENTION_POLICY.telegram_album_dead_letter_ms;
  const effectiveInboxDeadLetterMs = Number.isFinite(Number(inboxDeadLetterRetentionMs)) && inboxDeadLetterRetentionMs !== null && inboxDeadLetterRetentionMs !== ''
    ? Number(inboxDeadLetterRetentionMs)
    : RETENTION_POLICY.telegram_inbox_dead_letter_ms;
  sql.exec("DELETE FROM telegram_album_buffer WHERE rowid IN (SELECT rowid FROM telegram_album_buffer WHERE status='dead_letter' AND updated_at < ? LIMIT ?)", now - effectiveAlbumDeadLetterMs, limit);
  sql.exec("DELETE FROM telegram_inbox WHERE rowid IN (SELECT rowid FROM telegram_inbox WHERE status='dead_letter' AND updated_at < ? LIMIT ?)", now - effectiveInboxDeadLetterMs, limit);
  const slack = sql.exec('DELETE FROM slack_inbox WHERE rowid IN (SELECT rowid FROM slack_inbox WHERE received_at < ? LIMIT ?)', cutoff, limit).rowsWritten;
  const emailLogs = sql.exec('DELETE FROM email_send_log WHERE rowid IN (SELECT rowid FROM email_send_log WHERE sent_at < ? LIMIT ?)', cutoff, limit).rowsWritten;
  const jobs = sql.exec("DELETE FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE status IN ('succeeded', 'dead_letter', 'blocked') AND updated_at < ? LIMIT ?)", cutoff, limit).rowsWritten;
  if (jobs > 0) invalidateJobsStatusCounts();
  // Prune completed outbox rows and expired non-pending failed rows; protect pending/sending/ambiguous.
  let outboxSent = 0;
  let outboxFailed = 0;
  try {
    outboxSent = sql.exec("DELETE FROM delivery_outbox WHERE rowid IN (SELECT rowid FROM delivery_outbox WHERE status='sent' AND COALESCE(sent_at, updated_at) < ? LIMIT ?)", outboxSentCutoff, limit).rowsWritten;
    outboxFailed = sql.exec("DELETE FROM delivery_outbox WHERE rowid IN (SELECT rowid FROM delivery_outbox WHERE status='failed' AND updated_at < ? AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.idempotency_key=delivery_outbox.job_key AND j.status IN ('queued','running','retry_wait')) LIMIT ?)", outboxFailedCutoff, limit).rowsWritten;
  } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: delivery_outbox table absent in minimal schemas */ }
  let liveChat = 0;
  try {
    const floor = sql.exec('SELECT MAX(seq) AS max_seq FROM (SELECT seq FROM live_chat_messages WHERE created_at < ? ORDER BY seq ASC LIMIT ?)', liveChatCutoff, limit).toArray()[0]?.max_seq;
    liveChat = sql.exec('DELETE FROM live_chat_messages WHERE seq IN (SELECT seq FROM live_chat_messages WHERE created_at < ? ORDER BY seq ASC LIMIT ?)', liveChatCutoff, limit).rowsWritten;
    if (liveChat > 0 && floor != null) {
      sql.exec("INSERT INTO bridge_meta(key, value) VALUES ('pruned_sync_floor_seq', ?) ON CONFLICT(key) DO UPDATE SET value=CASE WHEN CAST(excluded.value AS INTEGER) > CAST(bridge_meta.value AS INTEGER) THEN excluded.value ELSE bridge_meta.value END", String(floor));
    }
  } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: live_chat_messages table absent in minimal schemas */ }
  sql.exec('DELETE FROM hitl_approvals WHERE rowid IN (SELECT rowid FROM hitl_approvals WHERE (expires_at IS NOT NULL AND expires_at < ?) OR (consumed = 1 AND consumed_at IS NOT NULL AND consumed_at < ?) LIMIT ?)', now - retentionMs, cutoff, limit);
  const auditFloor = sql.exec('SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?', maxAuditRows - 1).toArray()[0]?.seq;
  if (auditFloor != null) checkpointAuditPrune(sql.exec('SELECT seq, entry_hash FROM audit_events WHERE seq < ? ORDER BY seq ASC LIMIT ?', auditFloor, limit).toArray(), now);
  const audits = auditFloor != null
    ? sql.exec('DELETE FROM audit_events WHERE seq IN (SELECT seq FROM audit_events WHERE seq < ? ORDER BY seq ASC LIMIT ?)', auditFloor, limit).rowsWritten
    : 0;
  for (const [table, col] of [['telegram_user_events', 'created_at'], ['sent_digests', 'sent_at'], ['proactive_recommendations', 'created_at'], ['conversation_turns', 'created_at']]) {
    if (!ALLOWED_PRUNE_TABLES.has(table) || !ALLOWED_PRUNE_COLS.has(col) || ALLOWED_PRUNE_TABLE_COLS[table] !== col) {
      throw new Error(`Disallowed prune target: ${String(table)}.${String(col)}`);
    }
    try { sql.exec(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${col} < ? LIMIT ?)`, table === 'proactive_recommendations' ? new Date(cutoff).toISOString() : cutoff, limit); } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: optional table absent */ }
  }
  try { sql.exec('DELETE FROM client_memory_notes WHERE rowid IN (SELECT rowid FROM client_memory_notes WHERE expires_at IS NOT NULL AND expires_at < ? LIMIT ?)', now, limit); } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: optional table absent */ }
  try { sql.exec('DELETE FROM provider_health WHERE rowid IN (SELECT rowid FROM provider_health WHERE updated_at < ? LIMIT ?)', cutoff, limit); } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: optional table absent */ }
  try { sql.exec('DELETE FROM scheduled_timers WHERE rowid IN (SELECT rowid FROM scheduled_timers WHERE due_ms < ? LIMIT ?)', now - retentionMs, limit); } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: optional table absent */ }
  const extraPrunes = [
    ["DELETE FROM consensus_sessions WHERE rowid IN (SELECT rowid FROM consensus_sessions WHERE status='done' AND updated_at < ? AND (final_delivered_at IS NOT NULL OR final_text IS NULL) LIMIT ?)", [cutoff, extraLimit]],
    ['DELETE FROM mesh_envelopes WHERE rowid IN (SELECT rowid FROM mesh_envelopes WHERE expires_at <= ? OR received_at < ? LIMIT ?)', [now, cutoff, extraLimit]],
    ['DELETE FROM mesh_claims WHERE rowid IN (SELECT rowid FROM mesh_claims WHERE expires_at <= ? LIMIT ?)', [now, extraLimit]],
    ['DELETE FROM event_log WHERE rowid IN (SELECT rowid FROM event_log WHERE published_at < ? LIMIT ?)', [cutoff, extraLimit]],
    ['DELETE FROM event_deliveries WHERE rowid IN (SELECT rowid FROM event_deliveries WHERE updated_at < ? LIMIT ?)', [cutoff, extraLimit]],
    ['DELETE FROM event_dlq WHERE rowid IN (SELECT rowid FROM event_dlq WHERE created_at < ? LIMIT ?)', [cutoff, extraLimit]],
    ["DELETE FROM job_executor_identity WHERE rowid IN (SELECT rowid FROM job_executor_identity WHERE recorded_at < ? AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.idempotency_key=job_executor_identity.job_key AND j.status IN ('queued','running','retry_wait')) LIMIT ?)", [cutoff, extraLimit]],
    ["DELETE FROM client_plans WHERE rowid IN (SELECT rowid FROM client_plans WHERE status IN ('completed','cancelled','deleted','missed') AND updated_at < ? LIMIT ?)", [cutoff, extraLimit]],
  ];
  for (const [stmt, params] of extraPrunes) {
    try { sql.exec(stmt, ...params); } catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: optional table absent */ }
  }
  const reminders = pruneExpiredReminders(sql, { now, retentionMs: Math.max(retentionMs, RETENTION_POLICY.reminders_terminal_ms), limit });
  const chatContexts = pruneDurableChatContext(sql, now);
  let oauthCodes = 0;
  let oauthTokens = 0;
  if (typeof pruneOAuthStorage === 'function') {
    try { ({ oauthCodes = 0, oauthTokens = 0 } = pruneOAuthStorage(sql, now, nowIso) || {}); }
    catch (err) { if (!isOptionalSchemaMissingError(err)) throw err; /* non-fatal: BridgeState no longer owns OAuth tables after OAuthState split */ }
  }
  return { inbound, slack, emailLogs, jobs, outboxSent, outboxFailed, liveChat, audits, oauthCodes, oauthTokens, chatContexts, reminders, retention: { tombstone_ms: effectiveTombstoneMs } };
}

export function queryTelegramUserAnalytics(sql, { activity_status = null, topic = null, limit = 100 } = {}) {
  const safeLimit = clampInt(limit, 100, 1, 500);
  const clauses = [];
  const args = [];
  if (activity_status && ['always_active', 'regular', 'occasional', 'dormant'].includes(activity_status)) { clauses.push('u.activity_status=?'); args.push(activity_status); }
  if (topic) { clauses.push('EXISTS (SELECT 1 FROM telegram_user_interests i WHERE i.user_id=u.user_id AND i.chat_id=u.chat_id AND i.topic=?)'); args.push(String(topic).slice(0, 80).toLowerCase()); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return sql.exec(
    `SELECT u.user_id,u.chat_id,u.handle_masked,u.display_name,u.telegram_number,u.phone_number,u.first_seen_at,u.last_seen_at,u.message_count,u.active_days_count,u.streak_days,u.activity_status,u.preferred_formats_json,COALESCE(agg.interests_json, '[]') AS interests_json
     FROM (SELECT * FROM telegram_users u ${where} ORDER BY u.last_seen_at DESC LIMIT ?) u
     LEFT JOIN (
       SELECT i.user_id, i.chat_id, json_group_array(json_object('topic', i.topic, 'category', i.category, 'score', i.score, 'hit_count', i.hit_count)) AS interests_json
       FROM telegram_user_interests i
       WHERE (i.user_id, i.chat_id) IN (SELECT user_id, chat_id FROM telegram_users u ${where} ORDER BY u.last_seen_at DESC LIMIT ?)
       GROUP BY i.user_id, i.chat_id
     ) agg ON agg.user_id=u.user_id AND agg.chat_id=u.chat_id
     ORDER BY u.last_seen_at DESC`,
    ...args, safeLimit, ...args, safeLimit,
  ).toArray().map(row => ({ ...row, has_phone: Boolean(row.phone_number), phone_number: maskPhone(row.phone_number), preferred_formats: safeJsonParse(row.preferred_formats_json, {}), interests: safeJsonParse(row.interests_json, []) }));
}

export async function handleScheduled(_controller, env = {}, _ctx = null) {
  const resolvedEnv = withConsolidatedFlags(env ?? {});
  if (resolvedEnv?.BRIDGE_SCHEDULED_ALARM_PING !== '1') {
    return { ok: true, mode: 'idle_noop', rows_written: 0 };
  }
  const ns = resolvedEnv?.BRIDGE_STATE;
  if (!ns || typeof ns.getByName !== 'function') {
    return { ok: true, mode: 'idle_noop', reason: 'no_bridge_state' };
  }
  const resolvedDoName = resolveWorkspaceDoName(resolvedEnv);
  const stub = ns.getByName(resolvedDoName);
  if (typeof stub?.alarm === 'function') {
    try {
      await stub.alarm();
    } catch (err) {
      if (isQuotaExhaustedError(err)) {
        return { ok: false, mode: 'quota_backoff', retry_after_sec: Math.ceil(computeQuotaBackoffMs(1) / 1000) };
      }
      throw err;
    }
  }
  return { ok: true, mode: 'alarm_pinged' };
}
