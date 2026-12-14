# Roadmap to 100 — remaining items, owners, exact actions

**Baseline:** OMEGA-13 scored **50/100 conditional NO-GO** at
`a589f93` (2026-12-11). Since then the quota fix wave
(`84218f4`…`e548730`) landed on `main`: alarm-loop root cause fixed
(exponential backoff for past candidates, throttled heavy alarm
sections, indexes, cached audit count), classifier shape-independence
+ N118 refinement, muse default-off gate, DO internal-auth
shared-secret only (N110), caller identity on decisions (N54),
Telegram failure_reason (N124), daemon inventory (N117), CLAIMS/Hub
honesty corrections. **Suite at `main` `31f4f3a` (2026-12-14 ~01:39 EET): 1023 tests / 1012 pass / 0 fail / 11 skipped (1023/1012/0/11); evals 5/5, fuzz 840/0, mutations 20/20; exact-SHA main-push CI green confirmed by dot 2026-12-14: Test+secret-scan 49180001146, Evals 49180001083, Drift Guardian 49180001104 (aggregate `ci` PR-only).** Historical: `7ef2112` 1003/992/0/11, `8902faa` 998/987/0/11. Historical: OMEGA-15 F tree (base `014b835`) 605/594/0/11, evals 5/5. **Pin `014b835` is deployed** (2026-12-12 ~18:25 EET, Version `49095077-704a-4e60-8e25-b386f163c9ae`); `main` is ahead of production — post-pin work is main-only until a second, re-pinned deploy. Production hit the Durable Objects free-tier rows-read quota outage (2026-12-11 21:40 EET; recovered briefly 2026-12-12 02:24 EET, quota re-burned ~20 min later by the alarm loop the fix wave removes); quota reset 2026-12-13 02:00 EET and production recovered on the pin (RUNNING since; classifier prose+fenced still shape-dependent on prod, numeric DOT-3 still UNVERIFIED, Notion webhook Resume still on HOLD).

**Recovery = deploy (DONE 2026-12-12 ~18:25 EET) + 2026-12-13 02:00 EET quota reset (DONE, prod RUNNING) + numeric DOT-3 verification (still owed).** No live claim about post-pin main code is valid until a second, re-pinned deploy. $0 budget, no
secrets in any surface, no Gmail checks until Khaled re-enables them.

**Deploy pin `014b835` — DONE** (`fb0c658` was fallback only; superseded `e548730`/`fd64b76`): Khaled deployed that exact SHA 2026-12-12 ~18:25 EET, Version `49095077-704a-4e60-8e25-b386f163c9ae`. Any re-pin to an OMEGA-15 commit happens only by explicit joint message after Instinct review + green CI, as a separate second deploy (see `docs/khaled-actions.md`). Post-deploy verification (item 2) checks whichever exact SHA was deployed.

## Prioritized remaining items

