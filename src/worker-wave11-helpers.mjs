import { AUDIT_CHAIN_GENESIS, auditEntryHash } from './resilience.mjs';
import { readDurableMetricCount } from './do-quota-guard.mjs';
import { boundedAuditDetail } from './worker-gates.mjs';
import { verifyCompletionNoSubstitution } from './telegram-routing.mjs';
import { cloudRetryDelayMs } from './cloud-executor.mjs';
import { deliverViaOutbox, recordTelegramReplyDelivery, sendTelegramText } from './reply-delivery.mjs';
import { sanitizeExtractedMemory, scrubSensitiveUserContext } from './client-intelligence.mjs';
import { generateTailoredRecommendations } from './personalization.mjs';

// DO-01: Transaction wrapper that keeps in-memory audit chain heads/counts
// isolated during an active SQLite transaction and only commits them after
// transactionSync() succeeds, invalidating caches on rollback.
export function runDoTx(state, fn) {
  const depth = state._txDepth || 0;
  const isOuter = depth === 0;
  const prevTxAudit = state._txAudit ? { ...state._txAudit } : null;
  const jobsSnap = isOuter && state._jobsStatusCounts
    ? { ...state._jobsStatusCounts, data: { ...state._jobsStatusCounts.data } }
    : null;
  if (isOuter) state._txAudit = null;
  state._txDepth = depth + 1;
  let committed = false;
  try {
    const result = state.ctx.storage.transactionSync(fn);
    committed = true;
    if (isOuter && state._txAudit) {
      const a = state._txAudit;
      if (a.auditChainHead !== undefined) state._auditChainHead = a.auditChainHead;
      if (a.auditRowCount !== undefined) state._auditRowCount = a.auditRowCount;
      if (a.auditTotalEver !== undefined) state._auditTotalEver = a.auditTotalEver;
      if (a.oauthAuditChainHead !== undefined) state._oauthAuditChainHead = a.oauthAuditChainHead;
      if (a.oauthAuditRowCount !== undefined) state._oauthAuditRowCount = a.oauthAuditRowCount;
    }
    return result;
  } catch (err) {
    if (isOuter) {
      state._auditChainHead = null;
      state._auditRowCount = null;
      state._auditTotalEver = null;
      state._oauthAuditChainHead = null;
      state._oauthAuditRowCount = null;
      state._jobsStatusCounts = jobsSnap;
    }
    throw err;
  } finally {
    state._txDepth = depth;
    if (isOuter || !committed) {
      state._txAudit = prevTxAudit;
    }
  }
}

function getTxAuditBuf(state) {
  if ((state._txDepth || 0) > 0) {
    if (!state._txAudit) state._txAudit = {};
    return state._txAudit;
  }
  return null;
}

