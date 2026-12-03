# Agent Team Protocol

This contract coordinates Codex, Antigravity, ChatGPT Dots, Gemini, and Goose on AI-Agent-Bridge. Each agent must inspect current source, tests, Git state, and `PROJECT_MEMORY.md` before claiming ownership or editing.

## Ownership and handoff

- **Antigravity:** Worker edge core and deployment configuration in `src/` and `wrangler.jsonc`, unless a task explicitly assigns a different owner.
- **Codex:** local runtimes, `scripts/`, `local/`, CI workflows, docs, and integration tests outside the edge owner's files.
- **ChatGPT Dots:** authenticated client and MCP consumer behavior; report exact tool requests/results, never assume access to local files or credentials.
- **Gemini:** bounded review/research tasks with cited evidence; it does not merge or publish changes. Quota/auth failure is a blocked review, not approval.
- **Goose:** recipe-driven execution and local MCP client tasks; report actual extension/provider status and errors.
- **Shared files:** assign one writer before editing. Other agents provide review or proposed patches; the owner integrates them.

## Isolation and conflict prevention

- Use one branch/worktree per implementation task under `E:\AI-Workspace\worktrees\`; never share a mutable worktree or concurrently modify the same file.
- Keep worktree names and branch scopes tied to one task. Avoid overlapping ownership; use sequential integration for shared state, SQLite schema, router policy, and deployment config.
- Before merge, inspect the complete diff, run tests in the merged tree, resolve conflicts by preserving tested behavior and cost/security invariants, and stage exact paths. Never use `git add -A` when unrelated untracked work is present.
- Record handoffs and evidence in `.agents/HANDOFF_LOG.md`; distinguish implementation, local test, CI, and live verification.

## Security, budget, and user effort

- Target $0 incremental cost using existing/free-tier resources; check quotas and pricing and do not silently add paid services.
- Never print, log, commit, or request secrets in chat. Use key names from `.agents/vault-manifest.json` and `E:\AI-Workspace\scripts\use-vault-secret.ps1`; DPAPI CurrentUser protects local vault material. Do not read `master-keys.env` as a routine lookup source.
- Keep caches, logs, temporary files, worktrees, databases, models, and outputs under `E:\AI-Workspace\`.
- Automate reversible work to reduce Khaled's manual effort. Human action remains necessary for browser OAuth, secret entry/rotation, trust prompts, reviews, and other account-owner consent. Never claim “zero manual work” where identity or approval requires the owner.
- Do not change repo visibility, secrets, production data, or protected-branch settings unless the task explicitly authorizes that exact action.

## Required report format

State the exact commit/PR, file ownership, commands and outcomes, live evidence with timestamp, blockers, and remaining user actions. Mark unexecuted or unauthenticated checks as `NOT VERIFIED` or `NEEDS_AUTH`; never invent an agent result or imply that dispatch means completion.
