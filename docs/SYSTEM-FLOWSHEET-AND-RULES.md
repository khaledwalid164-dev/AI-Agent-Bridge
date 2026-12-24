# System Flowsheet, Task Taxonomy & Governance Rules

**Baseline:** `origin/main` `v3.10.0` | **Prior Deploy:** `e60d6a18` (`64358e55`) | **Enforceable Code:** [`src/task-taxonomy.mjs`](../src/task-taxonomy.mjs) with live `evaluateTaskPolicy` enforcement wired in [`src/smart-task-router.mjs`](../src/smart-task-router.mjs)

This document defines the canonical execution flowsheet, job lifecycle state machine, bidirectional 8-agent mesh topology, 17-class task taxonomy, tier rules (`T0`–`T3`), hard invariants, security/privacy matrix, and escalation/rollback playbook for **AI-Agent-Bridge**.

---

## 1. End-to-End Request Flow

```mermaid
flowchart TD
  Ingress["Ingress Channels (Telegram, Slack, Linear, GitHub, Notion HOLD, MCP OAuth, Email)"]
  Auth["Auth & HMAC Gate (8/8 Scoped Tokens, HMAC Before JSON Parse, 32 KiB Cap, SSRF Check)"]
  Privacy["Privacy Gate B25 (Guest Ephemeral Default, Explicit Opt-In, /mydata export|delete)"]
  Lang["Language Gate (21 Languages & Scripts, AR MSA/EGY/Gulf, Same-Language Directive)"]
  Tax["Task Taxonomy & Tier Classifier (src/task-taxonomy.mjs: 17 Classes, T0-T3, Blocked Targets)"]
  Router["Smart Router (src/smart-task-router.mjs: $0 Cloud Mesh / Local Harness Boost)"]
  Cloud["Cloud $0 Plane (Workers AI, Gemini, Groq, Cohere, Z.ai, OVHcloud, LLM7, GH Runner)"]
  Local["Local Harness Plane (Antigravity, Codex <=luna-low, Claude, DSH, Goose, OpenCode, OpenBot, Freefall RO)"]
  Sandbox["Sandbox & Verifiers (physics_2nd_law, medical_citation_guard, strict_verdict_v1, artifact_receipt)"]
  Outbox["Durable Partial Outbox B02 (SQLite Txn, Per-Attachment Receipts, Dedup Send)"]
  Audit["Audit Hash Chain & Bidirectional Sync (1,000-Row Ring Buffer, bridge_sync, /chat/sync)"]

  Ingress --> Auth
  Auth -->|401/403/413 Rejected| Audit
  Auth -->|Verified| Privacy
  Privacy --> Lang
  Lang --> Tax
  Tax -->|Policy Denied: muse/hex/opt-in/HITL| Outbox
  Tax -->|T0 Deterministic| Outbox
  Tax -->|Allowed T1/T2/T3| Router
  Router -->|Laptop-Off / Cloud-First| Cloud
  Router -->|Laptop Online & Gate=1| Local
  Cloud --> Sandbox
  Local --> Sandbox
  Sandbox -->|Pass or Fail-Closed Verdict| Outbox
  Outbox --> Audit
```

---

## 2. Job Lifecycle State Machine

Every asynchronous job in `BridgeState` SQLite Durable Object enforces monotonic `lease_generation` fencing and `output_fingerprint` (B14) conflict rejection so stale workers or conflicting retries can never corrupt terminal state.

```mermaid
stateDiagram-v2
  [*] --> queued : "Idempotent Ingress (idempotency_key)"
  queued --> running : "claimNextJob() issues lease_token + lease_generation++"
  queued --> blocked : "Policy gate / expired connector TTL"
  running --> awaiting_approval : "T3_human_approval / HITL requested"
  running --> queued : "Lease expired / transient retry (backoff)"
  running --> succeeded : "Valid lease_generation + verifier pass + output_fingerprint OK"
  running --> blocked : "False-success trigger / verdict reject / B14 conflict (409)"
  running --> dead_letter : "Retries exhausted / fatal error"
  awaiting_approval --> running : "Owner HITL approve (Slack/Telegram)"
  awaiting_approval --> blocked : "Owner HITL reject / timeout"
  succeeded --> succeeded : "Duplicate same-fingerprint complete (idempotent 200)"
  succeeded --> blocked : "Conflicting output_fingerprint rejected (B14 409)"
  blocked --> [*]
  dead_letter --> [*]
  succeeded --> [*]
```

