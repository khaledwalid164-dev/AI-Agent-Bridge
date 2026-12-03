# AI-Agent-Bridge — Shared Permanent Memory ($0 Multi-Agent OS)

> Canonical source of truth across Codex, Antigravity, Goose, Git hooks, and CI.
> Always read this file and `.agents/target-invariants.json` before editing.

## 1. North Star Target
Always-on **strict `$0`** autonomous multi-agent control plane connecting Cloudflare Workers Free + SQLite Durable Object (`BridgeState`) + Free Workers AI / Gemini Free / GitHub Actions Free to local Windows (`E:\AI-Workspace\`) and optional Oracle Always Free (`ARM`) CLI daemons. Zero paid Workers ($5/mo), Containers, Dynamic Workers, KV churn, or paid tracing.

## 2. Canonical External & Repo Identifiers
- **GitHub Repo:** `khaledwalid164-dev/AI-Agent-Bridge` (default branch `main`, Worker `https://ai-agent-bridge.khaledwalid164.workers.dev`)
- **Notion Hub:** `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`
- **Notion Apps Map:** `4271aa68-f3c5-812a-a4ab-d999782b43e5`
- **Notion DB Vars (`wrangler.jsonc`):** Daily Ops `4271aa68f3c581479357d556b1b1efa6`, Content Pipeline `4271aa68f3c581b99f60e049c90eac6a`, Agent Ledger `4271aa68f3c58198bcf6eebf1a0a8e4c`
- **Slack Channel:** `C0CML04BXS6` (`socket_mode_enabled = false`, Events API `/webhooks/slack`)
- **Linear Reference:** `P-KHA-1` (`LINEAR_WEBHOOK_SECRET` configured)

## 3. Ground-Truth 22-Component Inventory Status

### LIVE (8)
1. **Cloudflare Worker Core (`src/worker.mjs`, `src/ingress.mjs`)**: `BridgeState` SQLite DO, atomic `MAX_QUEUED_JOBS=50` backpressure (`429` REST / `isError:true` MCP), `audit_events` pagination, `$0` telemetry lock.
2. **MCP Streamable HTTP (`src/mcp.mjs`)**: Live `/mcp` exposing `11` tools (`bridge_status`, `bridge_dispatch`, `bridge_email_route`, `bridge_email_release`, `bridge_job_status`, `bridge_job_result`, `bridge_jobs_list`, `bridge_audit_list`, `bridge_control`, `search`, `fetch`).
3. **A2A v1.0 & JWS (`src/security.mjs`, `src/ingress.mjs`)**: Detached `ES256` JWS signed `/.well-known/agent-card.json` + `/.well-known/jwks.json` + `/a2a`.
4. **WebSocket Daemon (`scripts/local-daemon.mjs`, `local/daemon.mjs`)**: Hibernating `/ws/daemon` ping/pong + immediate wake + polling fallback.
5. **Workers AI (`src/cloud-executor.mjs`)**: Free `@cf/meta/llama-*` edge execution & `/ai/complete`.
6. **Gemini (`src/antigravity-adapter.mjs`, `src/cloud-executor.mjs`)**: Live Edge API (`GEMINI_API_KEY`) & local `gemini.ps1` CLI.
7. **Codex (`local/providers/chatgpt-codex-bridge.mjs`, `scripts/bridge-router.mjs`)**: Subscription CLI execution (`E:\AI-Workspace\home\.codex`) + Edge cloud fallback when offline.
8. **Goose (`E:\Downloads\Goose\resources\bin\goose.exe`, `cloud-agent-runner.yml`)**: Local `1.61.1` CLI + recipes + headless GitHub Actions fallback.

### PARTIAL (10)
9. **ChatGPT OAuth 2.1 (`src/oauth-mcp.mjs`)**: RFC 9728/8414/7591 + PKCE `S256` live; custom MCP UI requires Business/Enterprise/Edu workspace.
10. **Antigravity (`agy` / `antigravity-cloud`)**: `antigravity-cloud` Edge Gemini engine live; local `agy` CLI missing on host; legacy `src/providers.mjs` disabled.
11. **ChemEng Core MCP (`plugins/chemeng-core-mcp/server.py`)**: Tested (`3/3`) in `E:\AI-Workspace\venvs\chemeng`; not auto-spawned by `mcp-dynamic-gateway.mjs`.
12. **GitHub Actions Runner (`.github/workflows/cloud-agent-runner.yml`)**: Workflow & `GITHUB_DISPATCH_TOKEN` configured; requires repo secrets & end-to-end live verification.
13. **Notion (`POST /webhooks/notion`)**: Inbound HMAC verified; `NOTION_TOKEN` missing from Worker secrets for outbound comments/DB sync.
14. **Gmail (`BridgeState.email_providers`)**: Lease & quota accounting only (`350/day`); no native Gmail API/SMTP sender.
15. **Outlook (`BridgeState.email_providers`)**: Quota accounting (`150/day`) + external Goose MS365 MCP config; no native Worker Graph sender.
16. **Instinct Email Trigger (`POST /webhooks/email`)**: Worker HMAC receiver live; local poller/forwarder under active integration.
17. **Telegram (`POST /webhooks/telegram`)**: Route + Groq Whisper logic implemented; bot/Groq secrets unconfigured on Worker.
18. **Linear (`POST /webhooks/linear`)**: Inbound HMAC + dedupe live; `LINEAR_API_KEY` missing for outbound issue comments.

### DISABLED (1)
19. **Slack (`POST /webhooks/slack`, `/hitl/request`)**: `SLACK_SIGNING_SECRET` set, but missing `SLACK_TEAM_ID`, `SLACK_APP_ID`, `SLACK_BOT_TOKEN` → returns `503`.

### EXTERNAL / RECIPES (3)
20. **OpenAlex (`cyanheads/openalex-mcp-server`)**: Optional external MCP referenced in `README.md` & `chemeng-research-and-calc.yaml`.
21. **Granola (`granola-weekly-archive.yaml`)**: External Goose MCP recipe reference (`mcp.granola.ai`).
22. **Muse / External MCP Clients**: Zero repo code; external clients connect via `/mcp` or `/inbox`.

## 4. Non-Negotiable Engineering Invariants
1. **Strict `$0` Telemetry:** `wrangler.jsonc` keeps `observability.logs.invocation_logs: false`, `traces.enabled: false`, `traces.persist: false`, DO SQLite only, no KV/Containers.
2. **Strict `E:\AI-Workspace\` Isolation:** Never write caches, worktrees, temp dirs, logs, models, or secrets under the `C:` drive.
3. **DPAPI Vault Secrets:** Real keys stay in `E:\AI-Workspace\secrets\master-keys.dpapi` via `use-vault-secret.ps1`; only non-secret `.agents/vault-manifest.json` lives in git. Never print or commit secrets or `.codex/auth.json`.
4. **Zero Guessing & One-Shot Verification:** Inspect target files directly, use `shell: false`, never skip/weaken tests, and run `node scripts/drift-guardian.mjs --mode=stop` + `node --test` + `gitleaks` before completion.
