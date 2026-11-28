# AI-Agent-Bridge — Independent Security Threat Model & Audit

**Author:** Antigravity (Independent Security & Engineering Agent)  
**Task:** ANTIGRAVITY-BRIDGE-004 / ANTIGRAVITY-BRIDGE-006  
**Scope:** Central Cloudflare Worker Orchestrator, SQLite Durable Objects, Antigravity Node, GEMINI-BRIDGE-002 Adapter, GitHub Actions CI, Slack/Notion/Email Integrations  

---

## 1. Security Findings from GEMINI-BRIDGE-002 Review (Cross-Agent Coordination)

> Note: Antigravity does not have direct access to Gemini AI Studio's private source archive; this review addresses the 9 verified findings reported in the project handoff and ensures our Antigravity node + adapter enforce compensating controls.

| # | Finding (GEMINI-BRIDGE-002) | Severity | Risk | Required Remediation & Antigravity Compensating Control |
|---|-----------------------------|----------|------|--------------------------------------------------------|
| 1 | **Missing independent console authentication** | Critical | Unauthenticated visitors can inspect or trigger runs via the console UI. | Enforce independent auth (Bearer / OIDC / Cloudflare Access) on all console/admin routes; never rely solely on client-side UI hiding. |
| 2 | **Unauthorized ledger access risks** | High | Execution receipts, prompts, and tokens exposed to unauthorized callers. | Protect `/ledger` or `tasks/get` behind fail-closed auth (`BRIDGE_AUTH_TOKEN` / HMAC) and scope queries per caller identity. |
| 3 | **Non-atomic idempotency** | High | Concurrent duplicate requests race between `GET` and `INSERT`, causing double execution & double API billing. | Use atomic SQLite `BEGIN IMMEDIATE` + `UNIQUE(idempotency_key)` constraint (implemented in `storage.py`) / Durable Object transactional `blockConcurrencyWhile` + SQLite `INSERT OR IGNORE`. |
| 4 | **HMAC replay vulnerabilities** | High | Captured valid HMAC signatures can be replayed indefinitely if timestamp + nonce aren't enforced. | Bind signature over `{timestamp}.{nonce}.{raw_body}`, enforce ±300s clock skew, and atomically record `nonce` in SQLite `nonces` table (`security.py`). |
| 5 | **Insufficient callback destination restrictions** | High | Attackers can supply internal/metadata callback URLs (SSRF to `169.254.169.254`, `127.0.0.1`, RFC1918). | Enforce HTTPS-only, block loopback/private/link-local IPs both pre-DNS and post-DNS resolution, and enforce `ALLOWED_CALLBACK_HOSTS` (`validate_outbound_url` in `security.py`). |
| 6 | **Incorrect success classification for nonterminal responses** | Medium | `in_progress` or `requires_action` returned as `"completed"`, breaking orchestration downstream. | Implement explicit state mapping (`map_upstream_status` in `antigravity_adapter.py`): `in_progress -> working`, `requires_action -> input-required`, `incomplete -> failed`. |
| 7 | **Inconsistent cancellation status** | Medium | Canceled tasks overwritten by late async completions or returning inconsistent states. | Enforce atomic terminal state guard in `storage.cancel_task` and reject `tasks/cancel` (`-32004`) on already terminal tasks. |
| 8 | **Unverified free-tier entitlement** | Medium | Assuming consumer subscription covers programmatic API quota risks unexpected failures or billing charges. | Gate API execution with explicit `MAX_DAILY_CALLS` SQLite counter (`check_and_increment_daily_quota`), require explicit opt-in for billing, and test free-tier limits independently. |
| 9 | **Shared credentials instead of per-agent credentials** | High | Compromising one agent or log leaks credentials valid across all agents. | Isolate per-agent secrets (`BRIDGE_AUTH_TOKEN`, `GEMINI_BRIDGE_TOKEN`, `GEMINI_BRIDGE_HMAC_SECRET`, `GEMINI_API_KEY`, `SLACK_WEBHOOK_URL`) and redact all secret patterns (`redact_secrets`). |

---

## 2. Full Bridge Threat Matrix (15 Threat Categories)

