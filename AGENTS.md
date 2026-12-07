# AI-Agent-Bridge — Shared Engineering Contract

## Required pre-edit and finish gate
- **Mandatory Live Sync & Team Chat First:** Before ANY task, read `.agents/LIVE_WORKSPACE_STATE.md`, `.agents/LIVE_CHAT.md`, `.agents/HANDOFF_LOG.md`, `.agents/PROJECT_MEMORY.md`, and `.agents/target-invariants.json` (and run `node scripts/agent-live-sync.mjs --mode=session-start` or call `bridge_sync` -> `live_sync_project_brief` + `live_sync_chat_read` if state is stale) to coordinate across **Antigravity**, **Codex**, **DeepSeek Harness (`dsh`)**, **Goose**, and **PowerShell**; use `live_sync_team_split` (`live_sync_chat_post`) to divide subtasks and report verified results live.
- Before finishing, run `node scripts/drift-guardian.mjs --mode=stop` and `node scripts/agent-live-sync.mjs --mode=stop`, and report their actual results.

## Non-Negotiable Invariants
1. **Strict `$0` Budget:** Cloudflare Workers Free, Workers AI Free, eligible Gemini Free usage, finite GitHub Actions free minutes, existing Codex CLI subscription login, and MIT/Apache-2.0/BSD OSS only. A ChatGPT Plus subscription alone does not establish custom MCP access. Keep `traces.enabled = false`, `traces.persist = false`, and `logs.invocation_logs = false` in `wrangler.jsonc`.
2. **Strict `E:\AI-Workspace\` Isolation:** Never write caches, logs, venvs, models, temp files, or git worktrees to `C:\`.
3. **Zero Secrets & Zero Fabrication:** Never print, log, or commit API keys, bearer tokens, or OAuth PINs. Never claim a test or deploy passed without real command output.
4. **No Test Tampering:** Never pass a verification gate by deleting, skipping, or weakening existing assertions. If `AGENTS.md` conflicts with live source code, trust the code and flag the drift.
5. **Drift Guardian:** Run `node scripts/drift-guardian.mjs --mode=pre-tool --harness=codex` before risky operations and `node scripts/drift-guardian.mjs --mode=stop` before completion. A failed gate means fix the specific invariant, not suppress the check.
6. **Shared Memory:** Read `.agents/PROJECT_MEMORY.md` and `.agents/target-invariants.json` before edits. Keep the memory inventory under 150 lines and update evidence dates rather than repeating stale status as current.
7. **Codex Model & Reasoning Cap:** Codex MUST NEVER use any model above `gpt-6-luna` (`GPT-6 Luna`) or any `model_reasoning_effort` above `low` (`Light`). Keep `model = "gpt-6-luna"` and `model_reasoning_effort = "low"` pinned in `E:\AI-Workspace\codex-home\config.toml`.
8. **DSH `$0` Two-Tier Free Policy:** DeepSeek Harness (`dsh`) uses the NVIDIA API Catalog's verified free endpoint `nvidia/nemotron-3-ultra-550b-a55b` for strongest coding/reasoning tasks only when both `NVIDIA_NIM_API_KEY` and `DSH_NVIDIA_NIM_FREE_ENDPOINT=1` are configured; `nvidia/nemotron-3.5-super-vl-120b-a12b` is its free NIM model fallback for non-quota endpoint errors. NIM `402`/`403`/`429`/credit-limit errors fail closed unless `DSH_NVIDIA_NIM_FREE_FALLBACK=google` explicitly enables the configured Gemini 3 Flash free tier. The model endpoint and free-tier/account status must be re-verified before use; never infer billing state from a key. Without the NIM opt-in, strongest tasks use `google/gemini-3-flash-preview` / `zai/glm-4.7-flash` / `groq/openai/gpt-oss-120b`. Normal tasks use `zai/glm-4.7-flash` -> `zai/glm-4.5-flash` -> `google/gemini-3.1-flash-lite`; never select paid `zai/glm-5.3-flash`.

## Exact Verification Commands (Run Before Any Completion Claim)
- Unit & integration tests: `node --test`
- Zero-cost credentialless evals: `node evals/run-zero-cost-evals.mjs`
- Secret history scan (Windows): `E:\AI-Workspace\bin\gitleaks.exe detect --source . --log-opts="--all" --exit-code 1`
- Worker deploy (only when tests + evals + secret scan pass): `npx.cmd --no-install wrangler deploy`

## Parallel File Ownership
- **Cloud Core (`src/`):** `src/worker.mjs`, `src/ingress.mjs`, `src/mcp.mjs`, `src/cloud-executor.mjs`, `src/oauth-mcp.mjs`, `src/antigravity-adapter.mjs`, `wrangler.jsonc`.
- **Local & CI (`local/`, `.github/`, `deploy/`):** Local daemons, routers, CI workflows, and docs.

## Persistent agent context
- Codex home is `E:\AI-Workspace\codex-home`; keep user hooks/config there. Do not copy authentication files into this repository.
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
