// Dual-agent (Muse + Instinct) real-time consensus for Telegram.
//
// Khaled's system: as soon as a question arrives at the bot, BOTH agents
// are connected at the same time, agree in real time, and answer
// accurately. Implemented honestly:
//  - Round 1: independent parallel handoffs (neither sees the other's
//    answer first, so agreement means something), fallback:false — the
//    mesh never impersonates either agent.
//  - Deterministic agreement check (token similarity + numeric-claim
//    parity + structured confidence). Agreement -> ONE reply.
//  - Disagreement -> exactly one peer-review escalation round where each
//    agent sees the other's answer and must confirm or revise.
//  - Still disagreeing -> honest both-views reply. Consensus is never
//    fabricated; a single surviving agent is labeled single-agent.
// Fail-closed gates, exact '1' only, all default-off: DUAL_CONSENSUS_ENABLED
// AND MUSE_ENABLED AND INSTINCT_ENABLED. Nothing here deploys or enables
// anything; enabling requires proof each agent completes handoffs.

import { isTelegramAgentEnabled } from './telegram-agents.mjs';

export const DUAL_CONSENSUS_AGENTS = Object.freeze(['muse', 'instinct']);
export const DUAL_CONSENSUS_GATE_ENV = 'DUAL_CONSENSUS_ENABLED';
export const CONSENSUS_AGREEMENT_THRESHOLD = 0.55;
export const CONSENSUS_MAX_ROUNDS = 2;

export function isDualConsensusEnabled(env) {
  if (!env || typeof env !== 'object') return false;
  return env[DUAL_CONSENSUS_GATE_ENV] === '1'
    && DUAL_CONSENSUS_AGENTS.every(agent => isTelegramAgentEnabled(agent, env));
}

export function dualConsensusStatus(env) {
  return {
    enabled: isDualConsensusEnabled(env),
    gate_env: DUAL_CONSENSUS_GATE_ENV,
    agents: DUAL_CONSENSUS_AGENTS.map(agent => ({ agent, enabled: isTelegramAgentEnabled(agent, env) })),
  };
}

// `/both <task>` / `/dual <task>` explicit form; exact names only.
export function parseDualConsensusCommand(text) {
  const normalized = String(text ?? '')
    .replace(/[​-‏‪-‮⁦-⁩﻿]/g, '')
    .trimStart()
    .replace(/^／/, '/');
  const m = normalized.match(/^\/(both|dual)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  return m ? { task: String(m[2] ?? '').trim() } : null;
}

export function consensusJobId(sessionId, agent, round) {
  return `${sessionId}:dual:${agent}:r${round}`;
}

export function parseConsensusJobId(jobId) {
  const m = String(jobId ?? '').match(/^(.+):dual:(muse|instinct):r([12])$/);
  return m ? { sessionId: m[1], agent: m[2], round: Number(m[3]) } : null;
}

const ANSWER_CONTRACT = [
  'Reply with ONLY a JSON object, no markdown fences:',
  '{"answer":"<your full answer to the user>","confidence":<0..1>,',
  '"claims":["<each factual claim you rely on>"],',
  '"uncertainties":["<anything you are unsure about>"]}',
  'Be accurate: if you do not know, say so in answer and lower confidence.',
  'Never invent facts, numbers, or sources.',
].join('\n');

export function buildConsensusTask({ agent, question, round = 1, peerAnswer = null, ownAnswer = null }) {
  const peer = agent === 'muse' ? 'Instinct' : 'Muse';
  const self = agent === 'muse' ? 'Muse' : 'Instinct';
  if (round === 1) {
    return [
      `[dual-consensus round 1] You are ${self}. The owner asked the Telegram bot a question.`,
      `${peer} is answering the SAME question independently in parallel; you cannot see their answer yet.`,
      'Answer on your own merits so agreement between you is meaningful.',
      '', `Question:\n${question}`, '', ANSWER_CONTRACT,
    ].join('\n');
  }
  return [
    `[dual-consensus round 2 — peer review] You are ${self}. You and ${peer} answered independently and DISAGREED.`,
    'Review both answers, check the facts again, then confirm or revise yours.',
    'Agreeing just to agree is forbidden: if the peer is wrong, keep your answer and say why in uncertainties.',
    '', `Question:\n${question}`,
    '', `Your round-1 answer:\n${ownAnswer ?? ''}`,
    '', `${peer} round-1 answer:\n${peerAnswer ?? ''}`,
    '', ANSWER_CONTRACT,
  ].join('\n');
}

// Structured vote parsing. Plain-text output is accepted as an answer but
// carries no confidence/claims, so it can never auto-agree on similarity
// alone below the stricter plain-text bar in evaluateConsensus.
export function parseConsensusVote(output) {
  const raw = typeof output === 'string' ? output.trim() : '';
  if (!raw) return { ok: false, reason: 'empty_output' };
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const parsed = JSON.parse(unfenced);
    if (parsed && typeof parsed === 'object' && typeof parsed.answer === 'string' && parsed.answer.trim()) {
      const confidence = Number(parsed.confidence);
      return {
        ok: true, structured: true,
        answer: parsed.answer.trim().slice(0, 8000),
        confidence: Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : null,
        claims: Array.isArray(parsed.claims) ? parsed.claims.filter(c => typeof c === 'string').slice(0, 20) : [],
        uncertainties: Array.isArray(parsed.uncertainties) ? parsed.uncertainties.filter(c => typeof c === 'string').slice(0, 20) : [],
      };
    }
  } catch { /* plain text below */ }
  return { ok: true, structured: false, answer: raw.slice(0, 8000), confidence: null, claims: [], uncertainties: [] };
}

