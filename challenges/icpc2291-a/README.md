# ICPC / Codeforces 2291 Problem A — Solvers v2–v5 & v7–v10

Self-contained C++20 solvers (`solver_2291_a_v2.cpp` through `solver_2291_a_v5.cpp`, `solver_2291_a_v7.cpp` through `solver_2291_a_v10.cpp`) and benchmark artifacts (`v2-benchmark.json`, `v3-benchmark.json`, `v4-benchmark.json`, `v5-bench-30.json`, `v5-stress-50.json`, `v7-bench-30.json`, `v7-stress-50.json`, `v8-bench-30.json`, `v8-stress-50.json`, `v9-bench-30.json`, `v9-stress-50.json`, `v10-bench-30.json`, `v10-stress-50.json`) for Problem A.

## Target & Verification

- **Compiler target:** `GNU G++20 13.2` (`g++ -std=gnu++20 -O2`)
- **Live Codeforces submissions:**
  - `v2` (`#402556943`): `826.129` points
  - `v3` (`#402558626`): `853.552` points (rank `4063`)
  - `v4` (`#402560139`): `860.238` points
  - `v5` (`#402568162`): `858.498` points; `#402584139`: `870.685` points (rank `3729`)
  - `v7` (`#402621794`): `872.196` points (rank `3743`)
  - `v8` (`#402626206`): `876.02` points (rank `3533`)
  - `v9` (`#402631696`): `873.887` points
- **Source sizes & SHA-256s** (recorded in `SHA256.txt`):
  - `solver_2291_a_v2.cpp`: `41,405` bytes (`27a1297d77388e1b9db4fdf27a18f3527d49a8246e9b3ba4624fcc90617e426c`)
  - `solver_2291_a_v3.cpp`: `47,631` bytes (`a99d8ba4092f8b75f4aa9bdf5f658e22e72f7b63d39995610870545921ad686a`)
  - `solver_2291_a_v4.cpp`: `55,913` bytes (`7dc62e5a4f0c5ce93343dea78abd77c9c16ceda8fdf0ac5925448babad91a20c`)
  - `solver_2291_a_v5.cpp`: `58,264` bytes (`ddf2d6e2f0436e595e45aa0d9dc41737d7845166461dc670c1d3c4b896bb78ca`)
  - `solver_2291_a_v7.cpp`: `62,903` bytes (`1c20b7f2e5ac3cf0a7ad1c5e109827aa5f92bb64718711c954a0f702b29798a9`)
  - `solver_2291_a_v8.cpp`: `64,319` bytes (`e6d0bbc1e9aa050bec1acf2f10b287eb941557b165215d7f8f2ac492b4ce29b6`)
  - `solver_2291_a_v9.cpp`: `64,963` bytes (`a6d11bc5c499c5a5a6978130d6eb314ecf6fe119e44938d88fa9541168821a39`; line-wrapped to `391` lines, `max_line = 305`)
  - `solver_2291_a_v10.cpp`: `64,395` bytes (`8a80a197df582cc8e88c11e557c7082cd56c72c6e023beb9b2110ecff054d325`; line-wrapped to `439` lines, `max_line = 263`; pre-wrap `v10_fix.cpp` `64,009` bytes `d11f0fa76fbf53a1c970ac1bf1240fcf884ac729a8cc3ac95137911eaf059b8c`)
