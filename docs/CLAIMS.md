# Verified Capabilities, Limits & Claims Matrix

**Updated:** 2026-12-05 (Africa/Cairo)  
**Verified Worker:** `be13e245-341b-4d7b-b1d7-b38007474a9e` (`https://ai-agent-bridge.khaledwalid164.workers.dev`); post-v3.5 closure on `main`.
**Purpose:** Single factual inventory of what is verified by code/CI/live probes, what remains externally gated, and what operational boundaries apply under the `$0` Workers Free + SQLite Durable Object architecture.

---

## 1. Repository & Runtime Metrics (With Exact Measurement Scope)

| Metric | Observed Fact | Scope / Qualification |
|---|---|---|
| Commit count | At `d4d14fd0fcb1254385252a9b5804e27f39351304` (pre-cleanup PR): `git rev-list --count main` = **79** and `git rev-list --count --all` = **131**. | `main` history and the union of fetched refs are distinct; every later report must name its HEAD and measurement command. |
| Test suite & security gates | Baseline CI is green on `638dfd9b8f7c4bc64edccea6888dcd4cf978a630` (run IDs supplied by owner); local closure-branch checks are recorded in the dated handoff only after they run. | Earlier `16807ab`/146-test/3,811-request figures are historical evidence, not current verification. Reproducible mutation and fuzz harnesses are included in this closure branch. |
| Audit log storage (`F1`, `F2`, Issue `#26`) | Closure branch prunes synchronously after each audit insert to retain at most 1,000 rows; `audit_total_ever` is a counter, not an archive. Terminal jobs are pruned after 14 days. | **Bounded `$0` retention:** no D1/R2 archival is promised; evidence older than the rolling window is unrecoverable. Export required evidence before it ages out. |
| Observability (`F3`) | `wrangler.jsonc`: `observability.enabled = true`, `logs.enabled = true`, `invocation_logs = false`, `traces.enabled = false`, `traces.persist = false` | Partial observability by design to stay strictly within `$0` guardrails; hop telemetry is recorded in `audit_events` (`job_id` + `correlation_id`). |
| Queue backpressure (`G1`) | `MAX_QUEUED_JOBS = 50` (configurable via env): REST (`/inbox`, `/a2a`) returns HTTP `429` + `Retry-After: 30`; MCP `bridge_dispatch` returns JSON-RPC `isError: true` (`QUEUE_FULL`) | Transport-accurate contracts per MCP Streamable HTTP vs HTTP REST specs. |
| Payload size limit (`G2`) | `32,768` bytes (`maxBytes`) enforced on request JSON envelope across HTTP & MCP handlers | Limit applies to the total serialized request payload, not solely the inner task string. |
| Atomic deduplication (`G3`) | Transactional SQLite `transactionSync()` assigns the first committed writer `deduplicated: false` and all concurrent/replayed identical writes `deduplicated: true` (payload/decision mismatch -> `409 conflict`) | First writer to commit wins cleanly; HTTP client launch order does not guarantee DO arrival order. |

---

## 2. Integration & Ecosystem Capability Ledger