function tokens(text) {
  return new Set(String(text ?? '').toLowerCase()
    .replace(/[^\p{L}\p{N}.%]+/gu, ' ').split(/\s+/).filter(t => t.length > 2));
}

export function answerSimilarity(a, b) {
  const ta = tokens(a); const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

function numbersIn(text) {
  return [...String(text ?? '').matchAll(/\d+(?:\.\d+)?%?/g)].map(m => m[0]);
}

// Numeric claims are where silent disagreement hurts most: if both answers
// state numbers and the sets differ, that is disagreement regardless of
// prose similarity.
export function numericConflict(a, b) {
  const na = new Set(numbersIn(a)); const nb = new Set(numbersIn(b));
  if (!na.size || !nb.size) return false;
  for (const n of na) if (!nb.has(n)) return true;
  for (const n of nb) if (!na.has(n)) return true;
  return false;
}

export function evaluateConsensus(museVote, instinctVote) {
  if (!museVote?.ok || !instinctVote?.ok) return { agreed: false, reason: 'missing_vote' };
  const similarity = answerSimilarity(museVote.answer, instinctVote.answer);
  if (numericConflict(museVote.answer, instinctVote.answer)) {
    return { agreed: false, reason: 'numeric_conflict', similarity };
  }
  const bothStructured = museVote.structured && instinctVote.structured;
  const bar = bothStructured ? CONSENSUS_AGREEMENT_THRESHOLD : 0.8;
  if (similarity < bar) return { agreed: false, reason: 'low_similarity', similarity };
  const confidences = [museVote.confidence, instinctVote.confidence].filter(c => c != null);
  if (confidences.length && Math.min(...confidences) < 0.4) {
    return { agreed: false, reason: 'low_confidence', similarity };
  }
  return { agreed: true, reason: 'agreement', similarity };
}

export function consensusFinalText({ museVote, instinctVote, evaluation, round }) {
  const winner = (instinctVote.confidence ?? 0) > (museVote.confidence ?? 0) ? instinctVote : museVote;
  const uncertainties = [...new Set([...(museVote.uncertainties ?? []), ...(instinctVote.uncertainties ?? [])])];
  return [
    winner.answer,
    '',
    `— Muse + Instinct متفقين (جولة ${round}، تشابه ${Math.round((evaluation.similarity ?? 0) * 100)}٪).`,
    ...(uncertainties.length ? [`نقاط عدم يقين: ${uncertainties.join('؛ ')}`] : []),
  ].join('\n');
}

export function consensusDisagreementText({ museVote, instinctVote, evaluation }) {
  return [
    'Muse وInstinct اختلفوا بعد جولتين، فمش هخترع اتفاق مش موجود:',
    '',
    `رأي Muse:\n${museVote.answer}`,
    '',
    `رأي Instinct:\n${instinctVote.answer}`,
    '',
    `سبب عدم الاتفاق: ${evaluation.reason}. اختار أو اسأل سؤال أوضح وأعيد المحاولة.`,
  ].join('\n');
}

export function consensusSingleAgentText({ agent, vote, failedAgent }) {
  const self = agent === 'muse' ? 'Muse' : 'Instinct';
  const other = failedAgent === 'muse' ? 'Muse' : 'Instinct';
  return [
    vote.answer,
    '',
    `— رد ${self} بس: ${other} مكمّلش، فده مش اتفاق ثنائي ومش متتحقق منه من الطرفين.`,
  ].join('\n');
}

export function consensusFailedText() {
  return 'Muse وInstinct الاتنين مكمّلوش الرد، فمفيش إجابة موثوقة دلوقتي. جرّب تاني بعد شوية — مش هبعت رد من نموذج تاني باسمهم.';
}
