---
name: zero-cost-llm-mesh
version: "1.0.0"
license: MIT
description: "Routes AI tasks across multi-provider $0 free-tier LLM pools with strict cost guards, circuit-breaker failover, exact model attribution, and cloud-first laptop-off resilience. Use when building multi-provider LLM routers or fallback chains."
requires:
  bins: ["node"]
  env: []
---

# Zero-Cost LLM Mesh

Multi-provider `$0` failover, strict cost enforcement, and honest provider/model attribution extracted from `src/llm-mesh.mjs` and `src/smart-task-router.mjs`.

## When to Use
- When routing user tasks across free-tier providers (Gemini, Cloudflare Workers AI, Groq, Z.ai, Cohere, OVHcloud, LLM7, Kilo, NVIDIA NIM, SambaNova).
- When a bot or assistant must remain 100% functional while a user's local laptop/daemon is offline.
- When strict spend protection (`$0` default) and accurate model provenance are mandatory.

## Do NOT
- Do NOT invoke providers whose `costTier !== 'free'` unless the operator explicitly opts in by name via `MESH_ALLOW_UNKNOWN_COST_PROVIDERS`.
- Do NOT allow caller/env model overrides outside the provider's `$0` allowlist unless opted in via `MESH_ALLOW_UNKNOWN_COST_MODELS`.
- Do NOT silently substitute a named user-requested agent with a different model; fail closed with an honest notice (`fallback: false`).
- Do NOT fabricate provider/model attribution or omit the fallback notice when laptop-only tools are unreachable.
- Do NOT pass API keys inside URL query strings; always send keys in HTTP headers (`Authorization: Bearer ...`).

## Core Pattern
1. **Cost Gate (Per-Provider & Per-Model):** Filter every candidate through `isMeshProviderCostAllowed(id, env)` and `isMeshModelAllowed(id, model, env)` before any network fetch.
2. **Task-Domain Cloud-First Routing:** Classify requests into concrete domains (`fast-chat`, `code`, `math-physics`, `chemeng`, `medical-literature`, `deep-research`, `url-analysis`, `image-gen`, `video-analysis`, `file-gen`, `multilingual`) mapped to ordered `$0` cloud chains (`SMART_TASK_ROUTING_TABLE`).
3. **Half-Open Circuit Breaker:** Order healthy providers via `orderProvidersWithHalfOpen(candidates, health, now)` and update latency EWMA after each attempt.
4. **Honest Attribution & Laptop-Off Notice:** Emit `{ provider, model, plane, cost_tier, local_boost_applied }` on every route; add a localized notice when local-only tools (shell, CoolProp/Cantera, local ffmpeg) are offline.

## Explore -> Act -> Verify
1. **Explore:** Inventory configured provider keys, keyless flags, and blocked/paid providers (`BLOCKED_PAID_OR_EXCLUDED_PROVIDERS`).
2. **Act:** Wire task classification -> `$0` allowlist check -> health-ordered cascade -> optional local harness boost when `daemonsConnected > 0`.
3. **Verify:** Assert with unit tests that:
   - Unknown-cost providers/models are rejected before `fetch`.
   - Cooled-down providers are skipped automatically.
   - Cloud routing succeeds with `laptopOnline: false, daemonsConnected: 0`.
   - Attribution matches the actually selected provider/model.

## Reference Anchors
- `src/llm-mesh.mjs` — `MESH_PROVIDER_CONFIGS`, `isMeshProviderCostAllowed`, `isMeshModelAllowed`, `TASK_CLASS_CASCADES`.
- `src/smart-task-router.mjs` — `SMART_TASK_ROUTING_TABLE`, `classifySmartTaskDomain`, `planSmartTaskRoute`, `formatAttributionBadge`.
- `src/resilience.mjs` — `orderProvidersWithHalfOpen`, `providerCooldownMs`.

## Thinking / Cache
- Assemble prompts with `buildCacheStablePrompt({ staticSystem, coreMemory, retrievedDocs, dynamicContext })` so static prefixes hit provider KV caches across fallbacks.
