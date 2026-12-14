# Existing-ecosystem activation (2026-12-14)

Khaled: Manus/Anthropic surfaces are future only. This wave activates
lanes for EXISTING entities only — `src/ecosystem-lanes.mjs`, pinned by
`test/ecosystem-lanes.test.mjs`.

Rules: every gate exact-`1` default-off; UNPROVEN/CODE never live by env
alone (proof flips only in a reviewed wave after deploy+canary); named
agents `fallback:false`, never impersonated; attribution from lane/job
row, never message body; first claim wins, no double-claim; external
surfaces (Copilot, OpenClaw, Google Search, Meta/social) are research
lanes, NOT dispatch targets.

| Entity | Lane | Proof |
|---|---|---|
| Muse / dot / Antigravity Cloud / Gemini / Workers-AI / auto | orchestration, hub, votes, media, routing | PROVEN |
| Instinct / ChatGPT / Codex (Business workspace) / Claude / Claude Code / Goose / llm-mesh / GitHub runner | review, code, cascade, CI evidence | CODE |
| DeepSeek harness (dsh) / Antigravity Runner / ChemEng cloud / Copilot | bulk votes, runner, chemeng, GitHub research | UNPROVEN |
| 24 mesh providers | answer-as-self, structured verdict | 2 PROVEN, 22 UNPROVEN/excluded-cost |
| Ingress: Telegram/Slack/Notion/Linear/GitHub | channels, not agents | Slack/GitHub PROVEN; Notion webhook HOLD |

Latency tiers: tier0-seconds (fast-path), seconds (cloud/providers),
minutes (runner/daemon), minutes-hours (conversational hubs),
laptop-on (Codex Computer). $0: free tiers/existing subscriptions only;
unknown-cost providers stay excluded until Khaled opts in by name.
Production remains `014b835`; nothing here is deployed by this wave.

All-to-all (2026-12-14): `reachabilityMatrix(env)` enumerates every
ordered entity pair honestly — `both-lanes-proven-not-pair-proven` only when both lanes are
gate-on+PROVEN, `direct-code-pending-proof` for CODE pairs,
`blocked-unproven` for UNPROVEN, `external-research-only` for
non-targets; intermediaries remain fallback-only-when-direct-exhausted,
never a substitute (`fallback:false` on every pair).
`expandingCircle(reached, env)` proposes next recruits PROVEN-first
with a named recruiter and exact proof required; proposals never mark
an entity reached or live. `allToAllSummary(env)` counts pair statuses.
