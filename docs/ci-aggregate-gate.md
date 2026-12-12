# CI aggregate gate — apply steps (wave-2, 2026-12-12)

The Muse GitHub integration returns **403** when pushing
`.github/workflows/test.yml`, so this change must be applied by
Khaled/Codex from a local checkout. It adds a `merge_group` trigger and
an aggregate `ci` job (alls-green pattern) as the single required check
for branch protection.

## Apply

```bash
git pull
git apply - <<'PATCH'
diff --git a/.github/workflows/test.yml b/.github/workflows/test.yml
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
@@ -58,3 +59,16 @@ jobs:
           echo "c174b42d7aa60caf58c0c3e555c0e4bed01fe6b0d99a412bce777b5af4ce913e  /tmp/betterleaks.tar.gz" | sha256sum -c -
           tar -xzf /tmp/betterleaks.tar.gz -C /tmp betterleaks
           /tmp/betterleaks dir . --no-banner --exit-code 1
+  ci:
+    # Aggregate gate (alls-green pattern): the single required check for
+    # branch protection. if: always() + explicit result inspection —
+    # a skipped aggregate must never count as success.
+    runs-on: ubuntu-latest
+    timeout-minutes: 5
+    needs: [test, secret-scan]
+    if: always()
+    steps:
+      - name: Require every needed job to succeed
+        run: |
+          test "${{ needs.test.result }}" = "success"
+          test "${{ needs.secret-scan.result }}" = "success"
PATCH
git add .github/workflows/test.yml
git commit -m "ci: aggregate ci gate + merge_group trigger"
git push
```

Then in GitHub Settings → Branches → branch protection for `main`:
require status check `ci`, require PR reviews, block force-push.
Delete this file once applied.
