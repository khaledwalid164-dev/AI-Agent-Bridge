# AI-Agent-Bridge — Shared Engineering Contract

## Required pre-edit and finish gate
- **Mandatory Live Sync First:** Before ANY task, read `.agents/LIVE_WORKSPACE_STATE.md`, `.agents/LIVE_CHAT.md`, `E:\AI-Workspace\state\LIVE_CROSS_SESSION_FEED.md` (local Windows only; cloud/CI/Linux or quota-down: repo copies + `docs/CLAIMS.md`/`docs/khaled-actions.md`, state degraded mode), `.agents/HANDOFF_LOG.md`, `.agents/PROJECT_MEMORY.md`, `.agents/target-invariants.json`; call `bridge_sync` (`live_sync_project_brief` + `live_sync_chat_read`) or `node scripts/agent-live-sync.mjs --mode=session-start`. Sync across Antigravity, Codex (`gpt-6-luna low`), `dsh`, Goose, Claude Code, Muse, PowerShell; run `scripts/cross-session-sync.mjs`/`watch-cross-sync.ps1`; rebase/merge `origin/main` before landing worktrees; scheduled `$0` audits via `scripts/run-continuous-free-audit.ps1`. Post tasks, findings, locks, and verified results in `.agents/LIVE_CHAT.md`.
- Before finishing, run `node scripts/drift-guardian.mjs --mode=stop` and `node scripts/agent-live-sync.mjs --mode=stop`, and report actual results.

## Non-Negotiable Invariants
1. **Strict `$0` Budget:** Cloudflare Workers Free, Workers AI Free, Gemini Free, finite GitHub Actions free minutes, existing Codex CLI login, and MIT/Apache-2.0/BSD OSS only. ChatGPT Plus alone does not grant custom MCP access. Keep `traces.enabled = false`, `traces.persist = false`, and `logs.invocation_logs = false` in `wrangler.jsonc`.
2. **Strict `E:\AI-Workspace\` (`E:`-Only):** Nothing project-related on `C:\`; worktrees, caches, logs, venvs, models, temp, outputs, backups, browsers, helper scripts live on `E:\AI-Workspace\`. Verify `E:` paths before writing outside checkout.
3. **Zero Secrets & Zero Fabrication:** Never print, log, or commit API keys, bearer tokens, or OAuth PINs. Never claim a test or deploy passed without real command output.
4. **No Test Tampering:** Never weaken/delete/skip assertions to pass gates. If `AGENTS.md` conflicts with live code, trust code and flag drift.
5. **Drift Guardian:** Run `node scripts/drift-guardian.mjs --mode=pre-tool --harness=codex` before risky operations and `node scripts/drift-guardian.mjs --mode=stop` before completion. A failed gate means fix the specific invariant, not suppress the check.
6. **Shared Memory:** Read `.agents/PROJECT_MEMORY.md` and `.agents/target-invariants.json` before edits. Keep memory inventory under 150 lines with current evidence dates.
7. **Codex Cap:** Codex MUST NEVER exceed `gpt-6-luna` / `model_reasoning_effort = "low"`. Keep both pinned in `E:\AI-Workspace\codex-home\config.toml`.
8. **DSH `$0` Free Policy:** `dsh` uses NVIDIA free endpoint (`nvidia/nemotron-3-ultra-550b-a55b`, fallback `nvidia/nemotron-3.5-super-vl-120b-a12b`) only when `NVIDIA_NIM_API_KEY` + `DSH_NVIDIA_NIM_FREE_ENDPOINT=1` are set (fail-closed on 402/403/429 unless `DSH_NVIDIA_NIM_FREE_FALLBACK=google`). Otherwise strongest tasks use `google/gemini-3.6-flash` -> `google/gemini-3-flash-preview` -> `zai/glm-4.7-flash` -> `groq/openai/gpt-oss-120b` -> `google/gemma-4-26b-a4b-it`; normal tasks use `zai/glm-4.7-flash` -> `zai/glm-4.5-flash` -> `google/gemini-3.1-flash-lite` -> `google/gemma-4-26b-a4b-it`; never paid `zai/glm-5.3-flash`.
9. **Minimal-Load Orchestrator:** Antigravity exerts minimal direct load (slicing, reviewing diffs, running final gates) and pushes parallel work across `dsh`, `claude-code`, `codex` (`gpt-6-luna low`), and `goose` in isolated `E:\AI-Workspace\worktrees\`.
10. **Owner Approval for Secrets/External Sends:** Resolve missing internal configs only with owner approval for anything secret-bearing; open browser tabs only when genuine human login/OAuth consent is needed.
11. **Continuous Bidirectional Live Sync:** Keep `agent-live-sync.mjs`, `cross-session-sync.mjs`, `Muse`, and `Instinct` (Outlook; Gmail checks suspended by Khaled since 2026-12-12, Gmail reply leg not live-proven) synchronized across all harnesses.
12. **Document Everything on GitHub & Broadcast:** Document every owner change, deploy, gate flip, PR, and interlink in `docs/`, `CHANGELOG.md`, and PR descriptions (secret names only). On shipped milestones, subject to owner approval for external sends (Slack/Notion/Linear/GitHub posts follow the owner's standing coordination orders; anything beyond them needs his explicit approval), run `node scripts/broadcast-milestone.mjs` and `scripts/backup-bridge-state.ps1` (`E:\AI-Workspace\backups\AI-Agent-Bridge\`).

## Current state (2026-12-14 historical anchor — live ledger in docs/OWNER-CHANGE-LOG.md)
- Historical baseline: pin `014b835` (`49095077`); PR #165 merged `0a99960` (`ci`+`evals`+`guardian`, 0 approvals) green at `a27fad8` (49209896832/…893/…741).
- Current live state (`2026-12-18`, branch hardening toward `v3.21.0`): `package.json` baseline remains `3.20.0` (pinned by tests); `origin/main` at `584a0eb` (PRs `#121..#204`); live Worker `5203060d` (`2026-12-17T22:28:37Z`, pre-`#203`/`#204`); `SCOPED_TOKENS_STRICT=1` (`8/8` distinct) + `MUSE_ENABLED=1` opt-in (executor/self-reported, `UNVERIFIED` independently by Instinct; Stage 2+ gates off); Telegram `/muse` & downstream agent handoffs `LIVE-UNPROVEN` (pending live canary), media creation `CODE-ONLY` (`PR #203` `6521d8d`); Notion webhook HOLD; B4 open (ceiling 99); DOT-3 pending. See [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md).

