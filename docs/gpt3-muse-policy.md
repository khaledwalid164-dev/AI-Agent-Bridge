# GPT-3 — `muse` target policy: options paper and implemented decision

> **Historical / superseded (2026-12-12 evening):** deploy target, suite counts, and CI statements below are a dated snapshot. Current facts: pin `014b835` deployed (Version `49095077-704a-4e60-8e25-b386f163c9ae`), `main` `020afa0` suite 666/655/0/11, required checks `ci` + `evals` + `guardian`, branch protection not yet enabled. See `docs/CLAIMS.md` + `docs/roadmap-to-100.md` for current state; do not follow deploy instructions in this file.

**Decision (implemented, `34ed932`, 2026-12-12):** `target_agent:
"muse"` is **default-off**. It is admitted only when the operator has
explicitly set **`MUSE_ENABLED=1`** in the Worker environment. Generic
cloud/mesh backing (any AI/Gemini/mesh key being present) no longer
admits muse jobs. Production deploy pending (roadmap).

## Background

OMEGA-12/13 (N68/N109): `muse` sat in the published `target_agent`
enum and ingress allowlist (both 37 — mismatch closed), but admission
only required *some* backing key to exist. A muse job admitted with no
real Muse executor behind it strands in `queued`/
`waiting_external_connector` until handoff expiry — the stranded
`omega11-muse-reject` job queued through OMEGA-13 with handoff expiry
2026-12-12T01:50:23Z is the exhibit. Blocked set at OMEGA-13: 7 rows,
3 of them muse. Policy was undecided for two audit rounds; the
`fallback: false` gate was also absent.

## Options considered

| Option | Behaviour | Verdict |
|---|---|---|
| A. Remove `muse` from enum/allowlist entirely | Dispatches rejected as invalid target | Rejected: breaks the local Muse runner path (`scripts/run-muse-dpapi.ps1`, FreeLLMAPI) contract and any queued handoff semantics; re-adding later is a schema change |
| B. Keep admitted whenever any backing key exists (status quo ante) | Jobs strand when no Muse executor is actually attached | Rejected: this is the N68 defect — admission without an executor manufactures stuck jobs and false "queued = progress" signals |
| C. **Default-off, explicit `MUSE_ENABLED=1` opt-in** | Rejected before enqueue unless operator opts in; when opted in, normal handoff TTL/expiry applies | **Chosen:** fail-closed, one env var, reversible, no schema change; admission now means an operator asserted an executor exists |
| D. Auto-detect a live Muse executor (heartbeat) and admit only then | Most correct long-term | Deferred: needs a daemon-inventory/heartbeat surface (N117, partially landed as status inventory `8433ef7`); revisit once inventory is proven live post-deploy |

## Implemented behaviour

- `hasMuseBacking(env)` in `src/ingress.mjs` returns true **only** for
  `env.MUSE_ENABLED === '1'` — exact string, no truthy coercion
  (`"true"`, `"yes"`, `1` do not enable).
- `validateTargetAgent` rejects `muse` before enqueue when not
  enabled: dispatch fails fast with `Invalid target_agent: muse`
  instead of creating a job that strands.
- Auto-routing never selects muse without the opt-in (pinned by
  `test/ingress-multimodal-auto.test.mjs`); explicit dispatch with
  `MUSE_ENABLED=1` works (`test/wave2-cloud-ingress-mcp.test.mjs`).
- The `fallback: false` gate (N109) landed in the fix wave
  (`c6f450f`): a caller who forbids fallback gets no silent cloud
  substitution.
- Handoff semantics when enabled are unchanged: `MUSE_HANDOFF_TTL_MS`
  = 24 h default (`src/cloud-executor.mjs`), `handoff_expires_at`
  indexed (`jobs_target_status_handoff`), expiry swept by the alarm
  path with a `muse_handoff_expired` audit event.

## Stranded-job disposition

- `omega11-muse-reject`: handoff expiry 2026-12-12T01:50:23Z has
  passed. On the first post-deploy alarm sweep it must transition out
  of `queued` via expiry (not sit forever); verify in the T+0/+5/+20/
  +60 post-reset checks (roadmap) and quote its terminal state.
- The 3 muse rows in the blocked set (OMEGA-13) are reconciled the
  same way: expiry or explicit operator disposition, never silent
  deletion. Audit rows are the record.
- No new stranded muse jobs can be created while `MUSE_ENABLED` is
  unset — that is the point of default-off.

## Operator runbook

- **Enable:** set `MUSE_ENABLED=1` in the Worker env (wrangler secret/
  var, Khaled/Codex at deploy time) *only* while a Muse executor is
  actually attached and draining handoffs.
- **Disable:** unset it (or set anything other than `1`); new
  dispatches reject immediately, in-flight handoffs expire by TTL.
- **Never** set it "just in case" — admission without an executor is
  the defect this policy exists to prevent.
- Revisit option D (heartbeat-gated admission) after daemon inventory
  is proven live; until then the env var is the operator's assertion.

> Deploy note: production deploy target is frozen at `e548730` (Khaled deploys that exact SHA detached); this document lands as a follow-up deploy and does not block or retarget it.
