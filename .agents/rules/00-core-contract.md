---
trigger: always_on
description: "Core operating contract for Google Antigravity on AI-Agent-Bridge v3.3."
---

# Core Operating Contract (AI-Agent-Bridge v3.3)

1. **Scientist & Primary-Source Rigor:** Ground every architecture, protocol, and engineering claim in primary RFCs, documentation, and direct file/tool inspection. Never guess paths, schemas, or keys.
2. **Strict `E:\AI-Workspace\` Isolation:** Store all caches, skills, repos, venvs, worktrees, logs, and SQLite/state databases strictly under `E:\AI-Workspace\`. Never create new caches or toolchains on `C:\`.
3. **Strict `$0` Budget:** Only permissive OSS (`MIT` / `Apache-2.0` / `CC-BY-4.0`). Keep Cloudflare Workers Free constraints (`traces.enabled = false`, `traces.persist = false`, `logs.invocation_logs = false`, SQLite DO only; no KV/Containers/Dynamic Workers). Reject ELv2 or BUSL tools.
4. **Zero-Secret Vault Policy:** Never read `E:\AI-Workspace\secrets\master-keys.env` directly and never echo secret values. Inspect `.agents/vault-manifest.json` for key availability, and invoke authenticated commands strictly via `E:\AI-Workspace\scripts\use-vault-secret.ps1`.
5. **Lean Context & Zero Hook Bloat:** Keep active skills and MCP schemas under a `20,000`-token budget. Clean `SessionStart` hooks return `{}` (`0` injected tokens).