---

## 3. Bidirectional 8-Agent Mesh Topology

```mermaid
flowchart LR
  Worker["Cloudflare Worker + BridgeState DO (SQLite, $0 Free)"]
  Sync["bridge_sync / .agents/LIVE_CHAT.md + /chat/sync"]

  AGY["Antigravity (Lightweight Coordinator)"]
  CDX["Codex (<= gpt-6-luna low/med)"]
  CC["Claude Code (FreeLLMAPI local)"]
  DSH["DSH (DeepSeek / Z.ai / Groq / NIM gated)"]
  GOOSE["Goose (Local + GH Runner)"]
  OC["OpenCode (deepseek-v4.1-flash-free)"]
  OB["OpenBot (Local / Cloud Free)"]
  FF["Freefall (Read-Only UI Observe)"]

  MUSE["Muse (PAUSED by owner)"]
  HEX["Hex (TEMP-MIC-LOCKED)"]

  Worker <-->|WSS + Scoped Tokens| Sync
  Sync <--> AGY
  Sync <--> CDX
  Sync <--> CC
  Sync <--> DSH
  Sync <--> GOOSE
  Sync <--> OC
  Sync <--> OB
  Sync <--> FF
  Sync -.->|BLOCKED: paused_by_owner| MUSE
  Sync -.->|BLOCKED: temp_mic_locked| HEX
```

> **Note:** Both `muse` and `hex` are hard-blocked inside `SYSTEM_RULES.blocked_targets` and `evaluateTaskPolicy()`. Neither may receive routed tasks or be silently substituted for another agent.

---

## 4. All 17 Task Classifications (`TASK_TAXONOMY`)

| Task Class | Tier | Sensitivity | Opt-In? | Verifier | Laptop Req? | Fallback Policy | Max Latency | Allowed Targets (Summary) |
|---|---|---|---|---|---|---|---|---|
| `system_control` | `T3_human_approval` | `privileged_owner` | No | `strict_verdict_v1` | No | `never_fallback_fail_closed` | 10s | `operator`, `worker-control-plane`, `github-actions` |
| `privacy_data` | `T0_deterministic` | `opt_in_private` | Yes* | `none` | No | `none_deterministic` | 5s | `worker-do-privacy` |
| `fast_chat` | `T1_cloud_free` | `guest_ephemeral` | No | `none` | No | `cloud_free_chain` | 9s | `groq`, `workers-ai`, `gemini`, `zai`, `ovhcloud`, `llm7`, `openbot` |
| `life_api_lookup` | `T0_deterministic` | `public` | No | `none` | No | `none_deterministic` | 8s | `public-apis-toolkit` |
| `reminder_schedule` | `T0_deterministic` | `opt_in_private` | Yes | `none` | No | `none_deterministic` | 5s | `worker-do-reminders` |
| `code_engineering` | `T2_local_harness` | `guest_ephemeral` | No | `strict_verdict_v1` | No | `cloud_or_github_runner` | 25s | `$0` cloud mesh, `github-runner`, `dsh`, `claude-code`, `codex`, `goose`, `opencode`, `openbot` |
| `math_physics` | `T1_cloud_free` | `guest_ephemeral` | No | `physics_2nd_law` | No | `cloud_or_github_runner` | 30s | `gemini`, `groq`, `cohere`, `ovhcloud`, `zai`, `workers-ai`, `github-runner`, `dsh`, `claude-code`, `opencode` |
| `chemeng_simulation` | `T2_local_harness` | `guest_ephemeral` | No | `physics_2nd_law` | No | `cloud_or_github_runner` | 30s | `$0` cloud mesh, `github-runner`, `dsh`, `chemeng-core-mcp` |
| `medical_literature` | `T1_cloud_free` | `guest_ephemeral` | No | `medical_citation_guard` | No | `cloud_free_chain` | 25s | `gemini`, `cohere`, `zai`, `groq`, `ovhcloud`, `workers-ai`, `llm7` |
| `deep_research` | `T1_cloud_free` | `guest_ephemeral` | No | `strict_verdict_v1` | No | `cloud_free_chain` | 35s | `$0` cloud mesh, `dsh`, `claude-code`, `opencode`, `openbot`, `freefall` |
| `url_analysis` | `T1_cloud_free` | `public` | No | `none` | No | `cloud_free_chain` | 20s | `gemini`, `zai`, `groq`, `cohere`, `workers-ai`, `openbot`, `freefall` |
| `media_image_sticker` | `T1_cloud_free` | `public` | No | `artifact_receipt` | No | `cloud_artifact_or_inline` | 30s | `workers-ai`, `gemini`, `telegram-stickers` |
| `media_video` | `T1_cloud_free` | `guest_ephemeral` | No | `artifact_receipt` | No | `cloud_file_api_or_thumbnail` | 30s | `gemini`, `zai`, `workers-ai` |
| `file_artifact` | `T2_local_harness` | `guest_ephemeral` | No | `artifact_receipt` | No | `cloud_artifact_or_inline` | 25s | `$0` cloud mesh, `github-runner`, `claude-code`, `codex`, `goose` |
| `multilingual_translate` | `T1_cloud_free` | `public` | No | `none` | No | `cloud_free_chain` | 18s | `gemini`, `cohere`, `zai`, `groq`, `ovhcloud`, `workers-ai`, `llm7` |
| `local_gui_observe` | `T2_local_harness` | `opt_in_private` | Yes | `none` | **Yes** | `explicit_offline_notice` | 15s | `freefall` (read-only) |
| `external_review_consensus` | `T3_human_approval` | `privileged_owner` | Yes | `strict_verdict_v1` | No | `never_fallback_fail_closed` | 45s | `antigravity`, `codex`, `claude-code`, `dsh`, `goose`, `opencode`, `gemini`, `instinct`, `dot`, `chatgpt` |

