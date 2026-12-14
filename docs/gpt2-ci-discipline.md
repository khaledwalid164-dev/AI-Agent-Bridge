# GPT-2 — CI discipline: branch protection, required checks, merge rules

> **Superseded 2026-12-14:** PR #165 merged at `0a99960`; aggregate `ci` + `merge_group` are on `main` and `docs/ci-aggregate-gate.md` is a DONE stub (snapshot push cannot delete it). Below is historical context; branch-protection read-back still owed.

> **Historical / superseded (2026-12-12 evening):** deploy target, suite counts, and CI statements below are a dated snapshot. Current facts: pin `014b835` deployed (Version `49095077-704a-4e60-8e25-b386f163c9ae`), `main` `1efa719` suite 691/680/0/11, required checks `ci` + `evals` + `guardian`, branch protection not yet enabled. See `docs/CLAIMS.md` + `docs/roadmap-to-100.md` for current state; do not follow deploy instructions in this file.

**Status:** CI is green on recent heads (first green check-runs
2026-12-11, PRs #155–#161; fix-wave heads green 2026-12-12), but
enforcement is **not yet applied** — branch protection is a GitHub
settings change only Khaled can make, and the aggregate-gate workflow
patch cannot be pushed by the Muse GitHub integration (403 on
`.github/workflows/test.yml`). **Date:** 2026-12-12.
**History that motivates this:** 188 CI failure mails and zero success
mail ever at OMEGA-13; 23 merges at red/pending (N7, 7 strict cases
merged despite known red, incl. #157/#158); #155 merged in 3 s before
checks started; #161 was the first merge that waited for green.
Outcome improved; enforcement has not. This document closes that gap.

## Required checks (what exists today)

| Workflow | Job | Role |
|---|---|---|
| `test.yml` (Test bridge protocol) | `test` | `node --test` suite (538/527/0/11 at writing) |
| `test.yml` | `secret-scan` | Pinned Gitleaks + canary self-test + Betterleaks |
| `drift-guardian.yml` | `guardian` | Invariant/drift checks |
| `zero-cost-evals.yml` | `evals` | Zero-cost credentialless evals |

## Step 1 — aggregate gate (apply first)

Apply the patch in `docs/ci-aggregate-gate.md` exactly as written
(Khaled/Codex from a local checkout; the integration gets 403 on
workflow files). It adds:

- a `merge_group:` trigger (future merge-queue readiness), and
- an aggregate `ci` job in `test.yml`: `needs: [test, secret-scan]`,
  `if: always()`, explicitly asserting each needed job's result is
  `success`. This is the alls-green pattern: a plain
  `needs` + `if: success()` aggregate can be *skipped*, and a skipped
  required check counts as success — the exact false-green this
  project exists to eliminate. Never simplify it.

Extend the aggregate's `needs` to `guardian` and `evals` only if those
jobs move into `test.yml` or are required separately (below); a
required check must be a job that runs on every PR.

Delete `docs/ci-aggregate-gate.md` in the same commit that applies it.

## Step 2 — branch protection on `main` (exact settings)

GitHub → Settings → Branches → Add branch protection rule (or a
ruleset targeting `main`; rulesets work on this public repo with
GitHub Free — merge queue is org-only and is **not** required):

- **Branch name pattern:** `main`
- ☑ **Require a pull request before merging**
  - Required approvals: **0** (single-owner repo; the gate is CI, not
    a second human). Do not require code-owner review.
  - ☑ Dismiss stale pull request approvals when new commits are pushed
    (harmless at 0 approvals; keeps the option open)
- ☑ **Require status checks to pass before merging**
  - ☑ **Require branches to be up to date before merging** (strict)
  - Required checks: **`ci`** (the aggregate), **`guardian`**,
    **`evals`**. (`test` and `secret-scan` are covered transitively
    by `ci`; requiring them individually too is acceptable but makes
    renames painful — the aggregate is the contract.)
- ☑ **Require conversation resolution before merging**
- ☑ **Do not allow bypassing the above settings** — applies to
  administrators too. **Bypass list: empty.** No actor, app, or role
  bypasses; an emergency bypass is a settings change Khaled makes
  consciously and reverts, never a standing exception.
- ☑ **Block force pushes**
- ☑ **Restrict deletions** (branch cannot be deleted)
- ☐ Require linear history — optional; enable only if squash/rebase
  merge is adopted as the house style.
- ☐ Require signed commits — not required ($0, multi-agent authors).

Enable **auto-merge** in Settings → General → Pull Requests so a PR
merges itself the moment `ci` + `guardian` + `evals` go green; this
removes the temptation to merge pending.

## Merge discipline (the rules the settings enforce, and why)

1. **No direct pushes to `main`.** Every change is a PR. (Fix-wave
   direct pushes during the quota outage were an emergency exception,
   not a precedent.)
2. **No merging red or pending.** If a required check is red, fix the
   head; if pending, wait or enable auto-merge. "It will probably go
   green" is how N7 reached 23.
3. **Strict up-to-date:** rebase/merge `main` into the branch and let
   checks re-run on the exact tree that will land. PR-green ≠
   main-green was observed in OMEGA-13; strict mode eliminates the
   class.
4. **A red `main` is a stop-the-line event.** First action is a fix or
   revert PR; no new feature PRs merge until `main` is green again.
5. **Workflow changes are reviewed like code** and applied by
   Khaled/Codex locally (integration 403). Action versions stay
   SHA-pinned; gitleaks allowlist growth gets the same scrutiny as
   code (N123).
6. **Proof, not vibes:** the discipline is proven when (a) a
   deliberately red PR demonstrably cannot merge, (b) the first CI
   success mail exists, and (c) zero at-merge-red merges occur after
   enforcement. Record the date enforcement was applied here.

## Verification after applying

- Open a throwaway PR with a failing test → merge button blocked by
  `ci`; close it unmerged.
- Open a trivial docs PR → auto-merge fires only after all required
  checks pass.
- Weekly: OpenSSF Scorecard Branch-Protection check (free, public
  repo) as an outside witness that settings have not drifted.

> Deploy note: production deploy target is frozen at `e548730` (Khaled deploys that exact SHA detached); this document lands as a follow-up deploy and does not block or retarget it.
