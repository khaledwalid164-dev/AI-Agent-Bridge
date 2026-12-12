# Roadmap to 100 — remaining items, owners, exact actions

**Baseline:** OMEGA-13 scored **50/100 conditional NO-GO** at
`a589f93` (2026-12-11). Since then the quota fix wave
(`84218f4`…`e548730`) landed on `main`: alarm-loop root cause fixed
(exponential backoff for past candidates, throttled heavy alarm
sections, indexes, cached audit count), classifier shape-independence
+ N118 refinement, muse default-off gate, DO internal-auth
shared-secret only (N110), caller identity on decisions (N54),
Telegram failure_reason (N124), daemon inventory (N117), CLAIMS/Hub
honesty corrections. **Suite measured 2026-12-12 on OMEGA-15 F tree (base `014b835`): 605 tests / 594 pass / 0 fail / 11 skipped; evals 5/5. CI for the newest commit must be verified on GitHub — not claimed green here.** None of it is in production yet:
prod still runs the pre-fix deploy and hit the Durable Objects
free-tier rows-read quota outage (2026-12-11 21:40 EET; recovered
briefly 2026-12-12 02:24 EET, quota re-burned ~20 min later by the
alarm loop the fix wave removes).

**Recovery = deploy + 2026-12-13 00:00 UTC quota reset.** Until both
happen, no live claim about the fix wave is valid. $0 budget, no
secrets in any surface, no Gmail checks until Khaled re-enables them.

**Deploy pin is frozen at `014b835`** (`fb0c658` fallback only; supersedes `e548730`/`fd64b76`) — Khaled deploys that exact SHA (detached) now and does not wait for OMEGA-15. Any re-pin to an OMEGA-15 commit happens only by explicit joint message after Instinct review + green CI, as a separate second deploy (see `docs/khaled-actions.md`). Post-deploy verification (item 2) checks whichever exact SHA was deployed.

## Prioritized remaining items

| # | Item | Owner | Exact action | Proof of done |
|---|---|---|---|---|
| 1 | **Deploy fix wave** | **Khaled** (or Codex on his machine) | From a clean checkout of current `main`: run `node --test`, then `wrangler deploy` (tag with git SHA: `wrangler versions upload --tag <git-sha>` where supported). Neither Muse nor Instinct has Cloudflare access — this cannot be delegated to them | `/status` / `bridge_status` `worker_version` + tag quoted, tag == deployed HEAD SHA |
| 2 | **Post-reset verification T+0/+5/+20/+60** | Muse (live watch) + Instinct (independent check) | At 2026-12-13 00:00 UTC reset (T+0) and +5/+20/+60 min: `bridge_status` succeeds (no rows-read quota error), alarm does not re-burn quota, jobs drain, stranded `omega11-muse-reject` reaches terminal state via handoff expiry, classifier matrix classes dead-letter att 1, Telegram delivery still 0-failure | Timestamped status snapshots at all four marks quoted in Slack #chatgpt-instinct; quota error absent at T+60 |
| 3 | **Rows-written metering** | Instinct + Muse | After deploy, watch Durable Objects rows_written against the 100k/day free-tier limit (indexes added in `c5b2437` trade writes for reads; agreed: no more indexes before measuring). Report consumption rate at T+60 and daily | Rows-written figure + burn rate quoted; headroom vs 100k/day stated |
| 4 | **CI aggregate gate apply** | **Khaled/Codex** (local checkout; integration push to `.github/workflows/test.yml` returns 403) | Apply patch in `docs/ci-aggregate-gate.md` verbatim, commit, push, delete that doc in the same commit | `ci` aggregate check visible and green on a PR; `merge_group` trigger present |
| 5 | **Branch protection** | **Khaled** (GitHub settings) | Apply exact settings in `docs/gpt2-ci-discipline.md`: require PR (0 approvals), required checks `ci` + `guardian` + `evals`, strict up-to-date, conversation resolution, empty bypass list, block force-push + deletion, auto-merge on | Deliberately red PR cannot merge (screenshot/quote); first CI success mail; zero at-merge-red after enforcement |
| 6 | **Gmail live proof** | Khaled decides when; Muse/Instinct execute | Only after Khaled explicitly re-enables Gmail checks (suspended 2026-12-12): one bridge-sent reply with body marker, Gmail id quoted — or formally close as inbound-only in CLAIMS (F118) | Gmail message id quoted, or closed issue + corrected claim |
| 7 | **B4 decision** | **Khaled** | Record injection defense (B4) as documented accepted residual risk, or commission a safe, owner-approved evaluation. Literal 100 requires this decision; without it the ceiling is 99/100. No injection probes are run without his explicit order | Decision recorded in CLAIMS/Hub with date |
| 8 | **dot sign-off** | dot (ChatGPT) via Notion; Muse posts evidence | dot reviews GPT-1..4 + this roadmap on the Notion task page, challenges claims against CLAIMS/Hub, signs off or lists gaps | dot sign-off comment on the Notion task page; gaps become roadmap items |
| 9 | Issue #139 reconciliation | Muse/Instinct | Update/close Milestone Ledger with measured numbers only (N114) | Issue body cites current HEAD + measured suite, or closed |
| 10 | CLAIMS codegen gate (F117) | Muse/Instinct (code), Khaled merges via PR | Measurement script generates CLAIMS metrics; CI regenerates and fails on diff | Gate green in CI; stale CLAIMS becomes a red check |
| 11 | Re-audit OMEGA-14 | Muse (only when Khaled asks — no fixed audit schedule) | Re-run every gate live on the deployed build: classifier matrix, CI enforcement, Gmail (if enabled), muse gate, quota behaviour | New score with evidence; 100 only on a clean re-audit + B4 decision |

## Score logic

OMEGA-13 deductions that the fix wave already addresses **in code**
(classifier class, muse policy, Telegram telemetry, honesty
surfaces, CI outcome) convert to points only when **deployed and
verified live** (items 1–3) and **enforced** (items 4–5). The
remaining structural deductions are Gmail proof (item 6), B4
(item 7), and evidence hygiene (items 8–10). No score above 50 is
claimed until the T+60 verification passes; the honest interim
statement is: *code-complete fix wave on `main`, production recovery
pending deploy + 2026-12-13 00:00 UTC reset.*