## Exact Verification Commands (Run Before Any Completion Claim)
- Tests: `node --test` | Evals: `node evals/run-zero-cost-evals.mjs`
- Secret scan: `E:\AI-Workspace\bin\gitleaks.exe detect --source . --log-opts="--all" --exit-code 1` (Windows) or `gitleaks detect --source . --log-opts="--all" --exit-code 1` (Linux/macOS/CI portable fallback)
- Worker deploy: **Khaled/Codex only**, explicitly pinned SHA (detached), after tests+evals+secret scan pass on it; newer `main` needs joint re-pin — never ad hoc. `npx.cmd --no-install wrangler deploy`. Muse/Instinct never deploy.

## Parallel File Ownership
- **Cloud Core (`src/`):** `src/worker.mjs`, `src/ingress.mjs`, `src/mcp.mjs`, `src/cloud-executor.mjs`, `src/oauth-mcp.mjs`, `src/antigravity-adapter.mjs`, `wrangler.jsonc`.
- **Local & CI (`local/`, `.github/`, `deploy/`):** Local daemons, routers, CI workflows, and docs.

## Persistent agent context
- Codex home: `E:\AI-Workspace\codex-home`; Claude Code home: `E:\AI-Workspace\claude-home` (`scripts/run-claude-dpapi.ps1` -> FreeLLMAPI `http://127.0.0.1:3131` only, fail-closed without DPAPI `FREELLMAPI_UNIFIED_KEY`). Keep auth outside Git.
- Store caches, temp, worktrees, logs, and artifacts under `E:\AI-Workspace\`; enable hooks: `git config core.hooksPath .githooks`.

## Architecture Pointers
- Edge DO, OAuth 2.1, MCP, A2A v1.0 & 24/7 Cloud Executor: `src/`
- Complete Interlink Map & Owner Change Log: `docs/ECOSYSTEM-INTERLINKS.md`, `docs/OWNER-CHANGE-LOG.md`, `CHANGELOG.md`
- Local Windows daemon, CLI routers & Dynamic MCP Gateway: `scripts/` & `local/`
- ChemEng CoolProp MCP showcase (`E:\AI-Workspace\venvs\chemeng`): `plugins/chemeng-core-mcp/`
- Rules, blueprint, protocol & handoffs: `.agents/rules/*.md`, `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md`, `.agents/AGENT_TEAM_PROTOCOL.md`, `.agents/HANDOFF_LOG.md`.
