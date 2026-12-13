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
export function parseTelegramAgentCommand(text) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  const slash = normalized.match(/^\/(muse|instinct|dot)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i);
  if (slash) return { agent: slash[1].toLowerCase(), task: String(slash[2] ?? '').trim() };
  const mention = normalized.match(/^@(muse|instinct|dot)(?:[\s,:-]+([\s\S]*))?$/i);
  if (mention) return { agent: mention[1].toLowerCase(), task: String(mention[2] ?? '').trim() };
  return null;
}

export function parseTelegramAgentsCommand(text) {
  const normalized = String(text ?? '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  return /^\/agents(?:@[A-Za-z0-9_]+)?(?:\s|$)/i.test(normalized);
}
