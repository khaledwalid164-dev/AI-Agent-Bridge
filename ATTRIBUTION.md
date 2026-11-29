# Open-source attribution

This project uses Cloudflare Workers and SQLite Durable Objects, standard webhook signing, A2A concepts, and local agent workflows. The table distinguishes dependencies or adopted patterns from projects that are references only. A repository mention does not mean its source code is vendored.

| Upstream project | URL | License | Adopted component or pattern | Project-specific adaptation |
|---|---|---|---|---|
| Goose | https://github.com/aaif-goose/goose | Apache-2.0 | Desktop/CLI, recipes, scheduler | Local recipes use approval gates and this repository's scripts |
| cc-connect | https://github.com/chenhg5/cc-connect | MIT | Optional local messaging bridge | Configuration template scopes Slack and disables optional agents |
| a2abridge | https://github.com/vbcherepanov/a2abridge | MIT | Optional local A2A bridge | Installed as a local binary; not vendored |
| Cloudflare Agents | https://github.com/cloudflare/agents | MIT | Durable Object agent architecture reference | Uses the repository's existing `BridgeState` schema and Worker |
| workers-oauth-provider | https://github.com/cloudflare/workers-oauth-provider | MIT | Optional OAuth provider reference | No source copied or dependency added |
| A2A JavaScript SDK | https://github.com/a2aproject/a2a-js | Apache-2.0 | v1.0 `AgentCard` fields (`supportedInterfaces`, provider, capabilities, security, modes, skills) | Worker returns a small JSON card matching the SDK types; no SDK dependency or source copied |
| Agent Client Protocol | https://github.com/agentclientprotocol/agent-client-protocol | Apache-2.0 | Interoperability reference | No ACP source copied |
| run-gemini-cli | https://github.com/google-github-actions/run-gemini-cli | Apache-2.0 | Optional GitHub Actions Gemini review action | Diff-only prompt, free-tier key supplied by repository owner |
| Graphify | https://github.com/Graphify-Labs/graphify | MIT | Optional local AST graph workflow | Derived local index only |
| context-mode | https://github.com/mksglu/context-mode | MIT | Optional context management reference | No source copied |
| RTK | https://github.com/rtk-ai/rtk | MIT | Optional output filtering reference | No source copied |
| llm-council | https://github.com/aiwithremy/claude-skills-llm-council | MIT | Optional multi-advisor review workflow | Invoked only when installed and authorized |
| Obsidian skills | https://github.com/obsidianmd/obsidian-skills | MIT | Optional linked-note workflow | Notes remain local and derived |
| MCP Gateway | https://github.com/businessmcp/mcp-gateway | MIT | SSRF validation reference | Local HTTPS/public-address checks and manual redirects |
| slack-edge | https://github.com/slack-edge/slack-edge | MIT | Fast acknowledgement and deferred work pattern | Existing durable event handler controls acknowledgement |
| pi-shift-router | https://github.com/green-dalii/pi-shift-router | MIT | Error-signature classification for quota, usage-limit, and contextual HTTP 429 failures; cooldown-aware provider selection | File-backed 16-minute per-provider cooldown, explicit Codex → Antigravity → Gemini → local Ollama chain |
| MetaSwarm | https://github.com/dsifry/metaswarm | MIT | Adversarial review rubric: scope findings to concrete protected requirements and use fresh reviewer context for re-review | Worktree diff review, severity-oriented findings, deterministic two-fix cap |
| agent-council | https://github.com/yogirk/agent-council | MIT | Independent Stage 1 opinions, optional Stage 2 peer review, Stage 3 chairman synthesis; parallel dispatch and quorum concepts | Council mode checks for the local skill and routes a task; no upstream code copied |

License identifiers above are repository-level attribution pointers and should be rechecked against each upstream repository before redistributing upstream code. This project does not claim ownership of those projects.
