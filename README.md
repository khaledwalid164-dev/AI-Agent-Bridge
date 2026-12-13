# AI-Agent-Bridge

AI-Agent-Bridge is a single-owner, event-driven control plane for authenticated agent tasks. The current public `main` branch includes durable SQLite task/lease tracking (`BridgeState` + isolated `OAuthState` Durable Objects) and optional provider routing across Codex, Goose, Gemini, DeepSeek, Z.ai, Groq, and Cloudflare Workers AI. Git stores code and approved decisions; Cloudflare SQLite Durable Objects store operational state. Slack, Notion, Linear, Telegram, and signed email triggers can act as ingress sources when configured. The local Windows setup in this repository uses `E:\AI-Workspace` and DPAPI for runtime data and secrets. The project targets $0 usage on eligible free tiers; provider quotas, availability, and optional account requirements still apply. See [docs/CLAIMS.md](docs/CLAIMS.md) for verified capabilities and limits.

> **Status (2026-12-13 evening):** maintainer instance runs deployed pin `014b835` (Version `49095077-704a-4e60-8e25-b386f163c9ae`); `main` (Track B remaining-fixes on `66ecd94`, suite 941/930/0/11; P1 local cloud-only parity, P2 signature-mismatch reject, P3 registry secret names; agent-mesh core on `4ac11df`; mesh default-off exact-`1` `MESH_ENABLED`, direct channels first, intermediaries fallback, `docs/agent-mesh.md`) is ahead of production and main-only until a second, re-pinned deploy. The Durable Objects rows-read quota reset 2026-12-13 02:00 EET and production recovered on the pin (reported post-reset; numeric DOT-3 still pending); Notion webhook delivery stays paused since 2026-12-12 11:11 EET (Resume only after endpoint verification). Telegram on `main`: Tier-0 fast-path, `/both` dual author-tagged replies, `/dual`/`/trio`/`/quad` consensus (Muse+Instinct+dot+ChatGPT) — every agent/consensus gate exact-`1`, default-off, `fallback:false`, no impersonation. Architecture/routing below describes `main` code; live behaviour is the deployed pin. OpenClaw external clients on the shared secret get 401 post-deploy and must present `OPENCLAW_API_TOKEN`; optional scoped tokens `BRIDGE_DAEMON_TOKEN`/`BRIDGE_JOB_CALLBACK_TOKEN` (names only) narrow the shared secret per purpose when Khaled issues them. B4 (live injection probing) is open pending owner decision.

## Architecture

```mermaid
flowchart LR
  Slack[Slack signed events] --> Worker[Cloudflare Worker]
  Email[Instinct email wakeups] --> Worker
  Notion[Notion webhooks] --> Worker
  Worker --> State[(BridgeState SQLite Durable Object)]
  Worker -->|signed dispatch| Router[Local daemon & bridge-router]
  Router --> Codex[Codex CLI]
  Router --> DSH[DeepSeek Harness dsh]
  Router --> Gemini[Gemini API & Mesh]
  Goose[Goose CLI & recipes] --> Router
  Git[GitHub repository] --> Actions[Free Gemini diff review - manual only]
  Actions --> Git
  State --> Projection[Notion read-only projections]
```

## Free-tier budget

| Service | Use | Guardrail |
|---|---|---|
| Cloudflare Workers | Signed ingress and agent card | Workers Free limits; no paid Containers |
| SQLite Durable Objects | Deduplication and task ledger | Existing `BridgeState` binding and migrations |
| GitHub Actions | Diff review | Public/free allowance; workflow retries capped at two |
| Gemini API | Optional CI reviewer (manual `workflow_dispatch` only, not automatic) | Requires owner-provided free-tier key |
| Local CLIs | Agent execution | Uses separately installed tools and subscriptions |

No paid API, Zapier, or Container service is required. Provider availability and quotas are account-specific.

## Roles

| Component | Responsibility |
|---|---|
| Cloudflare | Signed event ingress, dedupe, durable task state |
| Goose | Local recipes and scheduled jobs |
| Codex | Primary implementation agent (gpt-6-luna, low effort) |
| Antigravity | Optional quota fallback (`agy -p`) |
| DeepSeek dsh | Optional two-tier routing ($0 strongest, quota/credit-limited, opt-in NIM; not live-proven) |
| Gemini | Optional fallback and clean-context CI reviewer (manual `workflow_dispatch` only) |
| Instinct | Email-trigger source; credentials remain local |
| Local skills | Optional Graphify, Obsidian, and council workflows |

