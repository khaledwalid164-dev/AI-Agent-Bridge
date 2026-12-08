# AI-Agent-Bridge — Shared Project Memory

Updated: 2026-12-07 (Africa/Cairo). This is the concise shared source of project intent and current evidence for Codex, Antigravity, DeepSeek (`dsh`), Goose, Git, and CI. Read this and `.agents/target-invariants.json` before editing.

## North Star

Deliver a dependable, private-by-default, zero-incremental-cost ($0) 24/7 agent bridge: Cloudflare Workers Free + SQLite Durable Objects (`BridgeState` + isolated `OAuthState`) at the edge, with optional local Windows execution (`Codex`, `Goose`, `Gemini`, `@deepseek-ai/dsh`, DPAPI-booted `AI-Agent-Bridge-Daemon`) and documented external integrations. No paid add-ons, credit cards, or unstated credentials.

## Canonical IDs

- Notion collaboration hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3` / Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`.
- Slack project channel: `C0CML04BXS6` (bot + signing configured; interactive HITL UI proof open).
- Linear project: `P-KHA-1` (`LINEAR_API_KEY` + `LINEAR_WEBHOOK_SECRET` active & verified live on webhook `09a85929`).
- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev` (Version `b9e79f20-b40e-4c61-9fde-34d9f9ba406f`).

## Current Verified Baseline (`2026-12-07`, 5-way full-codebase hardening)

| Surface | State | Verified Evidence |
|---|---|---|
| Worker Edge & Split DOs | **LIVE** | `BridgeState` + `OAuthState` SQLite DOs; `/health`, `/status` (`daemons_connected=1`, `RUNNING`, `audit_window.total_ever >= MAX(seq)`), `/mcp` (`AI-Agent-Bridge-v5` invoked live from ChatGPT UI: `chatgpt-ui-live-v35` -> `succeeded`). |
| Local Windows Daemon & Self-Heal | **LIVE (DPAPI)** | Single `AI-Agent-Bridge-Daemon` process (`local/daemon.mjs` + PR `#49` SHA-256 backup naming + ack verification) and bounded `scripts/self-heal.mjs` (`npm run self-check` -> `pass`, `daemons_connected=1`, `RUNNING`, atomic `latest.json.lock` write + worktree installer guard). |
| OAuth 2.1 + `/mcp` & `#22`–`#31` | **ALL CLOSED** | Issues `#22`–`#31` resolved: F1 fallback-prefix & SQLite trigger (`409 invalid_success` verified live), cloud `retry_wait` + `PAUSED->RUNNING` recovery, `scope_denied` audits, bounded 1,000-row retention + accurate `total_ever`, committed mutation/fuzz harnesses, unsupported `muse` rejection, mandatory single-use HITL grant, `CF_HMAC_SECRET` split (`401`/`200` verified live), and bidirectional Telegram + live ChatGPT UI proofs. |
| `$0` LLM Mesh & DSH Two-Tier | **PARTIAL_LIVE** | `ZAI_API_KEY`, `GEMINI_API_KEY`, & `GROQ_API_KEY` verified live (`HTTP 200`); `dsh` supports OpenRouter free models (`nvidia/nemotron-3-ultra-550b-a55b:free`, `nvidia/nemotron-3.5-super-vl:free`, `openrouter/free`), Cohere (`command-a-plus-05-2026`, `command-a-03-2025`), Cloudflare AI (`CLOUDFLARE_AI_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` DPAPI), and `google/gemma-4-31b-it`, with explicit provider override fallbacks and non-DSH env isolation (`DSH_ONLY_LLM_ENV_RE`). DSH uses two-tier selection (`strongest`: opt-in `nvidia-nim/nvidia/nemotron-3-ultra-550b-a55b` -> `nemotron-3.5-super-vl-120b-a12b` with `DSH_NVIDIA_NIM_FREE_ENDPOINT=1`, else `google/gemini-3.6-flash` -> `google/gemini-3-flash-preview` -> `zai/glm-4.7-flash` -> `groq/openai/gpt-oss-120b`; `unlimited`: `zai/glm-4.7-flash` -> `zai/glm-4.5-flash` -> `google/gemini-3.1-flash-lite` -> `google/gemma-4-26b-a4b-it`) with `bridge_sync`, `bridge_gateway`, and `chemeng_core` MCPs. `NVIDIA_NIM_API_KEY` awaits verification and defaults off unless `DSH_NVIDIA_NIM_FREE_ENDPOINT=1`; PRs `#74`–`#85` (`35d78a7`) + Worker `2a300e54-408c-4a7a-bdef-224dd4270c34`. |
| Instinct Gmail 1m Bridge | **VERIFIED_LIVE** | `AI-Agent-Bridge-Instinct` Apps Script updated with `CF_HMAC_SECRET` (`BRIDGE_WEBHOOK_SECRET` deleted; `0%` trigger errors; `gmail-1a246c9b69d3a0a6` `succeeded` `INSTINCT_LIVE_GMAIL_OK`). |
| Telegram `@khaled_bridge_2026_bot` | **VERIFIED_LIVE** | Bidirectional webhook (`tg-1796492866` `succeeded`, `telegram_reply_delivery=delivered`). |
| Windows Read-Only CLIs | **VERIFIED_LIVE** | `Goose` CLI `E:\Downloads\Goose\resources\bin\goose.exe` (`GOOSE_MODE=chat`) & `Gemini` (`GEMINI_CLI_TRUST_WORKSPACE=false`) blocked sentinel writes (`sentinel_created=false`). |
| GitHub CI & Scans | **GREEN** | Verified on `main @ 35d78a7` + local verification gates: `node --test`, mutation suite (`scripts/mutation-test.py`), fuzz (`scripts/fuzz-endpoints.mjs`), `evals/run-zero-cost-evals.mjs`, `bridge-doctor --lint`, `drift-guardian`, `chemeng-core-mcp` unit tests, pinned Gitleaks & Betterleaks `0` leaks. Live Worker `2a300e54-408c-4a7a-bdef-224dd4270c34` deployed and verified on `/health`, `/.well-known/oauth-protected-resource/mcp`, and `/mcp`. |
| Linear & Notion Webhooks | **VERIFIED_LIVE** | Both `LINEAR_WEBHOOK_SECRET` (`len=51`, webhook `09a85929`) and `NOTION_WEBHOOK_SECRET` (`len=50`, setup window closed `409`) synced to DPAPI/Cloudflare and proven live (`401` invalid sig, `200` signed + deduped). |

