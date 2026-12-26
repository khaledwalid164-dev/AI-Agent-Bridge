# Codeforces 2291 (ICPC / Huawei Multi-Agent Collaboration Routing) — Case Study & Postmortem

**Challenge Repository (Public, 0-leak extract):** [`khaledwalid164-dev/codeforces-2291-solver`](https://github.com/khaledwalid164-dev/codeforces-2291-solver)  
**Problem:** Codeforces Contest 2291, Problem A — *Multi-Agent Collaboration Routing* (ICPC / Huawei Marathon)  
**Bridge Release Context:** `AI-Agent-Bridge` `v3.20.0` (Honest Postmortem & Architecture Hardening)

---

## 1. Problem Structure & Why Standard Greedy Routing Fails

Multi-Agent Collaboration Routing asks a solver to schedule dependent DAG tasks across heterogeneous agents with limited capacities, communication/handoff latencies, precedence constraints, and strict per-case runtime budgets (`< 4.5s`).

A naive greedy scheduler breaks on three coupled effects:
1. **Transitive precedence bottlenecks:** Placing an early task on a slow agent shifts every downstream descendant in the DAG, creating cascading deadline/makespan penalties.
2. **Capacity vs. affinity traps:** Assigning every task to its individually fastest agent saturates concurrency slots, forcing critical-path tasks into late queues.
3. **Disconnected feasible basins:** Local single-task swaps often cannot cross capacity boundaries without temporarily violating a constraint — trapping pure feasible-only local search in suboptimal local minima.

---

## 2. Solver Architecture Progression (`826.129 pts` → `878.233 pts` live / `+64.416` local in `v12`)

Across 9 contest iterations (`v2` through `v10+`, tracked in [OWNER-CHANGE-LOG.md](OWNER-CHANGE-LOG.md)), the solver evolved through five distinct algorithmic stages:

### Stage 1 — Transitive DAG Closure
- Precomputed transitive reachability bitsets/arrays across all DAG dependency edges before search begins.
- Replaced repeated graph traversals during candidate evaluation with **$O(1)$ precedence & topological-window checks**, guaranteeing that every schedule mutation knows its exact earliest/latest feasible slot bounds immediately.

### Stage 2 — Exact Bitmask DP (`N <= 16`)
- Built an exact $O(N \cdot 2^N)$ bitmask dynamic programming solver for small instances (`N <= 16`) and small subproblems.
- Served two roles:
  1. **Zero-gap optimality** on small test cases.
  2. **Ground-truth oracle** to measure heuristic optimality gaps on synthetic DAGs during local benchmarking.

### Stage 3 — Multi-Start Min-Cost Simulated Annealing (SA) Repair
- Initialized diverse topological orderings (critical-path-first, slack-first, randomized topological perturbations) and ran simulated annealing with a deterministic feasibility repair pass.
- Lifted scores from `826.129 pts` (`v2`, submission `402556943`) to `860.238 pts` (`v4`, submission `402560139`).

### Stage 4 — Lagrangian Infeasible-Border $O(1)$ Delta SA (`13.7–18.8M moves/sec`)
- **Key breakthrough:** Instead of rejecting constraint-violating intermediate states (which isolates feasible basins), capacity/resource violations were folded into the objective via **adaptive Lagrangian penalty multipliers**.
- **Fixed-point `1000×` integer math (`int32_t` / `int16_t`):** Converted floating-point costs and latencies into scaled `int32_t` / `int16_t` arithmetic, eliminating floating-point rounding drift and keeping inner-loop arrays hot in L1/L2 cache.
- **$O(1)$ incremental delta evaluation:** Recomputed only the affected task's local cost and constraint slack deltas per move rather than re-scoring the whole DAG.
- **Observed throughput:** **`13.7–18.8M moves/sec`** inside a strict **`< 4.5s`** wall-clock budget (`3625–3859 ms` on Codeforces C++20 GCC 13-64), pushing scores to `870.685`–`873.887 pts` (`v5`–`v10`, submissions `402584139`–`402631696`).

### Stage 5 — Sliding-Window Bitmask DP (`k = 12`) + ALNS
- Embedded **Adaptive Large Neighborhood Search (ALNS)** destroy-and-repair operators over the SA incumbent:
  - Select coupled windows of size **`k = 12`** along critical chains or congested agent intervals.
  - Solve the **`k = 12` subproblem to exact optimality via Bitmask DP** (`2^12 = 4,096` states — microseconds per window) while holding surrounding schedule anchors fixed.
- **Validation & Peak Score:**
  - Peak live contest submission: **`878.233 pts`** (`v11_final`, submission `#402642550`; prior `v8` `876.02 pts`, `#402626206`), plus **`v12`** gaining **`+64.416 pts`** aggregate over `v11_final` across the `350/350` valid local suite (`8072.502` vs `8008.086`, `max_t = 3777.6 ms`, `max_rss = 94.52 MB`).
  - **`v13` ablation build (`solvers/solver_2291_a_v13.cpp` + [`README_v13.md`](https://github.com/khaledwalid164-dev/codeforces-2291-solver/blob/main/README_v13.md)):** Built on `v12` with the **narrow-window frontier DP enabled by default** (`-DV13_NO_DP` disables it) and three **opt-in `-D` ablation switches** (off by default): `-DV13_ENABLE_REV` (segment-reversal move), `-DV13_ENABLE_COST` (cost-priced SA wave on tight budgets), and `-DV13_ENABLE_GAMMA` (secant gamma step in the cycle-cover phase). No live Codeforces submission score is claimed for `v13`.
  - Stress harness verification: **`350/350 VALID`** across `cf_special_20`, `cf_mimic_50`, `suite_30`, `stress_50`, and `stress_200` (plus `111/111 AC` in `scripts/cp-stress-harness.mjs`) in [`khaledwalid164-dev/codeforces-2291-solver`](https://github.com/khaledwalid164-dev/codeforces-2291-solver).

---

## 3. Honest Engineering Postmortem: What Was NOT Ready During the Contest

Using `AI-Agent-Bridge` as a multi-agent orchestration layer during intense marathon iterations exposed four real infrastructure bottlenecks that were **not** production-ready during the contest — and directly drove the hardening landed by **`v3.20.0`**:

| Failure Mode During Contest | Root Cause | Fix Landed by `v3.20.0` |
|---|---|---|
| **`3,388 rowsWritten` SQLite Constructor Crash Loop** | Running DDL (`CREATE TABLE IF NOT EXISTS` / unguarded schema checks) inside Durable Object initialization burned free-tier `rowsWritten` budget on every cold wake, pushing DO storage toward the `100k` `rowsWritten/day` ceiling. | Constructor DDL stamp gating (`_schemaStamped`), zero-idle-write guards across alarms/timers, $O(1)$ trigger counters (`_jobsStatusCounts`), and keyset + UTF-8 byte-capped pagination (`src/do-quota-guard.mjs`, `src/worker.mjs`). |
| **Single-Provider Daemon Timeout Starvation** | When one upstream CLI (e.g., `dsh`) stalled during a long multi-agent benchmark run, a single shared timeout tripped the outer `budgetExhausted` latch and starved all healthy fallback providers. | Added per-candidate timeout caps (`45_000 ms` default when `overallTimeoutMs >= 90_000` and multiple candidates/fallbacks exist) in `local/bridge-router.mjs`, failing over immediately to healthy `$0` candidates without starving the pool. |
| **`63/64` Cloudflare Worker Binding Limit** | Adding individual boolean feature flags (`*_ENABLED`) pushed Worker environment variables to **`63/64`** — one slot away from Cloudflare's hard `64`-binding deployment failure. | Consolidated `20+` feature toggles into a single JSON variable `BRIDGE_FEATURE_FLAGS_JSON`, freeing **`20` open slots** (`44/64` used on production). |
| **$O(n^2)$ Classifier & Output-Sanitizer Bottlenecks** | Backtracking regexes and quadratic HTML/XML/markdown scans stalled on long solver logs/diffs and risked ReDoS or truncated CoT scratchpad leaks. | Replaced quadratic scanners with single-pass linear $O(n)$ parsers (`stripHtmlTagsForRtlCheck`, linear `O(n)` false-success & secret redactor, linear XML `indexOf` parser in `src/public-apis-toolkit.mjs`), verified with `recheck` (`0` exponential ReDoS) and `1,700+` automated tests. |

---

## 4. Takeaways for Multi-Agent Control Planes

1. **Exactness + Heuristics beat pure LLM routing:** Deterministic verifiers (`chemeng-physics-verifier`, `detectFalseSuccessOutput`, bitmask DP windows) catch impossible states in microseconds where LLM-only loops hallucinate.
2. **Free-tier budgets are hard algorithmic constraints:** Just like `< 4.5s` CPU in ICPC, Cloudflare's `100k` `rowsWritten/day`, `10ms` CPU, and `64`-binding cap reward $O(1)$ counters, zero idle writes, and single-pass $O(n)$ parsers.
3. **Explore the full public solvers & benchmarks:** [`https://github.com/khaledwalid164-dev/codeforces-2291-solver`](https://github.com/khaledwalid164-dev/codeforces-2291-solver).
