// Silent-consensus sweep (Track C): recordConsensusVote only
// enforces the deadline when a vote arrives, so a session where
// nobody (or nobody else) ever votes stayed pending forever. This
// mixin finalizes every non-done session past the deadline with
// the votes it has (pending honestly named, no escalation round
// after the deadline), storing final_text in the same transaction,
// and delivers undelivered finals via the delivery outbox
// (sent/ambiguous never resent, failed retried, bounded attempts).
// Separate module to hold the worker.mjs monolith ratchet.
import {
  CONSENSUS_AGENTS, CONSENSUS_DEADLINE_MS, buildConsensusTask, consensusDisagreementText,
  consensusFailedText, consensusFinalText, consensusJobId, consensusSingleAgentText,
  evaluateMultiConsensus, extractRound1DispatchContext, parseConsensusJobId,
} from './dual-consensus.mjs';
import { deliverViaOutbox, recordTelegramReplyDelivery } from './reply-delivery.mjs';
import { redactSensitiveText } from './security.mjs';
import { EXTERNAL_HANDOFF_AGENTS, TELEGRAM_AGENTS } from './telegram-agents.mjs';
import { clampInt, safeJsonParse } from './worker-helpers.mjs';

// Stored roster filtered to known agents; an all-unknown/corrupt
// roster falls back to the dual pair, never [] (empty-name finals).
function rosterOf(row) {
  const stored = row.participants_json ? safeJsonParse(row.participants_json, null) : null;
  const known = Array.isArray(stored) ? CONSENSUS_AGENTS.filter(a => stored.includes(a)) : [];
  return known.length ? known : ['muse', 'instinct'];
}