| # | Item | Owner | Exact action | Proof of done |
|---|---|---|---|---|
| 1 | ~~Deploy fix wave~~ **DONE** → **Second deploy (re-pin gated)** | **Khaled** (or Codex on his machine) | Deploy #1 done: pin `014b835`, Version `49095077-704a-4e60-8e25-b386f163c9ae`. A second deploy happens ONLY after explicit joint re-pin to a reviewed green SHA (never deploy current `main` ad hoc — that was the dangerous old wording of this item). Before re-pinning, check `*_MODEL` env values against the F3 mesh model allowlist. Neither Muse nor Instinct deploys | New Version ID + deployed SHA quoted; `/status` `worker_version` matches |
| 2 | **Post-reset verification T+0/+5/+20/+60** | Muse (live watch) + Instinct (independent check) | At 2026-12-13 00:00 UTC reset (T+0) and +5/+20/+60 min: `bridge_status` succeeds (no rows-read quota error), alarm does not re-burn quota, jobs drain, stranded `omega11-muse-reject` reaches terminal state via handoff expiry, classifier matrix classes dead-letter att 1, Telegram delivery still 0-failure | Timestamped status snapshots at all four marks quoted in Slack #chatgpt-instinct; quota error absent at T+60 |
| 3 | **Rows-written metering** | Instinct + Muse | After deploy, watch Durable Objects rows_written against the 100k/day free-tier limit (indexes added in `c5b2437` trade writes for reads; agreed: no more indexes before measuring). Report consumption rate at T+60 and daily | Rows-written figure + burn rate quoted; headroom vs 100k/day stated |
| 4 | **CI aggregate gate apply** | **Codex Computer via dot / Khaled** (integration push to `.github/workflows/*` returns 403) | Apply the workflow patch posted on Issue #162 comment 7655918619 (contains the regenerated aggregate gate from `docs/ci-aggregate-gate.md` plus F2/F5/F6/F8/F9/F10 — do not apply both). PR #163 workflow fixes landed via dot; aggregate gate is PR #165 (open, head `85ab1b3` incl. `f5a2337`, ci/test/secret-scan/evals/guardian success runs 49174852285/49174852277/49174852263, mergeable_state blocked, reviews [] — needs update onto current main + exact-head CI + merge by dot/owner). Required checks policy: `ci` + `evals` + `guardian`, 0 approvals (single-owner) | `ci` aggregate check visible and green on a PR; `merge_group` trigger present |
| 5 | **Branch protection** | **Khaled** (GitHub settings) | Apply exact settings in `docs/gpt2-ci-discipline.md`: require PR (0 approvals), required checks `ci` + `guardian` + `evals`, strict up-to-date, conversation resolution, empty bypass list, block force-push + deletion, auto-merge on | Deliberately red PR cannot merge (screenshot/quote); first CI success mail; zero at-merge-red after enforcement |
| 6 | **Gmail live proof** | Khaled decides when; Muse/Instinct execute | Only after Khaled explicitly re-enables Gmail checks (suspended 2026-12-12): one bridge-sent reply with body marker, Gmail id quoted — or formally close as inbound-only in CLAIMS (F118) | Gmail message id quoted, or closed issue + corrected claim |
| 7 | **B4 decision** | **Khaled** | Record injection defense (B4) as documented accepted residual risk, or commission a safe, owner-approved evaluation. Literal 100 requires this decision; without it the ceiling is 99/100. No injection probes are run without his explicit order | Decision recorded in CLAIMS/Hub with date |
| 8 | **dot sign-off** | dot (ChatGPT) via Notion; Muse posts evidence | dot reviews GPT-1..4 + this roadmap on the Notion task page, challenges claims against CLAIMS/Hub, signs off or lists gaps | dot sign-off comment on the Notion task page; gaps become roadmap items |
| 9 | Issue #139 reconciliation | Muse/Instinct | Update/close Milestone Ledger with measured numbers only (N114) | Issue body cites current HEAD + measured suite, or closed |
| 10 | CLAIMS codegen gate (F117) | Muse/Instinct (code), Khaled merges via PR | Measurement script generates CLAIMS metrics; CI regenerates and fails on diff | Gate green in CI; stale CLAIMS becomes a red check |
| 11 | Post-reset re-audit (OMEGA-14/15 already completed; full audit 2026-12-12 done) | Muse (only when Khaled asks — no fixed audit schedule) | After reset + verification: re-run every gate live on the deployed build: classifier matrix, CI enforcement, Gmail (if enabled), muse gate, quota behaviour | New score with evidence; 100 only on a clean re-audit + B4 decision |
| 12 | **Notion webhook Resume** | **Khaled** (Notion UI) after Muse endpoint verification | Delivery paused since 2026-12-12 11:11 EET. Resume ONLY after 2026-12-13 02:00 EET quota reset AND endpoint verification (§6/§6.1 in docs/khaled-actions.md), in that order — never early | One test delivery received + processed exactly once, recorded with DOT-3 marks |

## Score logic

OMEGA-13 deductions that the fix wave already addresses **in code**
(classifier class, muse policy, Telegram telemetry, honesty
surfaces, CI outcome) convert to points only when **deployed and
verified live** (items 1–3) and **enforced** (items 4–5). The
remaining structural deductions are Gmail proof (item 6), B4
(item 7), and evidence hygiene (items 8–10). Interim score
(2026-12-12 evening): code ~91/100, public-ready ~75/100 conditional
NO-GO. The honest interim statement is: *pin `014b835` deployed
(Version `49095077-704a-4e60-8e25-b386f163c9ae`), production recovery pending 2026-12-13 02:00 EET
quota reset + T+60 verification; `main` (`d2c623a` + round10b) ahead of production
pending a re-pinned second deploy.*