*\*Self-service `/memory off`, `/mydata delete`, and `/mydata export` always run without prior opt-in. `muse` and `hex` are in `blocked_targets` for all 17 classes.*

---

## 5. Tier Rules (`T0`–`T3`)

| Tier | Execution Plane | Cost | Approval / Gate | Honesty Contract |
|---|---|---|---|---|
| `T0_deterministic` | In-Worker / pure JS / SQLite / keyless allowlisted HTTPS | `$0` | None (self-service / explicit command for persistent reminders) | Zero LLM hallucination; never claims external actions it did not execute |
| `T1_cloud_free` | Cloudflare Edge `$0` provider mesh (`workers-ai`, `gemini`, `groq`, `cohere`, `zai`, `ovhcloud`, `llm7`, `kilo`) | `$0` | Default-on when configured; respects `isMeshProviderCostAllowed` | Exact `[provider / model · plane · $0]` attribution badge |
| `T2_local_harness` | Local Windows daemon (`E:\AI-Workspace\`) when online; cloud/GH fallback when allowed | `$0` | Per-harness exact-`1` env gate (`LOCAL_AGENT_EXEC_ENABLED`, `DSH_ENABLED`, `BRIDGE_ALLOW_FREEFALL_OBSERVE`, etc.) | Explicit honest notice when laptop is offline or laptop-only tools are unavailable |
| `T3_human_approval` | Privileged control plane or multi-agent consensus quorum | `$0` | Explicit `humanApproved: true` / HITL button / owner privilege | Fail-closed when unapproved; zero silent substitution or auto-approval |

---

## 6. Hard MUST / MUST-NOT Invariants

| MUST | MUST NOT |
|---|---|
| Enforce strict `$0` budget across all Workers, APIs, and OSS dependencies | Bundle GPL/AGPL/SSPL code or enable paid APIs without explicit owner decision |
| Keep Codex at or below `gpt-6-luna` + `medium` (prefer `low`) | Use `gpt-6-sol`, `high`, or `xhigh` reasoning in any session or script |
| Validate HMAC signatures before `JSON.parse()` on every webhook | Accept unauthenticated webhooks or oversized bodies (`> 32 KiB` ingress / `> 256 KiB` callback) |
| Enforce `https:` port `443`, `redirect: 'manual'`, and private-IP SSRF blocking | Blindly follow redirects or forward cookies/tokens to user-supplied URLs |
| Default non-owner Telegram chats to ephemeral guest mode (B25) | Auto-save guest conversations, reminders, or profile rows without explicit opt-in |
| Enforce `lease_generation` fencing + `output_fingerprint` (B14) checks | Overwrite terminal job state from stale attempts or duplicate sends |
| Store secret **NAMES only** in Git, docs, PRs, and logs | Print, log, commit, or echo API keys, OAuth PINs, bearer tokens, or owner emails |
| Keep monolith ratchets green (`worker.mjs <= 3841 L`, `ingress.mjs <= 2989 L`, `mcp.mjs <= 1020 L`, `output-classifier.mjs <= 902 L / <= 138521 B`, `AGENTS.md < 8192 B`) | Bypass tests, delete assertions, or add unwired dead modules in `src/` |
| Keep `muse` (`paused_by_owner`) and `hex` (`temp_mic_locked`) hard-blocked | Route tasks to `muse`/`hex` or impersonate them via another provider |

---

## 7. Security & Privacy Matrix

| Control Domain | Enforced Mechanism | Fail Mode |
|---|---|---|
| **Scoped Tokens (`src/scoped-tokens.mjs`)** | `8/8` distinct per-purpose tokens (`SCOPED_TOKENS_STRICT=1`), zero shared legacy fallback | `401` / `403 scope_denied` |
| **Ingress Webhooks (`src/ingress.mjs`)** | Constant-time HMAC verification before `JSON.parse()`; `32 KiB` ingress cap | `401` / `413` before DO write |
| **SSRF Isolation (`src/security.mjs`, `src/telegram-web-research.mjs`)** | `assertPublicUrl()` (`https:443` only, private/loopback/metadata blocked), manual redirects, `<untrusted_web_content>` tags | Blocked with explicit marker |
| **Guest Privacy (B25, `src/client-privacy-store.mjs`)** | Ephemeral default; `/memory on|off`, `/mydata export|delete` deletes across all 10 tables incl. `telegram_reminders` | Zero auto-save |
| **Per-Job Sandbox (`local/lib/job-sandbox.mjs`)** | Isolated `E:\AI-Workspace\jobs\<sanitized-id>\`; excludes `.env`, `.key`, `.pem`, `.dpapi` | Refuses secret artifacts |
| **Secret Redaction & Vault** | `redactSensitiveText()`, DPAPI `CurrentUser` vault, `gitleaks` CI scan | Redacted / CI fails |
| **False-Success & Verdict Guards** | 72-partition SQLite triggers (`v17`) + `detectFalseSuccessOutput()` + `evaluateStrictVerdictGate()` | Rejects spoofed success -> `blocked` / `needs_human` |

---

## 8. Error, Quota Escalation & Rollback Playbook

| Scenario | Detection Signal | Automated / Operator Action |
|---|---|---|
| **DO `rowsRead` quota pressure (B01)** | Rising `rowsRead` or `"Exceeded allowed rows read"` error | `do-quota-guard.mjs` serves cached O(1) counters (`_statusDetailCache` 60s), daemon raises WS-connected fallback poll to 600s, reduce idle reads |
| **Cloud LLM `429` / `5xx` / timeout** | Provider health EWMA drops / half-open breaker opens | `orderProvidersWithHalfOpen` advances to next healthy `$0` cloud provider; never switches to paid routes |
| **Stale daemon completion (`409`)** | `lease_generation` mismatch on `/jobs/complete` | Reject as fenced (`409`); keep authoritative job state intact; log audit event |
| **Conflicting duplicate output (`B14 409`)** | Same job ID completed with different `output_fingerprint` | Reject conflict (`409`); preserve first terminal output; never duplicate outbound delivery |
| **Laptop offline for `T2` task** | `daemons_connected === 0` | Cloud-first fallback runs if `fallbackAllowed: true` with honest offline notice; `local_gui_observe` fails closed with `laptop_required_offline` |
| **Blocked target (`muse` / `hex`)** | `evaluateTaskPolicy` returns `target_paused_by_owner:muse` or `target_temp_mic_locked:hex` | Fail closed with zero silent substitution; requires explicit owner gate change |
| **Medical / Physics verifier failure** | `guardMedicalResponse.safe === false` or `verifyPhysicsConsistency.ok === false` | Strip/block ungrounded dosing or dimensionally inconsistent claim; return safe framing + citation requirement |
| **Bad production Worker deploy** | Elevated `5xx`, auth failures, or failing canary | Roll back immediately to pinned prior known-good Worker version (e.g., `e60d6a18` -> `a752ee5b` -> `c22a15a8`), verify `/health` and `/status`, record in `docs/OWNER-CHANGE-LOG.md` |
