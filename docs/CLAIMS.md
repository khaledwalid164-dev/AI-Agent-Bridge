# Verified Capabilities, Limits & Claims Matrix

**Baseline / Deployed `main`:** `972959026f56b5629fee6f7aa7b640d77a43b9b2` (merges PR #18 & PR #19 on top of `420cb9b1`; Cloudflare Worker Version `65cc805c-1a69-486e-8584-9b2a69399544`)  
**Updated:** 2026-12-05 (Africa/Cairo)  
**Purpose:** Single factual inventory of what is verified by code/CI, what requires live integration proof, and what operational boundaries apply under the `$0` Workers Free + SQLite Durable Object architecture.

---

## 1. Repository & Runtime Metrics (With Exact Measurement Scope)

| Metric | Observed Fact | Scope / Qualification |
|---|---|---|
| Commit count | **64** reachable from pre-OMEGA-4 `main` (`420cb9b1`), advanced by PR #18 (`97295902`), PR #19 (`250e8284`), PR #20 (`4c2f6f34`), and OMEGA-5 hardening; **111+** scanned across `--all` refs | Do not conflate `main`-reachable history with `--all` refs (which includes merged/historical branch refs scanned by `gitleaks --log-opts="--all"`). |
| Test suite & security gates | `node --test` on `feat/omega5-full-closure`: **138** total (**137** pass, **0** fail, **1** pre-existing Windows skip `test/chatgpt-codex-bridge.test.mjs:214`); zero-cost evals **5/5**; `gitleaks` (111 commits) **0** leaks; `betterleaks` **0** leaks; `drift-guardian` pass; **15/15** security mutations KILLED (`0` survived); local `wrangler dev` **3,811**-req fuzz (**0** uncaught) + `attack4`/`attack6` clean | Always report runtime totals including skipped counts, OS/platform, and commit SHA rather than counting static `test(` occurrences. |
| Audit log storage (`F1`, `F2`) | Hot SQLite table `audit_events` retains latest **1,000** rows (`MAX_AUDIT_ROWS = 1000`); monotonic `bridge_metrics(audit_total_ever)` tracks total recorded events; terminal jobs prune after **14 days** (`DEFAULT_RETENTION_MS`) | Bounded retention inside the free SQLite DO prevents unbounded billing/storage growth; pagination beyond 1,000 retained rows requires an explicit archival store decision. |
| Observability (`F3`) | `wrangler.jsonc`: `observability.enabled = true`, `logs.enabled = true`, `invocation_logs = false`, `traces.enabled = false`, `traces.persist = false` | Partial observability by design to stay strictly within `$0` guardrails; hop telemetry is recorded in `audit_events` (`job_id` + `correlation_id`). |
| Queue backpressure (`G1`) | `MAX_QUEUED_JOBS = 50` (configurable via env): REST (`/inbox`, `/a2a`) returns HTTP `429` + `Retry-After: 30`; MCP `bridge_dispatch` returns JSON-RPC `isError: true` (`QUEUE_FULL`) | Transport-accurate contracts per MCP Streamable HTTP vs HTTP REST specs. |
| Payload size limit (`G2`) | `32,768` bytes (`maxBytes`) enforced on request JSON envelope across HTTP & MCP handlers | Limit applies to the total serialized request payload, not solely the inner task string. |
| Atomic deduplication (`G3`) | Transactional SQLite `transactionSync()` assigns the first committed writer `deduplicated: false` and all concurrent/replayed identical writes `deduplicated: true` (payload/decision mismatch -> `409 conflict`) | First writer to commit wins cleanly; HTTP client launch order does not guarantee DO arrival order. |

---

## 2. Integration & Ecosystem Capability Ledger

| Integration / Surface | Implemented Behavior | Verification Class |
|---|---|---|
| **Cloudflare Worker + BridgeState & OAuthState SQLite DOs** | Isolated `OAuthState` DO (`OAUTH_STATE` binding, migration `v2`) separated from job-queue `BridgeState` DO; OAuth 2.1 + PKCE/CIMD/DCR, per-tool scopes (`mcp:read`, `mcp:write`, `bridge:control`) with strict scope validation, public `GET /status` redaction (`{ ok, budget }` unauthenticated), `/a2a` audience & HTTP 400 validation, `CF_OAUTH_OWNER_PIN` + lockout, refresh-family revocation + `/oauth/revoke`, atomic lease & `exit_code` fencing, wildcard-safe `purge-jobs`, `retry_wait` queue-cap accounting, IPv6 ULA (`fc00::/7`) + trailing-dot SSRF blocking, & alarm sweep | `VERIFIED_LIVE` (`BridgeState` + `OAuthState` dry-run & `wrangler dev` 3,811-req fuzz 0 uncaught + `attack4` 12/12 false-success 409 + deployed Worker smoke checks) |
| **GitHub Actions Cloud Runner (`cloud-agent-runner.yml`)** | All workflow Actions SHA-pinned; Goose CLI binary verified via SHA-256 checksum (no `curl \| bash`); credential contract validator (`deploy/cloud-runner-contract.mjs`) | `PARTIAL` (local contract unit tests & workflow SHA tests pass; live `repository_dispatch` requires owner rotation of the two stale `2026-11-29` GitHub Actions secrets) |
| **Secret Scans (`test.yml`)** | Parallel `secret-scan` job running `gitleaks v8.30.1` (`--log-opts="--all"`) + canary self-test + `betterleaks v1.10.1` | `VERIFIED` (workflow syntax + local `gitleaks`/`betterleaks` exit `0` + CI test/eval/guardian green on PR) |
| **Instinct Email Forwarder (`scripts/instinct-email-forwarder.mjs`)** | Requires explicit `INSTINCT_ALLOWED_SENDERS` / `INSTINCT_ALLOWED_DOMAINS`, canonical `from`, strips caller execution controls, signs HMAC | `PARTIAL` (`--dry-run` + webhook HTTP 200 verified; Worker independently enforces `ALLOWED_EMAIL_SENDERS`/`ALLOWED_EMAIL_DOMAINS` & downgrades untrusted modes; full IMAP/SMTP mailbox E2E `NEEDS_LIVE_PROOF`) |
| **Groq (`GROQ_API_KEY`)** | Whisper (`whisper-large-v3-turbo`) transcription for Telegram voice messages in `src/ingress.mjs`; read-only API connectivity check | `VERIFIED_FOR_VOICE` (NOT a general `bridge_dispatch` `target_agent` provider) |
| **Telegram Bot (`@khaled_bridge_2026_bot`)** | Webhook secret verification, numeric chat allowlist (`TELEGRAM_ALLOWED_CHAT_ID`), voice transcription, untrusted `/code` privilege downgrade | `PARTIAL` (update capture, webhook restore & confirmation verified; end-to-end job dispatch completion via Telegram `NEEDS_LIVE_PROOF`) |
| **Slack / Notion / Linear** | HMAC/signature + replay verification, HITL Slack interactive approvals, reply-target delivery | `PARTIAL` (signature tests pass + channel/page/issue API connectivity observed; adversarial webhook injection blocked per standing rule `B4`) |
| **ChatGPT Custom MCP Plugin** | OAuth 2.1 + PKCE/CIMD/DCR, MCP `tools/list`, `search`/`fetch`, scoped tool execution | `NEEDS_LIVE_PROOF` (protocol/DO E2E tests pass in `node --test`; live plugin execution from ChatGPT workspace requires owner session verification) |
| **3-Way Sync (`agent-live-sync.mjs`)** | Atomic lockfile mutex (`withFileMutex`), fail-closed corrupt-lock sentinel, markdown injection escaping, `--mcp` path confinement, worktree state tracking, and `drift-guardian` security-invariant CI/hook gates | `PARTIAL` (parallel-lock atomicity & invariant checks verified in `omega4-deep-audit.test.mjs`; ungrounded `<180ms` latency claim removed — no latency benchmark published) |
| **Meta `muse` Target** | External connector handoff metadata (`waiting_external_connector`), excluded from local daemon claims, bounded TTL expiry sweep + `/jobs/cloud-callback` completion | `VERIFIED_HANDOFF` (DO lifecycle tested in `omega4-cloud-security.test.mjs`; external runtime callback `NEEDS_LIVE_PROOF`) |

> Positioning note: AI-Agent-Bridge is a single-owner, `$0`-budget **control plane with durable SQLite lease/retry primitives and multi-provider failover** across local CLIs and Cloudflare/GitHub cloud fallback — not a multi-tenant hosted OS.

---

## 3. Operational Boundaries & Service Level Objectives (`J3`, `J4`)

- **Single-Owner Trust Boundary (`J3`):** Designed for one owner (`CF_OAUTH_OWNER_PIN`, `CF_WEBHOOK_SHARED_SECRET`, `TELEGRAM_ALLOWED_CHAT_ID`). No `owner_id` multi-tenant isolation exists; multi-tenancy is out of scope without a dedicated schema migration.
- **Target `$0` Free-Tier SLOs & Alert Signals (`J4`):**
  - **Edge Dispatch Latency:** Target p95 < 1,000 ms for enqueue/dedupe inside `BridgeState` DO (excluding synchronous edge LLM fallback calls).
  - **Stuck Cloud/Runner Lease Recovery:** DO `alarm()` schedules dynamically to the earliest active `lease_until` / `handoff_expires_at` and sweeps expired `running` leases into `retry_wait` (`attempts < 3`) or `dead_letter`, recording `lease_expired` (`stuck_detected: true`) in `audit_events`.
  - **Audit Alerts Available via `bridge_audit_list` / `/admin/audits`:** Filter `event_type` for `oauth_pin_locked`, `oauth_pin_misconfigured`, `oauth_refresh_replay_revoked`, `lease_expired`, `muse_handoff_expired`, and `dead_letter`.
  - **Local Daemon Availability:** Dependent on owner Windows PC wake state & local CLI login sessions; scheduled logon/restart task keeps the daemon online while the host is active, with Cloudflare Workers AI / Gemini fallback when `daemons_connected == 0`.
