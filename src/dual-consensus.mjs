// Multi-agent (Muse + Instinct [+ dot] [+ ChatGPT]) real-time consensus
// for Telegram. Dual is the base; dot joins as trio and ChatGPT as quad
// only when their own exact-'1' gate pairs are set (see below).
//
// Khaled's system: as soon as a question arrives at the bot, ALL enabled
// participants are connected at the same time, agree in real time, and
// answer accurately. Implemented honestly:
//  - Round 1: independent parallel handoffs (nobody sees another's answer
//    first, so agreement means something), fallback:false — the mesh
//    never impersonates any participant, ChatGPT included.
//  - Deterministic agreement check (token similarity + numeric-claim
//    parity + structured confidence), pairwise. A pairwise-agreeing
//    clique larger than half the participants is a majority decision;
//    dissenting views are shown labeled, never hidden or merged. An
//    early majority that pending votes cannot overturn decides at once,
//    with pending/failed participants named.
//  - No majority -> exactly one peer-review escalation round where each
//    participant sees every round-1 answer and must confirm or revise.
//  - Still no majority -> honest all-views reply. Consensus is never
//    fabricated; a single surviving agent is labeled single-agent.
// Fail-closed gates, exact '1' only, all default-off:
// DUAL_CONSENSUS_ENABLED AND MUSE_ENABLED AND INSTINCT_ENABLED, plus
// DOT_CONSENSUS_ENABLED AND DOT_ENABLED for dot, plus
// CHATGPT_CONSENSUS_ENABLED AND CHATGPT_ENABLED for ChatGPT. Nothing
// here deploys or enables anything; enabling requires proof each
// participant completes handoffs as itself (provider === target_agent).

import { commandSuffixAllowed, isTelegramAgentEnabled } from './telegram-agents.mjs';
import { labelAgentReply } from './telegram-agents.mjs';

export const DUAL_CONSENSUS_AGENTS = Object.freeze(['muse', 'instinct']);
export const CONSENSUS_AGENTS = Object.freeze(['muse', 'instinct', 'dot', 'chatgpt']);
// C15: independence groups mirror registry/agents.json — dot and
// ChatGPT share the OpenAI upstream family and are NOT two
// independent minds. Reporting counts groups alongside names so a
// quad is never presented as four independent votes. (Quorum
// decision math unchanged this wave; see remainder report.)
export const CONSENSUS_INDEPENDENCE_GROUPS = Object.freeze({
  muse: 'muse', instinct: 'instinct', dot: 'openai-family', chatgpt: 'openai-family',
});
export function independenceGroupCount(agents = []) {
  return new Set(agents.map(a => CONSENSUS_INDEPENDENCE_GROUPS[a] ?? String(a))).size;
}
export const CONSENSUS_DISPLAY_NAMES = Object.freeze({
  muse: 'Muse', instinct: 'Instinct', dot: 'dot', chatgpt: 'ChatGPT',
});
export const DUAL_CONSENSUS_GATE_ENV = 'DUAL_CONSENSUS_ENABLED';
export const CONSENSUS_AGREEMENT_THRESHOLD = 0.55;
export const CONSENSUS_MAX_ROUNDS = 2;
// P1 consensus deadline: a session that is still waiting for votes
// 30 minutes after its last update is decided with the votes it has
// (pending = not completed, honestly named). Enforced at vote time
// (recordConsensusVote) and, for fully silent sessions, by the DO
// alarm sweep (sweepExpiredConsensusSessions in worker.mjs).
export const CONSENSUS_DEADLINE_MS = 30 * 60 * 1000;
export function consensusDeadlineExpired(row, nowMs = Date.now(), deadlineMs = CONSENSUS_DEADLINE_MS) {
  const base = Number(row?.updated_at ?? row?.created_at);
  return Number.isFinite(base) && base > 0 && nowMs - base >= deadlineMs;
}

