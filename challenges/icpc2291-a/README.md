# ICPC / Codeforces 2291 Problem A — Solvers v2, v3 & v4

Self-contained C++20 solvers (`solver_2291_a_v2.cpp`, `solver_2291_a_v3.cpp`, `solver_2291_a_v4.cpp`) and benchmark artifacts (`v2-benchmark.json`, `v3-benchmark.json`, `v4-benchmark.json`) for Problem A.

## Target & Verification

- **Compiler target:** `GNU G++20 13.2` (`g++ -std=gnu++20 -O2`)
- **Live Codeforces submissions:**
  - `v2` (`#402556943`): `826.129` points
  - `v3` (`#402558626`): `853.552` points (rank `4063`)
- **Source sizes & SHA-256s** (recorded in `SHA256.txt`):
  - `solver_2291_a_v2.cpp`: `41,405` bytes (`27a1297d77388e1b9db4fdf27a18f3527d49a8246e9b3ba4624fcc90617e426c`)
  - `solver_2291_a_v3.cpp`: `47,631` bytes (`a99d8ba4092f8b75f4aa9bdf5f658e22e72f7b63d39995610870545921ad686a`)
  - `solver_2291_a_v4.cpp`: `55,913` bytes (`7dc62e5a4f0c5ce93343dea78abd77c9c16ceda8fdf0ac5925448babad91a20c`)
- **`local_scorer` results (`30/30` valid cases):**
  - `v2` (`v2-benchmark.json`): `775.964055` total points (`avg_points: 25.865468`), max time `3808.64` ms (`avg_time_ms: 3591.15` ms), peak RSS `7.727` MB (`+2.73%` vs v1 `755.360923`, `21` wins / `8` ties / `1` loss)
  - `v3` (`v3-benchmark.json`): `790.962586` total points (`avg_points: 26.36542`), max time `3991.05` ms (`avg_time_ms: 3781.65` ms), peak RSS `7.867` MB (`+14.998531` points / `+1.93%` over `v2`, `13` wins / `7` ties / `10` losses)
  - `v4` (`v4-benchmark.json`): `793.526177` total points (`avg_points: 26.450873`), max time `3735.35` ms (`avg_time_ms: 3541.06` ms), peak RSS `8.035` MB (`+2.563591` points / `+0.32%` over `v3`, `17` wins / `8` ties / `5` losses)

## Files

- `solver_2291_a_v2.cpp` — C++20 solver v2 source
- `solver_2291_a_v3.cpp` — C++20 solver v3 source
- `solver_2291_a_v4.cpp` — C++20 solver v4 source
- `v2-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v2` vs `v1`)
- `v3-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v3` vs `v2`)
- `v4-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v4` vs `v3`)
- `SHA256.txt` — SHA-256 checksums for `solver_2291_a_v2.cpp`, `solver_2291_a_v3.cpp`, and `solver_2291_a_v4.cpp`
- `README.md` — Summary and verification notes
