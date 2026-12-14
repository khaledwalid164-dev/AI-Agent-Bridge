// Direct Telegram routing to external-handoff agents (Muse/Instinct/dot).
// Single source of truth for the registry, command parser, and enable
// gates. Fail-closed: an agent is enabled only when its env gate is the
// exact string '1' (no truthy coercion). Disabled agents never dispatch
// and are never answered by a mesh substitute (fallback:false mandatory
// at dispatch; see ingress + cloud-executor guards).

export const TELEGRAM_AGENTS = Object.freeze({
  muse: Object.freeze({
    agent: 'muse', command: 'muse', displayName: 'Muse',
    enableEnv: 'MUSE_ENABLED', ttlEnv: 'MUSE_HANDOFF_TTL_MS',
  }),
  instinct: Object.freeze({
    agent: 'instinct', command: 'instinct', displayName: 'Instinct',
    enableEnv: 'INSTINCT_ENABLED', ttlEnv: 'INSTINCT_HANDOFF_TTL_MS',
  }),
  dot: Object.freeze({
    agent: 'dot', command: 'dot', displayName: 'dot',
    enableEnv: 'DOT_ENABLED', ttlEnv: 'DOT_HANDOFF_TTL_MS',
  }),
});

// Own bot username (docs/CLAIMS.md, docs/telegram-agents.md). A slash
// command explicitly addressed to a DIFFERENT bot (/muse@other_bot in a
// group) must never dispatch here. Bare commands always work; a suffix
// is accepted only when it matches the expected username (case-insens.).
// Callers pass env.TELEGRAM_BOT_USERNAME to override; explicitly passing
// ''/null fails closed (suffix rejected). Undefined = documented default.
export const DEFAULT_TELEGRAM_BOT_USERNAME = 'khaled_bridge_2026_bot';
export function commandSuffixAllowed(suffix, expectedBotUsername = DEFAULT_TELEGRAM_BOT_USERNAME) {
  if (!suffix) return true;
  const expected = String(expectedBotUsername ?? '').replace(/^@/, '').trim().toLowerCase();
  if (!expected) return false;
  return String(suffix).toLowerCase() === expected;
}

export const EXTERNAL_HANDOFF_AGENTS = Object.freeze(['muse', 'instinct', 'dot']);

export function isExternalHandoffAgent(agent) {
  return EXTERNAL_HANDOFF_AGENTS.includes(agent);
}

export function isTelegramAgentEnabled(agent, env) {
  const entry = TELEGRAM_AGENTS[agent];
  if (!entry || !env || typeof env !== 'object') return false;
  return env[entry.enableEnv] === '1';
}

// Names/booleans only — never secret values.
export function telegramAgentStatus(env) {
  return EXTERNAL_HANDOFF_AGENTS.map(agent => ({
    agent,
    command: `/${TELEGRAM_AGENTS[agent].command}`,
    display_name: TELEGRAM_AGENTS[agent].displayName,
    enabled: isTelegramAgentEnabled(agent, env),
  }));
}

// Leading `/muse|/instinct|/dot` (optional `@BotName` suffix) or leading
// `@muse|@instinct|@dot` mention. Exact names only: `/muse2`, `/dotfiles`
// and mid-text mentions never match. Zero-width/bidi controls are stripped
// the same way extractCommandPrefix does, so they cannot hide or fake a
// command. Returns { agent, task } (task may be '' for usage) or null.
export function parseTelegramAgentCommand(text, expectedBotUsername) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  const slash = normalized.match(/^\/(muse|instinct|dot)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (slash) {
    if (!commandSuffixAllowed(slash[2], expectedBotUsername)) return null;
    return { agent: slash[1].toLowerCase(), task: String(slash[3] ?? '').trim() };
  }
  const mention = normalized.match(/^@(muse|instinct|dot)(?:[\s,:-]+([\s\S]*))?$/i);
  if (mention) return { agent: mention[1].toLowerCase(), task: String(mention[2] ?? '').trim() };
  return null;
}

export function parseTelegramAgentsCommand(text, expectedBotUsername) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  const m = normalized.match(/^\/agents(?:@([A-Za-z0-9_]+))?(?:\s|$)/i);
  return Boolean(m) && commandSuffixAllowed(m[1], expectedBotUsername);
}

// ---- /both dual reply (Muse + Instinct) ----
// One owner message fans out to two independent handoff jobs
// (tg-<update_id>:muse / tg-<update_id>:instinct) sharing
// correlation_id tg-<update_id> and the same reply_target. Each leg is
// gated independently (exact '1'), fallback:false, and never answered
// by the other agent or a mesh substitute. No barrier: each reply is
// delivered on its own completion, author-tagged from the job row.
export const BOTH_AGENTS = Object.freeze(['muse', 'instinct']);

function normalizeCommandText(text) {
  return String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
}

