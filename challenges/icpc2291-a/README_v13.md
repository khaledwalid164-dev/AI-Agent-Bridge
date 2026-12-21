# ICPC 2291-A solver v13 — measured, not claimed

`solver_2291_a_v13.cpp` is v12 plus four changes. **The committed default is the
DP only**: the narrow-window frontier DP is on, and the reversal move, the
cost-priced SA wave and the secant gamma step are off, each behind its own opt-in
switch. The ablation table below was measured on the build with **all four on**,
which is one `-D` set away from this default.

Build the committed default:

```
g++ -std=gnu++20 -O2 -o v13 solver_2291_a_v13.cpp
```

Build the all-four-on configuration the ablation table refers to:

```
g++ -std=gnu++20 -O2 -DV13_ENABLE_REV -DV13_ENABLE_COST -DV13_ENABLE_GAMMA -o v13_all solver_2291_a_v13.cpp
```

| switch | effect | default |
| --- | --- | --- |
| `-DV13_NO_DP` | disables the narrow-window frontier DP | DP **on** |
| `-DV13_ENABLE_REV` | enables the segment-reversal move (SA branch + phase-3 sweep) | off |
| `-DV13_ENABLE_COST` | enables the extra cost-priced SA wave on tight budgets | off |
| `-DV13_ENABLE_GAMMA` | enables the secant gamma step in the cycle-cover phase | off |

## Baseline

`v12_b_full.cpp` is **in this directory**, byte-identical to
`challenges/icpc2291-a/v12_b_full.cpp` on branch
`antigravity/icpc2291-solver-v2-20261217` at commit
`e2d9402753f79e57d34229d3e1964723a8f63db5`, sha256
`c713425022b344cfa5675d4507407cf305916618bf3c252d741dda3bc024f1f3` (recorded in that
directory's `SHA256.txt`). Rebuild it with
`g++ -std=gnu++20 -O2 -o v12 v12_b_full.cpp`.

## The four changes

1. **Cost pricing when the budget binds.** `run_sa_wave` takes a `cost_mult`; on
   instances with `slack_ratio < 0.12` an extra 0.14 s wave runs with cost priced
   at 1.6–2.2× its face value. The wave's output is accepted only if it beats the
   true-score incumbent.
2. **Segment reversal (asymmetric 2-opt).** v12 deleted v11's reversal move. v13
   restores it with an O(1)-per-extension delta: gain, risk and the token-cost term
   are accumulated as `j` grows, so a full `(i, j)` scan is `O(N·maxL)`.
   Feasibility uses an incremental interval bound (`j` inside `[max(l+t), min(r+t)]`)
   plus a check that no precedence edge has both endpoints inside the segment.
3. **Frontier DP for narrow windows.** When `max_k |{i : l_i ≤ k ≤ r_i}| ≤ 9`, a
   label-setting DP runs over `(position, mask of already-placed agents inside the
   window, last agent)` with Pareto labels on `(cost, G, E)`. It is exact when the
   label cap does not bind: on nine 7–9 agent instances it reproduces the
   brute-force optimum to 6 decimals. At larger N the Pareto frontier explodes, so
   it runs at seven cost prices and is used as a seed; the normal search still runs
   and keeps whichever point scores better.
4. **Secant gamma step.** The Hungarian cycle cover runs at a fixed gamma grid
   `{0.45, 4.0, 0.0, 1.5}`. v13 records the patched tour cost at each gamma and
   interpolates the gamma whose patched cost would land at `0.92·B`, then solves
   once or twice more.

## Measurement setup

`gen_2291_v13.py` generates instances in four families with a planted feasible
order, so feasibility is guaranteed by construction. `score_2291_v13.py` is an
independent validator/scorer written from the statement. Every run is checked for
permutation validity, precedence, position intervals and budget before scoring.

Families: `sparse` (few edges, wide windows, loose budget), `dense` (≈3N edges),
`narrow` (window width 1–4), `tight` (budget 1.00–1.05× the planted order's cost).

## Ablation: N = 250, four instances per family, two repeats (32 paired samples per cell)

Measured on the **all-four-on** build. Each row is the paired delta against v12 on
the same instance and the same repeat, so instance-to-instance spread cancels and
only run-to-run noise remains.

| configuration | mean delta | median | min | max |
| --- | --- | --- | --- | --- |
| all four on | −0.017 | 0.000 | −0.508 | +0.701 |
| DP removed | +0.029 | 0.000 | −0.453 | +0.600 |
| reversal removed | +0.043 | 0.000 | −0.567 | +0.673 |
| cost wave removed | +0.017 | 0.000 | −0.400 | +0.599 |
| secant gamma removed | +0.030 | 0.000 | −0.534 | +0.940 |

Run-to-run spread of the same binary on the same instance: median 0.049, max 0.566
points. **Every delta in the table is smaller than that spread**, and the median is
exactly 0.000 for every configuration: on most instances all five configurations
return the same point. The honest reading is that none of the four changes is
separable from noise at this sample size, and that the all-four-on build is the
worst of the five by 0.02–0.06 points, which is itself inside noise. That is why
the committed default keeps only the DP, the one change with a correctness
property rather than a hoped-for gain.

Committed default (DP only) against v12, four N = 250 instances, one per family,
one repeat each: sparse +0.315, dense +0.098, narrow 0.000, tight −0.024; net
+0.389 over four instances, again inside the noise.

## Known gaps

- Two repeats per cell, not five. The reviewer's independent noise figure is 0.96
  points across three runs; this table's own spread is median 0.049, max 0.566.
- No link to a live Codeforces score: v12 itself was never submitted, so nothing
  here has been measured against the 878.233 that v11_final scored.