export function withConsensusSweep(Base) {
  return class extends Base {
    failConsensusJobVote(jobKey) {
      const ref = parseConsensusJobId(jobKey);
      if (!ref || typeof this.recordConsensusVote !== 'function') return null;
      const res = this.recordConsensusVote({ sessionId: ref.sessionId, agent: ref.agent, round: ref.round, ok: false, output: '' });
      if (res?.action === 'escalate') (this._pendingConsensusEscalations ??= []).push(res);
      return res;
    }

    extractConsensusRound1Context(sessionId, participants = [], replyTarget = null) {
      const payloads = [];
      for (const agent of participants) {
        const row = this.ctx.storage.sql.exec(
          'SELECT payload_json FROM jobs WHERE idempotency_key=?',
          consensusJobId(sessionId, agent, 1),
        ).toArray()[0];
        if (row?.payload_json) payloads.push(safeJsonParse(row.payload_json, null));
      }
      return extractRound1DispatchContext(payloads, replyTarget);
    }

    sweepExpiredExternalHandoffs(now = Date.now()) {
      let museExpired = 0;
      const handoffAgents = EXTERNAL_HANDOFF_AGENTS.filter(a => /^[a-z0-9-]+$/.test(a));
      const handoffPlaceholders = handoffAgents.map(() => '?').join(',');
      const expired = handoffAgents.length
        ? this.ctx.storage.sql.exec(
            `SELECT idempotency_key,target_agent,status FROM jobs WHERE (target_agent IN (${handoffPlaceholders}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NOT NULL AND handoff_expires_at<=? LIMIT 100`,
            ...handoffAgents, now,
          ).toArray()
        : [];
      for (const row of expired) {
        const agent = row.target_agent;
        const label = agent === 'chatgpt' ? 'ChatGPT' : (TELEGRAM_AGENTS[agent]?.displayName ?? agent);
        const upd = this.ctx.storage.sql.exec("UPDATE jobs SET status='blocked', next_run_at=NULL, last_error=?, updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')", `${label} external handoff expired without connector callback/completion`, now, row.idempotency_key);
        if (upd.rowsWritten) this.trackJobStatusTransition?.(row.status, 'blocked');
        this.recordHopTelemetry(row.idempotency_key, `${agent}_handoff_expired`, { agent, status: 'blocked', source: 'bridge-maintenance' }, now);
        this.failConsensusJobVote(row.idempotency_key);
        museExpired += 1;
      }
      const legacy = handoffAgents.length
        ? this.ctx.storage.sql.exec(
            `SELECT idempotency_key,target_agent,status FROM jobs WHERE (target_agent IN (${handoffPlaceholders}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NULL LIMIT 100`,
            ...handoffAgents,
          ).toArray()
        : [];
      for (const row of legacy) {
        const agent = row.target_agent;
        const label = agent === 'chatgpt' ? 'ChatGPT' : (TELEGRAM_AGENTS[agent]?.displayName ?? agent);
        const upd = this.ctx.storage.sql.exec("UPDATE jobs SET status='blocked',next_run_at=NULL,last_error=?,updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')", `${label} target has no configured executor; legacy handoff reconciled`, now, row.idempotency_key);
        if (upd.rowsWritten) this.trackJobStatusTransition?.(row.status, 'blocked');
        this.recordHopTelemetry(row.idempotency_key, `${agent}_legacy_handoff_reconciled`, { agent, status: 'blocked', source: 'bridge-maintenance' }, now);
        this.failConsensusJobVote(row.idempotency_key);
        museExpired += 1;
      }
      return museExpired;
    }

    sweepExpiredConsensusSessions(now = Date.now(), limit = 10) {
      const safeLimit = clampInt(limit, 10, 1, 50);
      return this.tx(() => {
        const expired = this.ctx.storage.sql.exec(
          "SELECT * FROM consensus_sessions WHERE status<>'done' AND updated_at<=? ORDER BY updated_at ASC LIMIT ?",
          now - CONSENSUS_DEADLINE_MS, safeLimit,
        ).toArray();
        const finals = [];
        for (const row of expired) {
          const participants = rosterOf(row);
          const round = row.status === 'round2' ? 2 : 1;
          const votes = row.votes_json ? (safeJsonParse(row.votes_json, {}) ?? {}) : {};
          if (!row.votes_json) {
            for (const legacy of ['muse', 'instinct']) {
              const col = row[`${legacy}_vote_json`];
              if (col) votes[legacy] = safeJsonParse(col, null);
            }
          }
          const roundVotes = Object.fromEntries(participants
            .filter(a => votes[a] && votes[a].round === round)
            .map(a => [a, votes[a]]));
          const evaluation = evaluateMultiConsensus(roundVotes, participants);
          let text; let outcome;
          if (evaluation.agreed) {
            text = consensusFinalText({ votes: roundVotes, evaluation, round, participants });
            outcome = evaluation.reason === 'unanimous_agreement' ? 'agreed' : 'majority';
          } else if (evaluation.ok_agents.length === 0) {
            text = consensusFailedText(participants);
            outcome = 'all_failed';
          } else if (evaluation.ok_agents.length === 1) {
            const survivor = evaluation.ok_agents[0];
            text = consensusSingleAgentText({
              agent: survivor, vote: roundVotes[survivor],
              failedAgents: participants.filter(a => a !== survivor), participants,
            });
            outcome = 'single_agent';
          } else {
            text = consensusDisagreementText({ votes: roundVotes, evaluation, participants });
            outcome = 'deadline_disagreed';
          }
          const changed = this.ctx.storage.sql.exec(
            "UPDATE consensus_sessions SET status='done', final_text=?, final_outcome=?, updated_at=? WHERE session_id=? AND status<>'done'",
            String(text).slice(0, 16000), outcome, now, row.session_id,
          );
          if (!changed.rowsWritten) continue;
          this.recordHopTelemetry(row.session_id, 'consensus_decided', {
            agent: participants.join('+'), status: outcome, source: 'dual-consensus-sweep',
            extra: {
              round, reason: evaluation.reason ?? outcome, silent_sweep: true,
              participants, majority: evaluation.majority ?? [], dissent: evaluation.dissent ?? [],
              failed: evaluation.failed ?? [], pending: evaluation.pending ?? [],
            },
          }, now);
          finals.push({
            session_id: row.session_id, reply_target: row.reply_target,
            text, outcome, participants, swept: true,
          });
        }
        // Decided earlier (vote path or prior sweep) but delivery
        // not closed: retry from durable final_text. The delivery
        // outbox claim makes sent/ambiguous intents non-resendable.
        const undelivered = this.ctx.storage.sql.exec(
          `SELECT session_id, reply_target, final_text, final_outcome, participants_json
           FROM consensus_sessions
           WHERE status='done' AND final_text IS NOT NULL AND final_delivered_at IS NULL
             AND reply_target IS NOT NULL
           ORDER BY updated_at ASC LIMIT ?`,
          safeLimit,
        ).toArray();
        const seen = new Set(finals.map(f => f.session_id));
        for (const row of undelivered) {
          if (seen.has(row.session_id)) continue;
          finals.push({
            session_id: row.session_id, reply_target: row.reply_target,
            text: row.final_text, outcome: row.final_outcome,
            participants: rosterOf(row),
            swept: false,
          });
        }
        return finals;
      });
    }

    markConsensusFinalDelivered(sessionId, now = Date.now()) {
      const result = this.ctx.storage.sql.exec(
        'UPDATE consensus_sessions SET final_delivered_at=? WHERE session_id=? AND final_delivered_at IS NULL',
        now, sessionId,
      );
      return { marked: result.rowsWritten ?? 0 };
    }

    // Alarm leg: sweep, then deliver each final via the delivery
    // outbox. Sent/ambiguous/outbox-sent closes delivery (ambiguous
    // is never resent); failed stays open for the next alarm until
    // the outbox attempt cap, then closes audited (no infinite loop).
    async deliverSweptConsensusFinals(now = Date.now()) {
      const escalations = this._pendingConsensusEscalations?.splice(0) ?? [];
      for (const esc of escalations) {
        for (const agent of esc.participants ?? []) {
          const task2 = buildConsensusTask({
            agent, question: esc.question, round: 2, participants: esc.participants,
            ownAnswer: esc.answers?.[agent] ?? null, peerAnswers: esc.answers ?? {},
          });
          const r2 = await this.dispatchEvent?.(
            consensusJobId(esc.session_id, agent, 2), 'telegram',
            {
              task: task2,
              ...(esc.chat_id != null ? { chat_id: esc.chat_id } : {}),
              ...(esc.user_id != null ? { user_id: esc.user_id } : {}),
              ...(esc.message_id != null ? { message_id: esc.message_id } : {}),
              ...(esc.media ? { media: esc.media } : {}),
              target_agent: agent, execution_plane: `${agent}-connector`,
              consensus: { session_id: esc.session_id, round: 2, participants: esc.participants },
            },
            { mode: 'router', source: 'telegram', task: task2, target_agent: agent, fallback: false, untrusted_source: false },
            { executionPlane: `${agent}-connector` },
          ).catch(() => null);
          if (!r2 || r2.blocked || r2.queue_full || r2.load_shed || r2.conflict) {
            const fb = this.recordConsensusVote({ sessionId: esc.session_id, agent, round: 2, ok: false, output: '' });
            if (fb?.action === 'final') break;
          }
        }
      }
      const finals = this.sweepExpiredConsensusSessions(now);
      let delivered = 0;
      for (const fin of finals) {
        if (!fin.reply_target) { this.markConsensusFinalDelivered(fin.session_id, now); continue; }
        const intent = this.enqueueDeliveryIntent(fin.session_id, fin.reply_target, fin.text, now);
        if (intent && intent.status !== 'sent' && intent.attempts >= 3) {
          this.recordHopTelemetry(fin.session_id, 'consensus_final_delivery_gave_up', {
            agent: 'telegram', status: 'failed', source: 'dual-consensus-sweep',
            extra: { attempts: intent.attempts, outcome: fin.outcome },
          }, now);
          this.markConsensusFinalDelivered(fin.session_id, now);
          continue;
        }
        const consensusSucceeded = fin.outcome === 'agreed' || fin.outcome === 'majority';
        const replyStatus = await deliverViaOutbox({
          state: this, intent,
          env: this.env, replyTarget: fin.reply_target,
          idempotencyKey: fin.session_id, taskSummary: 'consensus',
          resultSummary: redactSensitiveText(fin.text, this.sensitiveValues ?? [], 16000),
          ok: consensusSucceeded, trustedAuthorAgent: 'consensus', provider: (fin.participants ?? []).join('+'),
          jobStatus: consensusSucceeded ? 'succeeded' : 'failed', body: {}, secrets: this.sensitiveValues ?? [],
        }).catch(err => ({ delivered: false, ambiguous: true, error: String(err?.message ?? err).slice(0, 200) }));
        await recordTelegramReplyDelivery(this, fin.session_id, fin.reply_target, replyStatus, (fin.participants ?? []).join('+'));
        const confirmedDelivered = Boolean(replyStatus.delivered || replyStatus.outbox_status === 'sent');
        if (confirmedDelivered || replyStatus.ambiguous || replyStatus.outbox_status === 'ambiguous') {
          this.markConsensusFinalDelivered(fin.session_id, Date.now());
          if (confirmedDelivered) delivered += 1;
        }
      }
      return { finals: finals.length, delivered };
    }
  };
}
