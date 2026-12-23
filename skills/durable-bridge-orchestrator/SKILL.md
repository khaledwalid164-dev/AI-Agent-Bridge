---
name: durable-bridge-orchestrator
version: "1.0.0"
license: MIT
description: "Implements durable multi-agent job orchestration using idempotent ingress, monotonic lease-token fencing, and transactional outbox delivery. Use when designing queues, retries, worker handoffs, or crash-safe agent bridges."
requires:
  bins: ["node"]
  env: []
---

# Durable Bridge Orchestrator

Crash-safe multi-agent orchestration pattern extracted from `AI-Agent-Bridge` (`src/worker.mjs`, `examples/demo.mjs`).

## When to Use
- When multiple chat, webhook, or CLI surfaces dispatch work into one shared queue.
- When duplicate deliveries, worker crashes, or delayed retries could cause double execution or duplicate replies.
- When coordinating heterogeneous local CLIs and cloud workers over unreliable links.

## Do NOT
- Do NOT execute a job directly inside an unauthenticated or non-idempotent webhook handler.
- Do NOT accept job completion without verifying both `lease_token` and monotonic `lease_generation`.
- Do NOT send external replies (Telegram, Slack, email) inside the SQLite transaction; write to a durable `delivery_outbox` row first.
- Do NOT allow a stale worker to echo or learn the current winner's `lease_token` or `lease_generation`.
- Do NOT auto-promote prose claiming `"success"` without running a strict verdict gate (`src/verdict.mjs`).

## Core Invariants
1. **Idempotent Ingress:** Key every inbound event by a deterministic `idempotency_key`. Concurrent replays return `deduplicated: true` and create exactly **1** queued job.
2. **Lease Fencing:** On claim, increment `lease_generation` monotonically and issue a fresh `lease_token`. On expiry sweep, bump `lease_generation` again before requeuing. On complete, match `(idempotency_key, lease_token, lease_generation)` atomically or return `{ updated: false, fenced: true }`.
3. **Transactional Outbox:** Transition job status to `succeeded` and insert the `delivery_outbox` intent in one `transactionSync(...)` call. A replay of an already-succeeded completion returns `already_succeeded: true` with the existing outbox row — zero duplicate sends.
4. **Ordered Offline Catch-Up:** Assign monotonic sequence IDs (`seq`) to every sync message so offline peers replay strictly in order via cursor pagination (`since_seq`).

## Explore -> Act -> Verify
1. **Explore:** Trace ingress keys, lease claim/sweep SQL, and outbound delivery paths in the target service.
2. **Act:** Add unique `idempotency_key` enforcement, monotonic `lease_generation` checks, transactional `delivery_outbox` writes, and strict verdict gating (`bridge.review.v1` / `verdict_version: 1`).
3. **Verify:** Run `node examples/demo.mjs` (offline Node.js `>= 24` + `node:sqlite`) to confirm:
   - 100 duplicate deliveries -> 1 job, 99 deduplicated.
   - Wrong `lease_generation` -> `fenced: true`.
   - Replayed valid completion -> 1 outbox intent.
   - 100 offline sync messages recovered strictly in order.

## Reference Anchors
- `src/worker.mjs` — `BridgeState` (`dispatchEvent`, `claimNextJob`, `completeJob`, `sweepExpiredLeases`, `getLiveChat`).
- `src/verdict.mjs` — `validateStructuredVerdict`, `validateBridgeReviewVerdict`, `evaluateStrictVerdictGate`.
- `examples/demo.mjs` — zero-key, zero-network proof harness.

## Thinking / Cache
- Place static protocol rules and schema definitions before dynamic job payloads to maximize prompt-cache reuse across retry workers.
