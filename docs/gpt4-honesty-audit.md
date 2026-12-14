# GPT-4 — Honesty audit: CLAIMS.md and Notion Hub, final state

> **Superseded 2026-12-14:** PR #165 merged at `0a99960`; aggregate `ci` + `merge_group` are on `main` and `docs/ci-aggregate-gate.md` is a DONE stub (snapshot push cannot delete it). Below is historical context; branch-protection read-back still owed.

> **Historical / superseded (2026-12-12 evening):** deploy target, suite counts, and CI statements below are a dated snapshot. Current facts: pin `014b835` deployed (Version `49095077-704a-4e60-8e25-b386f163c9ae`), `main` `1efa719` suite 691/680/0/11, required checks `ci` + `evals` + `guardian`, branch protection not yet enabled. See `docs/CLAIMS.md` + `docs/roadmap-to-100.md` for current state; do not follow deploy instructions in this file.

**Date:** 2026-12-12. **Scope:** `docs/CLAIMS.md`,
`.agents/PROJECT_MEMORY.md`, `AGENTS.md`, and the Notion
ChatGPT–Instinct Collaboration Hub. **Rule:** a claim is either
measured (exact ref/SHA/date), labelled historical, or withdrawn.
Nothing in this repo may assert a live state that has not been
observed live.

## What was wrong (OMEGA-13, N61/N114, issue #27)

- `docs/CLAIMS.md` was byte-stale since 2026-12-09: it pinned old
  Worker versions (`ef699b1b`/`b99004e`) as current, denied the Gmail
  sender that exists in code, and carried test counts from an old
  snapshot as if current.
- `.agents/PROJECT_MEMORY.md` asserted "CI GREEN" unconditionally
  while CI had 188 failure mails and zero success mail ever.
- The Notion Hub carried a false PRODUCTION-CLOSURE section verbatim,
  untouched since 2026-12-05 (5th consecutive audit, N61).
- Issue #139 (Milestone Ledger) cited a stale Worker (`7c972022`) and
  an unverified "384 pass / 0 fail" claim (N114).
- `AGENTS.md` rule 10 told agents to auto-resolve internal configs
  without blocking — read as auto-resolving secrets (N100).
- Public docs documented secret lengths and dispatch-token provenance
  (N122) — names-only discipline breached in spirit.

## What was corrected (fix wave, 2026-12-12)

- **`docs/CLAIMS.md` rewritten to measured state** (`806cd88` and
  follow-ups): dated 2026-12-12; last independently verified deploy
  `b797017a` (2026-12-11T08:25:00Z) with the quota outage and
  "fixes on `main`, NOT deployed/verified live" stated up front;
  test counts scoped to the exact measured tree with "re-run before
  reporting" (suite has since moved to 538/527/0/11 — counts in
  CLAIMS are historical the moment `main` moves, and say so);
  Gmail reply leg stated as **IMPLEMENTED IN CODE / NOT PROVEN LIVE**
  (12th check absent), inbound verified separately; the withdrawn
  "23 bindings" count and secret-count figures explicitly withdrawn;
  branch-protection settings stated as unverified (integration 403),
  not assumed.
- **`.agents/PROJECT_MEMORY.md`** CI line corrected to dated fact:
  "GREEN ON RECENT HEADS (dated)" with the 188-failure-mail /
  zero-success-mail history and "no branch protection" attached.
- **`AGENTS.md` rule 10** corrected (`806cd88`): missing internal
  configs are resolved only with owner approval for anything
  secret-bearing; never auto-resolve secrets without asking.
- **Notion Hub corrected:** the false PRODUCTION-CLOSURE section has
  been corrected/removed and the Hub now reflects the quota outage,
  undeployed fix wave, and pending deploy/reset. (Verify by Hub
  read-back at dot sign-off; see roadmap.)
- **Classifier/muse claims** now match code: shape-independent
  false-success detection with the N118 prose-only `ERROR_CODE:`
  refinement, and muse default-off behind `MUSE_ENABLED=1`
  (`docs/gpt1-classifier-design.md`, `docs/gpt3-muse-policy.md`).

## Remaining unverified claims — do not cite as fact

| Claim surface | State | What would verify it |
|---|---|---|
| Production runs the fix wave | **False until deploy.** Prod is still the pre-fix deploy under quota outage | Khaled/Codex `wrangler deploy` + `/status` `worker_version` quoted post-deploy |
| Deploy SHA provenance | `/status` exposes version id + timestamp; tag must equal git SHA | Deploy with `wrangler versions upload --tag <git-sha>` (F116); quote tag == HEAD |
| Gmail reply leg | Code only, zero live proof (12th check) | One bridge-sent reply with Gmail id quoted, or formal inbound-only closure in CLAIMS (F118). No Gmail checks until Khaled re-enables them |
| Branch protection | Unverified/absent; integration 403 | Khaled applies `docs/gpt2-ci-discipline.md`; red-PR-cannot-merge proof |
| CI aggregate `ci` job | Patch written (`docs/ci-aggregate-gate.md`), not applied (workflow push 403) | Khaled/Codex applies patch; `ci` check visible on a PR |
| Issue #139 body | Stale Worker + unverified counts (N114) | Reconcile or close with measured numbers |
| Cloudflare bindings/secrets inventory | Withdrawn as current claim; no names-only manifest | Names-only dashboard manifest (no values, no lengths) |
| ChatGPT caller identity (N54) | Caller identity now recorded on decisions (`34ed932`); live proof pending deploy | Post-deploy job/audit rows showing caller field |
| Daemon inventory (N117) | In status code (`8433ef7`); not observed live | Post-deploy `bridge_status` with daemon inventory quoted |
| Agent Run Ledger content policy (N116) | Rows exist; policy undecided | Khaled/dot decision recorded in Hub |
| Rows-written consumption | Unknown until post-deploy metering (100k/day free-tier limit; indexes added `c5b2437` may raise writes) | Post-reset metering in T+60 check (roadmap) |

## Standing honesty rules

1. Every number carries its ref, SHA, and date — or is labelled
   historical/withdrawn. Test counts are never copied forward.
2. "Implemented" ≠ "deployed" ≠ "proven live". CLAIMS uses those
   three states distinctly; so must every report, Hub page, and
   broadcast.
3. Secret **names only** in public docs — no values, no lengths, no
   provenance that narrows a search (N122).
4. A claim corrected in one surface is corrected in all surfaces
   (CLAIMS, PROJECT_MEMORY, Hub, Linear, Slack) in the same wave, or
   the stale surface is named as stale.
5. Long-term: generate CLAIMS from a measurement script with a
   verify-codegen CI gate (regenerate → `git status --porcelain`
   diff = fail) so staleness becomes a red check, not an audit
   finding (F117).

> Deploy note: production deploy target is frozen at `e548730` (Khaled deploys that exact SHA detached); this document lands as a follow-up deploy and does not block or retarget it.
