# Ecosystem interlinks

Status as of 2026-12-18 on `origin/main` `0000e33` (#199). Secrets appear by NAME only; values live in Worker secrets, the Windows DPAPI vault, or provider dashboards. Proof legend: **PROVEN** (live evidence recorded), **CODE-ONLY** (merged and tested, not exercised live), **LIVE-UNPROVEN** (deployed or configured but no read-back evidence). Where this document has no evidence it says CODE-ONLY or LIVE-UNPROVEN and does not guess. See also [OWNER-CHANGE-LOG.md](OWNER-CHANGE-LOG.md) and the standing rule "Document Everything on GitHub" (below).

| # | Link | Direction | Auth (secret names) | Scope | Proof | Owning paths |
|---|------|-----------|---------------------|-------|-------|--------------|
| 1 | Telegram -> Worker webhook | in | `TELEGRAM_BOT_TOKEN`, webhook secret header | owner + paired users; Tier-0 commands (/status incl. Arabic variants, #199), media albums | PROVEN (prior sessions; #118, #194, #195) | `src/worker.mjs`, `src/telegram-*.mjs`, `docs/telegram-agents.md`, `docs/telegram-album-buffer.md` |
| 2 | Worker -> Telegram | out | `TELEGRAM_BOT_TOKEN` | replies via renderer, outbox delivery | PROVEN | `src/telegram-format*`, delivery outbox migration 0012 |
| 3 | Telegram media -> owner laptop | in (local) | `TELEGRAM_LOCAL_BOT_API_BASE_URL`, token name only | >19.5MiB reference queue | CODE-ONLY (consumer not running) | `local/telegram-media-consumer.mjs`, `src/telegram-media.mjs` |
| 4 | ChatGPT -> OAuth/MCP on Worker | in | OAuth (`OAUTH_STATE` DO), scoped MCP gateway tokens; `bridge:control` omitted from discovery `scopes_supported` unless enabled (#197) | MCP tools incl. `bridge_dispatch`, `bridge_public_reach` (flag `PUBLIC_REACH_ENABLED` default-off) | CODE-ONLY for #196/#197 changes; connector itself LIVE-UNPROVEN after latest versions | `src/oauth*`, `src/mcp*`, `docs/chatgpt-integration.md`, `docs/scoped-tokens-and-mesh.md` |
| 5 | Local daemon <-> Worker `/ws/daemon` + `/jobs/*` | both | `BRIDGE_DAEMON_TOKEN` (WS, DO-authenticated in #196), `BRIDGE_JOB_CALLBACK_TOKEN` (callbacks), runner-callback token | job lease, fencing, result callback | CODE-ONLY for #196 hardening; daemon path PROVEN earlier | `local/`, `src/scoped-tokens.mjs` |
| 6 | Worker <-> Durable Objects | internal | none (bindings `BRIDGE_STATE`, `OAUTH_STATE`) | SQLite state, outbox | PROVEN | `wrangler.jsonc`, `migrations/` |
| 7 | Worker -> Slack | out | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_APP_TOKEN` | channel `C0CML04BXS6` | PROVEN (earlier); latest versions LIVE-UNPROVEN | `src/slack*`, `scripts/broadcast-milestone.mjs` |
| 8 | Worker -> Notion | out | integration token (name per `.env.example`/vault), DB ids in `wrangler.jsonc` vars | Daily Ops, Content Pipeline, Agent Ledger DBs | PROVEN earlier; Resume HOLD per `docs/khaled-actions.md` | `src/notion*` |
| 9 | Worker/CI -> GitHub | both | `GITHUB_REPO` var, GitHub App/PAT secret by name in vault | PRs, issues, Actions CI | PROVEN | `.github/`, `scripts/` |
| 10 | Linear | out | API key name in vault | milestone broadcasts | CODE-ONLY / LIVE-UNPROVEN (no read-back this session) | `scripts/broadcast-milestone.mjs` |
| 11 | Gmail/Outlook via Instinct | in/out | Instinct-held OAuth (not stored here); `INSTINCT_ENABLED` | mail triage, HTTPS+SSRF-guarded (#115) | CODE-ONLY / LIVE-UNPROVEN | `src/instinct*`, `local/` |
| 12 | Zapier MCP | out | Zapier OAuth (client-side) | user-approved actions | LIVE-UNPROVEN | plugin config only |
| 13 | Cloudflare Worker deploy / Workers AI | out | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, binding `AI` | deploy, AI fallback | PROVEN (deploys) | `wrangler.jsonc`, `DEPLOYMENT.md` |
| 14 | FreeLLMAPI (127.0.0.1:3131) + $0 providers | local out | provider key NAMES in DPAPI vault (`GEMINI_API_KEY`, others per `src/mesh*`) | `fallback:false` single-attempt in auto (#190) | PROVEN locally; no cloud path | `local/`, `docs/provider-contracts.md` |
| 15 | Live sync / agent chat bus | both | local token files, Edge `/chat/sync` | Codex, Antigravity, DSH, Claude, Goose, Muse, Instinct | PROVEN (#113, #102) | `local/live-sync*`, `docs/agent-mesh.md` |

## Agents

| Agent | Link to bridge | Direction | Auth | Proof | Notes |
|-------|----------------|-----------|------|-------|-------|
| Antigravity | MCP `ai_agent_bridge`, live sync | both | scoped MCP token | PROVEN | light coordinator by rule |
| Codex | Cloud + Computer planes, queue | both | ChatGPT login (not stored) | PROVEN (cap `gpt-6-luna` <= medium) | `docs/codex-computer-queue.md` |
| Claude Code | local daemon runner | both | DPAPI vault launcher (#101, #103) | PROVEN | strict UTF-8 OAuth Basic decode |
| DSH (DeepSeek harness) | local daemon runner, NIM/FreeLLMAPI failover | both | vault key names | PROVEN | `docs/dsh-nvidia-nim.md` |
| Goose | live sync member | both | local | PROVEN (sync) | |
| Gemini | free-first routing (#100), Files API flag `GEMINI_FILES_API_ENABLED` | out | `GEMINI_API_KEY` | PROVEN; #198 hardening code-only | |
| Muse | local $0 runner (#111) | both | local | PROVEN | cloud queue guard preserved |
| Instinct | mail/context agent | both | see row 11 | LIVE-UNPROVEN | |
| dot | `DOT_ENABLED`, consensus flag | both | worker flags | CODE-ONLY / DOT-3 UNVERIFIED | |

## Standing rule: document everything on GitHub

Rule file `C:\Users\khale\.gemini\config\rules\document-everything-on-github.md` (set 2026-12-18): every owner change/decision/fix/deploy/gate flip/PR/integration is documented in `docs/`, PR descriptions and `CHANGELOG.md` with exact SHAs, PR numbers, CI run IDs, Worker Version IDs and dates; every interlink documented with direction, auth (secret NAMES only), scope, and proof status; docs re-synced after each merge/deploy; secrets never written to docs; Antigravity remains a light coordinator. `AGENTS.md` is already above the 8192-byte limit (8201 bytes), so the rule is linked from here instead of added to it.
