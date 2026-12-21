# ICPC 2291-A solver v13 — measured, not claimed

`solver_2291_a_v13.cpp` is v12 plus four changes. **In this branch all four are
compiled in by default**; each is guarded by a `-DV13_NO_*` switch so it can be
disabled and measured alone.

Build: `g++ -std=gnu++20 -O2 -o v13 solver_2291_a_v13.cpp`

| switch (all changes ON unless the switch is passed) | change |
| --- | --- |
| `-DV13_NO_DP` | disables the narrow-window frontier DP |
| `-DV13_NO_REV` | disables the segment-reversal move (SA branch + phase-3 sweep) |
| `-DV13_NO_COST` | disables the extra cost-priced SA wave on tight budgets |
| `-DV13_NO_GAMMA` | disables the secant gamma step in the cycle-cover phase |

## Baseline

The v12 source this is compared against is **not in this branch**. It is pinned to
`challenges/icpc2291-a/v12_b_full.cpp` on branch
`antigravity/icpc2291-solver-v2-20261217` at commit
`e2d9402753f79e57d34229d3e1964723a8f63db5`, sha256
`c713425022b344cfa5675d4507407cf305916618bf3c252d741dda3bc024f1f3` (also recorded in
that directory's `SHA256.txt`). Rebuild it with:

```
git show e2d9402753f79e57d34229d3e1964723a8f63db5:challenges/icpc2291-a/v12_b_full.cpp > v12_b_full.cpp
g++ -std=gnu++20 -O2 -o v12 v12_b_full.cpp
```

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

Each row is the paired delta against v12 on the same instance and the same repeat,
so instance-to-instance spread cancels and only run-to-run noise remains.

| configuration | mean delta | median | min | max |
| --- | --- | --- | --- | --- |
| all four on (what this branch builds) | −0.017 | 0.000 | −0.508 | +0.701 |
| DP removed | +0.029 | 0.000 | −0.453 | +0.600 |
| reversal removed | +0.043 | 0.000 | −0.567 | +0.673 |
| cost wave removed | +0.017 | 0.000 | −0.400 | +0.599 |
| secant gamma removed | +0.030 | 0.000 | −0.534 | +0.940 |

Run-to-run spread of the same binary on the same instance: median 0.049, max 0.566
points. **Every delta in the table is smaller than that spread**, and the median is
exactly 0.000 for every configuration: on most instances all five configurations
return the same point. The honest reading is that none of the four changes is
separable from noise at this sample size, and that the all-four-on build this branch
produces is the worst of the five by 0.02–0.06 points, which is itself inside noise.

## Known gaps

- A defaults change (DP on, the other three off behind `-DV13_ENABLE_*`) was
  prepared after the ablation but is **not in this branch**; this branch builds all
  four on. If that change lands, this section and the switch table must be updated
  with it.
- Two repeats per cell, not five.
- No link to a live Codeforces score: v12 itself was never submitted, so nothing
  here has been measured against the 878.233 that v11_final scored.
