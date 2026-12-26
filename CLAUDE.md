# CLAUDE.md — AI-Agent-Bridge Integration Contract

Read `AGENTS.md` for full repo architecture and invariants. Core non-negotiables:

- **$0 Free Tier Only:** Claude Code runs via `http://127.0.0.1:3131` (`FreeLLMAPI`), backed by DPAPI keys (`Gemini`, `Groq`, `Z.ai`, `OpenRouter :free`, `Cohere Trial`, `Cloudflare Workers AI`). Never store plaintext keys on disk or in git; keep `CLAUDE_CONFIG_DIR=E:\AI-Workspace\claude-home` on Windows (portable fallback: `$AI_BRIDGE_WORKSPACE/claude-home` or a repo-external temp directory on Linux/macOS/CI).
- **Release Target:** Tracks `v3.20.0` baseline (`package.json`) with `v3.21.0` hardening/closure work on branch.
- **Hard Codex Cap:** `Codex` must NEVER exceed `gpt-6-luna` / `low` (`Light`). Do not change Codex configs to a higher model or reasoning effort.
- **6-Way Workspace Sync & Tools:**
  - Always use `bridge_sync` (`--harness claude-code`) for locks (`live_sync_lock`/`unlock`), team coordination (`live_sync_chat_read`/`post`), and `live_sync_handoff` before/after mutating edits.
  - Use `bridge_gateway` (`search_tools`, `execute_tool`) for Cloudflare Bridge actions and on-demand `chemeng-core-mcp` CoolProp/Cantera calls.
  - Use `context7` for version-accurate library docs instead of web-scraping.
- **Zero-Waste Workflow:** Locate symbols/lines before reading (`<= 120` lines), keep outputs concise, edit only in isolated git worktrees, and re-run affected tests before reporting success.
