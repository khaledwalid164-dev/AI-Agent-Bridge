# AI-Agent-Bridge — Shared Engineering Contract

## Non-Negotiable Invariants
1. **Strict `$0` Budget:** Cloudflare Workers Free, Workers AI Free, eligible Gemini Free usage, finite GitHub Actions free minutes, existing Codex CLI subscription login, and MIT/Apache-2.0/BSD OSS only. A ChatGPT Plus subscription alone does not establish custom MCP access. Keep `traces.enabled = false` and `logs.invocation_logs = false` in `wrangler.jsonc`.
2. **Strict `E:\AI-Workspace\` Isolation:** Never write caches, logs, venvs, models, temp files, or git worktrees to `C:\`.
3. **Zero Secrets & Zero Fabrication:** Never print, log, or commit API keys, bearer tokens, or OAuth PINs. Never claim a test or deploy passed without real command output.
4. **No Test Tampering:** Never pass a verification gate by deleting, skipping, or weakening existing assertions. If `AGENTS.md` conflicts with live source code, trust the code and flag the drift.

## Exact Verification Commands (Run Before Any Completion Claim)
- Unit & integration tests: `node --test`
- Zero-cost credentialless evals: `node evals/run-zero-cost-evals.mjs`
- Secret history scan (Windows): `E:\AI-Workspace\bin\gitleaks.exe detect --source . --log-opts="--all" --exit-code 1`
- Worker deploy (only when tests + evals + secret scan pass): `npx.cmd --no-install wrangler deploy`

## Parallel File Ownership
- **Cloud Core (`src/`):** `src/worker.mjs`, `src/ingress.mjs`, `src/mcp.mjs`, `src/cloud-executor.mjs`, `src/oauth-mcp.mjs`, `src/antigravity-adapter.mjs`, `wrangler.jsonc`.
- **Local & CI (`local/`, `.github/`, `deploy/`):** Local daemons, routers, CI workflows, and docs.

## Architecture Pointers
- Edge Durable Object, OAuth 2.1, MCP, A2A v1.0 & 24/7 Cloud Executor: `src/`
- Local Windows daemon, CLI routers & Dynamic MCP Gateway: `scripts/` & `local/`
- ChemEng CoolProp MCP showcase (`E:\AI-Workspace\venvs\chemeng`): `plugins/chemeng-core-mcp/`
- Modular scoped rules: `.agents/rules/*.md`
