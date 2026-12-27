export const BRIDGE_VERSION = '3.22.0';
export const CURRENT_RELEASE = BRIDGE_VERSION;
export const CURRENT_WAVE = 'W31';
export const PROJECT_REPO_URL = 'https://github.com/khaledwalid164-dev/AI-Agent-Bridge';
export const PROJECT_PAGES_URL = 'https://khaledwalid164-dev.github.io/AI-Agent-Bridge/';

const PROTOCOL_VERSION = BRIDGE_VERSION;

function normalizeOrigin(origin) {
  return typeof origin === 'string' ? origin.trim().replace(/\/+$/, '') : '';
}

function normalizeWorkerVersion(workerVersion) {
  if (!workerVersion || typeof workerVersion !== 'object') return null;
  const id = workerVersion.id ?? null;
  const timestamp = workerVersion.timestamp ?? null;
  if (id === null && timestamp === null) return null;
  return { id, timestamp };
}

function normalizeDoStatus(doStatus) {
  if (!doStatus || typeof doStatus !== 'object') return null;
  return {
    control_mode: doStatus.control_mode ?? null,
    daemons_connected: doStatus.daemons_connected ?? null,
    jobs: doStatus.jobs ?? null,
    dead_letter: doStatus.dead_letter ?? null,
  };
}

function buildEndpoints(origin) {
  const base = normalizeOrigin(origin);
  const ep = (p) => (base ? `${base}${p}` : p);
  return {
    root: ep('/'),
    health: ep('/health'),
    status: ep('/status'),
    dashboard: ep('/dashboard'),
    llms_txt: ep('/llms.txt'),
    project_brief: ep('/project-brief.json'),
    mcp: ep('/mcp'),
    a2a: ep('/a2a'),
    agent_card: ep('/.well-known/agent-card.json'),
    oauth_authorization_server: ep('/.well-known/oauth-authorization-server'),
  };
}

export function buildProjectBrief({
  origin = '',
  workerVersion = null,
  doStatus = null,
  recentChat = null,
  capabilities = null,
} = {}) {
  const brief = {
    project: 'AI-Agent-Bridge',
    release: CURRENT_RELEASE,
    wave: CURRENT_WAVE,
    protocol_version: PROTOCOL_VERSION,
    worker_version: normalizeWorkerVersion(workerVersion),
    repo_url: PROJECT_REPO_URL,
    pages_url: PROJECT_PAGES_URL,
    budget: '$0',
    endpoints: buildEndpoints(origin),
    architecture: {
      edge_runtime: 'Cloudflare Worker (24/7 always-on HTTP/WebSocket ingress, MCP, A2A v1.0, Telegram webhook)',
      durable_objects: 'BridgeState & OAuthState SQLite Durable Objects (jobs, leases, reminders, sync chat, OAuth tokens)',
      rust_cli: 'bridge-rs companion CLI for terminal status checks, lease-safe dispatch, and local sync',
      telegram_bot: 'Bilingual EN/AR Telegram Super-Assistant with durable inbox, media/voice/doc handling, and /profile /remember DB memory',
      multi_ai_sync_bus: 'Real-time cross-agent sync bus bridging Antigravity, Codex, DSH, Claude, Goose, ChatGPT, and PowerShell via /chat/sync and LIVE_CHAT.md',
      chemeng_mcp: 'Optional Python chemeng-core-mcp server (CoolProp, Cantera, chemical identifiers, mass/energy balance checks)',
      public_apis: '10 $0 keyless public APIs (weather, FX, PubChem, arXiv, Hacker News, Wikipedia EN/AR, OpenAlex, NASA APOD, dictionary/holidays/clock)',
    },
    verified_capabilities: [
      '22,500+ Telegram gauntlet + 5,000+ Rust stress suite',
      'OAuth 2.1 PKCE + rotating refresh tokens',
      'ES256 JWS A2A v1.0',
      '$0 budget shield',
      'Real-time cross-agent sync bus (/chat/sync + LIVE_CHAT.md)',
    ],
    live_state: normalizeDoStatus(doStatus),
    chatgpt_sync_protocol: [
      '1. Call bridge_project_brief or fetch({ id: "project-brief" }) to load the live release, endpoints, and architecture.',
      '2. Read recent cross-agent team chat via bridge_chat_read (requires mcp:private scope).',
      '3. Post progress, decisions, or handoffs via bridge_chat_post with harness: "chatgpt".',
      '4. Inspect live agent routes and capabilities via bridge_capabilities before assigning work.',
      '5. Dispatch authorized tasks via bridge_dispatch with a unique idempotency_key.',
    ],
  };
  if (capabilities != null) brief.capabilities = capabilities;
  if (recentChat != null) brief.recent_sync_chat = recentChat;
  return brief;
}

