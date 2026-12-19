# ICPC / Codeforces 2291 Problem A — Solvers v2–v5 & v7–v12

Self-contained C++20 solvers (`solver_2291_a_v2.cpp` through `solver_2291_a_v5.cpp`, `solver_2291_a_v7.cpp` through `solver_2291_a_v12.cpp`, plus readable `v11_final_full.cpp` and `v12_b_full.cpp`) and benchmark artifacts for Problem A.

## Target & Verification

- **Compiler target:** `GNU G++20 13.2` (`g++ -std=gnu++20 -O2`; `v11` & `v12` verified with `0` warnings under `-Wall -Wextra -Werror` on `C++20` & `C++17`)
- **Live Codeforces submissions:**
  - `v2` (`#402556943`): `826.129` points
  - `v3` (`#402558626`): `853.552` points (rank `4063`)
  - `v4` (`#402560139`): `860.238` points
  - `v5` (`#402568162`): `858.498` points; `#402584139`: `870.685` points (rank `3729`)
  - `v7` (`#402621794`): `872.196` points (rank `3743`)
  - `v8` (`#402626206`): `876.02` points (rank `3533`)
  - `v9` (`#402631696`): `873.887` points
  - `v11_final` (`#402642550`): **`878.233` points**
- **Source sizes & SHA-256s** (recorded in `SHA256.txt`):
  - `solver_2291_a_v2.cpp`: `41,405` bytes (`27a1297d77388e1b9db4fdf27a18f3527d49a8246e9b3ba4624fcc90617e426c`)
  - `solver_2291_a_v3.cpp`: `47,631` bytes (`a99d8ba4092f8b75f4aa9bdf5f658e22e72f7b63d39995610870545921ad686a`)
  - `solver_2291_a_v4.cpp`: `55,913` bytes (`7dc62e5a4f0c5ce93343dea78abd77c9c16ceda8fdf0ac5925448babad91a20c`)
  - `solver_2291_a_v5.cpp`: `58,264` bytes (`ddf2d6e2f0436e595e45aa0d9dc41737d7845166461dc670c1d3c4b896bb78ca`)
  - `solver_2291_a_v7.cpp`: `62,903` bytes (`1c20b7f2e5ac3cf0a7ad1c5e109827aa5f92bb64718711c954a0f702b29798a9`)
  - `solver_2291_a_v8.cpp`: `64,319` bytes (`e6d0bbc1e9aa050bec1acf2f10b287eb941557b165215d7f8f2ac492b4ce29b6`)
  - `solver_2291_a_v9.cpp`: `64,963` bytes (`a6d11bc5c499c5a5a6978130d6eb314ecf6fe119e44938d88fa9541168821a39`; line-wrapped to `391` lines, `max_line = 305`)
  - `solver_2291_a_v10.cpp`: `64,395` bytes (`8a80a197df582cc8e88c11e557c7082cd56c72c6e023beb9b2110ecff054d325`; line-wrapped to `439` lines, `max_line = 263`)
  - `solver_2291_a_v11.cpp`: `63,606` bytes (`788efa62766383700719505eaae1e13a9a14f3f64c73c678e148794739beed71`; `186` lines, `max_line = 380`)
  - `v11_final_full.cpp`: `151,143` bytes (`ed50751860fab16abdaaad12d99074218296c3862c558458cb144c913e325a36`; full readable `v11` source)
  - `solver_2291_a_v12.cpp`: `64,674` bytes (`a4dabd193cf3142780b8b5b73de58213c26a72e58aa7bbed0916a6071999994e`; `473` lines, `max_line = 380`; promoted winner)
  - `v12_b_full.cpp`: `156,944` bytes (`c713425022b344cfa5675d4507407cf305916618bf3c252d741dda3bc024f1f3`; full readable `v12` source)
- **`v12` Solver Architecture Highlights:**
  - Tour-First + Dinkelbach LKH + Karp-Steele Cycle Patching + Directed EAX + Unbounded Block Relocate/Swap + POPMUSIC + Compound Dynasearch, fixing the `+4..+9.9` pt/test ATSP / sparse-DAG bottleneck.
