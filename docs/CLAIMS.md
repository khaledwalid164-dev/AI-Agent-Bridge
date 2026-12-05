# Verified Capabilities, Limits & Claims Matrix

**Baseline / Target `main`:** `feat/v34-mesh-and-e2e-closure` on top of `7cdc6fd9fc9a3f6099d59cd216749f7005a6037b`
**Updated:** 2026-12-05 (Africa/Cairo)  
**Purpose:** Single factual inventory of what is verified by code/CI/live probes, what requires live integration proof, and what operational boundaries apply under the `$0` Workers Free + SQLite Durable Object architecture.

---

## 1. Repository & Runtime Metrics (With Exact Measurement Scope)

| Metric | Observed Fact | Scope / Qualification |
|---|---|---|
| Commit count | **64** reachable from pre-OMEGA-4 `main` (`420cb9b1`), advanced by PR #18 (`97295902`), PR #19 (`250e8284`), PR #20 (`4c2f6f34`), and OMEGA-5 hardening; **111+** scanned across `--all` refs | Do not conflate `main`-reachable history with `--all` refs (which includes merged/historical branch refs scanned by `gitleaks --log-opts="--all"`). |
| Test suite & security gates | `node --test`: **146** total (**145** pass, **0** fail, **1** pre-existing Windows skip `test/chatgpt-codex-bridge.test.mjs:214`); zero-cost evals **5/5**; `gitleaks` **0** leaks; `betterleaks dir` **0** leaks; `drift-guardian` pass; **15/15** isolated security mutations KILLED (`0` survived) | Always report runtime totals including skipped counts, OS/platform, and commit SHA rather than counting static `test(` occurrences. |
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
| **GitHub Actions Cloud Runner (`cloud-agent-runner.yml`)** | All workflow Actions SHA-pinned; Goose CLI binary verified via SHA-256 checksum (no `curl \| bash`); credential contract validator (`deploy/cloud-runner-contract.mjs`) | `VERIFIED_LIVE` (clean ASCII secrets synced 2026-12-05; `workflow_dispatch` run `47466523731` completed `success`: `Headless gemini task completed.`) |
| **Secret Scans (`test.yml`)** | Parallel `secret-scan` job running `gitleaks v8.30.1` (`--log-opts="--all"`) + canary self-test + `betterleaks v1.10.1` | `VERIFIED` (`gitleaks` 113 commits + `betterleaks dir` exit `0`; CI test/eval/guardian green on PR) |
| **Instinct Email Forwarder & 1-Min Apps Script (`scripts/instinct-email-forwarder.mjs`, `scripts/gmail-instinct-apps-script.gs`)** | Requires explicit `INSTINCT_ALLOWED_SENDERS` / `INSTINCT_ALLOWED_DOMAINS`, canonical `from`, strips caller execution controls, signs `X-Bridge-Timestamp` + `X-Bridge-Signature`, blocks `/code` via `sender: "instinct"` | `PARTIAL` (HMAC & `/code` downgrade verified in `v34-mesh-dsh-gmail.test.mjs`; Apps Script project created; interactive Google OAuth consent & `BRIDGE_WEBHOOK_SECRET` clipboard paste pending owner desktop interaction) |
| **OpenAI-Compatible `$0` Mesh (`src/llm-mesh.mjs`)** | Unified SSRF-allowlisted (`api.z.ai`, `integrate.api.nvidia.com`, `api.sambanova.ai`, `api.groq.com`) failover mesh for `zai`, `nvidia-nim`, `sambanova`, `groq`, and `llm-mesh`, `429` backoff, C8 poison-pill isolation, and `nvapi-` redaction | `PARTIAL` (Groq Whisper + live `openai/gpt-oss-120b` / `qwen/qwen3.8-27b` verified live; `ZAI_API_KEY` created in Z.ai UI awaiting owner clipboard transfer; `NVIDIA_NIM_API_KEY` awaiting NVIDIA login; SambaNova excluded under `$0` no-card policy because `/apis` requires Stripe payment step) |
| **DeepSeek Harness (`@deepseek-ai/dsh@0.2.2-rc.5` in `E:\AI-Workspace\dsh\`)** | Isolated `$DSH_HOME`, read-only `--permission-mode read-only`, telemetry `DISABLED`, `bridge_sync` MCP attached, runtime BYOK `$0` keys via DPAPI ([run-dsh-dpapi.ps1](scripts/run-dsh-dpapi.ps1)), bridge/connector secrets stripped from child env | `VERIFIED_LIVE` (headless `DSH_V34_OK` verified live with Groq BYOK + read-only & secret stripping unit tested) |
| **Telegram Bot (`@khaled_bridge_2026_bot`)** | Webhook secret verification, numeric chat allowlist (`TELEGRAM_ALLOWED_CHAT_ID`), voice transcription, untrusted `/code` privilege downgrade | `VERIFIED_LIVE` (`getMe` / `getWebhookInfo` OK, spoofed chat ignored, signed allowlisted `/status` webhook `tg-99990002` enqueued & claimed by local daemon) |
| **Slack / Notion / Linear** | HMAC/signature + replay verification, HITL Slack interactive approvals, reply-target delivery | `PARTIAL` (signature tests pass + channel/page/issue API connectivity observed; adversarial webhook injection blocked per standing rule `B4`) |
| **OAuth 2.1 + `/mcp` Scope Enforcement** | RFC 9728/8414/7591 + CIMD, PKCE S256, `CF_OAUTH_OWNER_PIN` consent, `/oauth/revoke`, strict `mcp:read` / `mcp:write` / `bridge:control` tool scope gating | `VERIFIED_LIVE` (live Worker DCR -> PKCE consent -> `/mcp` `bridge_status` `200`, `bridge:control` rejected `400` at authorize & `403 insufficient_scope` at `/mcp`, `/oauth/revoke` `200`) |
| **Local Windows Read-Only CLIs (`Codex`, `Goose`, `Gemini`)** | `E:\Downloads\Goose\resources\bin\goose.exe` (`1.61.1`) prioritized over GUI binary (`GOOSE_MODE=chat`), `GEMINI_CLI_TRUST_WORKSPACE=false`, `codex --sandbox read-only` | `VERIFIED_LIVE` (Goose Q&A succeeded + sentinel write blocked `false`; Gemini untrusted blocked `canary_write_file_created: false`) |
| **3-Way Sync (`agent-live-sync.mjs`)** | Atomic lockfile mutex (`withFileMutex` + Windows `EPERM` delete-pending retry), fail-closed corrupt-lock sentinel, markdown injection escaping, `--mcp` path confinement, worktree state tracking, and `drift-guardian` CI/hook gates | `VERIFIED` (parallel-lock atomicity, Windows mutex contention, & invariant checks pass in `node --test`) |
| **Meta `muse` Target** | External connector handoff metadata (`waiting_external_connector`), excluded from local daemon claims, bounded TTL expiry sweep + `/jobs/cloud-callback` completion; inspected logged-in `www.meta.ai` (`khaled_walid_223`) which exposes only 9 fixed built-in apps and no custom OAuth MCP connector UI | `VERIFIED_HANDOFF` (live `/inbox` + `/jobs/cloud-callback` verified on Worker; `www.meta.ai` lacks native custom MCP server support) |

> Positioning note: AI-Agent-Bridge is a single-owner, `$0`-budget **control plane with durable SQLite lease/retry primitives and multi-provider failover** across local CLIs and Cloudflare/GitHub cloud fallback — not a multi-tenant hosted OS.

---

## 3. Operational Boundaries & Service Level Objectives (`J3`, `J4`)

- **Single-Owner Trust Boundary (`J3`):** Designed for one owner (`CF_OAUTH_OWNER_PIN`, `CF_WEBHOOK_SHARED_SECRET`, `TELEGRAM_ALLOWED_CHAT_ID`). No `owner_id` multi-tenant isolation exists; multi-tenancy is out of scope without a dedicated schema migration.
- **Target `$0` Free-Tier SLOs & Alert Signals (`J4`):**
  - **Edge Dispatch Latency:** Target p95 < 1,000 ms for enqueue/dedupe inside `BridgeState` DO (excluding synchronous edge LLM fallback calls).
  - **Stuck Cloud/Runner Lease Recovery:** DO `alarm()` schedules dynamically to the earliest active `lease_until` / `handoff_expires_at` and sweeps expired `running` leases into `retry_wait` (`attempts < 3`) or `dead_letter`, recording `lease_expired` (`stuck_detected: true`) in `audit_events`.
  - **Audit Alerts Available via `bridge_audit_list` / `/admin/audits`:** Filter `event_type` for `oauth_pin_locked`, `oauth_pin_misconfigured`, `oauth_refresh_replay_revoked`, `lease_expired`, `muse_handoff_expired`, and `dead_letter`.
  - **Local Daemon Availability:** Dependent on owner Windows PC wake state & local CLI login sessions; scheduled logon/restart task keeps the daemon online while the host is active, with Cloudflare Workers AI / Gemini fallback when `daemons_connected == 0`.
