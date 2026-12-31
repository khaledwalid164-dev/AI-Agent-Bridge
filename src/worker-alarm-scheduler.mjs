// Extracted from src/worker.mjs (Wave 39 modularization & quota optimization):
// Alarm reconciliation and execution with job_status_counts gating and indexed
// consensus_sessions / jobs MIN() queries. Zero circular imports.
import { buildProactiveDigestMessage } from './client-intelligence.mjs';
import { CLOUD_ONLY_TARGET_AGENTS, isCloudEligible } from './cloud-executor.mjs';
import { CONSENSUS_DEADLINE_MS } from './dual-consensus.mjs';
import { drainTelegramInbox, flushDueTelegramAlbums } from './ingress.mjs';
import { sendTelegramText } from './reply-delivery.mjs';
import { EXTERNAL_HANDOFF_AGENTS } from './telegram-agents.mjs';
import { flushDueTelegramReminders } from './telegram-life-handlers.mjs';
import { earliestReminderWakeMs } from './telegram-reminders.mjs';

export const UNCLAIMED_LOCAL_FAILOVER_MS = 20_000;
export const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
// Durable Objects free-tier rows-read guard (2026-12-12 quota outage): a
// candidate already in the past that the alarm handler cannot clear must
// never reschedule the alarm 1s later — that loop burned the whole daily
// 5M rows-read allowance in ~20 minutes. Past candidates back off
// exponentially (60s -> 15min cap); future candidates keep exact timing.
export const PAST_CANDIDATE_BACKOFF_BASE_MS = 60_000;
export const PAST_CANDIDATE_BACKOFF_MAX_MS = 15 * 60 * 1000;
export const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const RECOMMENDATIONS_INTERVAL_MS = 60 * 60 * 1000;
export const CLIENT_ALARMS_INTERVAL_MS = 60_000;

function readAlarmJobStatusCounts(state, force) {
  if (!force && state._jobsStatusCounts && !state._jobsStatusCounts.dirty) {
    return state._jobsStatusCounts.data;
  }
  if (state._hasJobStatusCountsTable === false) return null;
  try {
    const rows = state.ctx.storage.sql
      .exec('SELECT status, n AS count FROM job_status_counts WHERE n > 0')
      .toArray();
    state._hasJobStatusCountsTable = true;
    const data = {};
    for (const row of rows) {
      if (row?.status) data[row.status] = Number(row.count) || 0;
    }
    return data;
  } catch {
    // Never gate MIN() queries if job_status_counts is unavailable.
    return null;
  }
}