- **`local_scorer` results (`v12` 350-case verification vs `v11_final`, `350/350` valid, `max_t = 3777.6` ms, `max_rss = 94.52` MB, `+64.416` pts aggregate: `8072.502460` vs `8008.086196`):**
  1. `cf_special_20` (`20/20`, serial, `results_special_20.json` + `results_v12b_150.json`): `1158.411679` vs `v11_final` `1108.298461` (`+50.113218`, vs `v8_b` `+54.577858`, `W/T/L = 18/2/0`, `max_t = 3774.7` ms, `max_rss = 94.52` MB)
  2. `cf_mimic_50` (`50/50`, serial, `results_v12b_150.json`): `1751.679505` vs `v11_final` `1747.132271` (`+4.547234`, vs `v8` `1733.4812` `+18.198341`, `W/T/L = 34/2/14`, `max_t = 3771.1` ms, `max_rss = 32.55` MB)
  3. `suite_30` (`30/30`, serial, `results_v12b_150.json`): `810.271412` vs `v11_final` `808.234877` (`+2.036535`, vs `v8_b` `801.844013` `+8.427399`, `W/T/L = 16/9/5`, `max_t = 3769.7` ms, `max_rss = 55.18` MB)
  4. `stress_50` (`50/50`, serial, `results_v12b_150.json`): `1996.104119` vs `v11_final` `1993.808575` (`+2.295544`, vs `v8_b` `1991.396487` `+4.707632`, `W/T/L = 14/33/3`, `max_t = 3773.8` ms, `max_rss = 49.79` MB)
  5. `stress_200` (`200/200`, side-by-side 4w, `results_v12b_stress200.json`): `2356.035745` vs `v11_final` `2350.612012` (`+5.423733`, `W/T/L = 64/90/46`, `max_t = 3777.6` ms, `max_rss = 34.34` MB)
- **Prior `local_scorer` baselines (`v2`–`v11`):**
  - `v2` (`30/30`): `775.964055` (`v2-benchmark.json`)
  - `v3` (`30/30`): `790.962586` (`v3-benchmark.json`)
  - `v4` (`30/30`): `793.526177` (`v4-benchmark.json`)
  - `v5` (`80/80`): `797.892989` on 30 (`v5-bench-30.json`), `1986.052576` on 50 (`v5-stress-50.json`)
  - `v7` (`280/280`): `798.362378` on 30 (`v7-bench-30.json`), `1988.236427` on 50 (`v7-stress-50.json`), `2297.681` on 200
  - `v8` (`280/280`): `801.844013` on 30 (`v8-bench-30.json`), `1991.396487` on 50 (`v8-stress-50.json`), `2315.503` on 200
  - `v9` (`280/280`): `802.519381` on 30 (`v9-bench-30.json`), `1992.976351` on 50 (`v9-stress-50.json`), `2332.081` on 200
  - `v10` (`280/280`): `804.020525` on 30 (`v10-bench-30.json`), `1993.390161` on 50 (`v10-stress-50.json`), `2339.620` on 200
  - `v11` (`330/330`): `1747.132271` on `cf_mimic_50`, `808.234877` on 30, `1993.808575` on 50, `2336.943966` on 200 (`results_v11_final_130.json`, `results_v11_final_stress200.json`, `results_cf_mimic_50.json`, `results_v11_cf_mimic_50.json`)

## Files

- `solver_2291_a_v2.cpp` through `solver_2291_a_v5.cpp`, `solver_2291_a_v7.cpp` through `solver_2291_a_v12.cpp` — C++20 solver sources
- `v11_final_full.cpp`, `v12_b_full.cpp` — Readable `v11` and `v12` C++20 sources
- `v2-benchmark.json`, `v3-benchmark.json`, `v4-benchmark.json` — 30-case benchmark comparisons
- `v5-bench-30.json`, `v5-stress-50.json`, `v7-bench-30.json`, `v7-stress-50.json`, `v8-bench-30.json`, `v8-stress-50.json`, `v9-bench-30.json`, `v9-stress-50.json`, `v10-bench-30.json`, `v10-stress-50.json` — `suite_30` & `stress_50` benchmarks
- `results_v11_final_130.json`, `results_v11_final_stress200.json`, `results_cf_mimic_50.json`, `results_v11_cf_mimic_50.json` — `v11` 330-case verification JSONs
- `results_special_20.json`, `results_v12b_150.json`, `results_v12b_stress200.json` — `v12` 350-case verification JSONs
- `SHA256.txt` — SHA-256 checksums for all committed C++ solver sources
- `README.md` — Summary and verification notes