| Integration / Surface | Implemented Behavior | Verification Class |
|---|---|---|
| **Cloudflare Worker + BridgeState & OAuthState SQLite DOs** | Isolated `OAuthState` DO, OAuth 2.1 + PKCE/CIMD/DCR, strict per-tool scopes, redacted public `/status`, distinct `/mcp` and `/a2a` audiences, bounded 1,000-row audit retention (`audit_total_ever` initialized >= `MAX(seq)`), cloud retry/alarm recovery, mandatory single-use HITL for privileged modes, and false-success defenses at application + SQLite trigger layers | `VERIFIED_LIVE` (`be13e245-341b-4d7b-b1d7-b38007474a9e`; `/admin/audits` reports `total_ever: 1706`, `window_truncated: true`; `/jobs/complete` rejects `[Cloud fallback: zai/glm-4.5-flash] {"approved":false}` with `409 invalid_success`; ChatGPT UI MCP connector `AI-Agent-Bridge-v5` dispatched `chatgpt-ui-live-v35` -> `succeeded` `CHATGPT_UI_V35_OK`) |
| **GitHub Actions Cloud Runner (`cloud-agent-runner.yml`)** | All workflow Actions SHA-pinned; Goose CLI binary verified via SHA-256 checksum (no `curl \| bash`); credential contract validator (`deploy/cloud-runner-contract.mjs`) | `VERIFIED_LIVE` (clean ASCII secrets synced 2026-12-05; `workflow_dispatch` run `47466523731` completed `success`: `Headless gemini task completed.`) |
| **Secret Scans (`test.yml`)** | Parallel `secret-scan` job running pinned Gitleaks + canary self-test + Betterleaks | Recheck the workflow run for the exact HEAD before citing a result. |
| **Instinct Email Forwarder & 1-Min Apps Script (`scripts/instinct-email-forwarder.mjs`, `scripts/gmail-instinct-apps-script.gs`)** | Requires explicit `INSTINCT_ALLOWED_SENDERS` / `INSTINCT_ALLOWED_DOMAINS`, canonical `from`, strips caller execution controls, signs `X-Bridge-Timestamp` + `X-Bridge-Signature` with independent `CF_HMAC_SECRET`, blocks `/code` via `sender: "instinct"` | `VERIFIED_LIVE` (`AI-Agent-Bridge-Instinct` updated to `CF_HMAC_SECRET`, `BRIDGE_WEBHOOK_SECRET` removed, `pollInstinctBridge` execution completed with `0%` error rate; live `/inbox` rejects `BRIDGE_MASTER_TOKEN` HMAC with `401` and accepts `CF_HMAC_SECRET` HMAC with `200`; prior 1m trigger run `gmail-1a246c9b69d3a0a6` -> `succeeded`) |
| **OpenAI-Compatible `$0` Mesh (`src/llm-mesh.mjs`)** | Unified SSRF-allowlisted (`api.z.ai`, `integrate.api.nvidia.com`, `api.sambanova.ai`, `api.groq.com`) failover mesh for `zai`, `nvidia-nim`, `sambanova`, `groq`, and `llm-mesh`, `429` backoff & capacity model fallback, C8 poison-pill isolation, and `nvapi-` redaction | `PARTIAL_LIVE` (Groq Whisper + live `openai/gpt-oss-120b` `HTTP 200` + Worker `v34-live-groq-1796481325471` `succeeded`; `ZAI_API_KEY` in DPAPI/CF with live `HTTP 200` on `glm-4.7-flash` & `glm-4.5-flash` + Worker `v34-live-zai-1796483391109` `succeeded`; `glm-4.6v-flash` hit transient `429` overload; `NVIDIA_NIM_API_KEY` awaiting NVIDIA verification response to `verify@build.nvidia.com`/`help@build.nvidia.com`; SambaNova excluded under `$0` no-card guardrail because `/apis` requires Stripe) |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.5` in `E:\AI-Workspace\dsh\`)** | Isolated `$DSH_HOME`, read-only `--permission-mode read-only`, telemetry `DISABLED`, `bridge_sync` MCP attached, runtime BYOK `$0` keys via DPAPI ([run-dsh-dpapi.ps1](scripts/run-dsh-dpapi.ps1)), bridge/connector secrets stripped from child env | `VERIFIED_LIVE` (headless `DSH_V34_OK` verified live with Groq BYOK + read-only & secret stripping unit tested) |
| **Telegram Bot (`@khaled_bridge_2026_bot`)** | Webhook secret verification, numeric chat allowlist (`TELEGRAM_ALLOWED_CHAT_ID`), voice transcription, untrusted `/code` privilege downgrade, and Telegram `reply_target` completion via `sendMessage` | `VERIFIED_LIVE` (signed webhook job `tg-1796492866` reached `succeeded`; live audit `telegram_reply_delivery` recorded `delivered`; `daemons_connected=1`; a separate DPAPI-backed Bot API sendMessage check returned HTTP 200. Chat ID/token omitted from evidence.) |
| **Slack / Notion / Linear** | HMAC/signature + replay verification, HITL Slack interactive approvals, reply-target delivery | `PARTIAL` (signature tests pass + channel/page/issue API connectivity observed; adversarial webhook injection blocked per standing rule `B4`) |
| **OAuth 2.1 + `/mcp` Scope Enforcement** | RFC 9728/8414/7591 + CIMD, PKCE S256, `CF_OAUTH_OWNER_PIN` consent, `/oauth/revoke`, strict `mcp:read` / `mcp:write` / `bridge:control` tool scope gating | `VERIFIED_LIVE` (live Worker DCR -> PKCE consent -> `/mcp` `bridge_status` `200`, `bridge:control` rejected `400` at authorize & `403 insufficient_scope` at `/mcp`, `/oauth/revoke` `200`) |
| **Local Windows Read-Only CLIs (`Codex`, `Goose`, `Gemini`)** | `E:\Downloads\Goose\resources\bin\goose.exe` (`1.61.1`) prioritized over GUI binary (`GOOSE_MODE=chat`), `GEMINI_CLI_TRUST_WORKSPACE=false`, `codex --sandbox read-only` | `VERIFIED_LIVE` (Goose Q&A succeeded + sentinel write blocked `false`; Gemini untrusted blocked `canary_write_file_created: false`) |
| **3-Way Sync (`agent-live-sync.mjs`)** | Atomic lockfile mutex (`withFileMutex` + Windows `EPERM` delete-pending retry), fail-closed corrupt-lock sentinel, markdown injection escaping, `--mcp` path confinement, worktree state tracking, and `drift-guardian` CI/hook gates | `VERIFIED` (parallel-lock atomicity, Windows mutex contention, & invariant checks pass in `node --test`) |
| **Meta `muse` Target** | No verified custom MCP endpoint exists; unconfigured `muse` dispatch is rejected before enqueue. Legacy Muse rows without TTL are reconciled to `blocked` by DO startup/alarm sweep. | `VERIFIED_LIVE` (unbacked `muse` dispatches rejected cleanly; legacy rows reconciled to `blocked`) |

> Positioning note: AI-Agent-Bridge is a single-owner, `$0`-budget **control plane with durable SQLite lease/retry primitives and multi-provider failover** across local CLIs and Cloudflare/GitHub cloud fallback — not a multi-tenant hosted OS.

---

## 3. Operational Boundaries & Service Level Objectives (`J3`, `J4`)

- **Single-Owner Trust Boundary (`J3`):** Designed for one owner (`CF_OAUTH_OWNER_PIN`, `CF_WEBHOOK_SHARED_SECRET`, `TELEGRAM_ALLOWED_CHAT_ID`). No `owner_id` multi-tenant isolation exists; multi-tenancy is out of scope without a dedicated schema migration.
- **Target `$0` Free-Tier SLOs & Alert Signals (`J4`):**
  - **Edge Dispatch Latency:** Target p95 < 1,000 ms for enqueue/dedupe inside `BridgeState` DO (excluding synchronous edge LLM fallback calls).
  - **Stuck Cloud/Runner Lease Recovery:** DO `alarm()` schedules dynamically to the earliest active `lease_until` / `handoff_expires_at` and sweeps expired `running` leases into `retry_wait` (`attempts < 3`) or `dead_letter`, recording `lease_expired` (`stuck_detected: true`) in `audit_events`.
  - **Audit Alerts Available via `bridge_audit_list` / `/admin/audits`:** Filter `event_type` for `oauth_pin_locked`, `oauth_pin_misconfigured`, `oauth_refresh_replay_revoked`, `lease_expired`, `muse_handoff_expired`, and `dead_letter`.
  - **Local Daemon Availability:** Dependent on owner Windows PC wake state & local CLI login sessions; scheduled logon/restart task keeps the daemon online while the host is active, with Cloudflare Workers AI / Gemini fallback when `daemons_connected == 0`.