export async function reconcileAlarmImpl(
  state,
  now = Date.now(),
  targetAt = null,
  { force = false, coalesce = false, floorAt = 0 } = {},
) {
  if (typeof state.ctx.storage.getAlarm !== 'function' || typeof state.ctx.storage.setAlarm !== 'function') return;
  // F6: opt-in coalescing for per-event callers (claimEvent /
  // recordSlackEvent) whose rows carry no deadline of their own:
  // skip the MIN() sweep if one ran <5s ago and no explicit target
  // was requested. Direct/forced callers keep exact semantics.
  if (coalesce && !force && targetAt == null
    && state._lastReconcileSweepAt != null && now - state._lastReconcileSweepAt < 5_000) return;
  state._lastReconcileSweepAt = now;
  const sql = state.ctx.storage.sql;
  const isRunning = state.controlMode() === 'RUNNING';
  // Read SQLite synchronously before any await so short-lived test harnesses cannot close DB mid-schedule.
  // PAUSED policy: client_plan timers do not drive the alarm while
  // control != RUNNING (plan preserved; resume reconciles).
  const timerFilter = isRunning ? '' : "WHERE kind<>'client_plan'";
  const earliestTimer = sql.exec(
    `SELECT MIN(due_ms) AS next_timer FROM scheduled_timers ${timerFilter}`,
  ).toArray()[0]?.next_timer ?? null;
  // Album buffer: indexed MIN; alarm flush clears due rows.
  const earliestAlbum = sql.exec(
    "SELECT MIN(flush_at) AS next_album FROM telegram_album_buffer WHERE status IN ('buffered','flushing') AND flush_at IS NOT NULL",
  ).toArray()[0]?.next_album ?? null;
  let earliestReminder = null;
  try {
    if (!state._hasRemindersTable) {
      state._hasRemindersTable = sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='telegram_reminders' LIMIT 1").toArray().length > 0;
    }
    if (state._hasRemindersTable) {
      earliestReminder = earliestReminderWakeMs(sql);
    }
  } catch { earliestReminder = null; }
  // Durable Telegram inbox + silent consensus: indexed MIN
  // candidates, cleared by the alarm drain/sweep themselves.
  const earliestInbox = sql.exec(
    "SELECT MIN(next_attempt_at) AS next_inbox FROM telegram_inbox WHERE status IN ('pending','processing')",
  ).toArray()[0]?.next_inbox ?? null;
  // Split former full-table OR scan into two indexed MIN() queries:
  // consensus_sessions only ever uses statuses 'round1', 'round2', and 'done'.
  const minOpenConsensus = sql.exec(
    "SELECT MIN(updated_at) AS min_open FROM consensus_sessions WHERE status IN ('round1','round2')",
  ).toArray()[0]?.min_open ?? null;
  const minUndeliveredConsensus = sql.exec(
    "SELECT MIN(updated_at) AS min_undelivered FROM consensus_sessions INDEXED BY idx_consensus_undelivered_final WHERE status='done' AND final_delivered_at IS NULL AND final_text IS NOT NULL",
  ).toArray()[0]?.min_undelivered ?? null;
  const consensusCandidates = [];
  if (minOpenConsensus != null) consensusCandidates.push(Number(minOpenConsensus) + CONSENSUS_DEADLINE_MS);
  if (minUndeliveredConsensus != null) consensusCandidates.push(Number(minUndeliveredConsensus) + 60_000);
  const earliestConsensus = consensusCandidates.length ? Math.min(...consensusCandidates) : null;

  // Gate all 6 jobs MIN() queries via job_status_counts (tiny <=8-row table);
  // never gate when counts map is unavailable/null.
  const counts = readAlarmJobStatusCounts(state, force);
  const hasRunning = !counts || (counts.running || 0) > 0;
  const hasQueuedOrRetry = !counts || ((counts.queued || 0) + (counts.retry_wait || 0)) > 0;
  const hasBlocked = !counts || (counts.blocked || 0) > 0;
  const hasRetryWait = !counts || (counts.retry_wait || 0) > 0;
  const hasQueued = !counts || (counts.queued || 0) > 0;

  const earliestLease = hasRunning
    ? (sql.exec(
        "SELECT MIN(lease_until) AS next_lease FROM jobs WHERE status='running' AND lease_until IS NOT NULL",
      ).toArray()[0]?.next_lease ?? null)
    : null;
  const handoffAgents = EXTERNAL_HANDOFF_AGENTS.filter(a => /^[a-z0-9-]+$/.test(a));
  const handoffIn = handoffAgents.map(() => '?').join(',');
  const earliestMuse = hasQueuedOrRetry && handoffAgents.length
    ? (sql.exec(
        `SELECT MIN(handoff_expires_at) AS next_handoff FROM jobs WHERE (target_agent IN (${handoffIn}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NOT NULL`,
        ...handoffAgents,
      ).toArray()[0]?.next_handoff ?? null)
    : null;
  const connected = state.activeDaemonSockets(now).length;
  // dot checklist 1: offline/notice MINs only when eligible (RUNNING +
  // no daemon) — avoidable rows-read otherwise; rows stay durable.
  const offlineEligibleEarly = isRunning && connected === 0;
  const handoffExcl = handoffAgents.length ? ` AND (target_agent IS NULL OR target_agent NOT IN (${handoffIn}))` : '';
  const handoffParams = handoffAgents.length ? handoffAgents : [];
  const earliestOffline = offlineEligibleEarly && hasQueuedOrRetry
    ? (sql.exec(`SELECT MIN(offline_deadline_at) AS next_deadline FROM jobs WHERE status IN ('queued','retry_wait') AND offline_deadline_at IS NOT NULL${handoffExcl}`, ...handoffParams).toArray()[0]?.next_deadline ?? null)
    : null;
  const earliestNotice = offlineEligibleEarly && hasBlocked
    ? (sql.exec("SELECT MIN(next_run_at) AS next_notice FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3").toArray()[0]?.next_notice ?? null)
    : null;
  const retryAgents = connected === 0 ? [...CLOUD_ONLY_TARGET_AGENTS, 'auto', 'codex', 'dsh', 'claude', 'claude-code', 'goose', 'chatgpt'] : CLOUD_ONLY_TARGET_AGENTS;
  const retryIn = `target_agent IN (${retryAgents.map(a => `'${a}'`).join(',')})`;
  const agentFilter = connected === 0 ? `(target_agent IS NULL OR ${retryIn})` : retryIn;
  const earliestCloudRetry = isRunning && hasRetryWait
    ? (sql.exec(`SELECT MIN(next_run_at) AS next_retry FROM jobs WHERE status='retry_wait' AND next_run_at IS NOT NULL AND ${agentFilter} AND attempts<3`).toArray()[0]?.next_retry ?? null)
    : null;
  const cloudOnlySql = CLOUD_ONLY_TARGET_AGENTS.map(a => `'${a}'`).join(',');
  const earliestUnclaimedLocal = isRunning && hasQueued && isCloudEligible({ targetAgent: 'auto', daemonsConnected: 0, env: state.env, fallback: true })
    ? (sql.exec(
        `SELECT MIN(updated_at) AS oldest_queued FROM jobs WHERE status='queued' AND execution_plane='local-daemon' AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudOnlySql})) AND json_extract(decision_json,'$.fallback') IS NOT 0 AND (json_extract(decision_json,'$.untrusted_source') IS NOT 1 OR json_extract(decision_json,'$.fallback') IS 1)`,
      ).toArray()[0]?.oldest_queued ?? null)
    : null;
  // PAUSED due-plan policy (explicit, dot de0e7ae): a due plan while
  // control != RUNNING is PRESERVED, never recorded-missed/completed.
  // It must not drive the alarm while paused (no idle loop on a fresh
  // default-PAUSED rollout); setControlMode(RUNNING) reconciles and
  // the preserved plan drains exactly once on resume.
  const earliestPlan = isRunning ? (sql.exec(
    "SELECT MIN(next_run_at) AS next_plan FROM client_plans WHERE status='active' AND next_run_at IS NOT NULL",
  ).toArray()[0]?.next_plan ?? null) : null;
  // N141 (dot de0e7ae): scheduler eligibility MUST equal
  // processClientAlarms eligibility — digest_enabled AND matching
  // telegram_users row AND a recent (90d) interest.
  const digestEligible = `EXISTS(SELECT 1 FROM telegram_users u WHERE u.user_id=client_profiles.user_id AND u.chat_id=client_profiles.chat_id)
      AND EXISTS(SELECT 1 FROM telegram_user_interests i WHERE i.user_id=client_profiles.user_id AND i.chat_id=client_profiles.chat_id AND i.last_seen_at>=?)`;
  const digestDeadline = `CASE WHEN digest_next_attempt_at IS NOT NULL THEN digest_next_attempt_at
                       WHEN last_digest_at IS NULL THEN ?
                       ELSE last_digest_at + MAX(1, COALESCE(digest_cadence_hours, 24)) * 3600000 END`;
  const earliestDigest = sql.exec(
    `SELECT MIN(${digestDeadline}) AS next_digest
       FROM client_profiles WHERE digest_enabled=1 AND ${digestEligible}`,
    now + CLIENT_ALARMS_INTERVAL_MS, now - 90 * 24 * 60 * 60 * 1000,
  ).toArray()[0]?.next_digest ?? null;
  const immediate = [now + MAINTENANCE_ALARM_MS];
  if (typeof targetAt === 'number' && Number.isFinite(targetAt)) immediate.push(Math.max(now + 1000, targetAt));
  if (earliestLease != null) immediate.push(Math.max(now + 1000, earliestLease + 1000));
  if (earliestMuse != null) immediate.push(Math.max(now + 1000, earliestMuse + 1000));
  if (earliestAlbum != null) immediate.push(Math.max(now + 250, Number(earliestAlbum)));
  if (earliestReminder != null && (Number(earliestReminder) > now || state.env?.TELEGRAM_BOT_TOKEN)) immediate.push(Math.max(now + 250, Number(earliestReminder)));
  if (earliestInbox != null) immediate.push(Math.max(now + 250, Number(earliestInbox)));
  if (earliestConsensus != null) immediate.push(Math.max(now + 60_000, Number(earliestConsensus)));
  const backoffCandidates = [];
  if (earliestTimer != null) {
    const timerAt = Number(earliestTimer);
    if (timerAt > now) immediate.push(timerAt);
    else backoffCandidates.push(timerAt);
  }
  const offlineEligible = offlineEligibleEarly;
  if (offlineEligible && earliestOffline != null) backoffCandidates.push(Number(earliestOffline));
  if (offlineEligible && earliestNotice != null) backoffCandidates.push(Number(earliestNotice));
  if (earliestCloudRetry != null) backoffCandidates.push(Number(earliestCloudRetry));
  if (earliestUnclaimedLocal != null) backoffCandidates.push(Number(earliestUnclaimedLocal) + UNCLAIMED_LOCAL_FAILOVER_MS);
  if (earliestPlan != null) backoffCandidates.push(Number(earliestPlan));
  if (earliestDigest != null) backoffCandidates.push(Number(earliestDigest));
  // dot checklist 2: same-class masking — query each overdue class's earliest FUTURE deadline separately.
  const futureMin = (classMin, querySql, ...params) => {
    if (classMin == null || Number(classMin) > now) return;
    const v = sql.exec(querySql, ...params).toArray()[0]?.v ?? null;
    if (v != null && Number(v) > now) immediate.push(Number(v));
  };
  futureMin(earliestTimer, `SELECT MIN(due_ms) AS v FROM scheduled_timers WHERE due_ms>?${timerFilter ? " AND kind<>'client_plan'" : ''}`, now);
  futureMin(earliestPlan, "SELECT MIN(next_run_at) AS v FROM client_plans WHERE status='active' AND next_run_at>?", now);
  if (earliestDigest != null && Number(earliestDigest) <= now) {
    const v = sql.exec(
      `SELECT MIN(${digestDeadline}) AS v FROM client_profiles WHERE digest_enabled=1 AND ${digestEligible} AND (${digestDeadline})>?`,
      now + CLIENT_ALARMS_INTERVAL_MS, now - 90 * 24 * 60 * 60 * 1000, now + CLIENT_ALARMS_INTERVAL_MS, now,
    ).toArray()[0]?.v ?? null;
    if (v != null && Number(v) > now) immediate.push(Number(v));
  }
  if (offlineEligible) {
    if (hasQueuedOrRetry) {
      futureMin(earliestOffline, `SELECT MIN(offline_deadline_at) AS v FROM jobs WHERE status IN ('queued','retry_wait') AND offline_deadline_at>?${handoffExcl}`, now, ...handoffParams);
    }
    if (hasBlocked) {
      futureMin(earliestNotice, "SELECT MIN(next_run_at) AS v FROM jobs INDEXED BY idx_jobs_blocked_offline_notice WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at>?", now);
    }
  }
  if (isRunning) {
    if (hasRetryWait) {
      futureMin(earliestCloudRetry, `SELECT MIN(next_run_at) AS v FROM jobs WHERE status='retry_wait' AND next_run_at>? AND ${agentFilter} AND attempts<3`, now);
    }
    if (hasQueued && earliestUnclaimedLocal != null && Number(earliestUnclaimedLocal) + UNCLAIMED_LOCAL_FAILOVER_MS <= now) {
      const v = sql.exec(
        `SELECT MIN(updated_at) AS v FROM jobs WHERE status='queued' AND execution_plane='local-daemon' AND updated_at>? AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudOnlySql})) AND json_extract(decision_json,'$.fallback') IS NOT 0 AND (json_extract(decision_json,'$.untrusted_source') IS NOT 1 OR json_extract(decision_json,'$.fallback') IS 1)`,
        now - UNCLAIMED_LOCAL_FAILOVER_MS,
      ).toArray()[0]?.v ?? null;
      if (v != null) immediate.push(Number(v) + UNCLAIMED_LOCAL_FAILOVER_MS);
    }
  }
  // dot DOT-1 (e548730 review): client-plan service bound.
  if (earliestPlan != null) {
    const lastClientAlarmsAt = Number(sql.exec(
      "SELECT value FROM bridge_meta WHERE key='last_client_alarms_at'",
    ).toArray()[0]?.value) || 0;
    const serviceAt = Math.max(
      Number(earliestPlan),
      lastClientAlarmsAt ? lastClientAlarmsAt + CLIENT_ALARMS_INTERVAL_MS : 0,
    );
    immediate.push(serviceAt > now ? serviceAt : now + CLIENT_ALARMS_INTERVAL_MS);
  }
  let desired = Math.min(...immediate);
  if (backoffCandidates.length) {
    const futureCandidates = backoffCandidates.filter(t => t > now);
    if (futureCandidates.length) desired = Math.min(desired, Math.min(...futureCandidates));
    const earliestBackoff = Math.min(...backoffCandidates);
    if (earliestBackoff > now) {
      if (state._alarmBackoffPresent !== false) {
        sql.exec("DELETE FROM bridge_meta WHERE key IN ('alarm_backoff_streak','alarm_backoff_until')");
        state._alarmBackoffPresent = false;
      }
    } else {
      const meta = Object.fromEntries(sql.exec(
        "SELECT key, value FROM bridge_meta WHERE key IN ('alarm_backoff_streak','alarm_backoff_until')",
      ).toArray().map(row => [row.key, Number(row.value) || 0]));
      if (meta.alarm_backoff_until > now) {
        state._alarmBackoffPresent = true;
        desired = Math.min(desired, meta.alarm_backoff_until);
      } else {
        const streak = (meta.alarm_backoff_streak || 0) + 1;
        const backoff = Math.min(PAST_CANDIDATE_BACKOFF_BASE_MS * 2 ** (streak - 1), PAST_CANDIDATE_BACKOFF_MAX_MS);
        const until = now + backoff;
        sql.exec(
          "INSERT INTO bridge_meta(key, value) VALUES ('alarm_backoff_streak', ?), ('alarm_backoff_until', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          String(streak), String(until),
        );
        state._alarmBackoffPresent = true;
        desired = Math.min(desired, until);
      }
    }
  }
  const activeQuotaBackoff = Math.max(
    Number(floorAt) || 0,
    Number(state._quotaGuard?.snapshot?.(now)?.backoff_until) || 0,
  );
  if (activeQuotaBackoff > now) {
    desired = Math.max(desired, activeQuotaBackoff);
  }
  const prev = state._alarmChain ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    const current = await state.ctx.storage.getAlarm();
    if (force || !current || current <= now || desired < current || (activeQuotaBackoff > now && current < activeQuotaBackoff)) {
      await state.ctx.storage.setAlarm(desired);
    }
  });
  state._alarmChain = next;
  await next;
}

