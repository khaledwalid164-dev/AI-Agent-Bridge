# AI-Agent-Bridge — Shared Engineering Contract

## Mandatory Pre-Edit & Pre-Completion Workflow
1. Read `.agents/PROJECT_MEMORY.md`, `.agents/AGENT_TEAM_PROTOCOL.md`, `.agents/HANDOFF_LOG.md`, and `.agents/target-invariants.json` before editing any file (consult `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md` on demand).
2. Read `.agents/rules/00-core-contract.md` and inspect `.agents/vault-manifest.json` (never raw `master-keys.env`) before running authenticated commands.
3. Run `node scripts/drift-guardian.mjs --mode=stop` before reporting task completion and append major milestones to `.agents/HANDOFF_LOG.md`.
4. Enable repo Git hooks once per clone: `git config core.hooksPath .githooks`.

## Non-Negotiable Invariants
1. **Strict `$0` Budget:** Cloudflare Workers Free, Workers AI Free, eligible Gemini Free usage, finite GitHub Actions free minutes, existing Codex CLI subscription login, and MIT/Apache-2.0/BSD OSS only. A ChatGPT Plus subscription alone does not establish custom MCP access. Keep `traces.enabled = false`, `traces.persist = false`, `logs.invocation_logs = false`, and no `kv_namespaces` in `wrangler.jsonc`.
2. **Strict `E:\AI-Workspace\` Isolation:** Never write caches, logs, venvs, models, temp files, or git worktrees to `C:` (keep all workspace dirs under `E:\AI-Workspace\`).
3. **Zero Secrets & Zero Fabrication:** Never print, log, or commit API keys, bearer tokens, `.dpapi` blobs, `.codex/auth.json`, or OAuth PINs. Never claim a test or deploy passed without real command output.
4. **No Test Tampering & Zero Collision:** Never pass a verification gate by deleting, skipping, or weakening existing assertions. When another agent is active in the primary checkout, use an isolated worktree under `E:\AI-Workspace\worktrees\`.

## Exact Verification Commands (Run Before Any Completion Claim)
- Unit & integration tests: `node --test`
- Zero-cost credentialless evals: `node evals/run-zero-cost-evals.mjs`
- Drift & invariant check: `node scripts/drift-guardian.mjs --mode=stop`
- System diagnostics: `node scripts/bridge-doctor.mjs`
- Secret history scan (Windows): `E:\AI-Workspace\bin\gitleaks.exe detect --source . --log-opts="--all" --exit-code 1`
- Worker deploy (only when all checks pass): `npx.cmd --no-install wrangler deploy`

## Parallel File Ownership
- **Cloud Core (`src/`):** `src/worker.mjs`, `src/ingress.mjs`, `src/mcp.mjs`, `src/cloud-executor.mjs`, `src/oauth-mcp.mjs`, `src/antigravity-adapter.mjs`, `wrangler.jsonc`.
- **Local & CI (`local/`, `.github/`, `deploy/`):** Local daemons, routers, CI workflows, and docs.
- **Guardian, Team Protocol & Memory (`.agents/`, `.githooks/`, `scripts/drift-guardian.mjs`):** Shared invariants, hooks, handoff ledger, and drift gates.

## Architecture Pointers
- Shared memory & team brain: `.agents/PROJECT_MEMORY.md`, `.agents/AGENT_TEAM_PROTOCOL.md`, `.agents/HANDOFF_LOG.md`, `.agents/target-invariants.json`, `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md`
- Edge Durable Object, OAuth 2.1, MCP, A2A v1.0 & 24/7 Cloud Executor: `src/`
- Local Windows daemon, CLI routers & Dynamic MCP Gateway: `scripts/` & `local/`
- ChemEng CoolProp MCP showcase (`E:\AI-Workspace\venvs\chemeng`): `plugins/chemeng-core-mcp/`
- Modular scoped rules: `.agents/rules/*.md`
