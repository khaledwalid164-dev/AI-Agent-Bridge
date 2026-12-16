# Skill Patterns (Track B, 2026-12-16)

Claim label: **CODE-ONLY**. `src/skill-patterns.mjs` is a pure, offline,
default-off port of six local skill patterns into the bridge codebase.
It is **not wired** into the worker, the MCP surface, or Telegram, so
merging it changes no production behaviour. Production remains the
pinned `014b835` build until the owner deploys a re-pinned SHA and a
live canary passes; nothing in this module is live.

Team consult before implementation (2026-12-16): Gemini GO,
Antigravity-Cloud GO, Workers-AI GO; P0/P1 NONE 3/3; deploy NO-GO 3/3.
Conditions applied: zero imports and no network/filesystem/subprocess/
environment access in the module (asserted by test), explicit negative
gate tests, and UNPROVEN honesty states. Signed reviews from Instinct,
dot/ChatGPT/Codex, and Copilot remain owed; silence is not agreement.

## Safety contract

- Zero imports. Callers pass plain data in and get plain data back.
  No network, filesystem, subprocess, clock, keys, or spend.
- Default-off gate: `SKILL_PATTERNS_ENABLED` must be exactly `1`.
  The only gate-guarded entry point is `planPublicApiRequest`, which
  additionally requires the provider in
  `SKILL_PATTERNS_PUBLIC_API_ALLOWLIST` and even then returns a request
  **plan only** (`fetch_performed: false`). There is no fetcher.
- Wiring any of this into a live path needs a separate team-reviewed
  change, owner approval, exact-head CI, and a deployed canary.

## Patterns

1. **agent-eval-harness** — `validateEvalCase` (request, environment,
   stopping criteria, scorer; no scorer = no "fixed" claim),
   `summarizePassK` (pass@1 estimate and pass^k; empty = UNPROVEN),
   `classifyFailure` (labelled categories only).
2. **agent-context-memory** — `estimateTokens` (deterministic
   `ceil(chars/4)`, not a model tokenizer), `checkContextBudget`
   (reports over-budget, never silently truncates, pinned protected),
   `checkMemoryEntry` (provenance, consent, TTL, forgetting rule,
   tier/kind match; private entries never export).
3. **agent-tool-multiagent** — `lintToolContract` (state-changing
   tools need a HITL gate, destructive needs confirmation,
   secret-shaped parameters refused, retry of non-idempotent refused),
   `consensusStatus` (only signed votes count; silence/unsigned/
   abstain is NO_CONSENSUS; signed NO-GO is BLOCKED_DISSENT).
4. **agent-quality-ops** — `codeFirstVerdict` (a judge PASS never
   overrides a code FAIL; a judge without identity is UNPROVEN),
   `judgeCalibrationGate` (UNPROVEN below 5 cases or without kappa;
   PASS needs swap inconsistency <= 0.20 and kappa >= 0.60),
   `forecastQuota` (UNPROVEN without measured per-call data and a cap;
   unknown quota is not zero and not permission).
5. **competitive-programming-eval** — `validateProblemSpec`
   (`live_contest` refused by design; synthetic or past/public-style
   only), `aggregateCpVotes` (dissent blocks, silent models are
   `missing_unverified`, never agreement).
6. **public-api-adapters** — frozen first-wave registry (open-meteo,
   frankfurter, aladhan, wikipedia, hacker-news, usgs),
   `enabledPublicApiProviders` (empty unless gate + allowlist),
   `planPublicApiRequest` (unknown provider refused, typed parameters,
   coordinates rounded to 2 decimals, Telegram/chat/user/secret-shaped
   parameters refused, attribution always present,
   `content_trust: untrusted`). Live enablement still needs owner
   allowlist approval per domain and terms re-verified at enable time
   (Open-Meteo non-commercial clause flagged).

## Verification

- `test/skill-patterns.test.mjs` covers every pattern, the negative
  gate cases, and the zero-import/no-side-effect source assertion.
- The originating local skills were re-run 2026-12-16: eval-harness
  31, context-memory 35, tool-multiagent 38, quality-ops 32,
  competitive-programming-eval 28, public-api-adapters 6 (170 total).
- The module is registered in the exact dead-module inventory
  (`test/expand-0243-wave.test.mjs`): deliberately unwired, so any
  future wiring must update that inventory in the same change.
- Branch updated onto main after PR #182 merged; exact-head CI must be
  green on the updated head before merge (no stale-head merge).
