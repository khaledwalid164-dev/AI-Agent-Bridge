# AI-Agent-Bridge — A-to-Z System Blueprint

Updated 2026-12-07. This is an on-demand architecture map, not a claim that every external integration or runtime is currently live. For current evidence, read `PROJECT_MEMORY.md`; for enforced invariants, read `target-invariants.json` and run the Drift Guardian.

## A. North star and operating boundary

The target is a $0 incremental-cost, reliable bridge between authenticated agent clients, Cloudflare edge state, and optional local/cloud executors. “24/7” describes the target architecture: local Windows providers are unavailable while that machine is off, so jobs need a configured cloud path or remain queued/fail according to policy. Free-tier quotas, GitHub Actions limits, and provider credentials remain real constraints.

## B. Edge, state, and request flow

`src/worker.mjs` is the Worker entry point exporting both `BridgeState` and isolated `OAuthState` Durable Objects. `src/ingress.mjs` routes HTTP/MCP/webhook and daemon traffic; `src/mcp.mjs` implements MCP JSON-RPC tools and triggers cloud reply delivery (`deliverReplyTarget`); `src/oauth-mcp.mjs` implements OAuth 2.1 metadata, DCR/CIMD client resolution, PIN consent, PKCE S256, `private_key_jwt`, rotating `refresh_token`, and bearer verification. `BridgeState` owns dedupe, job leases/status, audit records, email leases, and serialized state transitions, while `OAuthState` isolates OAuth clients/codes/tokens/telemetry and periodic alarm pruning. Keep both bindings and migrations stable.

Request path: client → Worker authentication and validation → atomic `BridgeState` operation → local daemon or configured edge/cloud executor → completion persisted to `BridgeState` → status/result/audit readback. The local daemon uses the Worker HTTP lease API and `/ws/daemon` wake path when available; polling remains a recovery fallback. A wake is an optimization, not a durable queue by itself.

## C. MCP surface (11 tools in `src/mcp.mjs`)

The source currently defines: `bridge_status`, `bridge_dispatch`, `bridge_email_route`, `bridge_email_release`, `bridge_job_status`, `bridge_job_result`, `bridge_jobs_list`, `bridge_audit_list`, `bridge_control`, `search`, and `fetch`. `bridge_dispatch` validates/adopts an idempotency key and admits jobs subject to the configured queue cap (default 50). Authentication is required for protected operations. Tool availability does not prove that a backing third-party account is connected.

### Meta Muse custom MCP connection

In Meta Muse, add a custom MCP server named `custom.ai-agent-bridge` at `https://ai-agent-bridge.khaledwalid164.workers.dev/mcp`. Use the MCP client's OAuth 2.1 discovery/PKCE flow when available; otherwise use the configured Bridge bearer credential only in Muse's protected credential store, never in prompts or repository files. The client must support Streamable HTTP JSON-RPC (`initialize`, `tools/list`, and `tools/call`). Call `bridge_status` to verify connectivity, then `bridge_dispatch` with a unique `idempotency_key`, a non-empty `task`, and `target_agent: "muse"` when the requested work requires Muse-side orchestration. Such a dispatch is durably queued and returns `execution_status: "waiting_external_connector"` with Muse handoff metadata; it does not claim Muse has a direct callback or that work has completed. The local daemon excludes `muse` tasks so it cannot run cloud-only Meta tasks locally. Read `bridge_job_status` for the canonical job state and handoff metadata.

## D. OAuth 2.1 and client metadata

The OAuth endpoints advertise protected-resource metadata (RFC 9728) and authorization-server metadata (RFC 8414). The implementation supports dynamic client registration (DCR), HTTPS Client ID Metadata Documents (CIMD) with SSRF protections, PKCE S256 authorization-code exchange, and rotating refresh tokens when `offline_access` is granted. Refresh tokens are stored as SHA-256 hashes in SQLite DO state; resource/audience is bound to issued access tokens and checked at the protected resource. Authorization responses include issuer identification where supported. Treat local tests and live OAuth approval as separate evidence.

## E. A2A identity

The A2A Agent Card is served at `/.well-known/agent-card.json`; when the ES256 signing keys are configured, the card includes a detached JWS signature. `/.well-known/jwks.json` publishes the public key. The private key belongs only in the Cloudflare secret store or approved local vault; never place private JWK/PEM material in Git, logs, or handoff notes.

## F. Execution planes and offline behavior

