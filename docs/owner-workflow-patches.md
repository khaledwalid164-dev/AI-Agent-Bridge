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

## 2. CI governance — DONE (`0a99960`, 2026-12-14)

PR #165 merged aggregate `ci` + `merge_group` onto `main`. The earlier
weaker snippet that was here is removed — do not apply it (it would regress
the merged gate). Remaining owner item: branch protection requiring
`ci` + `evals` + `guardian` with read-back; do not claim protection until
read back via Settings/API.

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

## 4. ChemEng CI environment — false-green guard (document only)

`test.yml` runs ChemEng unittests with no setup-python/pip install and
`zero-cost-evals.yml` installs nothing, so live-backend tests skip and
CI green does NOT prove Cantera/CoolProp/chemicals/fastmcp (local:
18 OK / 4 skipped). Owner/dot workflow edit: add setup-python 3.12 +
`pip install -r plugins/chemeng-core-mcp/requirements.txt` (pinned,
Cantera `<4`) before the ChemEng step in both workflows, and fail the
step if the unittest summary reports skips. Proof: CI ChemEng summary
0 skipped. Until applied, claim ChemEng CI as skip-tolerant only.
