// Cloudflare Durable Object SQLite quota optimizer.
// Cuts free-tier rowsWritten/day (100k limit) via:
// 1. In-memory coalescing of non-critical status/command user activity updates.
// 2. Event-id deduplication across duplicate recordTelegramUserActivity -> recordCrossChannelActivity calls.
// 3. No-op SQL guards for unchanged profiles, preferences, and capped interests.
// 4. Idle alarm noop detection (skips bridge_meta throttle writes when 0 rows/work occurred).
// 5. Noisy audit metadata pruning + low-priority maintenance telemetry coalescing.
// 6. Optional $0 offload hook (R2 / KV / Turso / gated local daemon) when configured.

import { assertPublicUrl } from './security.mjs';
import { clampInt, maskPhone, safeJsonParse } from './worker-helpers.mjs';

export const DEFAULT_USER_STATS_COALESCE_MS = 5 * 60_000;
export const DEFAULT_CROSS_CHANNEL_DEDUP_MS = 10 * 60_000;
export const DEFAULT_CAPPED_INTEREST_WINDOW_MS = 6 * 3600_000;
export const DEFAULT_TELEMETRY_COALESCE_MS = 60_000;
export const DEFAULT_JOBS_STATUS_TTL_MS = 60_000;
export const DEFAULT_STATUS_DETAIL_TTL_MS = 15_000;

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

