# Direct agent-to-agent mesh routing

Khaled's rule (2026-12-13): intermediary apps — GitHub, Slack, Notion,
Linear — are communication **fallback only**, used only if there is no
direct way and every direct solution has stopped. Direct channels via
the bridge come first.

## Status: UNPROVEN, default-off, code-only

`src/agent-mesh-routing.mjs` is the pure routing planner plus the
`bridge_status.agent_mesh_routing` status surface (names/booleans
only). It dispatches nothing and sends nothing to any intermediary by
itself. Production (`014b835`) does not contain it; nothing here is
deployed or live-proven, and every plan carries `proof: 'UNPROVEN'`
until a named target agent is proven completing direct handoffs as
itself after a re-pinned deploy.

Gates, exact `'1'` only, absent = off:

| Gate | Meaning |
|---|---|
| `AGENT_MESH_ROUTING_ENABLED` | Direct-first mesh planning enabled |
| `AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED` | Intermediary fallback leg allowed |

The direct leg is the bridge handoff, including the decentralized
mesh-consensus direct routing (`src/mesh-consensus.mjs`,
`docs/mesh-consensus.md`) when that leg is proven for the target;
intermediaries sit behind both.

## Routing preference (enforced in `planAgentMeshRoute`)

1. `fallback` must be exactly `false`; anything else is rejected. A
   mesh route addresses a named agent (muse, instinct, dot, chatgpt,
   codex, claude, claude-code, antigravity, goose, dsh) — never a
   provider/mesh substitute, never self-routed.
2. Direct bridge handoff available **and** proven → route `direct`
   (`bridge-handoff`). Intermediaries are not even considered.
3. Direct available but unproven → blocked
   (`direct_available_but_unproven`). Prove the direct leg; do not
   route around it.
4. Direct unavailable but not documented-exhausted → blocked. Only
   `exhausted: true` with a reason from the closed allowlist
   (`no_direct_channel`, `direct_gate_disabled`,
   `direct_handoff_expired`, `direct_handoff_blocked`,
   `direct_attempts_exhausted`) unlocks step 5.
5. Intermediary fallback (github/slack/notion/linear, caller order,
   deduped) only behind `AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED=1`
   and only a proven-available channel; the exhausted reason is
   recorded on the plan/audit record. The target agent never changes.

Completion honesty (`validateMeshCompletion`): only the target agent
itself may complete a mesh route on either leg —
`provider === target_agent`, anything else is impersonation and is
rejected. Audit records (`meshRouteAuditRecord`) carry names/codes
only: no task text, no secret values.

Proof: `test/agent-mesh-routing.test.mjs` (9 tests).
