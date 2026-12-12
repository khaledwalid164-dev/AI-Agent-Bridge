# AI-Agent-Bridge — Shared Project Memory

Updated: 2026-12-09 (Africa/Cairo). This is the concise shared source of project intent and current evidence for Codex (`gpt-6-luna low`), Claude Code, Antigravity, DeepSeek (`dsh`), Goose, Muse, Git, and CI. Read this and `.agents/target-invariants.json` before editing.

## North Star

Deliver a dependable, private-by-default, zero-incremental-cost ($0) 24/7 agent bridge: Cloudflare Workers Free + SQLite Durable Objects (`BridgeState` + isolated `OAuthState`) at the edge, with optional local Windows execution (`Codex`, `Goose`, `Gemini`, `@deepseek-ai/dsh`, DPAPI-booted `AI-Agent-Bridge-Daemon`) and documented external integrations. No paid add-ons, credit cards, or unstated credentials.

## Canonical IDs

- Notion collaboration hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3` / Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`.
- Slack project channel: `C0CML04BXS6` (bot + signing configured; interactive HITL UI proof open).
- Linear project: `P-KHA-1` (`LINEAR_API_KEY` + `LINEAR_WEBHOOK_SECRET` active & verified live on webhook `09a85929`).
- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev` (check `/status` or `bridge_status` `worker_version` for current deployed revision).
- Windows Scheduled Tasks: `AI-Agent-Bridge-Daemon`, `AI-Agent-Bridge-CrossSync` (15s telemetry bridge), `AI-Agent-Bridge-FreeAudit`, `AI-Agent-Bridge-SelfHeal`.

## Current Verified Baseline (`2026-12-09`, multi-wave personalization, multimodal, mesh & cross-sync)

| Surface | State | Verified Evidence |
|---|---|---|
| Worker Edge & Split DOs | **LIVE** | `BridgeState` + `OAuthState` SQLite DOs; `/health`, `/status` (`daemons_connected=1`, `RUNNING`, `audit_window.total_ever >= MAX(seq)`), `/mcp` (`AI-Agent-Bridge-v5` invoked live from ChatGPT UI: `chatgpt-ui-live-v35` -> `succeeded`). |
| Local Windows Daemon & Self-Heal | **LIVE (DPAPI)** | Single `AI-Agent-Bridge-Daemon` process (`local/daemon.mjs` + PR `#49` SHA-256 backup naming + ack verification) and bounded `scripts/self-heal.mjs` (`npm run self-check` -> `pass`, `daemons_connected=1`, `RUNNING`, atomic `latest.json.lock` write + worktree installer guard). |
| OAuth 2.1 + `/mcp` & `#22`–`#31` | **ALL CLOSED** | Issues `#22`–`#31` resolved: F1 fallback-prefix & SQLite trigger (`409 invalid_success` verified live), cloud `retry_wait` + `PAUSED->RUNNING` recovery, `scope_denied` audits, bounded 1,000-row retention + accurate `total_ever`, committed mutation/fuzz harnesses, muse admitted with fallback gate (policy decision pending), mandatory single-use HITL grant, `CF_HMAC_SECRET` split (`401`/`200` verified live), and bidirectional Telegram + live ChatGPT UI proofs. |
| `$0` LLM Mesh & DSH Two-Tier | **PARTIAL_LIVE** | `ZAI_API_KEY`, `GEMINI_API_KEY`, `COHERE_API_KEY`, & `GROQ_API_KEY` verified live; `dsh` supports OpenRouter free models, Cohere, Cloudflare AI (`CLOUDFLARE_AI_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` DPAPI), and per-attempt child env isolation (`Invoke-WithScopedProviderEnv` in `scripts/lib/dsh-launcher.psm1` + `scripts/run-dsh-dpapi.ps1`), plus non-DSH env isolation (`DSH_ONLY_LLM_ENV_RE`). `NVIDIA_NIM_API_KEY` awaits verification (`401` confirmed) and defaults off unless `DSH_NVIDIA_NIM_FREE_ENDPOINT=1`; PRs `#74`–`#93` (`71ba0c6`) + Worker `6e531036-745b-4ba7-808c-c5e7fabc34df`. |
| Instinct Gmail 1m Bridge | **VERIFIED_LIVE** | `AI-Agent-Bridge-Instinct` Apps Script updated with `CF_HMAC_SECRET` (`BRIDGE_WEBHOOK_SECRET` deleted; `0%` trigger errors; `gmail-1a246c9b69d3a0a6` `succeeded` `INSTINCT_LIVE_GMAIL_OK`). |
| Telegram `@khaled_bridge_2026_bot` | **VERIFIED_LIVE** | Bidirectional webhook (`tg-1796492866` `succeeded`, `telegram_reply_delivery=delivered`). |
| Client Intelligence, Personalization & Brokers | **MERGED & TESTED** | `migrations/0005`–`0007` (`src/personalization.mjs`, `src/client-intelligence.mjs`): bilingual EN/AR topic scoring, `/interests` `/preferences` `/recommend` `/mute`, `bridge_user_preferences` / `bridge_user_recommendations` / `bridge_record_feedback` / `bridge_client_report`, Gemini multimodal header + video thumbnail fallback, Outlook forwarder + HMAC email digest webhook, Slack `interactivity`. |
| Windows Read-Only CLIs, `Muse` & `E:`-Only Policy | **VERIFIED_LIVE** | `Codex` pinned strictly to `gpt-6-luna` / `low`; `Claude Code` (`run-claude-dpapi.ps1`) & `Muse` (`run-muse-dpapi.ps1`) use FreeLLMAPI loopback; `Goose` (`GOOSE_MODE=chat`) & `Gemini` (`GEMINI_CLI_TRUST_WORKSPACE=false`) block writes; `AI-Agent-Bridge-CrossSync` mirrors live cross-session + Codex feeds to `E:\AI-Workspace\state\LIVE_CROSS_SESSION_FEED.md`; `drift-guardian` enforces `E:\AI-Workspace\` only. |
| GitHub CI & Scans | **GREEN ON RECENT HEADS (dated)** | First green check-runs 2026-12-11 (PRs #155-#161, Drift Guardian + secret-scan passing; 188 historical failure mails, zero success mail ever as of OMEGA-13; no branch protection). Earlier verified on `main @ 71ba0c6` + local verification gates: `node --test`, mutation suite (`scripts/mutation-test.py`), fuzz (`scripts/fuzz-endpoints.mjs`), `evals/run-zero-cost-evals.mjs`, `bridge-doctor --lint`, `drift-guardian`, `chemeng-core-mcp` unit tests, WinPS 5.1 `dsh-launcher-mocks.ps1` & `pwsh-bridge-sync.test.mjs`, pinned Gitleaks & Betterleaks `0` leaks. Live Worker `6e531036-745b-4ba7-808c-c5e7fabc34df` deployed and verified on `/health`, `/.well-known/oauth-protected-resource/mcp`, `/mcp`, and live Worker->Daemon->Codex E2E. |
| Linear & Notion Webhooks | **VERIFIED_LIVE** | Both `LINEAR_WEBHOOK_SECRET` and `NOTION_WEBHOOK_SECRET` (setup window closed `409`) synced to DPAPI/Cloudflare and proven live (`401` invalid sig, `200` signed + deduped). |

## Open External Dependencies (Non-Code)
- `NVIDIA_NIM_API_KEY`: waiting for NVIDIA support verification (`verify@build.nvidia.com` / `help@build.nvidia.com`) under `$0` no-card rule.
- `SAMBANOVA_API_KEY`: excluded due to Stripe credit-card gate under `$0` no-card rule.
- Note on `GITHUB_DISPATCH_TOKEN`: owner-managed credential; owner can rotate to a single-repo fine-grained PAT after signing into GitHub in browser.

## Resolved Cloud/Local Findings (`2026-12-06`)
- **P1 false success closure:** `src/cloud-executor.mjs:detectFalseSuccessOutput` and `local/daemon.mjs` reject fenced JSON `error` envelopes and explicit `CRITICAL_FAILURE:`/`ERROR_CODE:` markers (preserving explanatory prose examples); verified live on Worker `57e2447a` (`409 invalid_success`) and `17/17` mutation suite.
- **P2 status contract & self-heal reliability:** Live `/jobs/status` on `dead_letter` rows (`live-dsh-dpapi-1796509159`, `live-409-probe-1796514756239`) returns `is_terminal_failure: true`; `scripts/self-heal.mjs` fixed duplicate-import syntax bug + added atomic report locking and `scripts/register-self-heal-task.ps1` worktree guard. Live 4-way chat active in `.agents/LIVE_CHAT.md`.
- Note on unverified optional flows: interactive Slack HITL button click & outbound Gmail reply remain unexercised live (`inbound 1-min Gmail E2E` and `Telegram bidirectional delivery` are live-verified).

## Ops Sync Automation & Broadcast Capabilities (`2026-12-09`)
- **Bidirectional Sync (`scripts/agent-live-sync.mjs`):** DPAPI auto-resolution for Edge `/chat/sync` (`BRIDGE_AUTO_DPAPI=1`), enriched `session-start` (`LIVE_CHAT_RECENT`, `CROSS_SESSION_FEED`, `LATEST_DEPLOY_STATUS`), and fast `pre-tool` `[LIVE-CHAT-DELTA]` cursor notifications (`.sync-cursor-<harness>.json`).
- **Auto-Broadcast & Encrypted Backups:** `scripts/broadcast-milestone.mjs` fans out redacted milestone records to `docs/SYSTEM_AUDIT_HISTORY.md`, `.agents/PROJECT_MEMORY.md`, `LIVE_CHAT.md`, Edge `/chat/sync`, Slack, Notion, GitHub, and Linear; `scripts/backup-bridge-state.ps1` writes DPAPI-safe 7-snapshot git bundles under `E:\AI-Workspace\backups\AI-Agent-Bridge\`.
- **Muse, Rotating FreeAudit & Instinct:** `run-muse-dpapi.ps1` & `run-continuous-free-audit.ps1` (`-Slice auto`) push to Edge `/chat/sync` + optional `-Broadcast`; `gmail-instinct-apps-script.gs` adds HMAC-verified `doPost(e)` replies and `poll-outlook-instinct.ps1` safely polls Outlook MAPI COM.

## Recent Milestones
- [2026-12-11T05:17:56.463Z] **Root-Cause Multi-Agent Fixes Complete: Claude, Muse, Goose, DSH, Skills=0 Warn & Self-Heal=0 Fail**: Unified sibling c1038e21 (GitHub Copilot + OMEGA-11 delivery/false-success) with PRs #149-#152: 0-warning OpenClaw skills across all 14 skills, gateway *.workers.dev wildcard removed + cross-platform ChemEng, ClaudeCode= (commit `1cda230`)
- [2026-12-11T04:37:23.342Z] **Multi-Agent Wave Complete: EWMA Health, Gemini PDF UX, Self-Heal & OpenClaw Fix**: Merged PRs #142-#148 across Codex, Claude, DSH, Muse, Research, and Subagents: stale mutex reclamation + betterleaks=0, 14s interactive mesh budget, native Gemini PDF + sendChatAction + 1-tap callback_query onboarding, b (commit `f1b95fa`)
- [2026-12-11T04:09:24.228Z] **P2 Polish & Live Model Sync Deployed**: Merged PR #140 (deadline-bounded mesh retries/timeouts, chunked Telegram & proactive digest replies) and PR #141 (live-verified Gemini flash-lite-preview, LLM7 default, Kilo :free, and OVH DeepSeek defaults); verified 38 (commit `f767262`)
- [2026-12-11T03:31:49.550Z] **Mistral Free API Connected & Verified Live**: Verified MISTRAL_API_KEY in DPAPI vault & Cloudflare Worker; disabled zero-balance JINA_READER_OPT_IN so direct Worker SSRF-safe URL reader works without 402/balance error; NVIDIA NIM left on human password/passkey gate. (commit `b190cf8`) (worker `7c972022-348b-44ad-aba1-24e70e7abfb5`)
- [2026-12-11T03:11:28.905Z] **Security Hardening, Live Codex Sync & Muse/Instinct Council Deployed**: Merged PR #136 (live Codex delta sync, broadcast-milestone, E: backups, Gmail doPost, Outlook/Muse loop), PR #137 (mesh/council hardening + live Muse & Instinct advisors), PR #138 (P0-P2 Worker/Ingress/MCP fixes); provis (commit `76abe6f`) (worker `7c972022-348b-44ad-aba1-24e70e7abfb5`)
