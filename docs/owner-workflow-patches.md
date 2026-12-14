# Owner-only workflow patches (integration 403 on `.github/workflows/**`)

Muse's GitHub integration cannot write workflow files (403, verified
2026-12-13/14). These exact edits are for Khaled/dot to apply. Secret
NAMES only; no values here. Production pin `014b835` untouched by this doc.

## 1. Cantera on chemeng-cloud (queue #12)

File: `.github/workflows/cloud-agent-runner.yml`, step
"Install CoolProp for ChemEng cloud jobs". Change its `run:` line to:

```yaml
        run: pip install --no-cache-dir CoolProp==8.1.0 thermo==0.6.1 chemicals==1.5.2 'cantera>=3.2.0,<4'
```

Proof after merge: dispatch a chemeng-cloud `reactor_ignition_delay`
job; structured result must report backend Cantera (not a skip/error).
`plugins/chemeng-core-mcp/requirements.txt` already pins the floor.

## 2. CI governance: aggregate `ci` + merge queue (queue #30)

File: `.github/workflows/test.yml`. Add `merge_group:` under `on:`
(alongside `pull_request:` / `push:`), and append an aggregate job:

```yaml
  ci:
    needs: [test, secret-scan]
    runs-on: ubuntu-latest
    timeout-minutes: 2
    steps:
      - run: echo "all required checks passed"
```

Then in GitHub Settings → Branches → branch protection for `main`
(owner-only): require status check `ci`, require merge queue, block
direct pushes. PR #165 already carries an aggregate-`ci` variant; either
merge it after rebase or apply the block above and close #165 as
superseded. Do not claim protection until read back via Settings/API.

## 3. Dispatch secret-scope reduction (Claude: secret separation)

`src/antigravity-adapter.mjs` already supports
`GITHUB_DISPATCH_MODE=workflow_dispatch` (Actions:write-scoped token
instead of Contents:write for `repository_dispatch`). Owner steps:
issue a fine-grained token scoped to Actions write on this repo only,
set it as the Worker secret (name only here: `GITHUB_DISPATCH_TOKEN`),
set var `GITHUB_DISPATCH_MODE=workflow_dispatch`, deploy, verify one
cloud job end-to-end, then revoke the broader token. Default stays
`repository_dispatch` until that verification — flipping blind would
break cloud dispatch if the current token lacks Actions scope.
