# ICPC 2291-A solver v13 — measured, not claimed

`solver_2291_a_v13.cpp` is v12 (`v12_b_full.cpp`) plus four changes, each behind a
compile-time switch so its effect can be measured on its own:

| switch | change |
| --- | --- |
| `-DV13_NO_DP` | disables the narrow-window frontier DP |
| `-DV13_NO_REV` | disables the segment-reversal move (SA branch + polish sweep) |
| `-DV13_NO_COST` | disables the extra cost-priced SA wave on tight budgets |
| `-DV13_NO_GAMMA` | disables the secant gamma step in the cycle-cover phase |

Build: `g++ -std=gnu++20 -O2 -o v13 solver_2291_a_v13.cpp`

## The four changes

1. **Cost pricing when the budget binds.** `run_sa_wave` takes a `cost_mult`; on
   instances with `slack_ratio < 0.12` an extra 0.14 s wave runs with cost priced
   at 1.6–2.2× its face value. The wave's output is accepted only if it beats the
   true-score incumbent, so a distorted price can never lose points directly.

2. **Segment reversal (asymmetric 2-opt).** v12 deleted v11's reversal move. v13
   restores it with an O(1)-per-extension delta: gain, risk and the token-cost
   term are accumulated as `j` grows, so a full `(i, j)` scan is `O(N·maxL)`.
   Feasibility uses an incremental interval bound (`j` must stay inside
   `[max(l+t), min(r+t)]`) plus a direct check that no precedence edge has both
   endpoints inside the segment. Used as an SA move and as a deterministic
   best-improvement sweep in phase 3.

3. **Exact frontier DP for narrow windows.** When `max_k |{i : l_i ≤ k ≤ r_i}| ≤ 9`,
   a label-setting DP runs over `(position, mask of already-placed agents inside
   the window, last agent)` with Pareto labels on `(cost, G, E)`. It is exact when
   the label cap does not bind: on nine 7–9 agent instances it reproduces the
   brute-force optimum to 6 decimals. At larger N the Pareto frontier explodes
   (the cap does bind), so it is run at seven cost prices and used as a seed; the
   normal search still runs and keeps whichever point scores better.

4. **Secant gamma step.** The Hungarian cycle cover runs at a fixed gamma grid
   `{0.45, 4.0, 0.0, 1.5}`. v13 records the patched tour cost at each gamma and
   interpolates the gamma whose patched cost would land at `0.92·B`, then solves
   once or twice more.

## Measurement setup

`gen_2291_v13.py` generates instances in four families with a planted feasible
order (so feasibility is guaranteed), `score_2291_v13.py` is an independent
validator/scorer written from the statement. Every reported run is checked for
permutation validity, precedence, position intervals and budget before scoring.

Families: `sparse` (few edges, wide windows, loose budget), `dense` (≈3N edges),
`narrow` (window width 1–4), `tight` (budget 1.00–1.05× the planted order's cost).

## Measured results (N = 150 and N = 400, one instance per family)

| instance | v12 | v13 | delta |
| --- | --- | --- | --- |
| dense_150_1 | 48.6327 | 48.6877 | +0.055 |
| narrow_150_1 | 34.6542 | 34.6542 | 0.000 |
| sparse_150_1 | 76.4524 | 76.2671 | −0.185 |
| tight_150_1 | 30.3221 | 30.3527 | +0.031 |
| dense_400_1 | 43.9742 | 43.8635 | −0.111 |
| narrow_400_1 | 26.5954 | 26.5954 | 0.000 |
| sparse_400_1 | 67.7099 | 67.8989 | +0.189 |
| tight_400_1 | 26.1618 | 26.1598 | −0.002 |

Net across these eight: −0.023 points. **v13 is not yet measurably better than
v12.** Read this table as "the four changes are in and wired, and on this sample
they are a wash": the DP is exact where the windows are thin (it matches brute
force at N ≤ 9 and matches v12 at N = 150), the reversal move pays on sparse
400 (+0.19) and loses on sparse 150 (−0.19), and the cost wave and the secant
gamma step are inside the run-to-run noise on this sample.

A full per-change ablation over more instances and repeats is the next step; the
switches above exist so it can be run without touching the code.