| ID | Threat | Attack Vector | Mitigation in Antigravity Node & Bridge Architecture | Verification |
|----|--------|---------------|------------------------------------------------------|--------------|
| T1 | **Authentication bypass** | Calling `POST /` or `tasks/get` without headers or with `REQUIRE_AUTH` missing | Fail-closed auth in `verify_request_auth()` (`REQUIRE_AUTH=true` default). Constant-time `hmac.compare_digest`. | Automated unit tests |
| T2 | **Credential exposure** | Secrets echoed in logs, error tracebacks, or Agent Card | Secrets loaded from `os.environ` only; `redact_secrets()` scrubs `AIza...`, `sk-...`, `xox...`, `ghp_...`, Slack webhooks. | Automated regex & response tests |
| T3 | **Webhook forgery** | Forged Slack/Gemini/Codex webhook POST without valid HMAC | `X-Bridge-Signature` (`sha256=`) required over `{ts}.{nonce}.{body}` with secret rotation support. | Automated HMAC tamper tests |
| T4 | **Replay attacks** | Re-sending captured valid signed payload within or outside skew window | ±300s timestamp check + atomic SQLite `INSERT OR IGNORE` nonce table with TTL pruning. | Automated replay tests |
| T5 | **Duplicate task execution** | Concurrent/retry `message/send` with same `idempotency_key` | SQLite `BEGIN IMMEDIATE` atomic claim; duplicate returns cached result without re-running; payload mismatch returns `-32009`. | Automated idempotency & conflict tests |
| T6 | **Prompt injection via external messages** | Malicious text in Slack/email/PR telling agent to leak secrets or run shell | `wrap_untrusted_input()` frames external content as untrusted data; `antigravity_sdk` defaults to read-only (no shell execution). | Automated injection framing tests |
| T7 | **Unauthorized agent delegation** | Untrusted caller forcing agent to invoke arbitrary downstream peer URLs | Peer URLs validated against `ALLOWED_CALLBACK_HOSTS`; MCP tools require explicit allowlisted targets. | Automated URL allowlist tests |
| T8 | **Infinite agent loops** | Codex -> Antigravity -> Gemini -> Codex recursive task ping-pong | `validate_delegation()` enforces `MAX_DELEGATION_HOPS=3` and rejects any `delegation_chain` containing `"antigravity"`. | Automated cycle & hop-limit tests |
| T9 | **SSRF** | Callback or peer URL targeting `http://`, `169.254.169.254`, `127.0.0.1`, `10.0.0.0/8`, `localhost` | `validate_outbound_url()` blocks non-HTTPS, embedded creds, internal suffixes, private IPs, and DNS-resolved private IPs. | Automated SSRF test vectors |
| T10 | **Unsafe tool execution** | Public HTTP endpoint passing user text to `os.system`/`subprocess`/`eval` | Zero local shell/subprocess/eval execution paths in `bridge_server.py`; native SDK defaults `allow_write_tools=False`. | Static AST/source check + runtime test |
| T11 | **Excessive permissions** | CI workflow or container running with `root` or `write-all` GitHub token | `Dockerfile` uses non-root `appuser`; `workflows/antigravity-ci.yml` restricts `permissions:` to `contents: read`, `pull-requests: write`. | Static CI & Dockerfile verification |
| T12 | **Resource exhaustion** | Multi-MB HTTP body, huge prompt, or unbounded thread spawn | `MAX_HTTP_BODY_BYTES = 256 KB` (HTTP 413), `MAX_INPUT_CHARS = 32,000`, `BudgetConfig(max_model_calls=8, max_total_tokens=32000)`. | Automated oversized payload tests |
| T13 | **Accidental paid API usage** | Runaway loops draining API credits or auto-enabling Cloud billing | Persistent SQLite `daily_quota` cap (`MAX_DAILY_CALLS=50`), zero billing API calls in codebase. | Automated quota exhaustion tests |
| T14 | **Cross-agent data leakage** | Task history or shared API keys leaking across peer boundaries | Per-task isolation in SQLite; `GEMINI_BRIDGE_TOKEN` kept separate from `BRIDGE_AUTH_TOKEN` and `GEMINI_API_KEY`. | Automated secret isolation tests |
| T15 | **Unsafe GitHub workflow execution** | `${{ github.event.inputs.* }}` injected directly into bash or `github-script` JS | All untrusted inputs passed via `env:` variables and randomized `GITHUB_OUTPUT` heredoc delimiters. | Workflow lint/audit tests |