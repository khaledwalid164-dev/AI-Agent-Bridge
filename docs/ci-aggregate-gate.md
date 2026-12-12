# CI aggregate gate — apply steps (regenerated 2026-12-12, audit F1)

The Muse GitHub integration returns **403** when pushing
`.github/workflows/*`, so workflow changes must be applied by Khaled/Codex
from a local checkout. This patch was regenerated against main
`f17c7a7dc50194d0dda1de8831d3b8327439faa4` and verified with
`git apply --check` on a pristine checkout of that commit (the previous
wave-2 patch no longer applied after the PR #163 installer split).

> If the full audit workflows patch (`full-audit-ci-workflows.patch`,
> posted on Issue #162) is applied instead, it already contains this
> aggregate gate plus F2/F5/F6/F8/F9/F10 — do **not** apply both.

## Design (F1 fix)

- Aggregate `ci` job in `test.yml` (alls-green pattern) needs
  `[test, secret-scan]`, `if: always()` + explicit result inspection, so a
  skipped/failed needed job can never count as success.
- `evals` (`zero-cost-evals.yml`) and `guardian` (`drift-guardian.yml`)
  are separate workflows and cannot be `needs:` targets. Therefore branch
  protection must require **three** checks — `ci` + `evals` + `guardian` —
  never `ci` alone, or evals/guardian stop gating merges.
- `merge_group:` is added to all three workflows whose checks are
  required; without it, merge-queue runs would hang waiting for checks
  that never report.

## Apply (standalone aggregate-only patch)

```bash
git pull
git apply - <<'PATCH'
diff --git a/.github/workflows/drift-guardian.yml b/.github/workflows/drift-guardian.yml
index 7941151..c4e3b22 100644
--- a/.github/workflows/drift-guardian.yml
+++ b/.github/workflows/drift-guardian.yml
@@ -2,6 +2,7 @@ name: Drift Guardian
 
 on:
   pull_request:
+  merge_group:
   push:
     branches: [main]
 
diff --git a/.github/workflows/test.yml b/.github/workflows/test.yml
index cc859dd..78c4bc1 100644
--- a/.github/workflows/test.yml
+++ b/.github/workflows/test.yml
@@ -1,6 +1,7 @@
 name: Test bridge protocol
 on:
   pull_request:
+  merge_group:
   push:
     branches: [main]
 permissions:
@@ -88,3 +89,21 @@ jobs:
           exit 1
       - name: Scan repository with betterleaks
         run: /tmp/betterleaks dir . --no-banner --exit-code 1
+  ci:
+    # Aggregate gate (alls-green pattern). Required checks for branch
+    # protection are ci + evals + guardian: evals/guardian live in separate
+    # workflows and cannot be needs: targets here, so ci alone must never be
+    # the single required check. if: always() + explicit result inspection —
+    # a skipped aggregate must never count as success.
+    runs-on: ubuntu-latest
+    timeout-minutes: 5
+    needs: [test, secret-scan]
+    if: always()
+    steps:
+      - name: Require every needed job to succeed
+        env:
+          TEST_RESULT: ${{ needs.test.result }}
+          SECRET_SCAN_RESULT: ${{ needs.secret-scan.result }}
+        run: |
+          test "$TEST_RESULT" = "success"
+          test "$SECRET_SCAN_RESULT" = "success"
diff --git a/.github/workflows/zero-cost-evals.yml b/.github/workflows/zero-cost-evals.yml
index 8706a7d..3d1aa54 100644
--- a/.github/workflows/zero-cost-evals.yml
+++ b/.github/workflows/zero-cost-evals.yml
@@ -1,6 +1,7 @@
 name: Zero-Cost Credentialless Evals
 on:
   pull_request:
+  merge_group:
   push:
     branches: [main]
 
PATCH
git add .github/workflows/test.yml .github/workflows/zero-cost-evals.yml .github/workflows/drift-guardian.yml
git commit -m "ci: aggregate ci gate + merge_group triggers (F1)"
git push
```

Then in GitHub Settings → Branches → branch protection for `main`:
require status checks **`ci`, `evals`, and `guardian`** (all three),
require a PR with **0 required approvals** (single-owner; the gate is CI,
not self-review — unified policy with docs/gpt2-ci-discipline.md and
docs/khaled-actions.md §4), strict up-to-date branches, conversation
resolution, empty bypass list, block force-push + deletion. Delete this file once applied and
the three checks are visible green on a PR.