// Optional participants: BOTH the consensus opt-in and the agent's own
// enable gate must be exact '1'. dot reuses its Telegram handoff gate;
// ChatGPT is consensus-only (no /chatgpt command) with its own pair.
const OPTIONAL_PARTICIPANT_GATES = Object.freeze({
  dot: Object.freeze(['DOT_CONSENSUS_ENABLED', 'DOT_ENABLED']),
  chatgpt: Object.freeze(['CHATGPT_CONSENSUS_ENABLED', 'CHATGPT_ENABLED']),
});

export function isDualConsensusEnabled(env) {
  if (!env || typeof env !== 'object') return false;
  return env[DUAL_CONSENSUS_GATE_ENV] === '1'
    && DUAL_CONSENSUS_AGENTS.every(agent => isTelegramAgentEnabled(agent, env));
}

export function isConsensusParticipantEnabled(agent, env) {
  if (!env || typeof env !== 'object') return false;
  if (DUAL_CONSENSUS_AGENTS.includes(agent)) return isDualConsensusEnabled(env);
  const gates = OPTIONAL_PARTICIPANT_GATES[agent];
  return Boolean(gates) && isDualConsensusEnabled(env)
    && gates.every(name => env[name] === '1');
}

// Participants for an unnamed//dual question under the current gates:
// [] when dual consensus is off (callers keep their existing route),
// otherwise dual, trio (+dot), or quad (+dot+ChatGPT; ChatGPT can join
// without dot, giving muse+instinct+chatgpt).
export function consensusParticipants(env) {
  if (!isDualConsensusEnabled(env)) return [];
  return CONSENSUS_AGENTS.filter(agent => isConsensusParticipantEnabled(agent, env));
}

export const CONSENSUS_MODES = Object.freeze({
  dual: DUAL_CONSENSUS_AGENTS,
  trio: Object.freeze(['muse', 'instinct', 'dot']),
  quad: CONSENSUS_AGENTS,
});

// Explicit /trio and /quad never silently degrade to fewer participants:
// every named participant's gates must be exact '1'.
export function isConsensusModeEnabled(mode, env) {
  const required = CONSENSUS_MODES[mode];
  if (!required || !isDualConsensusEnabled(env)) return false;
  return required.every(agent => isConsensusParticipantEnabled(agent, env));
}

export function dualConsensusStatus(env) {
  return {
    enabled: isDualConsensusEnabled(env),
    gate_env: DUAL_CONSENSUS_GATE_ENV,
    participants: consensusParticipants(env),
    participant_independence_groups: independenceGroupCount(consensusParticipants(env)),
    modes: Object.fromEntries(Object.keys(CONSENSUS_MODES).map(mode => [mode, isConsensusModeEnabled(mode, env)])),
    agents: CONSENSUS_AGENTS.map(agent => ({ agent, enabled: isConsensusParticipantEnabled(agent, env) })),
  };
}

function normalizeCommandText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
}

// `/dual|/both|/trio|/quad <task>` explicit forms; exact names only.
export function parseConsensusCommand(text, expectedBotUsername) {
  const m = normalizeCommandText(text).match(/^\/(dual|both|trio|quad)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!m || !commandSuffixAllowed(m[2], expectedBotUsername)) return null;
  const word = m[1].toLowerCase();
  return { mode: word === 'both' ? 'dual' : word, word, task: String(m[3] ?? '').trim() };
}

// Resolve effective participant roster and honest notice for a parsed
// consensus command:
// - `/both`: fixed 2-participant ['muse', 'instinct'] consensus; emits an
//   explicit notice if env trio/quad consensus gates are also enabled.
// - `/dual`: generic env-rostered consensus alias; uses
//   consensusParticipants(env) when dual consensus is enabled so env
//   overrides (DOT_CONSENSUS_ENABLED / CHATGPT_CONSENSUS_ENABLED) are
//   never silently dropped.
// - `/trio` / `/quad`: fixed 3 / 4 participants; `/trio` emits an explicit
//   notice if quad consensus gates are also enabled.
export function resolveConsensusCommandRoster(dualCommand, env) {
  const mode = dualCommand?.mode;
  const word = dualCommand?.word ?? mode;
  const fixed = [...(CONSENSUS_MODES[mode] ?? DUAL_CONSENSUS_AGENTS)];
  const envRoster = consensusParticipants(env);
  if (word === 'dual') {
    return { participants: envRoster.length >= 2 ? envRoster : fixed, note: '' };
  }
  const hasExtra = envRoster.some(agent => !fixed.includes(agent));
  const note = hasExtra && (word === 'both' || word === 'trio')
    ? `Note: /${word} fixes participants to [${fixed.join(', ')}] even though ${word === 'both' ? 'trio/quad' : 'quad'} consensus gates are enabled; use ${word === 'both' ? '/trio or /quad' : '/quad'} for expanded rosters.`
    : '';
  return { participants: fixed, note };
}

