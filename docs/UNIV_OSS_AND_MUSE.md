# Universal OSS and Muse Integration

> **Policy note (2026-12-12 evening):** the `muse` target is gated by
> `MUSE_ENABLED`, **default-off** — muse is not an always-available
> integrated runner; cloud muse dispatch is rejected unless explicitly
> enabled + backed (see `docs/gpt3-muse-policy.md`, `docs/CLAIMS.md`).
> OpenRouter is excluded from the bridge mesh provider policy
> (`docs/CLAIMS.md`); any local FreeLLMAPI routing that lists OpenRouter
> free models is a local-harness detail, not a bridge claim, and must
> stay $0/free-tier only.

## Overview
Muse is a local $0 executable task runner integrated into AI-Agent-Bridge, operating via <co>FreeLLMAPI loopback</co: 3:[0]> (`<co>http://127.0.0.1:3131</co: 3:[0]>`) with <co>DPAPI-protected credentials.</co: 3:[0]> It coordinates with Antigravity, Codex, DSH, and PowerShell for <co>continuous audit cycles</co: 1:[0]> and real-time synchronization through `<co>.agents/LIVE_CHAT.md</co: 3:[0]>`.

## Local Muse Operation ($0)
- **Entry Point**: `scripts/run-muse-dpapi.ps1` accepts standard parameters (`<co>-Prompt</co: 7:[0]>`, `<co>-PermissionMode</co: 7:[0]>`, `<co>-Slice</co: 7:[0]>`, `<co>-SelfCheckOnly</co: 7:[0]>`, `<co>-BridgeRepo</co: 7:[0]>`
- **Self-Check Mode**: Validates `<co>scripts/agent-live-sync.mjs --harness=muse</co: 7:[0]>`, <co>DPAPI vault existence</co: 7:[0],3:[0],4:[0]>, and <co>log directory creation</co: 7:[0]>
- **Task Execution**: Launches via <co>FreeLLMAPI loopback</co: 7:[0],3:[0],4:[0]> using `muse` binary from `<co>E:\AI-Workspace\muse-home</co: 7:[0]>`
- **Archival**: Stores complete responses in `<co>E:\AI-Workspace\logs\muse-tasks</co: 7:[0]>` with `<co>timestamp</co: 7:[0]>` and `latest.md`
- **Live Sync**: Posts concise summaries to `<co>.agents/LIVE_CHAT.md</co: 7:[0]>` via `<co>agent-live-sync.mjs</co: 7:[0]>`

## RouteLLM / MCP-Scan Integration
- **RouteLLM**: Muse uses FreeLLMAPI unified key routing through DPAPI, supporting all $0 providers (<co>Gemini, Groq, Z.ai, OpenRouter free (local harness only; excluded from bridge mesh policy — see note above), Cloudflare AI</co: 3:[0,4:[0]>)>
- **MCP-Scan**: Local Muse tasks expose MCP capabilities via `muse` binary with `<co>--mcp</co: 7:[0]>` flag, scanned by Bridge's `<co>mcp-dynamic-gateway.mjs</co: 3:[0],4:[0]>`
- **Credentials**: All API keys stored in DPAPI vault, never plaintext on disk

## IDAES-Cantera / DSPy Patterns
- **IDAES-Cantera**: Muse tasks can trigger scientific computing through Bridge's `<co>chemeng-core-mcp</co: 3:[0],4:[0]>` plugin, using local DPAPI credentials
- **DSPy**: Muse orchestrates DSPy programs via FreeLLMAPI, with results archived and synchronized
- **Data Flow**: Muse acts as the local executor for cloud-offloaded DSPy programs when `<co>DSH_ONLY_LLM_ENV_RE=1</co: 3:[0],4:[0]>`

## Continuous Audit Integration
- **Trigger**: After Claude Code + DSH jobs complete in `scripts/run-continuous-free-audit.ps1`
- **Scope**: Muse verifies the same file scopes as other agents (security, resilience, integrations, docs)
- **Coordination**: Muse synthesis results are appended to audit reports and posted to `<co>.agents/LIVE_CHAT.md</co: 3:[0]>`

## File Structure
```
E:\AI-Workspace\worktrees\wave-muse-local-tasks\
├── scripts/
│   ├── run-muse-dpapi.ps1          # Muse task entry point
│   ├── run-continuous-free-audit.ps1 # Updated to include Muse
│   └── agent-live-sync.mjs          # Muse harness support
├── test/
│   ├── muse-local-runner.test.mjs   # Muse validation tests
│   └── claude-bridge.test.mjs       # Existing tests
├── docs/
│   └── UNIV_OSS_AND_MUSE.md         # This document
└── logs/
    └── muse-tasks/                  # Muse response archival
```

## Security Invariant
Muse `targetAgent` validation in `src/ingress.mjs` explicitly rejects unbacked cloud 'muse' dispatch, ensuring only local execution with proper DPAPI credentials is permitted.