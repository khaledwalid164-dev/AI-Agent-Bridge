# AI-Agent-Bridge — Shared Project Memory

Updated: 2026-12-05 (Africa/Cairo). This is the concise shared source of project intent and current evidence for Codex, Antigravity, Goose, Git, and CI. Read this and `.agents/target-invariants.json` before editing.

## North Star

Deliver a dependable, private-by-default, zero-incremental-cost ($0) 24/7 agent bridge: Cloudflare Workers Free + SQLite Durable Objects (`BridgeState` + isolated `OAuthState`) at the edge, with optional local Windows execution (`Codex`, `Goose`, `Gemini`, `@deepseek-ai/dsh`, DPAPI-booted `AI-Agent-Bridge-Daemon`) and documented external integrations. No paid add-ons, credit cards, or unstated credentials.

## Canonical IDs

- Notion collaboration hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3` / Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`.
- Slack project channel: `C0CML04BXS6` (bot + signing configured; interactive HITL UI proof open).
- Linear project: `P-KHA-1` (`LINEAR_API_KEY` + `LINEAR_WEBHOOK_SECRET` active & verified live on webhook `09a85929`).
- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev` (Version `f0f9c3e3-8c56-46a7-94cc-0ddf7345afcc`).

## Current Verified Baseline (`2026-12-05`, post-v3.5 closure)

| Surface | State | Verified Evidence |
|---|---|---|
| Worker Edge & Split DOs | **LIVE** | `BridgeState` + `OAuthState` SQLite DOs; `/health`, `/status` (`daemons_connected=1`, `RUNNING`, `audit_window.total_ever >= MAX(seq)`), `/mcp` (`AI-Agent-Bridge-v5` invoked live from ChatGPT UI: `chatgpt-ui-live-v35` -> `succeeded`). |
| Local Windows Daemon | **LIVE (DPAPI)** | Single `AI-Agent-Bridge-Daemon` process (`local/daemon.mjs`) + `bridge-router.mjs` + `mcp-dynamic-gateway.mjs` + `local-daemon.mjs` read `BRIDGE_MASTER_TOKEN` from Windows DPAPI (`bridge-secret.txt` deleted). |
| OAuth 2.1 + `/mcp` & `#22`–`#31` | **ALL CLOSED** | Issues `#22`–`#31` resolved: F1 fallback-prefix & SQLite trigger (`409 invalid_success` verified live), cloud `retry_wait` + `PAUSED->RUNNING` recovery, `scope_denied` audits, bounded 1,000-row retention + accurate `total_ever`, committed mutation/fuzz harnesses, unsupported `muse` rejection, mandatory single-use HITL grant, `CF_HMAC_SECRET` split (`401`/`200` verified live), and bidirectional Telegram + live ChatGPT UI proofs. |
| `$0` LLM Mesh | **PARTIAL_LIVE** | `ZAI_API_KEY`, `GEMINI_API_KEY`, & `GROQ_API_KEY` live (`HTTP 200`); `dsh` wired with all active BYOK providers + `bridge_sync` + `bridge_gateway` MCPs and verified live end-to-end (`live-dsh-byok-1796509545790` -> `succeeded` `DSH_WORKER_DAEMON_LIVE_OK`). `NVIDIA_NIM_API_KEY` awaits support reply (`verify@build.nvidia.com` / `help@build.nvidia.com`); SambaNova excluded (Stripe card required). |
| Instinct Gmail 1m Bridge | **VERIFIED_LIVE** | `AI-Agent-Bridge-Instinct` Apps Script updated with `CF_HMAC_SECRET` (`BRIDGE_WEBHOOK_SECRET` deleted; `0%` trigger errors; `gmail-1a246c9b69d3a0a6` `succeeded` `INSTINCT_LIVE_GMAIL_OK`). |
| Telegram `@khaled_bridge_2026_bot` | **VERIFIED_LIVE** | Bidirectional webhook (`tg-1796492866` `succeeded`, `telegram_reply_delivery=delivered`). |
| Windows Read-Only CLIs | **VERIFIED_LIVE** | `Goose` CLI `E:\Downloads\Goose\resources\bin\goose.exe` (`GOOSE_MODE=chat`) & `Gemini` (`GEMINI_CLI_TRUST_WORKSPACE=false`) blocked sentinel writes (`sentinel_created=false`). |
| GitHub CI & Scans | **GREEN** | `main @ 10a451a06eb25d0ab28cd329346e39b8a836a878` CI green: test + secret-scan `47563033651`, Drift Guardian `47563033625`, evals `47563033616`. PR #43 (`9d01ff0`) test + secret-scan, Drift Guardian, evals, and Gemini reviewer all green; awaiting review/merge. |
| Linear & Notion Webhooks | **VERIFIED_LIVE** | Both `LINEAR_WEBHOOK_SECRET` (`len=51`, webhook `09a85929`) and `NOTION_WEBHOOK_SECRET` (`len=50`, setup window closed `409`) synced to DPAPI/Cloudflare and proven live (`401` invalid sig, `200` signed + deduped). |

## Open External Dependencies (Non-Code)
- `NVIDIA_NIM_API_KEY`: waiting for NVIDIA support verification (`verify@build.nvidia.com` / `help@build.nvidia.com`) under `$0` no-card rule.
- `SAMBANOVA_API_KEY`: excluded due to Stripe credit-card gate under `$0` no-card rule.
- Note on `GITHUB_DISPATCH_TOKEN`: bound from local `git credential` OAuth credential (`repo, workflow`); owner can rotate to a single-repo fine-grained PAT after signing into GitHub in browser.

## Open Code Findings (2026-12-05)
- **P1 false success, live proof:** MCP job `codex-system-smoke-1796503018654` reached `status=succeeded` / `provider=codex` / `execution_plane=local-daemon`, while its output explicitly contained a non-empty top-level JSON `error` saying the requested README task was not performed. `src/cloud-executor.mjs:detectFalseSuccessOutput` does not currently reject a non-empty top-level `error` field. Cloud Core is Antigravity-owned; fix and regression proof remain open. Do not treat a provider's terminal status alone as semantic task validation.
- **P2 status contract:** live `bridge_job_status` for a `dead_letter` row omitted `is_terminal_failure`, although the completion telemetry includes an `is_terminal_failure` property. Verify intended semantics and expose a stable field in the Cloud Core response.
- A full local Codex council scan timed out at 180 seconds; its output was not available, so no claim of exhaustive model-generated review is made.
