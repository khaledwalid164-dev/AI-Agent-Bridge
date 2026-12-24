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

export const STAGED_ENABLEMENT_ORDER = Object.freeze([
  Object.freeze({ stage: 1, gate: 'MUSE_ENABLED', target: 'muse', command: '/muse', requirement: 'live signed round-trip proof' }),
  Object.freeze({ stage: 2, gate: 'INSTINCT_ENABLED', target: 'instinct', command: '/instinct', requirement: 'deploy + canary round-trip proof' }),
  Object.freeze({ stage: 3, gate: 'DOT_ENABLED', target: 'dot', command: '/dot', requirement: 'live signed round-trip proof' }),
  Object.freeze({ stage: 4, gate: 'DUAL_CONSENSUS_ENABLED', target: 'muse+instinct', command: '/both, /dual', requirement: 'MUSE_ENABLED=1 + INSTINCT_ENABLED=1' }),
  Object.freeze({ stage: 5, gate: 'DOT_CONSENSUS_ENABLED', target: 'muse+instinct+dot', command: '/trio', requirement: 'DUAL_CONSENSUS_ENABLED=1 + DOT_ENABLED=1' }),
  Object.freeze({ stage: 6, gate: 'CHATGPT_ENABLED + CHATGPT_CONSENSUS_ENABLED', target: 'chatgpt', command: '/quad (consensus-only)', requirement: 'DUAL_CONSENSUS_ENABLED=1 + live proof (unproven)' }),
]);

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

// Every display name a Telegram reply may legitimately be tagged
// with (trio/quad + cloud providers). A leading tag naming any of
// these is an AUTHOR CLAIM: it is only honoured when it matches the
// trusted author from the authenticated job record; otherwise it is
// stripped, so provider/body text cannot impersonate another agent
// (previously '[ChatGPT] [Muse] fake' kept the spoofed tag, and an
// unknown-author reply kept '[Muse] fake' untouched).
export const AUTHOR_TAG_DISPLAYS = Object.freeze([
  'Muse', 'Instinct', 'dot', 'ChatGPT', 'Consensus', 'Bridge',
  'Gemini', 'Antigravity', 'Codex', 'Claude', 'DeepSeek', 'Goose',
  'Groq', 'OpenRouter', 'Cohere', 'Workers-AI', 'LLM Mesh',
]);
const AUTHOR_TAG_ALIASES = Object.freeze({
  antigravitycloud: 'antigravity', geminiapi: 'gemini',
});
function normalizeAuthorTagName(raw) {
  const flat = String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '');
  return AUTHOR_TAG_ALIASES[flat] ?? flat;
}
const KNOWN_AUTHOR_TAG_NAMES = new Set(AUTHOR_TAG_DISPLAYS.map(normalizeAuthorTagName));
// Leading tag only: optional invisibles, markdown bold, [ ] /
// fullwidth / 【 】 brackets, invisibles inside the name, optional
// ':'/'-' separator. Mid-text tags are content and never touched.
const INVISIBLE = '[\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069\\uFEFF]';
const LEADING_AUTHOR_TAG = new RegExp(
  `^[\\s${INVISIBLE.slice(1, -1)}]*(?:\\*\\*|__|[*_])?[${INVISIBLE.slice(1, -1)}]*`
  + `[\\[\\uFF3B\\u3010]${INVISIBLE}*`
  + `([A-Za-z\\uFF21-\\uFF3A\\uFF41-\\uFF5A](?:${INVISIBLE}|[A-Za-z0-9\\uFF21-\\uFF3A\\uFF41-\\uFF5A\\uFF10-\\uFF19 _\\-\\u2010-\\u2015]){0,30}?)`
  + `${INVISIBLE}*[\\]\\uFF3D\\u3011](?:\\*\\*|__|[*_])?(?![\\(])[ \\t]*[:\\-\\u2013\\u2014]?[ \\t]*(?:\\r?\\n[ \\t]*)?`,
);
// Strip repeated leading known-author tags that do not match
// trustedDisplay (null/unknown trusted strips all of them). A
// matching trusted tag is kept once, foreign tags after it are
// still stripped. Unknown bracket text ('[Note] ...') stops the
// scan untouched. NFC first so combining-character spellings of a
// name cannot slip past (team condition, 2026-12-16).
export function stripForeignAuthorTags(text, trustedDisplay = null) {
  let rest = String(text ?? '').normalize('NFC');
  const list = Array.isArray(trustedDisplay) ? trustedDisplay : (trustedDisplay ? [trustedDisplay] : []);
  const trustedByNorm = new Map();
  for (const d of list) {
    const norm = normalizeAuthorTagName(d);
    if (KNOWN_AUTHOR_TAG_NAMES.has(norm) && !trustedByNorm.has(norm)) {
      trustedByNorm.set(norm, String(d).trim());
    }
  }
  let kept = '';
  const maxIters = rest.length;
  for (let i = 0; i <= maxIters && rest.length > 0; i += 1) {
    const m = rest.match(LEADING_AUTHOR_TAG);
    if (!m) break;
    const name = normalizeAuthorTagName(m[1]);
    if (!KNOWN_AUTHOR_TAG_NAMES.has(name)) break;
    const matchedLen = m[0].length;
    if (matchedLen <= 0) break;
    rest = rest.slice(matchedLen);
    const canonical = trustedByNorm.get(name) ?? null;
    if (canonical && !kept) {
      kept = `[${canonical}] `;
      continue;
    }
    if (canonical && kept) continue;
  }
  return (kept + rest).trim();
}

// Prefix a completion reply with its true author (from the job row's
// target_agent, never the body). Idempotent for the same author; a
// body claiming a different author has that leading tag STRIPPED
// (2026-12-16: keeping it visible still read as that agent speaking).
// Unknown agent: every leading known-author tag is stripped, the
// reply stays honestly untagged.
export function labelAgentReply(agent, text) {
  const tag = agentAuthorTag(agent);
  const body = stripForeignAuthorTags(String(text ?? '').trim(), AUTHOR_DISPLAY_NAMES[agent] ?? null);
  if (!tag) return body;
  if (body.startsWith(`${tag} `) || body === tag || body.startsWith(`${tag}\n`)) return body;
  return body ? `${tag} ${body}` : tag;
}

// ---- Real-time coordination protocol (pure helpers) ----
// Configured coordination Slack channel (SLACK_CHANNEL_ID);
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
