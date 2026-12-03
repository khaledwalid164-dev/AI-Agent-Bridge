# AI-Agent-Bridge — System Blueprint (A to Z On-Demand Reference)

> Read `.agents/PROJECT_MEMORY.md` at startup; open this blueprint on demand when deep architectural details are needed (`0` idle token overhead).

## A. North Star Mission
A **`$0`**, **24/7**, self-healing, cryptographically verified personal AI Operating System bridging cloud reasoning surfaces (**ChatGPT Business**, **ChatGPT Dots**, **Gemini**, **GitHub Actions**, **Cloudflare Edge**) with local workstation execution on Khaled Walid's **HP ZBook 15 G6** (**Codex CLI**, **Google Antigravity**, **Goose**, local **Python CoolProp/Cantera/PyCalphad/OpenAlex ChemEng stack**) via one unified **MCP + A2A v1.0 + OAuth 2.1** backbone.

## B. Edge Control Plane (`https://ai-agent-bridge.khaledwalid164.workers.dev`)
- **Runtime & Storage (`wrangler.jsonc`, `src/worker.mjs`):** Cloudflare Worker + single SQLite Durable Object `BridgeState` (`migrations/0001-operational-state.sql`, `0002-slack-inbox.sql`). Observability `$0` lock: `logs.invocation_logs: false`, `traces.enabled: false`, `traces.persist: false`, zero KV namespaces, zero Containers.
- **Ingress (`src/ingress.mjs`):** Bounded `32 KiB` body reader (`readJsonBounded`), HMAC-verified webhooks (`/webhooks/slack`, `/webhooks/notion`, `/webhooks/email`, `/webhooks/linear`, `/webhooks/telegram`, `/inbox`), `/ai/complete` (`Workers AI`), `/admin/purge-jobs`, `/admin/audits`, `/jobs/claim`, `/jobs/claim-next`, `/jobs/heartbeat`, `/jobs/complete`, `/ws/daemon`.
- **MCP Streamable HTTP (`src/mcp.mjs`):** Serves `POST/GET/OPTIONS /mcp` with RFC 9728 `WWW-Authenticate` + CORS expose headers and **`11` live tools**:
  1. `bridge_status` (dashboard + last `5` `audit_events`)
  2. `bridge_dispatch` (accepts canonical `task`/`target_agent` and aliases `prompt`/`provider`)
  3. `bridge_email_route` & `bridge_email_release` (atomic email lease broker: Gmail `350/day`, Outlook `150/day`)
  4. `bridge_job_status` & `bridge_job_result` (accept `idempotency_key`, `job_id`, or `id`)
  5. `bridge_jobs_list` (`limit` 1..100, `offset` pagination)
  6. `bridge_audit_list` (`limit` 1..100, `offset`, `event_type` pagination over `audit_events`)
  7. `bridge_control` (`RUNNING` | `PAUSED` | `STOPPED`)
  8. `search` & `fetch` (ChatGPT Connector contract)