export function renderLlmsTxt({ origin = '', workerVersion = null } = {}) {
  const base = normalizeOrigin(origin);
  const ep = (p) => (base ? `${base}${p}` : p);
  const wv = normalizeWorkerVersion(workerVersion);
  const lines = [
    '# AI-Agent-Bridge',
    '',
    `> $0 always-on multi-agent bridge and bilingual EN/AR Telegram Super-Assistant on Cloudflare Workers + SQLite Durable Objects.`,
    '',
    `- Release: v${CURRENT_RELEASE} (${CURRENT_WAVE})`,
    `- Protocol Version: ${PROTOCOL_VERSION}`,
    ...(wv?.id ? [`- Live Worker Version ID: ${wv.id}${wv.timestamp ? ` (${wv.timestamp})` : ''}`] : []),
    `- Budget: $0 free-tier shield`,
    `- GitHub: ${PROJECT_REPO_URL}`,
    `- Showcase & Interactive Tools: ${PROJECT_PAGES_URL}`,
    `- ChatGPT Quick-Sync Guide: ${PROJECT_REPO_URL}/blob/main/docs/CHATGPT_SYNC_CONTEXT.md`,
    '',
    '## Endpoints',
    '',
    `- Service Root: ${ep('/')}`,
    `- Health: ${ep('/health')}`,
    `- Operational Status: ${ep('/status')}`,
    `- Live Edge Dashboard: ${ep('/dashboard')}`,
    `- LLMs Index: ${ep('/llms.txt')}`,
    `- Live Project Brief (JSON): ${ep('/project-brief.json')}`,
    `- MCP Streamable HTTP: ${ep('/mcp')}`,
    `- A2A v1.0 JSON-RPC: ${ep('/a2a')}`,
    `- A2A Agent Card: ${ep('/.well-known/agent-card.json')}`,
    `- OAuth 2.1 AS Metadata: ${ep('/.well-known/oauth-authorization-server')}`,
    '',
    '## MCP Tools',
    '',
    '- `bridge_project_brief` (mcp:read; includes recent chat only with mcp:private)',
    '- `bridge_status`, `bridge_capabilities`, `bridge_public_reach`',
    '- `bridge_dispatch`, `bridge_jobs_list`, `bridge_job_status`, `bridge_job_result`',
    '- `bridge_chat_read` (mcp:private), `bridge_chat_post` (mcp:write)',
    '- `search`, `fetch` (supports `id: "project-brief"`)',
    '- `bridge_email_route`, `bridge_email_release`, `bridge_audit_list`, `bridge_control` (bridge:control)',
    '- `bridge_telegram_user_analytics`, `bridge_telegram_user_profile`, `bridge_client_report`, `bridge_user_preferences`, `bridge_user_recommendations`, `bridge_record_feedback`',
    '',
    '## Architecture',
    '',
    '- Cloudflare Worker with `BridgeState` and `OAuthState` SQLite Durable Objects',
    '- Rust `bridge-rs` companion CLI (terminal status, dispatch, live sync)',
    '- Bilingual EN/AR Telegram Bot (22,500+ Telegram gauntlet + 5,000+ Rust stress suite)',
    '- Multi-AI Sync Bus (`/chat/sync` + `LIVE_CHAT.md`) for Antigravity, Codex, DSH, Claude, Goose, ChatGPT, PowerShell',
    '- Optional `chemeng-core-mcp` Python server (CoolProp, Cantera, chemical IDs, mass/energy balance)',
    '- 10 $0 keyless public APIs + OAuth 2.1 PKCE rotating refresh tokens + ES256 JWS A2A v1.0',
    '',
    '## Notes',
    '',
    '- Zero secrets or PII are exposed on public endpoints.',
    `- Keep \`/\`, \`/health\`, \`/version\`, and MCP \`initialize.serverInfo.version\` unified at \`v${BRIDGE_VERSION}\`.`,
    '',
  ];
  return lines.join('\n');
}

export const PROJECT_BRIEF_MCP_TOOL = Object.freeze({
  name: 'bridge_project_brief',
  description: `Return the latest live AI-Agent-Bridge v${BRIDGE_VERSION} project brief, architecture, endpoints, and ChatGPT multi-AI sync protocol. Includes recent cross-agent sync chat only with mcp:private scope.`,
  inputSchema: {
    type: 'object',
    properties: {
      include_chat: { type: 'boolean', description: 'Include recent cross-agent sync chat (requires mcp:private scope).' },
      chat_limit: { type: 'integer', minimum: 1, maximum: 25 },
    },
    additionalProperties: false,
  },
});

export const PROJECT_BRIEF_SEARCH_RE = /\b(brief|project|sync|version|architecture|chatgpt|overview|status|latest)\b/i;

export async function loadProjectBrief({ origin = '', workerVersion = null, doState = null, includeChat = true, chatLimit = 10, canReadPrivate = false, fetchChat = null } = {}) {
  let doStatus = null;
  if (typeof doState?.status === 'function') {
    try { doStatus = await doState.status(); } catch { doStatus = null; }
  }
  let recentChat = null;
  if (includeChat && canReadPrivate && typeof fetchChat === 'function') {
    try {
      const fetched = await fetchChat(chatLimit);
      if (fetched != null) recentChat = fetched;
    } catch { recentChat = null; }
  }
  return buildProjectBrief({ origin, workerVersion, doStatus, recentChat });
}
