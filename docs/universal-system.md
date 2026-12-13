# Universal System — Capability Registry & Router

One registry + router answering, for **every** agent in the bridge
(trio handoff: Muse/Instinct/dot/ChatGPT; local daemon:
Codex/Claude/Claude Code/Goose/DSH; cloud runners; LLM-mesh
providers): what can it do, and where should this request go?

## Pieces

- `src/universal-router.mjs` — taxonomy, registry, classifier, planner.
- `registry/capabilities.json` — generated mirror (test-pinned equal).
- MCP `bridge_capabilities` (`mcp:read`) — summary + route plan for an
  optional request `{text, mode, named_agent, media[], links[], tools[]}`.
- Proof: `test/universal-router.test.mjs`.

## Taxonomy (12)

`text, code, research, vision, audio, video, document, link,
tool_use, file_ops, shell, consensus`

Levels: `native | handoff | queued | unsupported | unknown`.
Only native/handoff/queued are eligible. **`unknown` = unproven and
fails closed** — a capability with no code evidence in this repo is
never routed to and never claimed.

## Routing rules (structural, never weakened)

1. **Named agent = single leg, never substituted.** Gate-off or
   ineligible named agent is an honest failure, not a silent reroute.
2. **Enable gates exact-`1`** (`MUSE_ENABLED`/`INSTINCT_ENABLED`/
   `DOT_ENABLED`/`CHATGPT_ENABLED`); absent/other = off.
3. **$0:** mesh providers whose `costTier` is not `free` are excluded
   unless opted in by name via `MESH_ALLOW_UNKNOWN_COST_PROVIDERS`
   (same `isMeshProviderCostAllowed` rule as the mesh itself).
4. **Fallback chain** is explicit and ordered; health-cooldown agents
   are excluded with reason.
5. **Consensus** is a mode: legs vote; needs ≥2 distinct eligible
   agents, else `consensus_unavailable` is stated — agreement is
   never fabricated. Named-agent requests never become consensus.
6. **Media tiers** reuse telegram-media caps: direct analysis
   ≤19.5MiB, queued reference ≤100MiB, above = honest reject.
   Unknown size = tier unproven, stated.
7. **Links:** https + port 443 only; private/loopback hosts rejected
   with reason (`[link_unreadable]` honesty preserved).
8. Every exclusion carries a machine-readable reason; every limit is
   listed in the plan. Secret fields are NAMES only.

## Honest limits

- This is a **planning/registry layer**: it decides and explains; it
  does not by itself execute media analysis, browse links, or run
  tools — execution stays with the existing mesh/daemon/handoff paths.
- Provider capabilities beyond text are claimed only where
  `classifyTaskRoute`/mesh cascades already list them (code/research/
  vision); everything else is `unknown`/`unsupported`.
- Trio shell/file access inside their own surfaces is not proven by
  this repo → `unknown`.
- Code-only until a re-pinned deploy; production pin `014b835`
  unchanged. B4, DOT-3, Notion Resume, branch protection unchanged.
