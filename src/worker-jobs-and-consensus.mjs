// Extracted from src/worker.mjs (Wave 36 modularization):
// Domain mixin for job completion/failure state transitions, external handoff
// completion, and multi-agent consensus sessions.
// Zero circular dependencies — never imports from ./worker.mjs.
import { computeServerOutputFingerprint } from './outbox-artifact-store.mjs';
import { appendAttemptSummary, safeJsonParse } from './worker-helpers.mjs';
import { classifyJobFailure, verifyPreCommitJobOutcome } from './worker-gates.mjs';
import { cloudRetryDelayMs, isTerminalFailure, isTransientFreeProviderError, sanitizeDiagnosticError } from './cloud-executor.mjs';
import { checkExpectedOutput } from './expected-output.mjs';
import { checkCompletionSubstitutionBeforeCommit } from './worker-wave11-helpers.mjs';
import { TELEGRAM_AGENTS, isExternalHandoffAgent } from './telegram-agents.mjs';
import { CONSENSUS_AGENTS, consensusDeadlineExpired, consensusDisagreementText, consensusFailedText, consensusFinalText, consensusSingleAgentText, evaluateMultiConsensus, parseConsensusVote } from './dual-consensus.mjs';

export function withJobsAndConsensus(Base) {
  return class extends Base {
  completeJob(key, { ok, blocked = false, terminal = false, exit_code = null, output = '', error = '', error_details = null, provider = null, lease_token = null, lease_generation = null, latency_ms = null, execution_plane = null, executor = null, artifacts = undefined, cloud_failover_eligible = false, retry_on_cloud = false }) {
    const now = Date.now();
    const result = this.tx(() => {
      this.sweepExpiredLeases(now);
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,lease_token,lease_generation,lease_until,legacy_fence_mode,attempts_summary,payload_json,decision_json,reply_target,target_agent,execution_plane,result_json,output_fingerprint FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (!row) return { updated: false };
      const fenced = this._checkLeaseGenerationFence(row, lease_generation);
      if (fenced) return fenced;
      const isMatchingLease = row.lease_token > 0 && lease_token != null && Number(lease_token) === Number(row.lease_token);
      if (row.status !== 'running') {
        if (ok && row.status === 'succeeded') {
          if (row.lease_token > 0 && !isMatchingLease) {
            return { updated: false, stale_lease: true };
          }
          const hasArts = Array.isArray(artifacts) && artifacts.length > 0;
          const incomingFp = computeServerOutputFingerprint({ outputText: output, artifacts: hasArts ? artifacts : [], leaseGeneration: row.lease_generation ?? lease_generation ?? 0 });
          const storedFp = row.output_fingerprint || (row.result_json != null ? computeServerOutputFingerprint({ outputText: safeJsonParse(row.result_json, ''), artifacts: [], leaseGeneration: row.lease_generation ?? 0 }) : null);
          if (!storedFp || incomingFp !== storedFp) {
            return { ok: false, updated: false, output_mismatch: true, error: 'output_mismatch' };
          }
          return { ok: true, updated: false, already_succeeded: true, status: 'succeeded',
            output_fingerprint: storedFp, fingerprint_version: 'v2', fingerprint_has_artifacts: hasArts, lease_generation: row.lease_generation ?? 0,
            reply_target: row.reply_target ?? null, delivery_outbox: this.listDeliveryOutbox(key) };
        }
        if (row.status === 'dead_letter' || row.status === 'blocked') {
          return { updated: false, terminal: true, status: row.status, ...(row.lease_token > 0 ? { stale_lease: true } : {}) };
        }
        return row.lease_token > 0 || row.status === 'retry_wait'
          ? { updated: false, stale_lease: true } // N135
          : { updated: false };
      }
      if ((row.lease_until != null && row.lease_until <= now && !isMatchingLease) || (row.lease_token > 0 && (lease_token === null || lease_token === undefined || Number(lease_token) !== Number(row.lease_token)))) {
        return { updated: false, stale_lease: true } // N135;
      }
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedDecision = safeJsonParse(row.decision_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      const plane = execution_plane || row.execution_plane || 'local-daemon';
      if (ok) {
        if (typeof output !== 'string') {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'non_string_output' },
          }, now);
          return { updated: false, invalid_success: true, reason: 'non_string_output' };
        }
        if (exit_code !== null && exit_code !== undefined && Number(exit_code) !== 0) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'non_zero_exit_code' },
          }, now);
          return { updated: false, invalid_success: true, reason: 'non_zero_exit_code' };
        }
        const falseSuccess = verifyPreCommitJobOutcome(output, { mode: storedDecision?.mode, expectedAgent: provider, expectedJobId: key, env: this.env });
        if (error || !provider || falseSuccess.invalid) {
          const reason = falseSuccess.reason || (error ? 'error_present' : !provider ? 'provider_missing' : 'invalid_success');
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason },
          }, now);
          if (falseSuccess.invalid) {
            const classification = classifyJobFailure({ error: reason, output, terminal, reason });
            const isTerminal = terminal || isTerminalFailure({ error: reason, output, terminal }) || classification.deterministic;
            // F10: a non-terminal false success retries with backoff;
            // dead-letter only when terminal/deterministic or attempts
            // are exhausted (the old `|| falseSuccess.invalid` made the
            // retry_wait branch dead code).
            const dead = row.attempts >= 3 || isTerminal;
            const nextStatus = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
            const errorCode = classification.code || 'FALSE_SUCCESS';
            const failError = `Rejected false-success cloud output (${reason})`;
            const sanitized = sanitizeDiagnosticError(failError, { stage: 'cloud-executor-verdict', reason, false_success: true, error_code: errorCode }, this.sensitiveValues);
            const nextSummary = appendAttemptSummary(row.attempts_summary, {
              attempt: row.attempts,
              at: now,
              provider: provider ?? row.target_agent ?? 'auto',
              plane,
              code: errorCode,
              status: nextStatus,
            });
            this.ctx.storage.sql.exec(
              'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
              nextStatus, exit_code ?? 1, provider, plane, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextStatus === 'retry_wait' ? now + row.attempts * 60000 : null, now, key,
            );
            this.trackJobStatusTransition(row.status, nextStatus);
            const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus, errorCode, outboxPayload: output || failError, now });
            return { updated: false, invalid_success: true, reason, last_error_code: errorCode,
              status: nextStatus, next_run_at: nextStatus === 'retry_wait' ? now + row.attempts * 60000 : null,
              ...(consensus ? { consensus } : {}),
              ...(failOutbox ? { delivery_outbox: [failOutbox] } : {}) };
          }
          return { updated: false, invalid_success: true, reason };
        }
        // Expected-output gate (G1): schema-carrying jobs must match
        // their declared shape or dead-letter (no retry: a shape
        // mismatch is deterministic). Legacy no-schema jobs unchanged.
        const schemaGate = checkExpectedOutput(output, storedPayload, storedDecision);
        if (schemaGate.applies && !schemaGate.ok) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'schema_validation_failed', schema_errors: schemaGate.errors.slice(0, 4) },
          }, now);
          const sanitizedSchema = sanitizeDiagnosticError('Rejected output failing expected_output schema (schema_validation_failed)', { stage: 'expected-output-gate', reason: 'schema_validation_failed', error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors }, this.sensitiveValues);
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,next_run_at=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
            'dead_letter', exit_code ?? 1, provider, plane, sanitizedSchema.error, sanitizedSchema.error_details, 'SCHEMA_VALIDATION_FAILED', now, key,
          );
          this.trackJobStatusTransition(row.status, 'dead_letter');
          const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: 'dead_letter', errorCode: 'SCHEMA_VALIDATION_FAILED', outboxPayload: 'schema_validation_failed', now });
          return { updated: false, invalid_success: true, reason: 'schema_validation_failed', last_error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors, consensus, delivery_outbox: failOutbox ? [failOutbox] : [] };
        }
        const subBlocked = checkCompletionSubstitutionBeforeCommit({ key, row, storedDecision, ok, provider, plane, state: this, now });
        if (subBlocked) return subBlocked;
        const serializedOutput = JSON.stringify(output);
        const outputFp = computeServerOutputFingerprint({ outputText: output, artifacts: Array.isArray(artifacts) ? artifacts : [], leaseGeneration: row.lease_generation ?? lease_generation ?? 0 });
        try {
          this.ctx.storage.sql.exec(
            "UPDATE jobs SET status='succeeded',result_json=?,output_fingerprint=?,exit_code=?,provider=?,execution_plane=?,last_error=NULL,error_details=NULL,last_error_code=NULL,attempts_summary=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?",
            serializedOutput, outputFp, exit_code, provider, plane, now, key,
          );
          this.trackJobStatusTransition(row.status, 'succeeded');
        } catch (err) {
          if (!/FALSE_SUCCESS_REJECTED/.test(String(err?.message ?? err))) throw err;
          // N120: SQL-trigger backstop rejection must emit the same
          // invalid_success audit event as classifier rejections and
          // preserve the provider output for read-back.
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'sql_trigger_rejected' },
          }, now);
          const sanitized = sanitizeDiagnosticError('Rejected false-success output (sql_trigger_rejected)', { stage: 'sql-trigger-verdict', reason: 'sql_trigger_rejected', false_success: true, output_preview: output.slice(0, 1024) }, this.sensitiveValues);
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,next_run_at=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
            'dead_letter', exit_code ?? 1, provider, plane, sanitized.error, sanitized.error_details, 'FALSE_SUCCESS', now, key,
          );
          this.trackJobStatusTransition(row.status, 'dead_letter');
          const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: 'dead_letter', errorCode: 'FALSE_SUCCESS', outboxPayload: 'sql_trigger_rejected', now });
          return { updated: false, invalid_success: true, reason: 'sql_trigger_rejected', last_error_code: 'FALSE_SUCCESS', consensus, delivery_outbox: failOutbox ? [failOutbox] : [] };
        }
        this.recordHopTelemetry(key, 'succeeded', { agent: provider ?? row.target_agent ?? 'auto', status: 'succeeded', latencyMs: latency_ms, source: plane }, now);
        const replyTargetStr = typeof (row.reply_target ?? storedDecision?.reply_target ?? storedPayload?.reply_target) === 'string'
          ? (row.reply_target ?? storedDecision?.reply_target ?? storedPayload?.reply_target)
          : '';
        const tgMatch = /^telegram:([^:]+)/.exec(replyTargetStr);
        const turnChatId = String(storedPayload?.chat_id ?? storedPayload?.media?.chat_id ?? storedDecision?.chat_id ?? tgMatch?.[1] ?? '').trim().slice(0, 128);
        let turnUserId = String(storedPayload?.user_id ?? storedPayload?.media?.user_id ?? storedDecision?.user_id ?? '').trim().slice(0, 128);
        if (!turnUserId && turnChatId && !turnChatId.startsWith('-')) {
          const distinctUsers = this.ctx.storage.sql.exec(
            'SELECT DISTINCT user_id FROM telegram_users WHERE chat_id=? LIMIT 2',
            turnChatId,
          ).toArray();
          if (distinctUsers.length === 1) {
            turnUserId = distinctUsers[0].user_id;
          } else if (distinctUsers.length === 0 && tgMatch) {
            turnUserId = turnChatId;
          }
        }
        if (turnUserId && turnChatId && output.trim()) {
          this.recordConversationTurn({
            id: `job-${key}-assistant`,
            user_id: turnUserId,
            chat_id: turnChatId,
            role: 'assistant',
            content: output,
            provider,
            execution_plane: plane,
            created_at: now,
          }, { inTransaction: true });
        }
        const identity = this.recordExecutorIdentity(key, {
          intended_agent: executor?.intended_agent ?? row.target_agent ?? null,
          actual_provider: executor?.actual_provider ?? provider,
          actual_model: executor?.actual_model ?? null,
          adapter: executor?.adapter ?? null,
          execution_plane: plane,
          fallback_used: executor?.fallback_used === true,
        }, now);
        const outbox = replyTargetStr
          ? this.enqueueDeliveryIntent(key, replyTargetStr, output, now)
          : null;
        return { updated: true, status: 'succeeded', attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, target_agent: row.target_agent ?? null, execution_plane: plane, executor_identity: identity, delivery_outbox: outbox ? [outbox] : [] };
      }
      const isTransientCloudRate = plane === 'cloudflare-edge' && isTransientFreeProviderError(error);
      const classification = classifyJobFailure({ error, error_details, output, terminal });
      const terminalFailure = isTransientCloudRate
        ? false
        : (isTerminalFailure({ error, error_details, output, terminal }) || classification.deterministic);
      const dead = row.attempts >= 3 || terminalFailure;
      const status = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
      const cloudFailoverRequested = cloud_failover_eligible === true || retry_on_cloud === true
        || error_details?.cloud_failover_eligible === true || error_details?.retry_on_cloud === true;
      const failoverToCloud = status === 'retry_wait' && cloudFailoverRequested && !blocked && !terminalFailure && row.attempts < 3;
      const targetPlane = failoverToCloud ? 'cloud-fallback' : plane;
      const errorCode = isTransientCloudRate
        ? 'TRANSIENT_RATE_LIMIT'
        : (classification.code || (terminalFailure ? 'TERMINAL_FAILURE' : 'TRANSIENT_FAILURE'));
      const sanitized = sanitizeDiagnosticError(error, error_details, this.sensitiveValues);
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: row.attempts,
        at: now,
        provider: provider ?? row.target_agent ?? 'auto',
        plane: targetPlane,
        code: errorCode,
        status,
      });
      const nextRunAt = status === 'retry_wait'
        ? (failoverToCloud ? now : now + (plane === 'cloudflare-edge' ? cloudRetryDelayMs(row.attempts, key) : row.attempts * 60000))
        : null;
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
        status, exit_code, provider, targetPlane, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextRunAt, now, key,
      );
      this.trackJobStatusTransition(row.status, status);
      this.recordHopTelemetry(key, status, { agent: provider ?? row.target_agent ?? 'auto', status, latencyMs: latency_ms, source: targetPlane, extra: { is_terminal_failure: terminalFailure, last_error_code: errorCode, ...(failoverToCloud ? { cloud_failover_eligible: true } : {}) } }, now);
      // Terminal-failure notice is a delivery too: durable intent in
      // the same txn (retry_wait gets none; a later attempt replies).
      const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: status, errorCode, outboxPayload: output || error || '', now });
      return { updated: true, status, next_run_at: nextRunAt, is_terminal_failure: status === 'dead_letter', last_error_code: errorCode, attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, target_agent: row.target_agent ?? null, execution_plane: targetPlane, ...(failoverToCloud ? { cloud_failover_eligible: true } : {}), ...(consensus ? { consensus } : {}), delivery_outbox: failOutbox ? [failOutbox] : [] };
    });
    // Retry wakeup must fire for false-success rejections too
    // (updated:false but status retry_wait), not only clean failures.
    if (result?.status === 'retry_wait' && result.next_run_at) {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, result.next_run_at).catch(() => {}));
    }
    return result;
  }

  completeExternalHandoff(key, { ok, blocked = false, terminal = false, output = '', error = '', error_details = null, provider = 'muse', latency_ms = null, execution_plane = 'muse-connector', exit_code = null } = {}) {
    // N146: validate types/exit code before touching state.
    if (typeof ok !== 'boolean') return { updated: false, reason: 'invalid_ok' };
    if (output != null && typeof output !== 'string' && typeof output !== 'object') return { updated: false, reason: 'invalid_output' };
    if (exit_code != null && (!Number.isInteger(exit_code) || exit_code < 0 || exit_code > 255)) return { updated: false, reason: 'invalid_exit_code' };
    if (ok && exit_code) return { updated: false, invalid_success: true, reason: 'nonzero_exit_code' };
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,attempts_summary,payload_json,decision_json,reply_target,target_agent,execution_plane FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      const isChatgptConsensusRow = row?.target_agent === 'chatgpt' && row?.execution_plane === 'chatgpt-connector'
        && typeof safeJsonParse(row.payload_json, {})?.consensus?.session_id === 'string';
      if (!row || !(isExternalHandoffAgent(row.target_agent) || isChatgptConsensusRow) || !['queued', 'retry_wait'].includes(row.status)) {
        return { updated: false };
      }
      // Anti-impersonation: completion provider must equal the job's
      // target agent — an instinct job cannot be completed as muse/dot
      // (or by a mesh provider) and vice versa.
      if (provider !== row.target_agent) {
        this.recordHopTelemetry(key, 'handoff_provider_mismatch', {
          agent: provider ?? 'unknown', status: 'rejected', source: execution_plane,
          extra: { reason: 'provider_mismatch', target_agent: row.target_agent, handoff: true },
        }, now);
        return { updated: false, reason: 'provider_mismatch' };
      }
      if (execution_plane === 'muse-connector' && row.target_agent !== 'muse') execution_plane = `${row.target_agent}-connector`;
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedDecision = safeJsonParse(row.decision_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      if (ok) {
        const falseSuccess = verifyPreCommitJobOutcome(output, { mode: storedDecision?.mode, expectedAgent: provider, expectedJobId: key, env: this.env });
        if (error || !provider || falseSuccess.invalid) {
          const reason = falseSuccess.reason || (error ? 'error_present' : !provider ? 'provider_missing' : 'invalid_success');
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason, handoff: true },
          }, now);
          return { updated: false, invalid_success: true, reason };
        }
        const schemaGate = checkExpectedOutput(output, storedPayload, storedDecision);
        if (schemaGate.applies && !schemaGate.ok) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason: 'schema_validation_failed', handoff: true, schema_errors: schemaGate.errors.slice(0, 4) },
          }, now);
          const sanitizedSchema = sanitizeDiagnosticError('Rejected handoff output failing expected_output schema (schema_validation_failed)', { stage: 'expected-output-gate', reason: 'schema_validation_failed', error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors }, this.sensitiveValues);
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,updated_at=? WHERE idempotency_key=?',
            'dead_letter', provider, execution_plane, sanitizedSchema.error, sanitizedSchema.error_details, 'SCHEMA_VALIDATION_FAILED', now, key,
          );
          this.trackJobStatusTransition(row.status, 'dead_letter');
          const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: 'dead_letter', errorCode: 'SCHEMA_VALIDATION_FAILED', outboxPayload: 'schema_validation_failed', now });
          return { updated: false, invalid_success: true, reason: 'schema_validation_failed', last_error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors, consensus, delivery_outbox: failOutbox ? [failOutbox] : [] };
        }
        try {
          this.ctx.storage.sql.exec(
            "UPDATE jobs SET status='succeeded',attempts=attempts+1,result_json=?,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=NULL,error_details=NULL,last_error_code=NULL,attempts_summary=NULL,updated_at=? WHERE idempotency_key=?",
            JSON.stringify(output), provider, execution_plane, now, key,
          );
          this.trackJobStatusTransition(row.status, 'succeeded');
        } catch (err) {
          // Round3 parity with completeJob: a SQL-trigger-only shape
          // must dead-letter as invalid_success, not throw and leave
          // the handoff job queued forever.
          if (!/FALSE_SUCCESS_REJECTED/.test(String(err?.message ?? err))) throw err;
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason: 'sql_trigger_rejected', handoff: true },
          }, now);
          const sanitized = sanitizeDiagnosticError('Rejected false-success output (sql_trigger_rejected)', { stage: 'sql-trigger-verdict', reason: 'sql_trigger_rejected', false_success: true, output_preview: String(output).slice(0, 1024) }, this.sensitiveValues);
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,updated_at=? WHERE idempotency_key=?',
            'dead_letter', provider, execution_plane, sanitized.error, sanitized.error_details, 'FALSE_SUCCESS', now, key,
          );
          this.trackJobStatusTransition(row.status, 'dead_letter');
          const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: 'dead_letter', errorCode: 'FALSE_SUCCESS', outboxPayload: 'sql_trigger_rejected', now });
          return { updated: false, invalid_success: true, reason: 'sql_trigger_rejected', last_error_code: 'FALSE_SUCCESS', consensus, delivery_outbox: failOutbox ? [failOutbox] : [] };
        }
        this.recordHopTelemetry(key, `${row.target_agent}_handoff_succeeded`, { agent: provider, status: 'succeeded', latencyMs: latency_ms, source: execution_plane }, now);
        const handoffOutbox = row.reply_target
          ? this.enqueueDeliveryIntent(key, row.reply_target, typeof output === 'string' ? output : JSON.stringify(output ?? ''), now)
          : null;
        return { updated: true, status: 'succeeded', attempts: row.attempts + 1, task: storedTask, reply_target: row.reply_target ?? null, execution_plane, delivery_outbox: handoffOutbox ? [handoffOutbox] : [] };
      }
      const nextStatus = blocked ? 'blocked' : 'dead_letter';
      const classification = classifyJobFailure({ error, error_details, output, terminal });
      const errorCode = classification.code || (blocked ? 'BLOCKED' : 'TERMINAL_FAILURE');
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: row.attempts + 1,
        at: now,
        provider,
        plane: execution_plane,
        code: errorCode,
        status: nextStatus,
      });
      const sanitized = sanitizeDiagnosticError(error || `${row.target_agent === 'chatgpt' ? 'ChatGPT' : (TELEGRAM_AGENTS[row.target_agent]?.displayName ?? row.target_agent)} external handoff failed`, error_details, this.sensitiveValues);
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,updated_at=? WHERE idempotency_key=?',
        nextStatus, provider, execution_plane, sanitized.error, sanitized.error_details, errorCode, nextSummary, now, key,
      );
      this.trackJobStatusTransition(row.status, nextStatus);
      this.recordHopTelemetry(key, `${row.target_agent}_handoff_${nextStatus}`, { agent: provider, status: nextStatus, source: execution_plane, extra: { last_error_code: errorCode } }, now);
      const { consensus, failOutbox: handoffFailOutbox } = this._finalizeJobFailure(key, row, { nextStatus, errorCode, outboxPayload: output || error || '', now });
      return { updated: true, status: nextStatus, attempts: row.attempts + 1, last_error_code: errorCode, task: storedTask, reply_target: row.reply_target ?? null, execution_plane, ...(consensus ? { consensus } : {}), delivery_outbox: handoffFailOutbox ? [handoffFailOutbox] : [] };
    });
  }

  // Multi-agent consensus session state (dual Muse+Instinct, trio
  // +dot, quad +ChatGPT). Every transition is audited; the decision is
  // deterministic (evaluateMultiConsensus majority) and a final reply
  // is produced exactly once (status flips to 'done' in the same
  // transaction that decides it). Legacy dual rows without
  // participants_json read as [muse, instinct] with votes from the
  // legacy per-agent columns.
  createConsensusSession({ sessionId, question, replyTarget, participants = ['muse', 'instinct'] }) {
    const now = Date.now();
    const roster = CONSENSUS_AGENTS.filter(a => participants.includes(a));
    const inserted = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO consensus_sessions (session_id, question, reply_target, status, participants_json, created_at, updated_at) VALUES (?, ?, ?, 'round1', ?, ?, ?)",
      sessionId, String(question ?? '').slice(0, 8000), replyTarget ?? null, JSON.stringify(roster), now, now,
    );
    if (inserted.rowsWritten) {
      this.recordHopTelemetry(sessionId, 'consensus_started', {
        agent: roster.join('+'), status: 'round1', source: 'dual-consensus',
        extra: { participants: roster },
      }, now);
    }
    return { created: Boolean(inserted.rowsWritten), session_id: sessionId, participants: roster };
  }

  recordConsensusVote({ sessionId, agent, round, ok, output }) {
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT * FROM consensus_sessions WHERE session_id=?', sessionId).toArray()[0];
      if (!row || row.status === 'done') return { action: 'ignore', reason: row ? 'already_done' : 'no_session' };
      const expectedRound = row.status === 'round1' ? 1 : row.status === 'round2' ? 2 : null;
      if (expectedRound === null || round !== expectedRound) return { action: 'ignore', reason: 'round_mismatch' };
      const storedRoster = row.participants_json ? safeJsonParse(row.participants_json, null) : null;
      const participants = Array.isArray(storedRoster) && storedRoster.length
        ? CONSENSUS_AGENTS.filter(a => storedRoster.includes(a))
        : ['muse', 'instinct'];
      if (!participants.includes(agent) || ![1, 2].includes(round)) return { action: 'ignore', reason: 'bad_vote' };
      const votes = row.votes_json ? (safeJsonParse(row.votes_json, {}) ?? {}) : {};
      if (!row.votes_json) {
        for (const legacy of ['muse', 'instinct']) {
          const col = row[`${legacy}_vote_json`];
          if (col) votes[legacy] = safeJsonParse(col, null);
        }
      }
      if (votes[agent] && votes[agent].round === round) return { action: 'ignore', reason: 'duplicate_vote' };
      const vote = ok ? parseConsensusVote(typeof output === 'string' ? output : JSON.stringify(output ?? '')) : { ok: false, reason: 'agent_failed' };
      votes[agent] = { ...vote, round };
      const legacyCol = agent === 'muse' || agent === 'instinct' ? `, ${agent}_vote_json=?` : '';
      const legacyParams = legacyCol ? [JSON.stringify(votes[agent])] : [];
      this.ctx.storage.sql.exec(
        `UPDATE consensus_sessions SET votes_json=?${legacyCol}, updated_at=? WHERE session_id=?`,
        JSON.stringify(votes), ...legacyParams, now, sessionId,
      );
      this.recordHopTelemetry(sessionId, 'consensus_vote', {
        agent, status: vote.ok ? 'voted' : 'failed', source: 'dual-consensus',
        extra: { round, structured: Boolean(vote.structured), confidence: vote.confidence ?? null, participants },
      }, now);
      const roundVotes = Object.fromEntries(participants
        .filter(a => votes[a] && votes[a].round === round)
        .map(a => [a, votes[a]]));
      const evaluation = evaluateMultiConsensus(roundVotes, participants);
      const deadlineExpired = consensusDeadlineExpired(row, now); const allVoted = evaluation.pending.length === 0 || deadlineExpired; // P1: pending past deadline counts as not-completed, never waits forever
      const finish = (text, outcome, evalExtra = evaluation) => {
        this.ctx.storage.sql.exec("UPDATE consensus_sessions SET status='done', final_text=?, final_outcome=?, updated_at=? WHERE session_id=?", String(text).slice(0, 16000), outcome, now, sessionId);
        this.recordHopTelemetry(sessionId, 'consensus_decided', {
          agent: participants.join('+'), status: outcome, source: 'dual-consensus',
          extra: {
            round, reason: evalExtra?.reason ?? outcome, similarity: evalExtra?.similarity ?? null,
            participants, majority: evalExtra?.majority ?? [], dissent: evalExtra?.dissent ?? [],
            failed: evalExtra?.failed ?? [], pending: evalExtra?.pending ?? [],
          },
        }, now);
        return { action: 'final', session_id: sessionId, reply_target: row.reply_target, text, outcome, participants, evaluation: evalExtra };
      };
      // Majority already reached (pending votes cannot overturn a
      // >half bloc): decide now, naming dissent/failed/pending.
      if (evaluation.agreed) {
        return finish(
          consensusFinalText({ votes: roundVotes, evaluation, round, participants }),
          evaluation.reason === 'unanimous_agreement' ? 'agreed' : 'majority',
        );
      }
      if (!allVoted) return { action: 'wait', session_id: sessionId, round, participants };
      if (evaluation.ok_agents.length === 0) return finish(consensusFailedText(participants), 'all_failed');
      if (evaluation.ok_agents.length === 1) {
        const survivor = evaluation.ok_agents[0];
        return finish(consensusSingleAgentText({
          agent: survivor, vote: roundVotes[survivor],
          failedAgents: participants.filter(a => a !== survivor), participants,
        }), 'single_agent');
      }
      if (round === 1 && !deadlineExpired) { // no escalation round after the deadline
        this.ctx.storage.sql.exec(
          "UPDATE consensus_sessions SET status='round2', round1_votes_json=?, muse_round1_json=?, instinct_round1_json=?, votes_json='{}', muse_vote_json=NULL, instinct_vote_json=NULL, updated_at=? WHERE session_id=?",
          JSON.stringify(roundVotes),
          roundVotes.muse ? JSON.stringify(roundVotes.muse) : null,
          roundVotes.instinct ? JSON.stringify(roundVotes.instinct) : null,
          now, sessionId,
        );
        this.recordHopTelemetry(sessionId, 'consensus_escalated', {
          agent: participants.join('+'), status: 'round2', source: 'dual-consensus',
          extra: { reason: evaluation.reason, similarity: evaluation.similarity ?? null, participants, dissent: evaluation.dissent, failed: evaluation.failed },
        }, now);
        return {
          action: 'escalate', session_id: sessionId, question: row.question,
          reply_target: row.reply_target, evaluation, participants,
          ...this.extractConsensusRound1Context(sessionId, participants, row.reply_target),
          answers: Object.fromEntries(evaluation.ok_agents.map(a => [a, roundVotes[a].answer])),
          muse_answer: roundVotes.muse?.answer ?? null,
          instinct_answer: roundVotes.instinct?.answer ?? null,
        };
      }
      return finish(consensusDisagreementText({ votes: roundVotes, evaluation, participants }), deadlineExpired ? 'deadline_disagreed' : 'disagreed');
    });
  }

  failJob(key, error, details = null, terminal = false, options = {}) {
    const now = Date.now();
    const outcome = this.tx(() => {
      this.sweepExpiredLeases(now);
      const row = this.ctx.storage.sql.exec(
        'SELECT attempts,status,lease_token,lease_generation,legacy_fence_mode,attempts_summary,execution_plane,provider,target_agent,reply_target FROM jobs WHERE idempotency_key=?',
        key,
      ).toArray()[0];
      if (!row || ['succeeded', 'dead_letter', 'blocked'].includes(row.status)) return null; // N146: cannot fail terminal/blocked jobs
      const fenced = this._checkLeaseGenerationFence(row, options?.lease_generation ?? options?.leaseGeneration);
      if (fenced) return fenced;
      // Strict-fence running jobs: lease_token is mandatory, not
      // check-only-if-provided (stale holder omitting it must not fail
      // the current holder's job). Legacy-fence rows keep compat.
      if (row.status === 'running' && Number(row.legacy_fence_mode ?? 1) === 0
        && (options?.lease_token === undefined || options?.lease_token === null)) {
        return { updated: false, stale_lease: true, fenced: true, reason: 'stale_lease_token', error: 'STALE_LEASE_TOKEN' };
      }
      if (options?.lease_token !== undefined && options?.lease_token !== null && Number(options.lease_token) !== Number(row.lease_token)) {
        return { updated: false, stale_lease: true } // N135;
      }
      // Track-C round2: a job already in retry_wait has consumed this
      // attempt's failure; a duplicate failJob (same lease holder
      // retrying the call) must not burn another attempt toward
      // dead_letter. Next claim moves it to running, where failing
      // counts again.
      if (row.status === 'retry_wait') return { updated: false, already_failed: true, attempts: row.attempts, status: row.status };
      // F9: claim already incremented attempts for a running job;
      // only an unclaimed queued/retry_wait fail counts a new attempt.
      const attempts = row.status === 'running' ? row.attempts : row.attempts + 1;
      const classification = classifyJobFailure({ error, error_details: details, terminal });
      const terminalFailure = isTerminalFailure({ error, error_details: details, terminal }) || classification.deterministic;
      const status = (attempts >= 3 || terminalFailure) ? 'dead_letter' : 'retry_wait';
      const errorCode = classification.code || (terminalFailure ? 'TERMINAL_FAILURE' : 'TRANSIENT_FAILURE');
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: attempts,
        at: now,
        provider: row.provider ?? row.target_agent ?? 'auto',
        plane: row.execution_plane || 'local-daemon',
        code: errorCode,
        status,
      });
      const sanitized = sanitizeDiagnosticError(error, details, this.sensitiveValues);
      const nextRunAt = status === 'retry_wait' ? now + attempts * 60000 : null;
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET attempts=?,status=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
        attempts, status, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextRunAt, now, key,
      );
      this.trackJobStatusTransition(row.status, status);
      const { consensus, failOutbox } = this._finalizeJobFailure(key, row, { nextStatus: status, errorCode, outboxPayload: error || '', now });
      return { updated: true, attempts, status, is_terminal_failure: terminalFailure, last_error_code: errorCode, ...(consensus ? { consensus } : {}), ...(failOutbox ? { delivery_outbox: [failOutbox] } : {}), _nextRunAt: nextRunAt };
    });
    if (outcome?.updated && outcome.status === 'retry_wait') {
      this.ctx.waitUntil?.(this.reconcileAlarm(now, outcome._nextRunAt).catch(() => {}));
    }
    if (outcome && Object.prototype.hasOwnProperty.call(outcome, '_nextRunAt')) {
      const { _nextRunAt, ...rest } = outcome;
      return rest;
    }
    return outcome;
  }

  };
}