export function resolveStatusCaches(state, now = Date.now()) {
  const guard = state._quotaGuard;
  const sql = state.ctx.storage.sql;
  let jobsCache = state._jobsStatusCounts;
  if (!jobsCache || jobsCache.dirty || (now - (jobsCache.at ?? jobsCache.seededAt ?? 0)) >= DEFAULT_JOBS_STATUS_TTL_MS) {
    const rows = sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray();
    jobsCache = seedJobsStatusCounts(rows, now);
    state._jobsStatusCounts = jobsCache;
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  let detailCache = state._statusDetailCache;
  if (!detailCache || (now - detailCache.at) >= DEFAULT_STATUS_DETAIL_TTL_MS) {
    const email = sql.exec('SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider', now - 86400000).toArray();
    const audits = sql.exec('SELECT seq, event_type, source, detail, recorded_at, prev_hash, entry_hash FROM audit_events ORDER BY seq DESC LIMIT 5').toArray();
    const auditTotalEver = Math.max(state._auditTotalEver ?? 0, sql.exec("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").toArray()[0]?.value ?? 0) || null;
    detailCache = { at: now, email, audits, auditTotalEver };
    state._statusDetailCache = detailCache;
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  if (state._auditRowCount == null) {
    state._auditRowCount = sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0;
  } else {
    guard?.recordRowsReadCacheHit?.();
  }
  const jobCounts = { ...jobsCache.data };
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

export function compactAuditExtra(extra, { maxKeys = 16, maxArrayItems = 5 } = {}) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return { compacted: extra ?? null, pruned: 0 };
  const out = {};
  let kept = 0;
  let pruned = 0;
  for (const [key, val] of Object.entries(extra)) {
    if (kept >= maxKeys) { pruned += 1; continue; }
    if (val === null || val === undefined || val === '') { pruned += 1; continue; }
    if (Array.isArray(val)) {
      if (val.length === 0) { pruned += 1; continue; }
      if (val.length > maxArrayItems) pruned += val.length - maxArrayItems;
      out[key] = val.slice(0, maxArrayItems);
      kept += 1;
      continue;
    }
    if (typeof val === 'object') {
      if (Object.keys(val).length === 0) { pruned += 1; continue; }
      out[key] = val;
      kept += 1;
      continue;
    }
    out[key] = val;
    kept += 1;
  }
  return { compacted: kept ? out : null, pruned };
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
} = {}) {
  const userStatsAt = new Map();
  const crossChannelSeen = new Map();
  const throttledAt = new Map();
  const telemetrySeen = new Map();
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
  };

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

  function snapshot() {
    return {
      ...stats,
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

  if (env.QUOTA_OFFLOAD_R2 && typeof env.QUOTA_OFFLOAD_R2.put === 'function') {
    try {
      await env.QUOTA_OFFLOAD_R2.put(key, body, { httpMetadata: { contentType: 'application/json' } });
      guard?.recordOffloadBatch?.();
      return { offloaded: true, target: 'r2', key, count: batch.length };
    } catch { /* fall through */ }
  }

  if (env.QUOTA_OFFLOAD_KV && typeof env.QUOTA_OFFLOAD_KV.put === 'function') {
    try {
      await env.QUOTA_OFFLOAD_KV.put(key, body, { expirationTtl: 7 * 86400 });
      guard?.recordOffloadBatch?.();
      return { offloaded: true, target: 'kv', key, count: batch.length };
    } catch { /* fall through */ }
  }

  const tursoUrl = safeOffloadUrl(env.TURSO_DATABASE_URL);
  if (tursoUrl && env.TURSO_AUTH_TOKEN && typeof fetchImpl === 'function') {
    try {
      const endpoint = tursoUrl.replace(/^libsql:/i, 'https:').replace(/\/+$/, '') + '/v2/pipeline';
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
      if (res.ok) {
        guard?.recordOffloadBatch?.();
        return { offloaded: true, target: 'turso', key, count: batch.length };
      }
    } catch { /* fall through */ }
  }

  const localUrl = safeOffloadUrl(env.LOCAL_QUOTA_OFFLOAD_URL, env.ALLOW_LOCAL_QUOTA_OFFLOAD === '1');
  if (localUrl && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(localUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        guard?.recordOffloadBatch?.();
        return { offloaded: true, target: 'local-daemon', key, count: batch.length };
      }
    } catch { /* fall through */ }
  }

  return { offloaded: false, reason: 'not_configured', count: batch.length };
}

export function executePruneExpired(sql, {
  now = Date.now(),
  retentionMs,
  albumDeadLetterRetentionMs,
  inboxDeadLetterRetentionMs,
  maxAuditRows,
  syncEmailInflight,
  invalidateJobsStatusCounts,
  checkpointAuditPrune,
  pruneOAuthStorage,
  pruneDurableChatContext,
} = {}) {
  const cutoff = now - retentionMs;
  const nowIso = new Date(now).toISOString();
  syncEmailInflight(now);
  sql.exec('DELETE FROM notion_verification WHERE expires_at <= ?', now);
  const inbound = sql.exec('DELETE FROM inbound_events WHERE received_at < ?', cutoff).rowsWritten;
  sql.exec("DELETE FROM telegram_album_buffer WHERE status='dead_letter' AND updated_at < ?", now - albumDeadLetterRetentionMs);
  sql.exec("DELETE FROM telegram_inbox WHERE status='dead_letter' AND updated_at < ?", now - inboxDeadLetterRetentionMs);
  const slack = sql.exec('DELETE FROM slack_inbox WHERE received_at < ?', cutoff).rowsWritten;
  const emailLogs = sql.exec('DELETE FROM email_send_log WHERE sent_at < ?', cutoff).rowsWritten;
  const jobs = sql.exec("DELETE FROM jobs WHERE status IN ('succeeded', 'dead_letter', 'blocked') AND updated_at < ?", cutoff).rowsWritten;
  if (jobs > 0) invalidateJobsStatusCounts();
  sql.exec('DELETE FROM hitl_approvals WHERE (expires_at IS NOT NULL AND expires_at < ?) OR (consumed = 1 AND consumed_at IS NOT NULL AND consumed_at < ?)', now - retentionMs, cutoff);
  const auditFloor = sql.exec('SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?', maxAuditRows - 1).toArray()[0]?.seq;
  if (auditFloor != null) checkpointAuditPrune(sql.exec('SELECT seq, entry_hash FROM audit_events WHERE seq < ? ORDER BY seq ASC', auditFloor).toArray(), now);
  const audits = sql.exec('DELETE FROM audit_events WHERE seq < (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?)', maxAuditRows - 1).rowsWritten;
  for (const [table, col] of [['telegram_user_events', 'created_at'], ['sent_digests', 'sent_at'], ['proactive_recommendations', 'created_at'], ['conversation_turns', 'created_at']]) {
    try { sql.exec(`DELETE FROM ${table} WHERE ${col} < ?`, table === 'proactive_recommendations' ? new Date(cutoff).toISOString() : cutoff); } catch {}
  }
  try { sql.exec('DELETE FROM client_memory_notes WHERE expires_at IS NOT NULL AND expires_at < ?', now); } catch {}
  try { sql.exec('DELETE FROM provider_health WHERE updated_at < ?', cutoff); } catch {}
  try { sql.exec('DELETE FROM scheduled_timers WHERE due_ms < ?', now - retentionMs); } catch {}
  const chatContexts = pruneDurableChatContext(sql, now);
  const { oauthCodes, oauthTokens } = pruneOAuthStorage(sql, now, nowIso);
  return { inbound, slack, emailLogs, jobs, audits, oauthCodes, oauthTokens, chatContexts };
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
  if (env?.BRIDGE_SCHEDULED_ALARM_PING !== '1') {
    return { ok: true, mode: 'idle_noop', rows_written: 0 };
  }
  const ns = env?.BRIDGE_STATE;
  if (!ns || typeof ns.getByName !== 'function') {
    return { ok: true, mode: 'idle_noop', reason: 'no_bridge_state' };
  }
  const stub = ns.getByName('default');
  if (typeof stub?.alarm === 'function') await stub.alarm();
  return { ok: true, mode: 'alarm_pinged' };
}
