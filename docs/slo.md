# SLO + quota error-budget (G5)

Code: `src/slo-budget.mjs`, exposed as `bridge_status.slo_budget`.
Computed from counters `status()` already reads (job counts + the
DOT-3 quota-meter snapshot): zero extra SQL, so polling the budget
cannot burn the quota it reports.

## SLIs / targets (provisional, Khaled-tunable)

| SLI | Target |
|---|---|
| Dispatch success ratio (succeeded / terminal, min 20 samples) | ≥ 0.95 |
| Rows read / UTC day (DO free tier) | ≤ 5,000,000 |
| Rows written / UTC day (DO free tier) | ≤ 100,000 |
| Telegram delivery failure ratio (when supplied) | ≤ 0.05 |
| Classifier escapes | 0 |

Burn rate = observed bad ratio / budgeted bad ratio (overall and
caller-supplied 1h/6h/1d windows). Quota projection reports fraction
used, rate/hour, and exhaustion ETA from today's meter counters.

## Behaviour

Budget pressure only ever produces signals: `degraded` +
`degraded_reasons`, `quota_pressure` (0..1) feeding admission control
(G6, `ADMISSION_CONTROL_ENABLED` exact-`1`, default off), and
`admission_tightening_recommended`. It never deploys, never flips a
gate, and has no Gmail-derived SLI (Gmail checks suspended by owner
order).

## Proof status

`UNPROVEN_UNTIL_POST_DEPLOY_SAMPLES`: main-only code, production runs
pin `014b835`. Numeric DOT-3 / SLO proof needs the re-pinned deploy
plus T+0/+5/+20/+60 samples; thresholds stay provisional until then.
