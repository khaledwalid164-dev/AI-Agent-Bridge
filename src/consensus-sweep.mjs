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
  CONSENSUS_AGENTS, CONSENSUS_DEADLINE_MS, consensusDisagreementText,
  consensusFailedText, consensusFinalText, consensusSingleAgentText,
  evaluateMultiConsensus,
} from './dual-consensus.mjs';
import { deliverViaOutbox, recordTelegramReplyDelivery } from './reply-delivery.mjs';
import { redactSensitiveText } from './security.mjs';
import { clampInt, safeJsonParse } from './worker-helpers.mjs';

export function withConsensusSweep(Base) {
  return class extends Base {
    sweepExpiredConsensusSessions(now = Date.now(), limit = 10) {
      const safeLimit = clampInt(limit, 10, 1, 50);
      return this.tx(() => {
        const expired = this.ctx.storage.sql.exec(
          "SELECT * FROM consensus_sessions WHERE status<>'done' AND updated_at<=? ORDER BY updated_at ASC LIMIT ?",
          now - CONSENSUS_DEADLINE_MS, safeLimit,
        ).toArray();
        const finals = [];
        for (const row of expired) {
          const storedRoster = row.participants_json ? safeJsonParse(row.participants_json, null) : null;
          const participants = Array.isArray(storedRoster) && storedRoster.length
            ? CONSENSUS_AGENTS.filter(a => storedRoster.includes(a))
            : ['muse', 'instinct'];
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
          const storedRoster = row.participants_json ? safeJsonParse(row.participants_json, null) : null;
          finals.push({
            session_id: row.session_id, reply_target: row.reply_target,
            text: row.final_text, outcome: row.final_outcome,
            participants: Array.isArray(storedRoster) && storedRoster.length
              ? CONSENSUS_AGENTS.filter(a => storedRoster.includes(a)) : ['muse', 'instinct'],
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
        const replyStatus = await deliverViaOutbox({
          state: this, intent,
          env: this.env, replyTarget: fin.reply_target,
          idempotencyKey: fin.session_id, taskSummary: 'consensus',
          resultSummary: redactSensitiveText(fin.text, this.sensitiveValues ?? [], 16000),
          ok: true, provider: (fin.participants ?? []).join('+'),
          jobStatus: 'succeeded', body: {}, secrets: this.sensitiveValues ?? [],
        }).catch(err => ({ delivered: false, ambiguous: true, error: String(err?.message ?? err).slice(0, 200) }));
        await recordTelegramReplyDelivery(this, fin.session_id, fin.reply_target, replyStatus, (fin.participants ?? []).join('+'));
        if (replyStatus.delivered || replyStatus.ambiguous || replyStatus.outbox_status === 'ambiguous' || replyStatus.outbox_status === 'sent') {
          this.markConsensusFinalDelivered(fin.session_id, Date.now());
          delivered += 1;
        }
      }
      return { finals: finals.length, delivered };
    }
  };
}
