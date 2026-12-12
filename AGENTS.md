# AI-Agent-Bridge — Shared Engineering Contract

## Required pre-edit and finish gate
- **Mandatory Real-Time Live Sync & Instant Task Chat First:** Before ANY task, read `.agents/LIVE_WORKSPACE_STATE.md`, `.agents/LIVE_CHAT.md`, `E:\AI-Workspace\state\LIVE_CROSS_SESSION_FEED.md` (local Windows agents only; cloud/CI/Linux agents and quota-down periods use the repo copies + `docs/CLAIMS.md`/`docs/khaled-actions.md` as fallback and state that degraded mode explicitly), `.agents/HANDOFF_LOG.md`, `.agents/PROJECT_MEMORY.md`, and `.agents/target-invariants.json` (and call `bridge_sync` -> `live_sync_project_brief` + `live_sync_chat_read` or `node scripts/agent-live-sync.mjs --mode=session-start`) to synchronize in real time across **Antigravity (main & forked chats)**, **Codex (`gpt-6-luna low`)**, **DeepSeek Harness (`dsh`)**, **Goose**, **Claude Code (`claude-code`)**, **Muse (`muse`)**, and **PowerShell**. Run `scripts/cross-session-sync.mjs` / `scripts/watch-cross-sync.ps1` so sibling Antigravity sessions, Codex user prompts, and worktree file ownership stay visible without collisions; always rebase/merge `origin/main` before landing parallel worktrees (`tg-*`, `wave-*`). Use `scripts/run-continuous-free-audit.ps1` for scheduled `$0` parallel Claude Code + DSH + Muse read-only health audits logged to `E:\AI-Workspace\logs\continuous-audit\`. Every agent MUST immediately broadcast and discuss every project task, finding, lock, and verified result in `.agents/LIVE_CHAT.md` via `live_sync_chat_post` / `live_sync_team_split` so all harnesses stay continuously synchronized.
- Before finishing, run `node scripts/drift-guardian.mjs --mode=stop` and `node scripts/agent-live-sync.mjs --mode=stop`, and report their actual results.

## Non-Negotiable Invariants
1. **Strict `$0` Budget:** Cloudflare Workers Free, Workers AI Free, eligible Gemini Free usage, finite GitHub Actions free minutes, existing Codex CLI subscription login, and MIT/Apache-2.0/BSD OSS only. A ChatGPT Plus subscription alone does not establish custom MCP access. Keep `traces.enabled = false`, `traces.persist = false`, and `logs.invocation_logs = false` in `wrangler.jsonc`.
2. **Strict `E:\AI-Workspace\` (`E:`-Only) Isolation Rule:** **NOTHING** belonging to the project may be added, cached, downloaded, or written to `C:\`. ALL project worktrees, caches, logs, venvs, models, temp files, outputs, backups, browser binaries, and helper scripts MUST live strictly on `E:\` (`E:\AI-Workspace\`). Every local Windows agent (`Antigravity`, `Codex`, `DeepSeek dsh`, `Goose`, `PowerShell`) must verify target paths resolve on `E:` before writing any artifact outside the tracked git checkout. Cloud/CI/Linux agents cannot use `E:` — they work inside the tracked checkout / their own workspace and must not write project artifacts elsewhere.
3. **Zero Secrets & Zero Fabrication:** Never print, log, or commit API keys, bearer tokens, or OAuth PINs. Never claim a test or deploy passed without real command output.
4. **No Test Tampering:** Never pass a verification gate by deleting, skipping, or weakening existing assertions. If `AGENTS.md` conflicts with live source code, trust the code and flag the drift.
5. **Drift Guardian:** Run `node scripts/drift-guardian.mjs --mode=pre-tool --harness=codex` before risky operations and `node scripts/drift-guardian.mjs --mode=stop` before completion. A failed gate means fix the specific invariant, not suppress the check.
6. **Shared Memory:** Read `.agents/PROJECT_MEMORY.md` and `.agents/target-invariants.json` before edits. Keep the memory inventory under 150 lines and update evidence dates rather than repeating stale status as current.
7. **Codex Model & Reasoning Cap:** Codex MUST NEVER use any model above `gpt-6-luna` (`GPT-6 Luna`) or any `model_reasoning_effort` above `low` (`Light`). Keep `model = "gpt-6-luna"` and `model_reasoning_effort = "low"` pinned in `E:\AI-Workspace\codex-home\config.toml`.
8. **DSH `$0` Two-Tier Free Policy:** DeepSeek Harness (`dsh`) uses NVIDIA's free endpoint (`nvidia/nemotron-3-ultra-550b-a55b`, fallback `nvidia/nemotron-3.5-super-vl-120b-a12b`) for strongest tasks only when `NVIDIA_NIM_API_KEY` + `DSH_NVIDIA_NIM_FREE_ENDPOINT=1` are set; NIM quota/402/403/429 stops fail-closed unless `DSH_NVIDIA_NIM_FREE_FALLBACK=google`. Without NIM opt-in, strongest tasks use `google/gemini-3.6-flash` -> `google/gemini-3-flash-preview` -> `zai/glm-4.7-flash` -> `groq/openai/gpt-oss-120b` -> `google/gemma-4-26b-a4b-it`; normal tasks use `zai/glm-4.7-flash` -> `zai/glm-4.5-flash` -> `google/gemini-3.1-flash-lite` -> `google/gemma-4-26b-a4b-it`; never select paid `zai/glm-5.3-flash`.
9. **Minimal-Load Orchestrator Rule:** Antigravity MUST exert minimal direct load (steering, slicing, reviewing diffs, running final gates only) and continuously push maximum parallel multi-subagent workload across `dsh`, `claude-code`, `codex` (`gpt-6-luna low`), and `goose` in isolated `E:\AI-Workspace\worktrees\` using all healthy `$0` APIs.
10. **Auto-Complete Internal Configs Without Blocking:** Resolve missing internal configs only with owner approval for anything secret-bearing (secrets, webhooks, DPAPI keys); never auto-resolve secrets without asking the owner; only open browser tabs and wait when genuine human login/OAuth consent is required.
11. **Continuous Bidirectional Live Sync:** Keep `agent-live-sync.mjs` (`session-start` + `pre-tool` `[LIVE-CHAT-DELTA]` + Edge `/chat/sync`), `cross-session-sync.mjs`, `Muse`, and `Instinct` (Outlook; Gmail checks suspended by Khaled 2026-12-12 until he re-enables them, and the Gmail reply leg is not live-proven) synchronized in real time across Codex, Antigravity, DSH, Claude Code, and Goose.
12. **Auto-Document, Broadcast & Encrypted Backup:** On every shipped milestone, subject to owner approval for external sends (Slack/Notion/Linear/GitHub posts follow the owner's standing coordination orders; anything beyond them needs his explicit approval), run `node scripts/broadcast-milestone.mjs` (updating `.agents/PROJECT_MEMORY.md`, `docs/SYSTEM_AUDIT_HISTORY.md`, `LIVE_CHAT.md`, Edge `/chat/sync`, GitHub, Slack, Notion, Linear) and `scripts/backup-bridge-state.ps1` (`E:\AI-Workspace\backups\AI-Agent-Bridge\`).

## Current state (2026-12-12 evening — verify in docs/CLAIMS.md before acting)
- Deployed pin `014b835` (Version `49095077-704a-4e60-8e25-b386f163c9ae`, 2026-12-12 ~18:25 EET); `main` `0017428` (suite 652/641/0/11) is ahead and main-only until a re-pinned second deploy.
- DO rows-read quota exhausted until reset 2026-12-13 02:00 EET; live verification pending post-reset (DOT-3).
- Notion webhook delivery PAUSED since 2026-12-12 11:11 EET; Resume only after reset + endpoint verification.
- Branch protection NOT enabled; aggregate `ci` job not yet applied (patch on Issue #162 comment 7655918619). Required-checks policy: `ci` + `evals` + `guardian`, 0 approvals.
- B4 open (ceiling 99) pending Khaled decision; `MUSE_ENABLED` default-off; OpenClaw shared-secret clients get 401 post-deploy (need `OPENCLAW_API_TOKEN`); Gmail checks suspended until Khaled re-enables.

## Exact Verification Commands (Run Before Any Completion Claim)
- Unit & integration tests: `node --test`
- Zero-cost credentialless evals: `node evals/run-zero-cost-evals.mjs`
- Secret history scan (Windows): `E:\AI-Workspace\bin\gitleaks.exe detect --source . --log-opts="--all" --exit-code 1`
- Worker deploy: **Khaled/Codex only**, only the explicitly pinned SHA (detached checkout), only after tests + evals + secret scan pass on that SHA; a newer `main` needs an explicit joint re-pin before it may be deployed as a second deploy — never deploy current `main` ad hoc. Command (Khaled/Codex machine): `npx.cmd --no-install wrangler deploy`. Muse/Instinct never deploy.

## Parallel File Ownership
- **Cloud Core (`src/`):** `src/worker.mjs`, `src/ingress.mjs`, `src/mcp.mjs`, `src/cloud-executor.mjs`, `src/oauth-mcp.mjs`, `src/antigravity-adapter.mjs`, `wrangler.jsonc`.
- **Local & CI (`local/`, `.github/`, `deploy/`):** Local daemons, routers, CI workflows, and docs.

## Persistent agent context
- Codex home is `E:\AI-Workspace\codex-home` and Claude Code home is `E:\AI-Workspace\claude-home` (`scripts/run-claude-dpapi.ps1` -> FreeLLMAPI `http://127.0.0.1:3131` only, fail-closed without DPAPI `FREELLMAPI_UNIFIED_KEY`); keep user hooks/config there. Do not copy authentication files into this repository.
- Store all new caches, temp files, worktrees, logs, and artifacts under `E:\AI-Workspace\`.
- Activate repository Git hooks with `git config core.hooksPath .githooks`.

## Architecture Pointers
- Edge Durable Object, OAuth 2.1, MCP, A2A v1.0 & 24/7 Cloud Executor: `src/`
- Local Windows daemon, CLI routers & Dynamic MCP Gateway: `scripts/` & `local/`
- ChemEng CoolProp MCP showcase (`E:\AI-Workspace\venvs\chemeng`): `plugins/chemeng-core-mcp/`
- Modular scoped rules: `.agents/rules/*.md`
- On-demand full architecture: `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md`.
- Cross-agent ownership and coordination: `.agents/AGENT_TEAM_PROTOCOL.md`.
- Dated merge/deployment handoffs: `.agents/HANDOFF_LOG.md`.
