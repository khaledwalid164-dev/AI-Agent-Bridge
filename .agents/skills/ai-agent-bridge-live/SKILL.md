---
name: ai-agent-bridge-live
description: Real-time 4-way synchronization and full A-to-Z project knowledge/access protocol across Antigravity, Codex, DeepSeek Harness (dsh), and PowerShell for C:\Users\khale\AI-Agent-Bridge.
---

# AI-Agent-Bridge — Live Sync & Complete Project Knowledge

Use this protocol whenever running inside **DeepSeek Harness (`dsh` desktop or headless)** so you immediately know everything built in the project, stay synchronized in real time with **Antigravity**, **Codex**, and **PowerShell**, and can operate every project surface safely.

## 1. Mandatory First Call (Real-Time Sync & Project Context)
At the start of every task (or whenever continuing work), call **`bridge_sync` → `live_sync_project_brief`** (with `harness: "dsh"`):
- Gives you the live git branch, latest commits, dirty files, active worktrees, active locks (`ACTIVE_LOCKS.json`), partner's latest activity (`Antigravity` / `Codex` / `PowerShell`), configured DPAPI vault key names (keys only), `.agents/PROJECT_MEMORY.md`, recent `.agents/HANDOFF_LOG.md`, `.agents/target-invariants.json`, and the complete `repo_map`.
- To read any specific architecture doc, blueprint, claim matrix, or source file cleanly (even if your current working directory is not the repo), call **`bridge_sync` → `live_sync_read_doc`** (e.g. `docs/CLAIMS.md`, `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md`, `README.md`, `src/worker.mjs`, `local/daemon.mjs`).
- To hold a real-time multi-agent discussion with Antigravity, Codex, and PowerShell, call **`bridge_sync` → `live_sync_chat_read`** and **`live_sync_chat_post`** (backed by `.agents/LIVE_CHAT.md`).

## 2. Project Architecture Overview (A-to-Z)
- **Repository Root:** `C:\Users\khale\AI-Agent-Bridge` (Storage/Caches/Worktrees/Secrets Root: `E:\AI-Workspace\`).
- **Cloud Edge (`src/`):** Cloudflare Worker (`https://ai-agent-bridge.khaledwalid164.workers.dev`), `BridgeState` + `OAuthState` SQLite Durable Objects, OAuth 2.1 + PKCE/CIMD/DCR (`src/oauth-mcp.mjs`), MCP server (`src/mcp.mjs`), A2A v1.0 (`/.well-known/agent-card.json`), ingress/webhooks (`src/ingress.mjs`: Instinct Gmail, Telegram `@khaled_bridge_2026_bot`, Slack `C0CML04BXS6`, Linear `P-KHA-1`, Notion `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`), cloud failover executor (`src/cloud-executor.mjs`, `src/llm-mesh.mjs`, `src/antigravity-adapter.mjs`).
- **Local Windows Execution (`local/`, `scripts/`):** Windows DPAPI Scheduled Task `AI-Agent-Bridge-Daemon` (`local/daemon.mjs`) routing across `codex`, `dsh` (`local/providers/dsh-bridge.mjs`), `goose`, `gemini`, `workers-ai`, `github-runner`; Dynamic MCP Gateway (`scripts/mcp-dynamic-gateway.mjs`); 4-way sync engine (`scripts/agent-live-sync.mjs`); Drift Guardian (`scripts/drift-guardian.mjs`); PowerShell profile helpers (`scripts/pwsh-bridge-sync.ps1`).
- **ChemEng Scientific MCP (`plugins/chemeng-core-mcp/`):** Zero-cost CoolProp, Cantera, chemicals, and `< 1e-6` mass/energy closure.

## 3. Controlling Everything & Coordinating With Partner Agents
- **Live Real-Time Discussion with Antigravity & Codex:** Use `bridge_sync` → `live_sync_chat_read` / `live_sync_chat_post` (`.agents/LIVE_CHAT.md`). Do **not** use `bridge_dispatch(target_agent="antigravity")` in read-only modes (`solo`/`ask`/`router`) — `local/bridge-router.mjs:68-70` intentionally blocks `antigravity` without `BRIDGE_ALLOW_WRITE=1` because `agy` CLI lacks a `--sandbox read-only` flag.
- **Edge & Cross-Agent Dispatch:** Use **`bridge_gateway` → `search_tools` / `execute_tool`**:
  - `bridge_status`, `bridge_jobs_list`, `bridge_job_status`, `bridge_job_result`, `bridge_audit_list`, `bridge_dispatch` (use sandboxed targets: `codex`, `dsh`, `goose`, `gemini`, `zai`, `groq`, `github-runner`, `workers-ai`), `bridge_email_route`, `bridge_email_release`, `search`, `fetch`.
- **Safe Parallel Editing:** Before modifying files in `C:\Users\khale\AI-Agent-Bridge`, call **`bridge_sync` → `live_sync_lock`** (`target`, `task`, `harness: "dsh"`). Never collide with an active `antigravity`, `codex`, or `powershell` lock on the same target (use `E:\AI-Workspace\worktrees\<task>` if locked). Release with **`live_sync_unlock`** and record what you finished using **`live_sync_handoff`** so Antigravity, Codex, and PowerShell immediately see your update.

## 4. Non-Negotiable Rules
- Strict `$0` budget (`wrangler.jsonc` `traces.enabled = false`, `invocation_logs = false`, no KV namespaces).
- Keep caches, temp files, logs, and worktrees under `E:\AI-Workspace\`.
- Never print, log, or commit secret values (`master-keys.dpapi` is accessed in memory only via `scripts/lib/vault-secret.mjs` / `E:\AI-Workspace\scripts\use-vault-secret.ps1`).
