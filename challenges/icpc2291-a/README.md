# ICPC / Codeforces 2291 Problem A — Solver v2

Self-contained C++20 solver (`solver_2291_a_v2.cpp`) and benchmark artifact (`v2-benchmark.json`) for Problem A.

## Target & Verification

- **Compiler target:** `GNU G++20 13.2` (`g++ -std=gnu++20 -O2`)
- **Source size & SHA-256:** `41,405` bytes (`27a1297d77388e1b9db4fdf27a18f3527d49a8246e9b3ba4624fcc90617e426c`, recorded in `SHA256.txt`)
- **`local_scorer` results (`v2-benchmark.json`):**
  - `30/30` valid cases (`status: OK`)
  - Total points: `775.964055` (`avg_points: 25.865468`) vs v1 `755.360923` (`+2.73%`, `21` wins / `8` ties / `1` loss)
  - Max time: `3808.64` ms (`avg_time_ms: 3591.15` ms), peak RSS: `7.727` MB

## Files

- `solver_2291_a_v2.cpp` — C++20 solver source
- `v2-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v2` vs `v1`)
- `SHA256.txt` — SHA-256 checksum for `solver_2291_a_v2.cpp`
- `README.md` — Summary and verification notes