export function recordOAuthHopTelemetry(state, jobId, event, { agent = 'oauth', status = 'ok', latencyMs = null, source = 'oauth', extra = null } = {}, now = Date.now(), maxRows = 500) {
  const detail = boundedAuditDetail({ job_id: jobId == null ? null : String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now, ...(extra ?? {}) }, state.sensitiveValues ?? []);
  const txBuf = getTxAuditBuf(state);
  let rowCount = txBuf?.oauthAuditRowCount ?? state._oauthAuditRowCount;
  if (rowCount == null) {
    rowCount = readDurableMetricCount(state.ctx.storage.sql, 'oauth_audit_row_count', 'oauth_audit_events');
  }
  let chainHead = txBuf?.oauthAuditChainHead ?? state._oauthAuditChainHead;
  if (chainHead == null) {
    chainHead = state.ctx.storage.sql.exec('SELECT entry_hash FROM oauth_audit_events WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0]?.entry_hash ?? AUDIT_CHAIN_GENESIS;
  }
  const entryHash = auditEntryHash({ prevHash: chainHead, eventType: event, source, detail, recordedAt: now });
  state.ctx.storage.sql.exec(
    'INSERT INTO oauth_audit_events (event_type, source, detail, recorded_at, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)',
    event, source, detail, now, chainHead, entryHash,
  );
  chainHead = entryHash;
  rowCount += 1;
  const excess = rowCount - maxRows;
  if (excess > 0) {
    const deleted = state.ctx.storage.sql.exec(
      'DELETE FROM oauth_audit_events WHERE seq IN (SELECT seq FROM oauth_audit_events ORDER BY seq ASC LIMIT ?)',
      excess,
    ).rowsWritten;
    rowCount = deleted < excess
      ? (state.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM oauth_audit_events').toArray()[0]?.c ?? 0)
      : rowCount - deleted;
  }
  if (txBuf) {
    txBuf.oauthAuditChainHead = chainHead;
    txBuf.oauthAuditRowCount = rowCount;
  } else {
    state._oauthAuditChainHead = chainHead;
    state._oauthAuditRowCount = rowCount;
  }
}

export function recordBridgeHopTelemetry(state, jobId, event, { agent = 'auto', status = 'ok', latencyMs = null, source = 'bridge', extra = null } = {}, now = Date.now(), maxRows = 1000) {
  if (state._quotaGuard?.shouldCoalesceTelemetry({ event, jobId, status, source, now })) return;
  const cleanExtra = state._quotaGuard ? state._quotaGuard.pruneAuditExtra(extra) : extra;
  const detail = boundedAuditDetail({ job_id: jobId == null ? null : String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now, ...(cleanExtra ?? {}) }, state.sensitiveValues ?? []);
  const txBuf = getTxAuditBuf(state);
  let rowCount = txBuf?.auditRowCount ?? state._auditRowCount;
  if (rowCount == null) {
    rowCount = readDurableMetricCount(state.ctx.storage.sql, 'audit_row_count', 'audit_events');
  }
  let totalEver = txBuf?.auditTotalEver ?? state._auditTotalEver;
  if (totalEver == null) {
    const floor = state.ctx.storage.sql.exec(
      "SELECT MAX(COALESCE((SELECT value FROM bridge_metrics WHERE name='audit_total_ever'), 0), COALESCE((SELECT MAX(seq) FROM audit_events), 0)) AS v",
    ).toArray()[0]?.v ?? 0;
    totalEver = Math.max(Number(floor) || 0, rowCount);
  }
  let chainHead = txBuf?.auditChainHead ?? state._auditChainHead;
  if (chainHead == null) {
    chainHead = state.ctx.storage.sql.exec('SELECT entry_hash FROM audit_events WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0]?.entry_hash ?? AUDIT_CHAIN_GENESIS;
  }
  const entryHash = auditEntryHash({ prevHash: chainHead, eventType: event, source, detail, recordedAt: now });
  state.ctx.storage.sql.exec(
    'INSERT INTO audit_events (task_id, event_type, source, detail, recorded_at, prev_hash, entry_hash) VALUES (NULL, ?, ?, ?, ?, ?, ?)',
    event, source, detail, now, chainHead, entryHash,
  );
  chainHead = entryHash;
  rowCount += 1;
  totalEver += 1;
  if (totalEver % 32 === 0) {
    state.ctx.storage.sql.exec(
      "INSERT INTO bridge_metrics(name, value) VALUES ('audit_total_ever', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)",
      totalEver,
    );
  }
  const excess = rowCount - maxRows;
  if (excess > 0) {
    state.checkpointAuditPrune(state.ctx.storage.sql.exec('SELECT seq, entry_hash FROM audit_events ORDER BY seq ASC LIMIT ?', excess).toArray(), now);
    const deleted = state.ctx.storage.sql.exec(
      'DELETE FROM audit_events WHERE seq IN (SELECT seq FROM audit_events ORDER BY seq ASC LIMIT ?)',
      excess,
    ).rowsWritten;
    rowCount = deleted < excess
      ? (state.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0)
      : rowCount - deleted;
  }
  if (txBuf) {
    txBuf.auditChainHead = chainHead;
    txBuf.auditRowCount = rowCount;
    txBuf.auditTotalEver = totalEver;
  } else {
    state._auditChainHead = chainHead;
    state._auditRowCount = rowCount;
    state._auditTotalEver = totalEver;
  }
  state.invalidateStatusDetails();
}

// DO-10: Evict WebSocket daemon connections strictly by oldest connected_at attachment timestamp.
export function evictOldestDaemonSockets(activeSockets, maxSockets) {
  if (!Array.isArray(activeSockets) || activeSockets.length < maxSockets) return;
  const withTime = activeSockets.map((ws, idx) => {
    let ts = 0;
    try {
      const att = ws?.deserializeAttachment?.();
      const raw = Number(att?.connected_at);
      if (Number.isFinite(raw) && raw > 0) ts = raw;
    } catch { /* non-fatal: treat unreadable socket attachment timestamp as 0 */ }
    return { ws, ts, idx };
  });
  withTime.sort((a, b) => (a.ts - b.ts) || (a.idx - b.idx));
  let remaining = activeSockets.length;
  for (const item of withTime) {
    if (remaining < maxSockets) break;
    try { item.ws?.close(1008, 'connection_limit'); } catch { /* non-fatal: socket already closed or closing */ }
    remaining -= 1;
  }
}

// DO-08: Atomic offline notice claim via UPDATE ... RETURNING before external Telegram delivery.
export async function processOfflineNoticeQueue(state, now = Date.now()) {
  const candidates = state.ctx.storage.sql.exec(
    "SELECT idempotency_key FROM jobs WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at<=? LIMIT 20",
    now,
  ).toArray();
  let notified = 0;
  for (const cand of candidates) {
    const claimed = state.ctx.storage.sql.exec(
      `UPDATE jobs
       SET offline_notice_attempts=offline_notice_attempts+1,
           next_run_at=CASE WHEN offline_notice_attempts+1>=3 THEN NULL ELSE ? END,
           updated_at=?
       WHERE idempotency_key=? AND status='blocked' AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND (next_run_at IS NULL OR next_run_at<=?)
       RETURNING idempotency_key, reply_target, offline_notice_attempts`,
      now + cloudRetryDelayMs(1, cand.idempotency_key), now, cand.idempotency_key, now,
    ).toArray()[0];
    if (!claimed) continue;
    const backoffAt = claimed.offline_notice_attempts >= 3
      ? null
      : now + cloudRetryDelayMs(claimed.offline_notice_attempts, claimed.idempotency_key);
    const notice = await deliverViaOutbox({
      state,
      enqueue: claimed.reply_target ? { jobKey: claimed.idempotency_key, replyTarget: claimed.reply_target, output: 'offline-blocked-notice' } : null,
      env: state.env,
      replyTarget: claimed.reply_target,
      idempotencyKey: claimed.idempotency_key,
      taskSummary: '',
      resultSummary: 'Your task could not run while the laptop was offline and all free cloud providers were unavailable. Please try again later.',
      ok: false,
      provider: 'bridge',
      jobStatus: 'blocked',
    });
    const sent = notice?.delivered === true;
    state.ctx.storage.sql.exec(
      "UPDATE jobs SET offline_notice_sent_at=?, next_run_at=? WHERE idempotency_key=? AND status='blocked' AND offline_notice_sent_at IS NULL",
      sent ? now : null,
      sent ? null : backoffAt,
      claimed.idempotency_key,
    );
    await recordTelegramReplyDelivery(state, claimed.idempotency_key, claimed.reply_target, notice, 'bridge');
    if (sent) notified += 1;
  }
  return notified;
}

// DO-13: Gate completion inside completeJob prior to committing status='succeeded'.
export function checkCompletionSubstitutionBeforeCommit({ key, row, storedDecision, ok, provider, plane, state, now }) {
  if (!ok) return null;
  const subCheck = verifyCompletionNoSubstitution({
    jobRow: {
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? storedDecision?.reply_target ?? null,
      source: storedDecision?.source ?? null,
      fallback: storedDecision?.fallback ?? null,
    },
    body: { ok, provider },
  });
  if (subCheck.ok) return null;
  state.recordHopTelemetry(key, 'invalid_success', {
    agent: provider ?? row.target_agent ?? 'auto',
    status: 'rejected',
    source: plane,
    extra: { reason: subCheck.reason, substitution_forbidden: true },
  }, now);
  return { updated: false, substitution_forbidden: true, reason: subCheck.reason };
}

// DO-02: Handle client plans + proactive digests, preserving & backing off load-shed plans.
export async function executeClientAlarms(state, now = Date.now(), buildDigest) {
  const duePlans = state.controlMode() === 'RUNNING'
    ? state.ctx.storage.sql.exec("SELECT * FROM client_plans WHERE status='active' AND next_run_at<=? ORDER BY next_run_at LIMIT 20", now).toArray()
    : [];
  let plansMissed = 0;
  for (const plan of duePlans) {
    const cadence = Math.max(0, Number(plan.cadence_minutes) || 0);
    let accepted = false;
    let loadShed = false;
    let retryAfterSec = 30;
    let missReason = null;
    if (!plan.task_prompt || plan.task_prompt.length > 4000) missReason = 'invalid_prompt';
    else {
      try {
        const outcome = await state.dispatchEvent(
          `plan-${plan.id}-${plan.next_run_at}`,
          'client-plan',
          { task: plan.task_prompt, reply_target: `telegram:${plan.chat_id}` },
          { task: plan.task_prompt, target_agent: 'auto', fallback: true, reply_target: `telegram:${plan.chat_id}` },
          { maxQueued: 100 },
        );
        loadShed = outcome?.load_shed === true;
        retryAfterSec = Math.max(5, Math.min(300, Number(outcome?.retry_after_sec) || 30));
        accepted = Boolean(outcome && !outcome.blocked && !outcome.queue_full && !outcome.conflict && !outcome.load_shed);
        if (!accepted) missReason = loadShed ? 'load_shed' : outcome?.queue_full ? 'queue_full' : outcome?.blocked ? 'blocked' : 'conflict';
      } catch { missReason = 'dispatch_error'; }
    }
    const anchoredNext = cadence
      ? Number(plan.next_run_at) + cadence * 60000 * Math.max(1, Math.floor((now - Number(plan.next_run_at)) / (cadence * 60000)) + 1)
      : null;
    if (accepted) {
      if (cadence) {
        state.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND status='active'", now, anchoredNext, now, plan.id);
        state.upsertScheduledTimer('client_plan', plan.id, anchoredNext);
      } else {
        state.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,status='completed',updated_at=? WHERE id=? AND status='active'", now, now, plan.id);
        state.deleteScheduledTimer('client_plan', plan.id);
      }
    } else if (loadShed) {
      // DO-02: Never mark a load-shed plan completed or missed; reschedule with backoff.
      const backoffAt = now + retryAfterSec * 1000;
      const next = cadence ? Math.min(anchoredNext, backoffAt) : backoffAt;
      state.recordHopTelemetry(null, 'client_plan_load_shed', { agent: 'bridge', status: 'deferred', source: 'client-plan', extra: { plan_id: plan.id, retry_after_sec: retryAfterSec } }, now);
      state.ctx.storage.sql.exec("UPDATE client_plans SET next_run_at=?,updated_at=? WHERE id=? AND status='active'", next, now, plan.id);
      state.upsertScheduledTimer('client_plan', plan.id, next);
    } else {
      plansMissed += 1;
      state.recordHopTelemetry(null, 'client_plan_missed', { agent: 'bridge', status: 'missed', source: 'client-plan', extra: { plan_id: plan.id, reason: missReason } }, now);
      if (cadence) {
        state.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND status='active'", now, anchoredNext, now, plan.id);
        state.upsertScheduledTimer('client_plan', plan.id, anchoredNext);
      } else {
        state.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,status='missed',updated_at=? WHERE id=? AND status='active'", now, now, plan.id);
        state.deleteScheduledTimer('client_plan', plan.id);
      }
    }
  }
  const profiles = state.controlMode() !== 'RUNNING' ? [] : state.ctx.storage.sql.exec(
    `SELECT p.*,u.display_name FROM client_profiles p JOIN telegram_users u ON u.user_id=p.user_id AND u.chat_id=p.chat_id
     WHERE p.digest_enabled=1 AND (p.digest_next_attempt_at IS NULL OR p.digest_next_attempt_at<=?)
     AND (p.last_digest_at IS NULL OR p.last_digest_at<=? - MAX(1,COALESCE(p.digest_cadence_hours,24)) * 3600000)
     AND EXISTS(SELECT 1 FROM telegram_user_interests i WHERE i.user_id=p.user_id AND i.chat_id=p.chat_id AND i.last_seen_at>=?) LIMIT 20`,
    now, now, now - 90 * 24 * 60 * 60 * 1000,
  ).toArray();
  let digests = 0;
  const digestBackoff = (profile) => {
    const failures = Number(profile.digest_failures || 0) + 1;
    const delay = Math.min(3600000 * 2 ** (failures - 1), 24 * 3600000);
    state.ctx.storage.sql.exec('UPDATE client_profiles SET digest_failures=?,digest_next_attempt_at=?,updated_at=? WHERE user_id=? AND chat_id=?', failures, now + delay, now, profile.user_id, profile.chat_id);
  };
  for (const profile of profiles) {
    if (state.controlMode() !== 'RUNNING') break;
    const interests = state.ctx.storage.sql.exec('SELECT topic,category,score FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC,last_seen_at DESC LIMIT 5', profile.user_id, profile.chat_id).toArray();
    if (!interests.length) { digestBackoff(profile); continue; }
    const userLang = state.ctx.storage.sql.exec('SELECT language FROM user_preferences WHERE channel=? AND user_id=?', 'telegram', profile.user_id).toArray()[0]?.language ?? profile.preferred_lang ?? null;
    let studyGoals = [];
    try {
      studyGoals = state.ctx.storage.sql.exec("SELECT content FROM client_memory_notes WHERE user_id=? AND chat_id=? AND content LIKE 'study_goal:%' AND (expires_at IS NULL OR expires_at>?) ORDER BY created_at DESC LIMIT 3", profile.user_id, profile.chat_id, now).toArray()
        .map(r => sanitizeExtractedMemory(scrubSensitiveUserContext(String(r.content ?? '').replace(/^study_goal\s*:\s*/i, '')), 80))
        .filter(Boolean);
    } catch { studyGoals = []; }
    const digest = buildDigest({ profile, topTopics: interests, preferredLang: userLang, studyGoals });
    let text = typeof digest === 'string' ? digest : String(digest?.text ?? '');
    if (studyGoals.length > 0 && !studyGoals.every(g => text.includes(g))) {
      const isAr = (userLang === 'ar') || /[\u0600-\u06FF]/.test(`${text} ${studyGoals.join(' ')}`);
      text = `${text}\n${isAr ? `🎯 أهدافك الدراسية: ${studyGoals.join('، ')}` : `🎯 Active study goals: ${studyGoals.join(', ')}`}`.trim();
    }
    const id = `digest-${profile.user_id}-${profile.chat_id}-${now}`;
    if (!state.env.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') { digestBackoff(profile); continue; }
    const digestOutcome = await sendTelegramText(state.env, {
      chatId: profile.chat_id, text,
      shouldContinue: () => state.controlMode() === 'RUNNING',
    }).catch(() => ({ ok: false }));
    if (state.controlMode() !== 'RUNNING') break;
    if (digestOutcome.ok === true) {
      state.ctx.storage.sql.exec('INSERT OR IGNORE INTO sent_digests(id,user_id,chat_id,topic,summary,sent_at) VALUES(?,?,?,?,?,?)', id, profile.user_id, profile.chat_id, String(interests[0].topic).slice(0, 120), String(text).slice(0, 4000), now);
      state.ctx.storage.sql.exec('UPDATE client_profiles SET last_digest_at=?,digest_failures=0,digest_next_attempt_at=NULL,updated_at=? WHERE user_id=? AND chat_id=?', now, now, profile.user_id, profile.chat_id);
      digests += 1;
    } else digestBackoff(profile);
  }
  return { plans: duePlans.length, plans_missed: plansMissed, digests };
}
