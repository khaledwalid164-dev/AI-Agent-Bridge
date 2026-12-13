# Resilience / fallback-ladder template (own words; attribution below)

Fill one ladder per subsystem before it ships. Every rung is explicit,
bounded, and ends in an honest structured failure — never silent success,
never retry-forever, never unbounded concurrency.

| Field | Value |
|---|---|
| Subsystem / registry id | |
| Primary | |
| Degraded (reduced but honest, labelled) | |
| Queued (outbox + lease + backoff, alarm only when non-empty) | |
| Terminal honest failure (verdict + alert channel) | |
| Timeout per attempt / global | |
| Retry policy (max, backoff+jitter, retryable vs non-retryable) | |
| 429 handling (honour Retry-After, pause queue, do not burn attempt) | |
| Bulkhead (max concurrent + max pending, excess = fast reject) | |
| Ejection (consecutive failures, base eject × count, max eject %) | |
| Half-open probes (bounded 1–3) / manual isolate kill-switch | |
| Idempotency key (job_id:step) + dedupe/inbox table | |
| Compensation (saga reverse step, itself journaled) | |
| Quota gates (60/80/90%: warn → shed probes → pause non-essential) | |
| Step journal (deterministic step names, memoized outputs) | |

Composition order: bulkhead → retry → breaker/ejection → timeout.
Cross-provider fallback is not same-provider retry: a fallback rung must
change provider/model/channel or explicitly say why it cannot.
Degraded answers are labelled degraded/stale in the reply itself.

Pattern attribution (ideas in own words, no code copied): Envoy outlier
detection + concurrency circuit breakers + retry budgets (Apache-2.0
project; https://www.request-routing.com/middleware-chains-request-transformation/circuit-breaking-retry-budgets/);
DBOS Transact checkpoint-per-step journal (MIT;
https://www.dbos.dev/solutions/workflow-orchestration); Temporal/BullMQ/
Resilience4j patterns already recorded in the OSS research reports.
Platforms themselves are rejected under $0 (Postgres/Redis/cluster).
