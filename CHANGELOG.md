# Changelog

## v3.0.0 (2026-11-30)
- **P0 Correctness & Security:** Locked `wrangler.jsonc` telemetry (`traces.enabled: false`, `traces.persist: false`, `logs.invocation_logs: false`), added monotonic `lease_token` fencing, `jobs_claim` index, `email_leases` TTL + `releaseEmail`, strict server-side `mode`/`target_agent`/`task` size validation, and Windows sandbox/runtime failure rejection (`CreateProcessWithLogonW failed`, `setup refresh had errors`, `app runtime provisioning service is unavailable`, `ENOENT`, `EAI_AGAIN`).
- **v3.0 Hibernating WebSockets & HITL:** Added DO `/ws/daemon` Hibernating WebSockets (`setWebSocketAutoResponse("ping", "pong")`), sleep/wake + Full Jitter daemon client, bi-directional `reply_target` write-back, and Slack Block Kit `hitl_approvals` (`chat.update` via stored `channel` + `ts`).
- **Windows & Dynamic MCP:** Added `scripts/worktree-mq.ps1`, `scripts/mcp-dynamic-gateway.mjs`, rotating `E:\AI-Workspace\logs`, and User `OLLAMA_MODELS`/`LLAMA_CACHE`/`HF_HOME` pinning to `E:\AI-Workspace\models`.
- **Voice & ChemEng Showcase:** Added `/webhooks/telegram` (`whisper-large-v3-turbo` via Groq) and `plugins/chemeng-core-mcp/` with strict SI units and `< 1e-6` mass/energy conservation assertions.
- **CI & Governance:** Added credentialless `zero-cost-evals.yml`, `bridge-doctor.mjs --lint/--json/--fix`, `INSTALL.md`, `SECURITY.md`, `CODEOWNERS`, and GitHub issue/PR templates.