- **`local_scorer` results:**
  - `v2` (`v2-benchmark.json`, `30/30` valid): `775.964055` total points (`avg_points: 25.865468`), max time `3808.64` ms (`avg_time_ms: 3591.15` ms), peak RSS `7.727` MB (`+2.73%` vs v1 `755.360923`, `21` wins / `8` ties / `1` loss)
  - `v3` (`v3-benchmark.json`, `30/30` valid): `790.962586` total points (`avg_points: 26.36542`), max time `3991.05` ms (`avg_time_ms: 3781.65` ms), peak RSS `7.867` MB (`+14.998531` points / `+1.93%` over `v2`, `13` wins / `7` ties / `10` losses)
  - `v4` (`v4-benchmark.json`, `30/30` valid): `793.526177` total points (`avg_points: 26.450873`), max time `3735.35` ms (`avg_time_ms: 3541.06` ms), peak RSS `8.035` MB (`+2.563591` points / `+0.32%` over `v3`, `17` wins / `8` ties / `5` losses)
  - `v5` (`80/80` valid across `suite_30` + `stress_50`):
    - `suite_30` (`v5-bench-30.json`, `30/30` valid): `797.892989` total points vs `v4` `793.526177` (`+4.366812`, `18` wins / `5` losses, `max_time_ms = 4018.88`, `max_rss_mb = 15.148` MB)
    - `stress_50` (`v5-stress-50.json`, `50/50` valid): `1986.052576` total points vs `v4` `1985.601006` (`+0.451570`, `12` wins / `8` losses, `max_time_ms = 3843.94`, `max_rss_mb = 15.012` MB)
  - `v7` (`280/280` valid across `suite_30` + `stress_50` + `stress_200`):
    - `suite_30` (`v7-bench-30.json`, `30/30` valid): `798.362378` total points vs `v5` `797.892989` (`+0.469389`, `max_time_ms = 4026.14`, `max_rss_mb = 15.379` MB)
    - `stress_50` (`v7-stress-50.json`, `50/50` valid): `1988.236427` total points vs `v5` `1986.052576` (`+2.183851`, `max_time_ms = 4040.90`, `max_rss_mb = 15.223` MB)
    - `stress_200` (`200/200` valid): `2297.681` total points vs `v5` `2284.667` (`+13.013`)
  - `v8` (`280/280` valid across `suite_30` + `stress_50` + `stress_200`):
    - `suite_30` (`v8-bench-30.json`, `30/30` valid): `801.844013` total points vs `v7` `798.362378` (`+3.482`, `max_time_ms = 4033.06`, `max_rss_mb = 15.301` MB)
    - `stress_50` (`v8-stress-50.json`, `50/50` valid): `1991.396487` total points vs `v7` `1988.236427` (`+3.160`, `max_time_ms = 4030.07`, `max_rss_mb = 49.719` MB)
    - `stress_200` (`200/200` valid): `2315.503` total points vs `v7` `2303.779` (`+11.723`, `56` wins / `107` ties / `37` losses)
  - `v9` (`280/280` valid across `suite_30` + `stress_50` + `stress_200`):
    - `suite_30` (`v9-bench-30.json`, `30/30` valid): `802.519381` total points vs `v8_b` `801.844013` (`+0.675`, `max_time_ms = 4044.50`, `max_rss_mb = 13.086` MB)
    - `stress_50` (`v9-stress-50.json`, `50/50` valid): `1992.976351` total points vs `v8_b` `1991.396487` (`+1.580`, `max_time_ms = 4048.07`, `max_rss_mb = 49.758` MB)
    - `stress_200` (`200/200` valid): `2332.081` total points vs `v8_b` `2320.165` (`+11.916`, `78` wins / `92` ties / `30` losses)
  - `v10` (`280/280` valid across `suite_30` + `stress_50` + `stress_200`):
    - `suite_30` (`v10-bench-30.json`, `30/30` valid): `804.020525` total points vs `v8_b` `801.844013` (`+2.177`, `14` wins / `7` ties / `9` losses, `max_time_ms = 4030.24`, `max_rss_mb = 12.430` MB)
    - `stress_50` (`v10-stress-50.json`, `50/50` valid): `1993.390161` total points vs `v8_b` `1991.396487` (`+1.994`, `12` wins / `34` ties / `4` losses, `max_time_ms = 4029.89`, `max_rss_mb = 49.742` MB)
    - `stress_200` (`200/200` valid): `2339.620` total points vs `v8_b` `2316.235` (`+23.385`, `73` wins / `87` ties / `40` losses)

## Files

- `solver_2291_a_v2.cpp` — C++20 solver v2 source
- `solver_2291_a_v3.cpp` — C++20 solver v3 source
- `solver_2291_a_v4.cpp` — C++20 solver v4 source
- `solver_2291_a_v5.cpp` — C++20 solver v5 source
- `solver_2291_a_v7.cpp` — C++20 solver v7 source
- `solver_2291_a_v8.cpp` — C++20 solver v8 source
- `solver_2291_a_v9.cpp` — C++20 solver v9 source
- `solver_2291_a_v10.cpp` — C++20 solver v10 source
- `v2-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v2` vs `v1`)
- `v3-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v3` vs `v2`)
- `v4-benchmark.json` — 30-case `local_scorer` benchmark comparison (`v4` vs `v3`)
- `v5-bench-30.json` — 30-case `local_scorer` benchmark (`v5`, `suite_30`)
- `v5-stress-50.json` — 50-case `local_scorer` stress benchmark (`v5`, `stress_50`)
- `v7-bench-30.json` — 30-case `local_scorer` benchmark (`v7`, `suite_30`)
- `v7-stress-50.json` — 50-case `local_scorer` stress benchmark (`v7`, `stress_50`)
- `v8-bench-30.json` — 30-case `local_scorer` benchmark (`v8`, `suite_30`)
- `v8-stress-50.json` — 50-case `local_scorer` stress benchmark (`v8`, `stress_50`)
- `v9-bench-30.json` — 30-case `local_scorer` benchmark (`v9`, `suite_30`)
- `v9-stress-50.json` — 50-case `local_scorer` stress benchmark (`v9`, `stress_50`)
- `v10-bench-30.json` — 30-case `local_scorer` benchmark (`v10`, `suite_30`)
- `v10-stress-50.json` — 50-case `local_scorer` stress benchmark (`v10`, `stress_50`)
- `SHA256.txt` — SHA-256 checksums for `solver_2291_a_v2.cpp` through `solver_2291_a_v5.cpp` and `solver_2291_a_v7.cpp` through `solver_2291_a_v10.cpp`
- `README.md` — Summary and verification notes