## Start here

New to coding? Use the guided [Getting Started guide](docs/GETTING-STARTED.md). It explains which parts are optional, what accounts are needed, how to start with a local read-only task, and how to test the complete system without assuming that every integration is connected.

## Setup

On Windows, from the repository root run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-windows.ps1
npm test
npx wrangler deploy --dry-run
```

The setup script resolves its repository directory from its own location. Choose a workspace with enough space for logs, worktrees, models, and caches; set `AI_BRIDGE_WORKSPACE` or pass `-WorkspaceRoot` to the installer. On Khaled's machine this is `E:\AI-Workspace`. Goose remains in its existing installation directory and is not copied into the repository. A newly created Goose config defaults to chat mode with code execution disabled; an existing config is preserved.

For a self-hosted Worker, authenticate with `npx wrangler login`, configure only the secrets needed for the integrations you choose, and deploy with `npx wrangler deploy`. The live endpoint below belongs to the maintainer's instance; a new user should deploy their own Worker before sending private tasks. Never put secret values in this repository.

## Live endpoints

- Health: <https://ai-agent-bridge.khaledwalid164.workers.dev/health>
- A2A agent card: <https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/agent-card.json>
- A2A public signing keys: <https://ai-agent-bridge.khaledwalid164.workers.dev/.well-known/jwks.json>
- MCP Streamable HTTP: `POST /mcp` (OAuth 2.1 authorization code with PKCE; includes `bridge_audit_list` for paginated audit logs beyond the 5-event status window)
- Admin audit logs (authenticated): `GET /admin/audits?limit=50&offset=0`
- Slack ingress: `/webhooks/slack`
- Email ingress: `/webhooks/email`
- Notion ingress: `/webhooks/notion` (delivery currently PAUSED since 2026-12-12 11:11 EET; see status note above)
- Linear ingress: `/webhooks/linear`
- Single command inbox: `/inbox`; operational dashboard: `/status`; signed email lease: `/email/route`.

> **Queue backpressure semantics:** When queued jobs hit `MAX_QUEUED_JOBS` (`50`), HTTP REST endpoints (`/inbox`, `/a2a`) return HTTP `429` with `Retry-After: 30` and `X-Queue-Depth`, whereas MCP `bridge_dispatch` returns JSON-RPC `isError: true` (`{"error":"QUEUE_FULL",...}`) on HTTP `200` per the MCP Streamable HTTP specification.

> **Audit retention:** `BridgeState` keeps a bounded rolling window of 1,000 audit rows and prunes the oldest rows transactionally on each insert. `audit_total_ever` is a counter, not an archive; this `$0` deployment does not promise historical recovery after rows age out.

## Your first task

After completing the Getting Started guide, send this exact message to the connected Telegram bot (or submit the same task through an authenticated MCP client):

> `/router Read README.md and docs/GETTING-STARTED.md. In plain language, explain how a new user can run one read-only task, which integrations are optional, and what can incur a cost. Do not modify files. Cite the sections you used.`

Expected path: authenticated ingress → Cloudflare queue and SQLite lease → local daemon claims the task → selected local/cloud provider runs it → result appears in task status and, when configured, the originating reply target. If a step is unavailable, the job should report its actual blocked/failed state; do not treat queue acceptance as completion. For a private test, use your own deployment and bot, not the shared maintainer endpoint.

## One directive, six modes

```powershell
node scripts/bridge-router.mjs --mode router --task "Review the current bridge and report actionable fixes"
```

Supported modes are `solo`, `router`, `council`, `builder-reviewer`, `parallel-research`, and `autonomous-pipeline`. Quota failover cools an exhausted provider for 16 minutes. Builder-reviewer uses an isolated Git worktree and allows at most two fix iterations. The human remains responsible for approvals, secrets, and merges.

## Verification and security

Run `node --test`. The Worker verifies Slack HMAC and replay windows before storage. Bridge webhook signatures use a timestamped HMAC; Notion uses its signature header. The Worker does not trust webhook text as authorization. See [ARCHITECTURE.md](ARCHITECTURE.md), [ATTRIBUTION.md](ATTRIBUTION.md), [CLAIMS.md](docs/CLAIMS.md), and [deployment notes](DEPLOYMENT.md).

Run the live preflight with `npm run doctor`.

For ongoing local recovery, run `npm run self-check` to inspect the live Worker, authenticated daemon connection, and verification gates. `npm run self-heal` may recreate missing `E:\AI-Workspace` runtime folders or start the existing daemon scheduled task, then reruns checks. On Windows, `pwsh -NoProfile -File scripts/register-self-heal-task.ps1` optionally runs this bounded repair loop at sign-in and every 15 minutes; use `-Remove` to uninstall it. Source changes, secret updates, deploys, and GitHub merges remain behind tests and repository review. See [safe self-healing](docs/self-healing.md) for the automatic repair boundary and [OSS pattern adoption](docs/OSS-PATTERN-ADOPTION.md) for upstream ideas and explicit gaps.

## Optional webhook and runner setup

- Bind the Notion subscription verification token as the Worker secret `NOTION_WEBHOOK_SECRET`. Use `NOTION_ALLOW_VERIFICATION=true` only during subscription setup. Event requests require a signed body timestamp and the `X-Notion-Signature` header. Bind `NOTION_TOKEN` with insert-comment access if you want page replies. [Notion webhook setup](https://developers.notion.com/reference/webhooks)
- Bind the Linear webhook signing secret as `LINEAR_WEBHOOK_SECRET`. Event requests require `Linear-Signature`, `Linear-Delivery`, and a signed `webhookTimestamp` within 60 seconds. Bind `LINEAR_API_KEY` with comment access if you want replies on issue events. [Linear webhook contract](https://linear.app/developers/webhooks)
- Set the Worker's `GITHUB_REPO` to the runner repository and bind `GITHUB_DISPATCH_TOKEN` with repository Contents write permission. The target's default branch must contain `cloud-agent-runner.yml`. Set the Actions secret `CF_WEBHOOK_SHARED_SECRET` to the same bearer credential used by the Worker's daemon API and configure `GEMINI_API_KEY` for non-ChemEng targets. Set the Actions repository variable `BRIDGE_WORKER_URL` to an HTTPS origin if callbacks should use a different Worker. [GitHub repository dispatch API](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event)

## ChatGPT, cloud, and local execution

The Worker serves MCP Streamable HTTP JSON-RPC and OAuth 2.1 discovery/PKCE endpoints. A2A v1.0 agent-card responses use detached ES256 JWS signatures; the matching public key is served from `/.well-known/jwks.json`. Cloud execution is event-driven and quota-bound: GitHub Actions is not an always-on runner, while the optional Oracle Always Free deployment depends on account and capacity eligibility. The local Windows daemon uses `E:\AI-Workspace` for operational data, caches, logs, and worktrees; it runs only while the machine is available.

| Path | Role | Availability and cost guardrail |
|---|---|---|
| Cloudflare Edge + SQLite Durable Object | Signed ingress, OAuth MCP, durable queue, Workers AI fallback | Free-tier quotas apply; no paid Workers plan assumed |
| GitHub Actions cloud runner | Optional dispatched Gemini or ChemEng execution | This repository is public; Actions usage is still quota/fair-use bound and event-driven, not an always-on VM (a private fork's Actions minutes are finite) |
| Native Windows daemon | Local Codex, Goose, Gemini, and other installed CLIs | Runs only while the PC is on and signed-in providers are available |
| Optional Oracle VM | Local daemon on an Always Free eligible ARM instance | Requires an available free instance and the owner's own authenticated CLI sessions; no availability guarantee |
| ChatGPT custom MCP | OAuth access to Bridge tools | Current OpenAI documentation requires a supported Business or Enterprise/Edu workspace; Plus alone is insufficient |
| A2A v1.0 and ChemEng MCP | Signed agent discovery and local engineering calculations | JWS private key stays in Worker secrets; engineering tools run locally |

For optional open-access literature lookup in the ChemEng showcase, use [`cyanheads/openalex-mcp-server`](https://github.com/cyanheads/openalex-mcp-server). No OpenAlex service is required by the core bridge.

For the credentialless adapter demo, run `node --test test/chatgpt-codex-bridge.test.mjs test/chatgpt-oauth-mcp.test.mjs`. The full routing CLI is `node local/bridge-router.mjs --provider chatgpt --mode ask --task "Summarize bridge status"`; it requires a signed-in Codex CLI. See [ChatGPT integration](docs/chatgpt-integration.md) for the current product limitation and OAuth setup.
