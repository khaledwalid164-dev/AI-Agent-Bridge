# Architecture Status: Unwired Modules & A2A Alias Inventory

**Updated:** 2026-12-25 (UTC) | **Wave:** W21-D (`v3.19.0`, synced with `main`)

This document tracks modules in `src/` that intentionally have **zero production importers** (tests only), pinned by the dead-module ratchet in [`test/expand-0243-wave.test.mjs`](../test/expand-0243-wave.test.mjs). None of these modules are deleted or moved so the exact inventory remains green and deliberate.

---

## 1. Orphaned / Unwired `src/` Modules Inventory

| Module | Lines | Status | Purpose & Key Exports | Tests Covering It | Why Retained / Unwired |
|---|---|---|---|---|---|
| [`src/agent-mesh.mjs`](../src/agent-mesh.mjs) | 550 | `CODE_ONLY_DEFAULT_OFF` | Pure Worker-safe decentralized all-to-all agent mesh protocol core (no network I/O): HLC logical clocks (`hlcTick`, `hlcReceive`, `hlcCompare`), direct-first tiered routing (`planRoute`, `meshReachability`), HMAC-signed envelopes (`createEnvelope`, `verifyEnvelope`, `relayEnvelope`), dedup & leased claims (`DedupStore`, `ClaimTable`), version-vector anti-entropy (`meshDigest`, `planAntiEntropy`, `mergeEnvelopeLogsWithConflicts`), consensus tally (`tallyMeshVotes`), and hash-chained mesh audit (`appendMeshAuditEntry`, `verifyMeshAuditChain`). Gated behind exact-`1` `MESH_ENABLED`. | `test/agent-mesh.test.mjs`, `test/claude-wave4-outbox.test.mjs`, `test/external-review-trackb.test.mjs`, `test/gemini-phase0-src.test.mjs`, `test/p0-interconnect-0941.test.mjs` | Reference/library implementation for decentralized peer mesh; live peer-to-peer delivery remains `LIVE-UNPROVEN` pending re-pinned deploy and per-agent signing secret issuance. |
| [`src/providers.mjs`](../src/providers.mjs) | 27 | `CODE_ONLY_DISABLED_STUB` | Future managed provider adapter interface (`AgentAdapter` typedef) exporting frozen `futureAdapters` (`gemini`, `antigravity`) that fail closed with explicit verification-required reasons. | `test/protocol.test.mjs` | Placeholder contract for managed Gemini / Antigravity adapters until project eligibility, credentials, and cost controls are explicitly verified. |
| [`src/registry.mjs`](../src/registry.mjs) | 76 | `VERIFIED_UNIT_LIBRARY` | Pure Worker-safe validator and fail-closed access-check engine for `registry/agents.json` and `registry/access-matrix.json` (`validateAgentRegistry`, `validateAccessMatrix`, `canAccess`). Rejects value-shaped secret entries, enforces `fallback: false` and `enable_env` for `trio` agents, and keeps `deploy` / `secret_admin` owner-only. | `test/deep-audit-verdict-chain-registry.test.mjs`, `test/p0-spec-wave.test.mjs`, `test/scoped-tokens-author-registry.test.mjs`, `test/trackb-remaining-fixes.test.mjs` | Validation library exercised in CI/tests to prevent registry drift from `VALID_TARGET_AGENTS` and MCP scope tables without adding Worker runtime overhead. |
| [`src/skill-patterns.mjs`](../src/skill-patterns.mjs) | 337 | `CODE_ONLY_DEFAULT_OFF` | Zero-import, pure, offline ports of local skill patterns: eval harness (`validateEvalCase`, `summarizePassK`, `classifyFailure`), context/memory guards (`estimateTokens`, `checkContextBudget`, `checkMemoryEntry`), tool/consensus/verdict helpers (`lintToolContract`, `consensusStatus`, `codeFirstVerdict`, `judgeCalibrationGate`), quota forecast (`forecastQuota`), competitive-programming eval guards (`validateProblemSpec`, `aggregateCpVotes`), and gated public-API request planner (`planPublicApiRequest`, requires exact-`1` `SKILL_PATTERNS_ENABLED` + `SKILL_PATTERNS_PUBLIC_API_ALLOWLIST`). | `test/skill-patterns.test.mjs` | Deliberately unwired offline library (no network, filesystem, subprocess, clock, or env reads). Wiring into Worker/MCP/Telegram requires a separate team-reviewed PR + owner approval. |
| [`src/protocol.mjs`](../src/protocol.mjs) | 99 | `VERIFIED_UNIT_LIBRARY` | Pure task-envelope schema and state-machine transition guard (`limits`, `parseEnvelope`, `TERMINAL_STATUSES`, `isTerminalStatus`, `assertTransition`, `assertWithinGrant`). Note: listed alongside the 4 modules above in `test/expand-0243-wave.test.mjs` exact dead-module inventory (`5` total). | `test/protocol.test.mjs` | Shared reference protocol validator pinned by the `0243` inventory check. |

> **Ratchet note:** `test/expand-0243-wave.test.mjs` asserts the exact sorted unwired set: `['agent-mesh.mjs', 'protocol.mjs', 'providers.mjs', 'registry.mjs', 'skill-patterns.mjs']`. Any future wiring or removal must update that test deliberately in the same PR.

---

## 2. A2A `/.well-known/agent.json` Alias Status

There is no `src/a2a.mjs` or `src/index.mjs` in this repository. The A2A `/.well-known/agent-card.json` route exists in two places:

| File & Line | Handler | `/.well-known/agent.json` Alias Status |
|---|---|---|
| [`src/antigravity-adapter.mjs:167`](../src/antigravity-adapter.mjs#L167) | `createStandaloneMcpA2aHandler` | **Supported (`HTTP 200` alias)** — serves identical JSON for both `GET /.well-known/agent-card.json` and `GET /.well-known/agent.json`. |
| [`src/ingress.mjs:1822`](../src/ingress.mjs#L1822) | Main Cloudflare Worker `handleIngress` | **Supported (`HTTP 200` alias)** — `path === '/.well-known/agent-card.json' \|\| path === '/.well-known/agent.json'` returns the same signed/unsigned A2A v1.0 Agent Card JSON (verified by `npm run verify-a2a`). |

---

## 3. Test-Only & Reference Library Modules (Tree-Shaken from Production Bundle)

The following `5` modules live in `src/` as pure, zero-runtime-overhead reference/validation libraries imported **only by `test/`** (never imported by `src/worker.mjs` or `src/ingress.mjs`), so Wrangler/esbuild tree-shakes them cleanly out of the production Worker bundle (`0 B` bundle impact):

1. `src/agent-mesh.mjs` — Pure Worker-safe decentralized all-to-all mesh protocol core (`CODE_ONLY_DEFAULT_OFF`, test-only).
2. `src/registry.mjs` — Pure fail-closed validator & access-matrix engine for `registry/agents.json` and `registry/access-matrix.json` (`VERIFIED_UNIT_LIBRARY`, test-only).
3. `src/protocol.mjs` — Pure task-envelope schema and state-machine transition guard (`VERIFIED_UNIT_LIBRARY`, test-only).
4. `src/skill-patterns.mjs` — Zero-import offline ports of local skill patterns (`CODE_ONLY_DEFAULT_OFF`, test-only).
5. `src/providers.mjs` — Disabled placeholder contract (`futureAdapters`) for future managed providers (`CODE_ONLY_DISABLED_STUB`, test-only).