export function parseDualConsensusCommand(text, expectedBotUsername) {
  const parsed = parseConsensusCommand(text, expectedBotUsername);
  return parsed && parsed.mode === 'dual' ? { task: parsed.task } : null;
}

export function consensusJobId(sessionId, agent, round) {
  return `${sessionId}:dual:${agent}:r${round}`;
}

export function parseConsensusJobId(jobId) {
  const m = String(jobId ?? '').match(/^(.+):dual:(muse|instinct|dot|chatgpt):r([12])$/);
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

export function consensusDisplayName(agent) {
  return CONSENSUS_DISPLAY_NAMES[agent] ?? String(agent ?? '');
}

export function consensusLaneParticipants(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'consensus') return [...CONSENSUS_AGENTS];
  const parts = raw.split('+').map(s => s.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const unique = [...new Set(parts)];
  return unique.length === parts.length && unique.every(p => CONSENSUS_AGENTS.includes(p)) ? unique : null;
}

export function consensusAllowedAuthorTags(value) {
  const parts = consensusLaneParticipants(value);
  return parts ? [...parts.map(a => CONSENSUS_DISPLAY_NAMES[a]), 'Consensus'] : null;
}

export function extractRound1DispatchContext(payloads = [], replyTarget = null) {
  const ctx = {};
  for (const p of payloads) {
    if (!p || typeof p !== 'object') continue;
    if (ctx.chat_id == null && p.chat_id != null) ctx.chat_id = p.chat_id;
    if (ctx.user_id == null && p.user_id != null) ctx.user_id = p.user_id;
    if (ctx.message_id == null && p.message_id != null) ctx.message_id = p.message_id;
    if (!ctx.media && p.media && typeof p.media === 'object') ctx.media = p.media;
  }
  if ((ctx.chat_id == null || ctx.message_id == null) && typeof replyTarget === 'string') {
    const m = replyTarget.match(/^telegram:(-?\d+)(?::(\d+))?/i);
    if (m) {
      if (ctx.chat_id == null) ctx.chat_id = m[1];
      if (ctx.message_id == null && m[2]) ctx.message_id = Number(m[2]);
    }
  }
  return ctx;
}

export function buildConsensusTask({ agent, question, round = 1, peerAnswer = null, peerAnswers = null, ownAnswer = null, participants = DUAL_CONSENSUS_AGENTS }) {
  const self = consensusDisplayName(agent);
  const peers = participants.filter(a => a !== agent);
  const peerNames = peers.map(consensusDisplayName).join(' + ');
  if (round === 1) {
    return [
      `[consensus round 1] You are ${self}. The owner asked the Telegram bot a question.`,
      `${peerNames} ${peers.length === 1 ? 'is' : 'are'} answering the SAME question independently in parallel; you cannot see their answers yet.`,
      'Answer on your own merits so agreement between you is meaningful.',
      '', `Question:\n${question}`, '', ANSWER_CONTRACT,
    ].join('\n');
  }
  const peerBlocks = peerAnswers && typeof peerAnswers === 'object'
    ? peers.filter(a => peerAnswers[a] != null).map(a => `${consensusDisplayName(a)} round-1 answer:\n${peerAnswers[a]}`)
    : (peerAnswer != null ? [`${peerNames} round-1 answer:\n${peerAnswer}`] : []);
  return [
    `[consensus round 2 — peer review] You are ${self}. The participants (${participants.map(consensusDisplayName).join(' + ')}) answered independently and reached NO majority.`,
    'Review every answer, check the facts again, then confirm or revise yours.',
    'Agreeing just to agree is forbidden: if a peer is wrong, keep your answer and say why in uncertainties.',
    '', `Question:\n${question}`,
    '', `Your round-1 answer:\n${ownAnswer ?? ''}`,
    ...peerBlocks.flatMap(block => ['', block]),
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
      const rawConf = parsed.confidence;
      const confidence = (typeof rawConf === 'number' || (typeof rawConf === 'string' && rawConf.trim() !== '')) ? Number(rawConf) : NaN;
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

// External-review P0 (2026-12-13): token similarity must never certify
// a contradiction. Negation words (incl. 2-letter Arabic لا/لم/لن) and
// signed/unit-bearing numbers are compared as hard vetoes BEFORE the
// similarity bar; similarity only measures wording overlap.
export function normalizeDigits(text) {
  return String(text ?? '')
    .replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
    .replace(/\u066B/g, '.')
    .replace(/\u066C/g, '')
    .replace(/[\u2212\u2013\u2014]/g, '-')
    .replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/g, '$1');
}
// Phase0 selective: Arabic orthographic normalization so negation /
// antonym matching is not defeated by diacritics, tatweel, or
// إ/أ/آ, ة/ه, ى/ي spelling variants. Scoped-negation semantics
// (wave4) are preserved; only the word inventory widens.
export function normalizeArabic(text) {
  return String(text ?? '')
    .replace(/\u0640/g, '')
    .replace(/[\u064B-\u065F\u0670]/g, '')
    .replace(/[إأآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
}
const ARABIC_NEG_STEMS = ['لا','لم','لن','ليس','ليست','ليسوا','غير','مش','موش','مفيش','مافيش','بدون','بلا','ممنوع','مستحيل','ابدا','كلا'];
const NEGATION_RE = /(?:^|[^\p{L}])([وفبل]?(?:لا|لم|لن|ليس|ليست|ليسوا|غير|مش|موش|مفيش|مافيش|بدون|بلا|ممنوع|مستحيل|ابدا|كلا)|not|no|never|cannot|can't|won't|doesn't|don't|isn't|aren't|without)(?=$|[^\p{L}])/giu;
export function negationCount(text) {
  return [...normalizeArabic(normalizeDigits(text)).toLowerCase().matchAll(NEGATION_RE)].length;
}
const NEGATION_WORDS = new Set([...ARABIC_NEG_STEMS,'not','no','never','cannot',"can't","won't","doesn't","don't","isn't","aren't",'without']);
function isNegationWord(w) {
  return NEGATION_WORDS.has(w) || (w.length >= 3 && /^[وفبل]/.test(w) && ARABIC_NEG_STEMS.includes(w.slice(1)));
}
// Scoped negation (residual of presence-only veto): a conflict is a
// token one side negates (within 3 words after a negation word, same
// clause) that the other side asserts un-negated — or vice versa.
// Both sides negating different things, or the same thing, is not a
// contradiction; presence asymmetry alone no longer vetoes paraphrase
// like "not unsafe" vs "safe" (antonym veto still applies there).
export function negationScopes(text) {
  const words = normalizeArabic(normalizeDigits(text)).toLowerCase()
    .replace(/[^\p{L}\p{N}'’]+/gu, ' ').split(/\s+/).filter(Boolean);
  const STOP = new Set(['the','a','an','and','or','is','are','was','were','in','on','of','to','في','من','إلى','على','أن','ما']);
  const negated = new Set(); const asserted = new Set();
  let scope = 0;
  for (const w of words) {
    if (isNegationWord(w)) { scope = 2; continue; }
    if (['and','or','but','و','لكن','ثم'].includes(w)) { scope = 0; continue; } // clause break ends negation scope
    if (STOP.has(w)) continue;
    if (scope > 0) { negated.add(w); scope--; } else asserted.add(w);
  }
  for (const w of negated) asserted.delete(w);
  return { negated, asserted };
}
export function negationConflict(a, b) {
  const sa = negationScopes(a); const sb = negationScopes(b);
  for (const w of sa.negated) if (sb.asserted.has(w)) return true;
  for (const w of sb.negated) if (sa.asserted.has(w)) return true;
  // Bare negation with no scoped token (e.g. answer is just "no")
  // vs an affirmative answer remains a conflict.
  const bareA = negationCount(a) > 0 && sa.negated.size === 0;
  const bareB = negationCount(b) > 0 && sb.negated.size === 0;
  return bareA !== bareB && (bareA ? sb.asserted.size > 0 : sa.asserted.size > 0);
}

// Antonym contradiction in long near-identical text: similarity alone
// would certify "the valve is safe to open" vs "the valve is unsafe
// to open". Veto only asymmetric presence (one side has A without B,
// the other B without A) so texts discussing both sides still agree.
const ANTONYM_PAIRS = [
  ['safe', 'unsafe'], ['increase', 'decrease'], ['increases', 'decreases'],
  ['rise', 'fall'], ['rises', 'falls'], ['open', 'closed'],
  ['enable', 'disable'], ['enabled', 'disabled'], ['allow', 'deny'],
  ['allowed', 'denied'], ['pass', 'fail'], ['passed', 'failed'],
  ['success', 'failure'], ['above', 'below'], ['higher', 'lower'],
  ['آمن', 'خطر'], ['زيادة', 'نقصان'], ['يزيد', 'ينقص'],
  ['مفتوح', 'مغلق'], ['يسمح', 'يمنع'], ['نجاح', 'فشل'],
  ['يرتفع', 'ينخفض'], ['أعلى', 'أدنى'],
];
function wordSet(text) {
  return new Set(normalizeArabic(normalizeDigits(text)).toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').split(/\s+/).filter(Boolean));
}
export function antonymConflict(a, b) {
  const wa = wordSet(a); const wb = wordSet(b);
  return ANTONYM_PAIRS.some(([x, y]) =>
    (wa.has(x) && !wa.has(y) && wb.has(y) && !wb.has(x)) ||
    (wa.has(y) && !wa.has(x) && wb.has(x) && !wb.has(y)));
}
function tokens(text) {
  return new Set(normalizeArabic(normalizeDigits(text)).toLowerCase()
    .replace(/[^\p{L}\p{N}.%+-]+/gu, ' ').split(/\s+/)
    .filter(t => t.length > 2 || isNegationWord(t) || ['لا', 'لم', 'لن', 'no'].includes(t)));
}

export function answerSimilarity(a, b) {
  const ta = tokens(a); const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared++;
  return shared / Math.max(ta.size, tb.size);
}

// Signed numbers with optional unit, canonicalized per dimension so
// 1 bar == 100 kPa but 5 bar != 5 kPa, -10 != 10, Arabic-Indic digits
// count, and ORDER is preserved (5,8 swapped to 8,5 is a conflict:
// assignment of values to variables matters; a false disagreement is
// safe, a false agreement is not).
const UNIT_TABLE = [
  [/^(?:bar|بار)$/i, 'pressure', v => v * 100000],
  [/^(?:kpa|كيلوباسكال)$/i, 'pressure', v => v * 1000],
  [/^(?:mpa)$/i, 'pressure', v => v * 1e6],
  [/^(?:pa|باسكال)$/i, 'pressure', v => v],
  [/^(?:psi)$/i, 'pressure', v => v * 6894.757],
  [/^(?:atm)$/i, 'pressure', v => v * 101325],
  [/^(?:°c|celsius|درجة\s*مئوية|مئوية)$/i, 'temperature', v => v],
  [/^(?:°f|fahrenheit)$/i, 'temperature', v => (v - 32) * 5 / 9],
  [/^(?:k|kelvin|كلفن)$/i, 'temperature', v => v - 273.15],
  [/^(?:kg|كيلوغرام|كيلوجرام)$/i, 'mass', v => v * 1000],
  [/^(?:g|gram|grams|غرام|جرام)$/i, 'mass', v => v],
  [/^(?:mg|ملغم|مليغرام)$/i, 'mass', v => v / 1000],
  [/^(?:l|liter|liters|لتر)$/i, 'volume', v => v],
  [/^(?:ml|مل|مليلتر)$/i, 'volume', v => v / 1000],
  [/^(?:m3|m³|متر\s*مكعب)$/i, 'volume', v => v * 1000],
  [/^(?:km|كيلومتر)$/i, 'length', v => v * 1000],
  [/^(?:m|meter|meters|متر)$/i, 'length', v => v],
  [/^(?:cm|سم|سنتيمتر)$/i, 'length', v => v / 100],
  [/^(?:mm|مم|مليمتر)$/i, 'length', v => v / 1000],
  [/^(?:%|٪|percent|بالمئة|في\s*المئة)$/i, 'percent', v => v],
  [/^(?:mg\/l|ملغم\/لتر)$/i, 'concentration', v => v],
  [/^(?:g\/l)$/i, 'concentration', v => v * 1000],
  [/^(?:kj\/mol)$/i, 'molar_energy', v => v * 1000],
  [/^(?:j\/mol)$/i, 'molar_energy', v => v],
  [/^(?:kcal\/mol)$/i, 'molar_energy', v => v * 4184],
  [/^(?:cal\/mol)$/i, 'molar_energy', v => v * 4.184],
  [/^(?:kg\/h)$/i, 'mass_flow', v => v * 1000 / 3600],
  [/^(?:g\/h)$/i, 'mass_flow', v => v / 3600],
  [/^(?:kg\/s)$/i, 'mass_flow', v => v * 1000],
  [/^(?:g\/s)$/i, 'mass_flow', v => v],
  [/^(?:m3\/h|m³\/h)$/i, 'volumetric_flow', v => v * 1000 / 3600],
  [/^(?:l\/h)$/i, 'volumetric_flow', v => v / 3600],
  [/^(?:l\/min)$/i, 'volumetric_flow', v => v / 60],
  [/^(?:l\/s)$/i, 'volumetric_flow', v => v],
];
const NUMBER_RE = /([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(?:(kcal\/mol|kj\/mol|cal\/mol|j\/mol|m3\/h|m³\/h|kg\/h|kg\/s|l\/min|g\/h|g\/s|l\/h|l\/s|mg\/l|g\/l|°[CF]|m3|m³|kpa|mpa|bar|psi|atm|pa|kg|mg|ml|km|cm|mm|celsius|fahrenheit|kelvin|percent|درجة\s*مئوية|كيلوباسكال|كيلوغرام|كيلوجرام|مليغرام|ملغم\/لتر|بالمئة|في\s*المئة|باسكال|مئوية|كلفن|غرام|جرام|لتر|متر|كيلومتر|سنتيمتر|مليمتر|ملغم|مل|سم|مم|بار|٪|%|[a-zA-Z]+(?:\/[a-zA-Z0-9³]+)?)(?=$|[^\p{L}\p{N}\/]))?/giu;
export function numericClaims(text) {
  const out = [];
  for (const m of normalizeDigits(text).matchAll(NUMBER_RE)) {
    const value = Number(m[1]);
    if (!Number.isFinite(value)) continue;
    const unit = (m[2] ?? '').trim();
    let dimension = 'unitless'; let canonical = value;
    if (unit) {
      const row = UNIT_TABLE.find(([re]) => re.test(unit));
      if (row) { dimension = row[1]; canonical = row[2](value); }
      else dimension = `unit:${unit.toLowerCase()}`;
    }
    out.push({ value, unit: unit || null, dimension, canonical });
  }
  return out;
}
export function numericConflict(a, b) {
  const na = numericClaims(a); const nb = numericClaims(b);
  if (!na.length || !nb.length) return false;
  if (na.length !== nb.length) return true;
  return na.some((x, i) => {
    const y = nb[i];
    if (x.dimension !== y.dimension) return true;
    const scale = Math.max(1, Math.abs(x.canonical), Math.abs(y.canonical));
    return Math.abs(x.canonical - y.canonical) / scale > 1e-9;
  });
}

export function evaluateConsensus(aVote, bVote) {
  if (!aVote?.ok || !bVote?.ok) return { agreed: false, reason: 'missing_vote' };
  const similarity = answerSimilarity(aVote.answer, bVote.answer);
  const aText = [aVote.answer, ...(aVote.claims ?? [])].join('\n');
  const bText = [bVote.answer, ...(bVote.claims ?? [])].join('\n');
  if (negationConflict(aText, bText)) {
    return { agreed: false, reason: 'negation_conflict', similarity };
  }
  if (antonymConflict(aText, bText)) {
    return { agreed: false, reason: 'antonym_conflict', similarity };
  }
  if (numericConflict(aText, bText)) {
    return { agreed: false, reason: 'numeric_conflict', similarity };
  }
  const bothStructured = aVote.structured && bVote.structured;
  const bar = bothStructured ? CONSENSUS_AGREEMENT_THRESHOLD : 0.8;
  if (similarity < bar) return { agreed: false, reason: 'low_similarity', similarity };
  const effConf = v => (Number.isFinite(v?.confidence) ? v.confidence : (v?.structured ? 0 : null));
  const confidences = [effConf(aVote), effConf(bVote)].filter(c => c != null);
  if (confidences.length && Math.min(...confidences) < 0.4) {
    return { agreed: false, reason: 'low_confidence', similarity };
  }
  return { agreed: true, reason: 'agreement', similarity };
}

// Majority evaluation over structured votes. votes: {agent: vote} for the
// participants who have voted this round (failed votes have ok:false);
// participants is the full expected set. The winning bloc is the largest
// pairwise-agreeing clique (ties: higher total confidence, then
// participant order); it decides only when larger than half the
// participants, so 2/3 and 3/4 decide, 2/4 never does. Dissenting ok
// votes, failed, and still-pending participants are all reported.
export function evaluateMultiConsensus(votes = {}, participants = DUAL_CONSENSUS_AGENTS) {
  const expected = [...new Set((Array.isArray(participants) ? participants : []).filter(Boolean))];
  const okAgents = expected.filter(a => votes[a]?.ok);
  const failed = expected.filter(a => votes[a] && !votes[a].ok);
  const pending = expected.filter(a => !votes[a]);
  const majorityNeeded = Math.floor(expected.length / 2) + 1;
  let best = [];
  let bestScore = null;
  const subsets = [];
  for (let mask = 0; mask < (1 << okAgents.length); mask++) {
    const subset = okAgents.filter((_, i) => mask & (1 << i));
    if (subset.length >= 2) subsets.push(subset);
  }
  for (const subset of subsets) {
    let clique = true;
    let similaritySum = 0;
    let pairs = 0;
    for (let i = 0; i < subset.length && clique; i++) {
      for (let j = i + 1; j < subset.length; j++) {
        const ev = evaluateConsensus(votes[subset[i]], votes[subset[j]]);
        if (!ev.agreed) { clique = false; break; }
        similaritySum += ev.similarity ?? 0;
        pairs++;
      }
    }
    if (!clique) continue;
    const confidence = subset.reduce((sum, a) => sum + (votes[a].confidence ?? 0), 0);
    const score = [subset.length, confidence];
    if (!bestScore || score[0] > bestScore[0] || (score[0] === bestScore[0] && score[1] > bestScore[1])) {
      best = subset;
      bestScore = score;
      best.similarity = pairs ? similaritySum / pairs : null;
    }
  }
  const agreed = best.length >= majorityNeeded;
  return {
    agreed,
    reason: agreed
      ? (best.length === expected.length ? 'unanimous_agreement' : 'majority_agreement')
      : (okAgents.length < 2 ? 'insufficient_votes' : 'no_majority'),
    majority: agreed ? [...best] : [],
    bloc: [...best],
    dissent: okAgents.filter(a => !best.includes(a)),
    failed,
    pending,
    ok_agents: okAgents,
    majority_needed: majorityNeeded,
    independence_groups: independenceGroupCount(expected),
    majority_independence_groups: independenceGroupCount(best),
    similarity: best.similarity ?? null,
  };
}

function namesOf(agents) {
  return agents.map(consensusDisplayName).join(' + ');
}

function normalizeVotesArg({ votes, museVote, instinctVote }) {
  if (votes && typeof votes === 'object') return votes;
  const out = {};
  if (museVote) out.muse = museVote;
  if (instinctVote) out.instinct = instinctVote;
  return out;
}

export function consensusFinalText({ votes, museVote, instinctVote, evaluation, round, participants = DUAL_CONSENSUS_AGENTS }) {
  const byAgent = normalizeVotesArg({ votes, museVote, instinctVote });
  const majority = evaluation?.majority?.length ? evaluation.majority : Object.keys(byAgent).filter(a => byAgent[a]?.ok);
  const winnerAgent = [...majority].sort((a, b) => (byAgent[b]?.confidence ?? 0) - (byAgent[a]?.confidence ?? 0))[0];
  const winner = byAgent[winnerAgent];
  const uncertainties = [...new Set(majority.flatMap(a => byAgent[a]?.uncertainties ?? []))];
  const dissent = evaluation?.dissent ?? [];
  const notVoted = [...(evaluation?.failed ?? []), ...(evaluation?.pending ?? [])];
  return [
    labelAgentReply(winnerAgent, winner.answer),
    '',
    `— ${namesOf(majority)} متفقين (أغلبية ${majority.length}/${participants.length}، جولة ${round}، تشابه ${Math.round((evaluation.similarity ?? 0) * 100)}٪).`,
    ...dissent.flatMap(a => ['', `رأي مخالف — ${consensusDisplayName(a)}:\n${labelAgentReply(a, byAgent[a].answer)}`]),
    ...(notVoted.length ? [`لسه مصوّتش/مكمّلش وقت القرار: ${namesOf(notVoted)}.`] : []),
    ...(uncertainties.length ? [`نقاط عدم يقين: ${uncertainties.join('؛ ')}`] : []),
  ].join('\n');
}

export function consensusDisagreementText({ votes, museVote, instinctVote, evaluation, participants = DUAL_CONSENSUS_AGENTS }) {
  const byAgent = normalizeVotesArg({ votes, museVote, instinctVote });
  const okAgents = participants.filter(a => byAgent[a]?.ok);
  const failed = participants.filter(a => byAgent[a] && !byAgent[a].ok);
  return [
    `${namesOf(participants)} اختلفوا بعد جولتين ومفيش أغلبية، فمش هخترع اتفاق مش موجود:`,
    ...okAgents.flatMap(a => ['', `رأي ${consensusDisplayName(a)}:\n${labelAgentReply(a, byAgent[a].answer)}`]),
    ...(failed.length ? ['', `مكمّلش: ${namesOf(failed)}.`] : []),
    '',
    `سبب عدم الاتفاق: ${evaluation.reason}. اختار أو اسأل سؤال أوضح وأعيد المحاولة.`,
  ].join('\n');
}

export function consensusSingleAgentText({ agent, vote, failedAgent, failedAgents = null, participants = DUAL_CONSENSUS_AGENTS }) {
  const others = failedAgents ?? (failedAgent ? [failedAgent] : participants.filter(a => a !== agent));
  const kind = participants.length === 2 ? 'ثنائي' : 'جماعي';
  return [
    labelAgentReply(agent, vote.answer),
    '',
    `— رد ${consensusDisplayName(agent)} بس: ${namesOf(others)} مكمّلش، فده مش اتفاق ${kind} ومش متتحقق منه من الباقيين.`,
  ].join('\n');
}

export function consensusFailedText(participants = DUAL_CONSENSUS_AGENTS) {
  return `${namesOf(participants)} كلهم مكمّلوش الرد، فمفيش إجابة موثوقة دلوقتي. جرّب تاني بعد شوية — مش هبعت رد من نموذج تاني باسمهم.`;
}