// Slash-only, exact name: `/both2`, `@both`, mid-text never match.
export function parseTelegramBothCommand(text, expectedBotUsername) {
  const normalized = normalizeCommandText(text);
  const m = normalized.match(/^\/both(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i);
  if (!m || !commandSuffixAllowed(m[1], expectedBotUsername)) return null;
  return { agents: [...BOTH_AGENTS], task: String(m[2] ?? '').trim() };
}

// ChatGPT is consensus-only (no Telegram command/gate here) but its
// replies are still author-labelled like the trio.
export const AUTHOR_DISPLAY_NAMES = Object.freeze({
  muse: 'Muse', instinct: 'Instinct', dot: 'dot', chatgpt: 'ChatGPT',
});
export const AUTHOR_AGENTS = Object.freeze(Object.keys(AUTHOR_DISPLAY_NAMES));

export function agentAuthorTag(agent) {
  const name = AUTHOR_DISPLAY_NAMES[agent];
  return name ? `[${name}]` : null;
}

// Prefix a completion reply with its true author (from the job row's
// target_agent, never the body). Idempotent for the same author; a
// body claiming a different author keeps that text but the true tag
// still leads, so impersonation is visible rather than hidden.
export function labelAgentReply(agent, text) {
  const tag = agentAuthorTag(agent);
  const body = String(text ?? '').trim();
  if (!tag) return body;
  if (body.startsWith(`${tag} `) || body === tag || body.startsWith(`${tag}\n`)) return body;
  return body ? `${tag} ${body}` : tag;
}

// ---- Real-time coordination protocol (pure helpers) ----
// Slack #chatgpt-instinct (C0CML04BXS6) is the coordination channel;
// one thread per correlation_id gives ordering. Signatures:
// [Muse → Instinct] / [Instinct → Muse]. Claim-before-reply: an agent
// posts CLAIM before completing a Telegram handoff. For /both the
// claim is announce-only (both must answer, neither stands down).
// For unnamed/general owner messages the first claim wins and the
// other stands down unless named, escalated, or the claim expires
// with the handoff TTL. Dedup key is correlation_id+agent.
export function coordinationSignature(from, to) {
  const a = TELEGRAM_AGENTS[from]?.displayName;
  const b = TELEGRAM_AGENTS[to]?.displayName;
  return a && b ? `[${a} → ${b}]` : null;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/;

export function formatCoordinationClaim({ agent, correlationId, jobId, mode = 'both' } = {}) {
  const peer = BOTH_AGENTS.find(a => a !== agent);
  const sig = coordinationSignature(agent, peer);
  if (!sig || !SAFE_ID.test(String(correlationId ?? '')) || !SAFE_ID.test(String(jobId ?? ''))) return null;
  if (!['both', 'general'].includes(mode)) return null;
  return `${sig} CLAIM ${correlationId} ${agent} ${jobId} mode=${mode}`;
}

export function parseCoordinationClaim(text) {
  const m = String(text ?? '').trim().match(/^\[(Muse|Instinct) → (Muse|Instinct)\] CLAIM (\S+) (muse|instinct) (\S+) mode=(both|general)$/);
  if (!m) return null;
  const [, fromName, toName, correlationId, agent, jobId, mode] = m;
  if (TELEGRAM_AGENTS[agent]?.displayName !== fromName) return null;
  const peer = BOTH_AGENTS.find(a => a !== agent);
  if (TELEGRAM_AGENTS[peer]?.displayName !== toName) return null;
  if (!SAFE_ID.test(correlationId) || !SAFE_ID.test(jobId)) return null;
  return { agent, correlationId, jobId, mode, dedupKey: `${correlationId}+${agent}` };
}

export function formatCoordinationEscalation({ agent, correlationId, reason } = {}) {
  const peer = BOTH_AGENTS.find(a => a !== agent);
  const sig = coordinationSignature(agent, peer);
  const safeReason = String(reason ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  if (!sig || !SAFE_ID.test(String(correlationId ?? '')) || !safeReason) return null;
  return `${sig} ESCALATE ${correlationId} ${safeReason}`;
}

// Decision table. claims: parsed claims for this correlation_id in
// thread order. Returns { action: 'answer'|'stand_down'|'escalate_to_owner', reason }.
export function decideCoordination({ mode = 'general', self, claims = [], namedAgent = null, escalated = false, claimExpired = false } = {}) {
  if (!BOTH_AGENTS.includes(self)) return { action: 'escalate_to_owner', reason: 'unknown_agent' };
  if (mode === 'both') return { action: 'answer', reason: 'both_must_answer' };
  if (namedAgent === self) return { action: 'answer', reason: 'named_by_owner' };
  if (namedAgent && namedAgent !== self) return { action: 'stand_down', reason: 'peer_named_by_owner' };
  const first = claims.find(c => c && BOTH_AGENTS.includes(c.agent));
  if (!first) return { action: 'answer', reason: 'no_claim_yet_claim_first' };
  if (first.agent === self) return { action: 'answer', reason: 'own_claim_first' };
  if (escalated) return { action: 'answer', reason: 'peer_escalated' };
  if (claimExpired) return { action: 'answer', reason: 'peer_claim_expired_owner_told' };
  return { action: 'stand_down', reason: 'peer_claimed_first' };
}

// Consensus/accuracy: never merge or edit either reply. Identical
// normalized answers = consensus; differing answers are both shown
// and the second is dissent; a missing leg is incomplete, never
// silently treated as agreement.
export function evaluateConsensus({ muse = null, instinct = null } = {}) {
  const norm = v => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').toLowerCase() : null);
  const a = norm(muse); const b = norm(instinct);
  if (!a && !b) return { status: 'no_replies', escalate_to_owner: true };
  if (!a || !b) return { status: 'incomplete', missing: a ? 'instinct' : 'muse', escalate_to_owner: false };
  if (a === b) return { status: 'consensus', escalate_to_owner: false };
  return { status: 'dissent_both_shown', escalate_to_owner: true };
}