`src/cloud-executor.mjs` handles edge/cloud targets and fallback. The project includes Workers AI and configured Gemini/Antigravity cloud paths, plus GitHub runner targets for supported workflows. The local daemon and `local/bridge-router.mjs`/`scripts/bridge-router.mjs` handle local provider routing, semaphores/circuit breakers, and provider cooldowns (the bridge router uses a 16-minute quota cooldown). Cloud fallback must be explicit in job provider/execution-plane fields; a local Codex target must not hang indefinitely when the daemon is disconnected. Some providers need credentials, are quota-limited, or are not presently live-verified. Coordination occurs via 5-way live sync in `.agents/LIVE_CHAT.md` across `antigravity`, `codex`, `dsh`, `goose`, and `powershell`. DSH uses two-tier routing (`strongest`/`unlimited` with opt-in NIM & SambaNova exclusion). Codex is pinned to `gpt-6-luna` with `low` reasoning effort.

## G. Job reliability, failure semantics, and limits

Queue admission defaults to at most 50 queued jobs. Idempotency dedupes repeats. Claims are leases with heartbeat/fencing metadata; a worker completes or fails a job through the state API. Retryable failures move through `retry_wait` and eventually `dead_letter`; a terminal failure must not be represented as success. `blocked` is distinct from successful execution. Error diagnostics are sanitized and bounded. Cloud-execution policy must preserve cloud-owned jobs from local claiming. Audit/status APIs are the source for runtime outcomes, not dispatch acknowledgements.

- **F1 — truthful failure:** retain sanitized diagnostics and make failed, retrying, dead-lettered, and blocked states distinguishable from `succeeded`.
- **F2 — offline continuation:** when no local daemon is connected, dispatch only to configured cloud providers; record the actual provider/execution plane and surface failure if no eligible fallback is available.

## H. Windows DPAPI vault and storage

The approved local secret store is Windows DPAPI CurrentUser under `E:\AI-Workspace\secrets\`. Discover key names from `.agents/vault-manifest.json`; run authenticated commands via `E:\AI-Workspace\scripts\use-vault-secret.ps1`. Never open or copy the plaintext import file during routine work, never echo secret values, and never commit vault files. Keep caches, worktrees, logs, models, temp files, and databases under `E:\AI-Workspace\`; the repository itself is the explicitly allowed project location on `C:`.

## I. Drift Guardian and engineering gates

`scripts/drift-guardian.mjs` checks project memory/invariants, Wrangler cost guardrails, forbidden paths/diffs, workspace environment, and selected live endpoints. It is wired to agent lifecycle hooks, Git hooks, and CI. Run relevant pre-tool/pre-commit/pre-push checks and finish with `node scripts/drift-guardian.mjs --mode=stop`. Do not bypass a failed invariant by weakening tests or guard rules.

## J. ChemEng showcase and canonical IDs

The ChemEng Core MCP is a separate local plugin/runtime under `plugins/chemeng-core-mcp/`, not an intrinsic Worker tool. Its Python environment and run artifacts belong under `E:\AI-Workspace\`. Validate physical units, source provenance, and calculation assumptions before presenting engineering results. Research connectors such as OpenAlex/Zotero are external integrations and require their own auth/configuration.

- Notion hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`
- Notion Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`
- Slack channel: `C0CML04BXS6` (`configured + signature/OAuth unit-verified` with interactive HITL UI proof open; OpenRouter, Cohere, and Cloudflare AI DSH DPAPI parity configured).
- Linear project: `P-KHA-1`
- Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev`

## K. Remaining backlog (evidence-driven)

1. Re-probe and update the dated 22-component inventory after each meaningful release; do not promote PARTIAL/EXTERNAL items to LIVE without end-to-end evidence.
2. Revalidate live OAuth PKCE/CIMD/refresh rotation and audience binding using a test client without persisting credentials in artifacts.
3. Verify local daemon sleep/wake recovery, cloud fallback, and lease fencing in controlled E2E runs.
4. Re-enable Slack only after signing secret, Socket Mode credentials, and a live channel test are configured.
5. Validate ChemEng calculations and connector authentication separately from Worker availability.
6. Continue secret-history scanning and CI checks before public changes; keep the repository private until the complete historical scan is clean.
7. Recheck free-tier quotas/pricing before relying on any provider or claiming $0 operation at a given scale.

## Source-of-truth rule

Implementation and tests are authoritative for behavior; current HTTP/CI output is authoritative for live status. This blueprint describes intent and source paths. Update `PROJECT_MEMORY.md` with dated evidence when observations change.