- **OAuth 2.1 Closure (`src/oauth-mcp.mjs`, `src/worker.mjs`):**
  - RFC 9728 `/.well-known/oauth-protected-resource` (`resource` binding + `offline_access`)
  - RFC 8414 `/.well-known/oauth-authorization-server` (`S256` PKCE, `authorization_code` + `refresh_token`, `authorization_response_iss_parameter_supported: true`, `client_id_metadata_document_supported: true`, `registration_endpoint`)
  - RFC 7591 DCR (`/oauth/register`), RFC 9207 `iss` callback parameter, SHA-256 atomic rotating `refresh_token` (`rotateOAuthRefreshToken`), resource->`aud` binding, and SSRF-guarded **CIMD** (`resolveOAuthClient`: HTTPS only, loopback/metadata IP block, no redirects, `5s` timeout, `64 KiB` cap — deployed live in `dfd8a7bb-8504-49f8-8118-8f05486ef442` / PR #9).
- **A2A v1.0 (`src/security.mjs`, `src/ingress.mjs`):** Detached `ES256` JWS signed `/.well-known/agent-card.json` + `/.well-known/jwks.json` + `POST /a2a` (`tasks/send`, `message/send`, `tasks/get`).
- **Safety & Anti-Drift DB Controls:** Atomic `MAX_QUEUED_JOBS = 50` cap (HTTP `429` + `Retry-After: 30` on REST; JSON-RPC `isError: true` `QUEUE_FULL` on HTTP `200` per MCP spec), monotonic `lease_token` fencing (`409` stale lease rejection), SQLite trigger `trg_no_false_success_update` blocking empty/error/`approved:false`/helper-failure `succeeded` rows.

## C. 24/7 Failover, Local Execution & Governance
- **Offline-PC Cloud Routing (`src/cloud-executor.mjs`, `src/antigravity-adapter.mjs`):** When `daemons_connected === 0` and `control_mode === 'RUNNING'`, `ctx.waitUntil(...)` executes `workers-ai` (`@cf/meta/llama-*`), `gemini`/`antigravity-cloud` (`GEMINI_API_KEY`), `auto` / `codex` (fallback chain `antigravity-cloud` -> `gemini` -> `workers-ai`), and `goose` / `github-runner` / `chemeng-cloud` (`.github/workflows/cloud-agent-runner.yml`).
- **Resilience & Anti-False-Success (`scripts/bridge-router.mjs`, `local/daemon.mjs`, `local/lib/resilience.mjs`, `local/providers/chatgpt-codex-bridge.mjs`):**
  - `16`-minute per-provider cooldown on quota errors (`COOLDOWN_MS` in `E:\AI-Workspace\state\cooldowns.json`).
  - **F1:** `HELPER_FAILURE_RE` & `sanitizeDiagnosticError` prevent exit-1/pre-start helper failures from marking `succeeded`, strip CLIXML/ANSI/secrets, and retain up to `2048` chars in `error` + `error_details`.
  - **F2:** `claimNextJob` (`src/worker.mjs`) and `local/daemon.mjs` strictly exclude cloud-only targets (`workers-ai`, `gemini`, `antigravity-cloud`, `github-runner`, `antigravity-runner`, `chemeng-cloud`) from local daemon claims.
- **Dynamic MCP Gateway (`scripts/mcp-dynamic-gateway.mjs`):** Exposes 2 meta-tools (`search_tools`, `execute_tool`) reducing catalog overhead (`581` bytes vs `1,924` bytes full catalog).
- **Local Plane & Vault:** Hibernating `/ws/daemon` ping/pong (`scripts/local-daemon.mjs`), strict `E:\AI-Workspace\` storage (`logs`, `state`, `tmp`, `worktrees`, `backups`, `venvs\chemeng`, `home\.codex`), Windows DPAPI vault (`E:\AI-Workspace\secrets\master-keys.dpapi` + `sync-master-vault.ps1` + `use-vault-secret.ps1` + non-secret `.agents/vault-manifest.json`), and **Drift-Guardian** (`scripts/drift-guardian.mjs`) wired across Antigravity, Codex, Goose, Git (`.githooks`), and CI (`.github/workflows/drift-guardian.yml`), plus `gitleaks` 0-leak verification.

## D. Canonical External Entities & Open Backlog
- **External IDs:** GitHub `khaledwalid164-dev/AI-Agent-Bridge` (MIT), Notion Hub `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`, Apps Map `4271aa68-f3c5-812a-a4ab-d999782b43e5`, Notion DBs (`4271aa68f3c581479357d556b1b1efa6`, `4271aa68f3c581b99f60e049c90eac6a`, `4271aa68f3c58198bcf6eebf1a0a8e4c`), Slack `C0CML04BXS6` (`socket_mode_enabled = false`), Linear `P-KHA-1`, ChemEng Python (`E:\AI-Workspace\venvs\chemeng`: CoolProp, Cantera, Thermo, Chemicals, FastMCP).
- **Open Backlog (`feat/v3.3-final-radical-closure` / post-PR merge):**
  1. Finalize `scripts/instinct-email-forwarder.mjs` & `test/instinct-email-forwarder.test.mjs` + Proof B live verification.
  2. Wire `scripts/mcp-dynamic-gateway.mjs` to spawn `plugins/chemeng-core-mcp/server.py` (`E:\AI-Workspace\venvs\chemeng`) and parameterize `chemeng-cloud` `TASK_TEXT` in `cloud-agent-runner.yml`.
  3. Supply optional Worker secrets (`NOTION_TOKEN`, `SLACK_TEAM_ID`, `SLACK_APP_ID`, `SLACK_BOT_TOKEN`, `LINEAR_API_KEY`, `TELEGRAM_*`) via DPAPI vault when enabling bidirectional Slack/Notion/Telegram adapters.
