# AI-Agent-Bridge — Shared Project Memory

Updated: 2026-12-05 (Africa/Cairo). This is the concise shared source of project intent and current evidence for Codex, Antigravity, Goose, Git, and CI. Read this and `.agents/target-invariants.json` before editing.

## North Star

Deliver a dependable, private-by-default, zero-incremental-cost ($0) 24/7 agent bridge: Cloudflare Workers Free + SQLite Durable Objects (`BridgeState` + isolated `OAuthState`) at the edge, with optional local Windows execution (`Codex`, `Goose`, `Gemini`, `@deepseek-ai/dsh`, DPAPI-booted `AI-Agent-Bridge-Daemon`) and documented external integrations. No paid add-ons, credit cards, or unstated credentials.

## Canonical IDs

- Notion collaboration hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3` / Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`.
- Slack project channel: `C0CML04BXS6` (bot + signing configured; interactive HITL UI proof open).
- Linear project: `P-KHA-1` (`LINEAR_API_KEY` set; `LINEAR_WEBHOOK_SECRET` empty).
- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev` (Version `b641f5a8-7fa0-47e5-a1c4-2ac4fc7296d5`).

## Current Verified Baseline (`2026-12-05`, `main @ 16807ab`+)

| Surface | State | Verified Evidence |
|---|---|---|
| Worker Edge & Split DOs | **LIVE** | `BridgeState` + `OAuthState` SQLite DOs; `/health`, `/status` (`daemons_connected=1`, `RUNNING`), `/mcp` (`19` targets incl. `dsh`, `zai`, `nvidia-nim`, `sambanova`, `groq`, `llm-mesh`). |
| Local Windows Daemon | **LIVE (DPAPI)** | Scheduled Task `AI-Agent-Bridge-Daemon` boots `local/daemon.mjs` via `use-vault-secret.ps1 -Name BRIDGE_MASTER_TOKEN -AsEnv`; plaintext `bridge-secret.txt` still present as fallback for `mcp-dynamic-gateway.mjs`. |
| OAuth 2.1 + `/mcp` | **VERIFIED_LIVE** | DCR + PKCE S256 + `CF_OAUTH_OWNER_PIN` live tested; `bridge:control` blocked (`400`/`403`); `/oauth/revoke` `200`. Open Issue `#25`: add `scope_denied` audit log + `mcp:read`-only 403 test. |
| `$0` LLM Mesh | **PARTIAL_LIVE** | `ZAI_API_KEY` & `GROQ_API_KEY` live `HTTP 200` + Worker `succeeded`; `@deepseek-ai/dsh` BYOK read-only live (`DSH_ZAI_RO_OK`, `DSH_DPAPI_RO_OK`). `NVIDIA_NIM_API_KEY` blocked on OTP/`No API Key Permissions` (ticket emailed to `verify@build.nvidia.com` & `help@build.nvidia.com`). SambaNova excluded (Stripe card required). |
| Instinct Gmail 1m Bridge | **VERIFIED_LIVE** | `AI-Agent-Bridge-Instinct` Apps Script (`everyMinutes(1)` trigger) delivered `[AI-BRIDGE] /code` email `gmail-1a246c9b69d3a0a6` in `29s` (`succeeded` `INSTINCT_LIVE_GMAIL_OK`). Open Issue `#30`: split `CF_HMAC_SECRET`. |
| Telegram `@khaled_bridge_2026_bot` | **PARTIAL_LIVE** | Allowlisted webhook + spoof rejection + daemon execution (`tg-99990002`) verified live; bidirectional bot->owner Telegram reply still open (`Issue #31`). |
| Windows Read-Only CLIs | **VERIFIED_LIVE** | `Goose` CLI `E:\Downloads\Goose\resources\bin\goose.exe` (`GOOSE_MODE=chat`) & `Gemini` (`GEMINI_CLI_TRUST_WORKSPACE=false`) blocked sentinel writes (`sentinel_created=false`). |
| GitHub CI & Scans | **GREEN** | `main @ 16807ab` all 4 workflows green + `cloud-agent-runner.yml` run `47466523731` green (`GITHUB_DISPATCH_TOKEN` still `EMPTY` for Worker->GH `repository_dispatch`). |

## Open Hardening Backlog (GitHub Issues `#22`–`#31`)
- **P0:** `#22` (F1 bypass via `[Cloud fallback: ...]` prefix on `detectFalseSuccessOutput`), `#23` (verify/close with live CI run IDs).
- **P1:** `#24` (cloud `retry_wait` consumer + PAUSED->RUNNING resume), `#25` (`scope_denied` audit event + read-only token live 403), `#26` (audit retention >1000 / archive or decision), `#27` (`main` commit count accuracy & commit mutation/fuzz scripts), `#29` (mandatory dispatch HITL gate for privileged modes), `#30` (`CF_HMAC_SECRET` split & rotation).
- **P2:** `#28` (`muse` executor vs enum removal — `www.meta.ai` lacks custom MCP), `#31` (ChatGPT-v5 live plugin + Telegram reply delivery; Instinct E2E solved).