export async function runAlarmImpl(state) {
  const now = Date.now();
  const runIsolated = async (label, fn) => {
    try {
      return await fn();
    } catch (err) {
      const quotaInfo = state._quotaGuard?.recordQuotaError?.(err, Date.now());
      if (!quotaInfo?.quota_error) {
        try {
          state.recordHopTelemetry(null, 'alarm_handler_error', {
            agent: 'bridge',
            status: 'error',
            source: 'alarm',
            extra: { handler: label, message: String(err?.message ?? err).slice(0, 200) },
          }, Date.now());
        } catch { /* non-fatal: telemetry write failed inside alarm isolator */ }
      }
      return null;
    }
  };
  try {
    await runIsolated('sweepExpiredLeases', () => {
      state.tx(() => {
        state.sweepExpiredLeases(now);
      });
    });
    await runIsolated('expireOfflineTelegramJobs', () => state.expireOfflineTelegramJobs(now));
    await runIsolated('sweepStaleDeliveries', () => state.sweepStaleDeliveries(now));
    await runIsolated('sweepExpiredConsensusSessions', () => state.deliverSweptConsensusFinals(now));
    await runIsolated('drainTelegramInbox', () => drainTelegramInbox(state.env, state, now));
    await runIsolated('drainPendingDeliveries', () => state.drainPendingDeliveries(now));
    if (state.controlMode() === 'RUNNING') {
      await runIsolated('resumeCloudJobs', () => state.resumeCloudJobs(now));
    }
    if (state.shouldRunThrottled('last_recommendations_at', RECOMMENDATIONS_INTERVAL_MS, now) && (state._quotaGuard?.shouldAllowRoute?.('recommendations', now)?.allowed ?? true)) {
      const r = await runIsolated('generateDueRecommendations', () => state.generateDueRecommendations(now));
      if (r !== null) state.markThrottled('last_recommendations_at', now, { didWork: Number(r) > 0 });
    }
    if (state.shouldRunThrottled('last_client_alarms_at', CLIENT_ALARMS_INTERVAL_MS, now) && (state._quotaGuard?.shouldAllowRoute?.('client_alarms', now)?.allowed ?? true)) {
      const r = await runIsolated('processClientAlarms', () => state.processClientAlarms(now, buildProactiveDigestMessage));
      if (r !== null) state.markThrottled('last_client_alarms_at', now, { didWork: Boolean(r && (r.plans > 0 || r.plans_missed > 0 || r.digests > 0)) });
    }
    await runIsolated('flushDueTelegramAlbums', () => flushDueTelegramAlbums(state.env, state, now));
    if (state.env?.TELEGRAM_BOT_TOKEN && typeof fetch === 'function') {
      await runIsolated('flushDueTelegramReminders', () => flushDueTelegramReminders({
        env: state.env, doState: state, now,
        sendReply: (env, chatId, text, threadId) => sendTelegramText(env, { chatId, text, threadId }).catch(() => ({ ok: false, error: 'send_exception' })),
      }));
    }
    await runIsolated('scheduledTimers', async () => {
      const dueTimers = state.listDueScheduledTimers(now, 50);
      for (const timer of dueTimers) {
        try {
          if (typeof state.onScheduledTimer !== 'function') {
            state.ctx.storage.sql.exec('DELETE FROM scheduled_timers WHERE kind=? AND timer_key=? AND revision<=?', timer.kind, timer.timer_key, timer.revision);
            const planRowSurvives = timer.kind === 'client_plan'
              ? state.ctx.storage.sql.exec("SELECT id FROM client_plans WHERE id=? AND status='active'", timer.timer_key).toArray().length > 0
              : null;
            state.recordHopTelemetry(null, 'scheduled_timer_unknown', { agent: 'bridge', status: 'discarded_unsupported', source: 'alarm', extra: { kind: timer.kind, timer_key: timer.timer_key, plan_row_survives: planRowSurvives } }, Date.now());
            continue;
          }
          await state.onScheduledTimer(timer, now);
          state.ctx.storage.sql.exec(
            'DELETE FROM scheduled_timers WHERE kind=? AND timer_key=? AND revision<=?',
            timer.kind, timer.timer_key, timer.revision,
          );
        } catch (timerErr) {
          try { state.ctx.storage.sql.exec('UPDATE scheduled_timers SET due_ms=? WHERE kind=? AND timer_key=? AND revision<=?', now + PAST_CANDIDATE_BACKOFF_MAX_MS, timer.kind, timer.timer_key, timer.revision); } catch { /* non-fatal: timer row may already be deleted */ }
          try {
            state.recordHopTelemetry(null, 'scheduled_timer_error', {
              agent: 'bridge',
              status: 'error',
              source: 'alarm',
              extra: { kind: timer.kind, timer_key: timer.timer_key, message: String(timerErr?.message ?? timerErr).slice(0, 200) },
            }, Date.now());
          } catch { /* non-fatal: telemetry write failed for timer error */ }
        }
      }
    });
    if (state.shouldRunThrottled('last_prune_at', PRUNE_INTERVAL_MS, now) && (state._quotaGuard?.shouldAllowRoute?.('prune', now)?.allowed ?? true)) {
      const r = await runIsolated('pruneExpired', () => state.pruneExpired(now));
      if (r !== null) state.markThrottled('last_prune_at', now, { didWork: Boolean(r && Object.values(r).some(v => Number(v) > 0)) });
    }
  } catch (err) {
    try {
      state.recordHopTelemetry(null, 'alarm_error', {
        agent: 'bridge',
        status: 'error',
        source: 'alarm',
        extra: { message: String(err?.message ?? err).slice(0, 200) },
      }, Date.now());
    } catch { /* non-fatal: telemetry write failed for alarm error */ }
  } finally {
    const qBackoff = state._quotaGuard?.snapshot?.(Date.now())?.backoff_until;
    const activeBackoff = qBackoff && qBackoff > Date.now() ? qBackoff : 0;
    await state.reconcileAlarm(Date.now(), activeBackoff || null, { force: true, floorAt: activeBackoff }).catch(err => {
      try { state.recordHopTelemetry(null, 'alarm_rearm_error', { agent: 'bridge', status: 'error', source: 'alarm', extra: { message: String(err?.message ?? err).slice(0, 200) } }, Date.now()); } catch { /* non-fatal: telemetry write failed for alarm rearm error */ }
    });
  }
}