## Open External Dependencies (Non-Code)
- `NVIDIA_NIM_API_KEY`: waiting for NVIDIA support verification (`verify@build.nvidia.com` / `help@build.nvidia.com`) under `$0` no-card rule.
- `SAMBANOVA_API_KEY`: excluded due to Stripe credit-card gate under `$0` no-card rule.
- Note on `GITHUB_DISPATCH_TOKEN`: bound from local `git credential` OAuth credential (`repo, workflow`); owner can rotate to a single-repo fine-grained PAT after signing into GitHub in browser.

## Resolved Cloud/Local Findings (`2026-12-06`)
- **P1 false success closure:** `src/cloud-executor.mjs:detectFalseSuccessOutput` and `local/daemon.mjs` reject fenced JSON `error` envelopes and explicit `CRITICAL_FAILURE:`/`ERROR_CODE:` markers (preserving explanatory prose examples); verified live on Worker `57e2447a` (`409 invalid_success`) and `17/17` mutation suite.
- **P2 status contract & self-heal reliability:** Live `/jobs/status` on `dead_letter` rows (`live-dsh-dpapi-1796509159`, `live-409-probe-1796514756239`) returns `is_terminal_failure: true`; `scripts/self-heal.mjs` fixed duplicate-import syntax bug + added atomic report locking and `scripts/register-self-heal-task.ps1` worktree guard. Live 4-way chat active in `.agents/LIVE_CHAT.md`.
- Note on unverified optional flows: interactive Slack HITL button click & outbound Gmail reply remain unexercised live (`inbound 1-min Gmail E2E` and `Telegram bidirectional delivery` are live-verified).
