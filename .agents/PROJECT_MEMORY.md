# AI-Agent-Bridge — Shared Permanent Memory ($0 Multi-Agent OS)

> Startup contract for Antigravity, Codex, Goose, Git hooks, and CI. Consult `.agents/SYSTEM_BLUEPRINT_A_TO_Z.md` on demand for deep internals.

## A. North Star Vision
A **`$0`**, **24/7**, self-healing, cryptographically verified personal AI Operating System bridging cloud surfaces (**ChatGPT Business**, **ChatGPT Dots**, **Gemini**, **GitHub Actions**, **Cloudflare Edge**) with local execution on Khaled Walid's **HP ZBook 15 G6** (**Codex**, **Antigravity**, **Goose**, local Python **ChemEng Cantera/CoolProp/PyCalphad/OpenAlex**) through one unified **MCP + A2A v1.0 + OAuth 2.1** backbone.

## B. Core Production Architecture
- **Edge Control Plane (`https://ai-agent-bridge.khaledwalid164.workers.dev`):** Cloudflare Worker + SQLite Durable Object `BridgeState`, `11` live MCP tools at `/mcp` (`bridge_status`, `bridge_dispatch`, `bridge_email_route`, `bridge_email_release`, `bridge_job_status`, `bridge_job_result`, `bridge_jobs_list`, `bridge_audit_list`, `bridge_control`, `search`, `fetch`), OAuth 2.1 PKCE `S256` + `offline_access` + rotating SHA-256 `refresh_token` + RFC 9207 `iss` + CIMD/DCR, `ES256` JWS A2A Card & `/.well-known/jwks.json`, atomic `MAX_QUEUED_JOBS = 50` cap, monotonic `lease_token` fencing, and SQLite trigger `trg_no_false_success_update`.
- **Local Execution Plane:** Hibernating WebSocket daemon (`/ws/daemon`) on Windows 11 strictly isolated to `E:\AI-Workspace\`, DPAPI vault (`E:\AI-Workspace\secrets\master-keys.dpapi` + `.agents/vault-manifest.json` + `use-vault-secret.ps1`), multi-harness Drift-Guardian (`scripts/drift-guardian.mjs`), and `gitleaks` zero-leak gate.
- **Canonical Workspace IDs:** GitHub `khaledwalid164-dev/AI-Agent-Bridge` (MIT), Notion Hub `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`, Apps Map `4271aa68-f3c5-812a-a4ab-d999782b43e5`, Notion DBs (`4271aa68f3c581479357d556b1b1efa6`, `4271aa68f3c581b99f60e049c90eac6a`, `4271aa68f3c58198bcf6eebf1a0a8e4c`), Slack `C0CML04BXS6` (`socket_mode_enabled = false`), Linear `P-KHA-1`, ChemEng Python (`E:\AI-Workspace\venvs\chemeng`).

## C. Ground-Truth 22-Component Status Summary
- **LIVE (`8`):** Cloudflare Worker Core (`BridgeState` DO + ingress), MCP Streamable HTTP (`11` tools), A2A v1.0 (`ES256` JWS + JWKS), WebSocket Daemon (`ws/daemon`), Workers AI, Gemini (Edge + CLI), Codex CLI, Goose (`1.61.1` local + headless cloud fallback).
- **PARTIAL (`10`):** ChatGPT OAuth 2.1 Connector (CIMD/DCR/refresh live; Business/Enterprise UI required), Antigravity (`antigravity-cloud` live; local `agy` CLI missing), ChemEng Core (`server.py` tested; not auto-spawned by dynamic gateway), GitHub Actions Runner (`cloud-agent-runner.yml` unverified end-to-end live), Notion (inbound live; `NOTION_TOKEN` missing), Gmail & Outlook (DO quota brokers only), Instinct (`POST /webhooks/email` live; forwarder pending), Telegram (`BOT_TOKEN`/`GROQ_API_KEY` missing), Linear (inbound live; `LINEAR_API_KEY` missing).
- **DISABLED (`1`):** Slack (`/webhooks/slack` & `/hitl/request` return `503` without `SLACK_TEAM_ID`, `SLACK_APP_ID`, `SLACK_BOT_TOKEN`).
- **EXTERNAL / RECIPES (`3`):** OpenAlex (`cyanheads/openalex-mcp-server`), Granola (`granola-weekly-archive.yaml`), Muse / External MCP Clients.

## D. Live Roadmap & Standing Invariants
- **Active Roadmap:** Merge Drift-Guardian PR #7 → review/merge OAuth CIMD PR #9 (`dfd8a7bb` live) → connect ChatGPT Business & ChatGPT Dots → integrate Instinct email forwarder & Proof B → keep all verification gates green (`node --test`, evals, `drift-guardian`, `bridge-doctor`, `gitleaks`).
- **Invariants:** Keep `wrangler.jsonc` `$0` locks (`invocation_logs: false`, `traces.enabled: false`, `traces.persist: false`, no KV/Containers), keep all local data under `E:\AI-Workspace\`, obey `.agents/AGENT_TEAM_PROTOCOL.md`, update `.agents/HANDOFF_LOG.md`, and run `node scripts/drift-guardian.mjs --mode=stop` before finishing.
