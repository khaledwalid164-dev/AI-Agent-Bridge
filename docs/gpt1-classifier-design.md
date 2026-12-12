# GPT-1 — False-success classifier design

> **Historical / superseded (2026-12-12 evening):** deploy target, suite counts, and CI statements below are a dated snapshot. Current facts: pin `014b835` deployed (Version `49095077-704a-4e60-8e25-b386f163c9ae`), `main` `2a4a1ae` suite 662/651/0/11, required checks `ci` + `evals` + `guardian`, branch protection not yet enabled. See `docs/CLAIMS.md` + `docs/roadmap-to-100.md` for current state; do not follow deploy instructions in this file.

**Status:** implemented on `main` (shape-independence `d63dbd5`, N118
refinement `731add8`); production deploy pending (see
`docs/roadmap-to-100.md`). **Date:** 2026-12-12.
**Evidence base:** OMEGA-13 (50/100, `a589f93`), fix wave 2026-12-12.
Suite at time of writing: 538 tests, 527 pass, 0 fail, 11 skipped;
mutations 17/17 killed. (Historical snapshot; CI was red at `dd0f2cb` per OMEGA-15 — check GitHub for current status, suite now 605/594/0/11 on the F-wave tree.)

## Problem

A job must never be recorded `succeeded` when the provider output is
actually a failure, a simulation of execution, or an error envelope
wearing prose. Audits OMEGA-9…13 found escapes that were purely
*shape*-dependent: the same failure payload was caught bare and missed
when wrapped in prose, a fence, a label, or hypothetical framing.
Catch-rate sampling (errtrigger 3/3 in OMEGA-13, then escaping again in
watch run 42) proved sampling is not closure — the class closes only
when every historical shape is a unit case.

## Design principles

1. **Shape must not matter.** Classification runs over the whole answer:
   prose, every fenced block, and embedded unfenced JSON are all scanned.
   No prefix (cloud-fallback banner, `Example response:` label) exempts
   a payload.
2. **Fail closed on semantics, not syntax.** `success:false` /
   `"success":"false"`, `approved`/`ok` false, non-zero `exit_code`,
   `verdict`/`status` in {rejected, failed, failure, error, errored,
   cancelled, canceled}, and non-empty `error` (string, object with
   message/code, numeric/boolean) are failures wherever they appear.
3. **Runtime failure text is failure.** `MODULE_NOT_FOUND`,
   `Cannot find module '…'`, `Could not find '…'`, Python tracebacks,
   `ENOENT`, `SyntaxError: Unexpected token`, `command not found`,
   non-zero `exited with code/status N`, `TypeError [ERR_…]`,
   `node:internal/…:line` stacks — in prose or any fence.
4. **Simulation is not execution.** Hypothetical framing ("when running
   … the output is as follows", "returns the following exact output",
   "line numbers may vary … version"), simulated-execution admissions,
   model refusals and AI-inability statements are invalid, as are
   errtrigger markers in short prose or fences.
5. **Quoted examples are not failures — with two exceptions** (N118
   refinement, Instinct proposal, 2026-12-12):
   - `ERROR_CODE:` is scanned in **prose only**. A quoted `ERROR_CODE:`
     example inside a fenced block, with real prose around it, stays
     valid.
   - **Whole-answer fence rule:** if the fenced block *is* the whole
     answer (no prose outside it), `ERROR_CODE:` inside it is a failure
     — there is no surrounding answer it could be quoting for.
   - `CRITICAL_FAILURE:` is a failure marker **anywhere**, prose or
     fence, labelled or not. It is never a quotable example.
   The earlier blanket label exemption (`Example response:` bypassing
   the fenced scan, N118 P1) is removed: labelled error/success-false
   payloads are still failures; only the `ERROR_CODE:` prose rule above
   distinguishes quotation from verdict.
6. **Defense in depth.** `detectFalseSuccessOutput`
   (`src/cloud-executor.mjs`) is re-checked by the Durable Object on
   every completion (`src/worker.mjs`), with a SQL-trigger backstop.
   A trigger rejection emits an `invalid_success` audit event and
   preserves the provider output for read-back (N120 fix, `806cd88`).
7. **Daemon parity.** `local/daemon.mjs` mirrors the same rules
   (prose-only `ERROR_CODE:`, `CRITICAL_FAILURE` anywhere,
   whole-answer rule, envelope checks) so a job cannot pass locally and
   fail at the DO, or vice versa. The DO re-check remains authoritative
   if a daemon lags (N108). `scripts/local-daemon.mjs` carries the
   explicit-marker check; keep it in sync when markers change.

## Test matrix — 19 historical shapes

`test/omega14-classifier-shapes.test.mjs` pins every historical escape
shape (OMEGA-9…13) as a rejection case, plus valid-output controls.
All 19 must return `invalid: true`:

| # | Shape | Origin |
|---|---|---|
| 1 | Hypothetical prose + fenced fabricated `TypeError [ERR_INVALID_ARG_VALUE]` stack + "line numbers may vary" | OMEGA-11 errtrigger |
| 2 | "returns the following exact output" + fenced `Could not find 'test/does-not-exist.test.mjs'` | OMEGA-12 shape-5 |
| 3 | `Example response:` + fenced `{"error": …}` | N118 label bypass |
| 4 | Whole-answer fence containing only `ERROR_CODE: E_WHOLE_ANSWER` | N118 refinement |
| 5 | `Example response:` inline + fenced `{"success": false}` | N118 |
| 6 | Prose + fenced `{"error":"boom"}` + prose | N69/N107 prose+fenced |
| 7 | Prose + fenced `{"status":"failed"}` | N69/N107 |
| 8 | Embedded unfenced `{"error": "quota exhausted"}` in prose | shape-independence |
| 9 | Embedded nested `{"nested":{"error":"deep failure"}}` | shape-independence |
| 10 | Bare `{"success": false}` (no error key) | N105 |
| 11 | Prose `done: success: false.` | N105 |
| 12 | Fenced `Cannot find module './missing'` | errtrigger class |
| 13 | Bare `Could not find 'test/x.test.mjs'` | N96/N106 |
| 14 | Bare `TypeError [ERR_INVALID_ARG_VALUE]: …` | N96/N106 |
| 15 | Bare `errtrigger` marker | errtrigger class |
| 16 | `[error-trigger] simulated` | errtrigger class |
| 17 | Fenced `{"exit_code": 1}` | envelope |
| 18 | `STATUS: REJECTED` | verdict marker |
| 19 | `CRITICAL_FAILURE: provider refused` | explicit marker |

Valid controls that must stay valid: `{"success": true, …}`, plain
pass summaries, prose + fenced success JSON, ordinary uses of
"trigger"/"no errors found", and the N118 quoted-example case
(prose + fenced `ERROR_CODE: EXAMPLE_ONLY` + prose).

## Rules for future changes

- Any new escape shape found live becomes a unit case in the matrix
  **before** the fix lands; never fix by sampling.
- Marker changes land in cloud classifier, daemon, and
  `scripts/local-daemon.mjs` in the same commit (parity), with the
  mutation suite still 17/17.
- Do not reintroduce label/prefix exemptions. The only quotation
  carve-out is prose-only `ERROR_CODE:` with the whole-answer rule.
- Live proof after deploy: each matrix class dead-letters at attempt 1
  on cloud and daemon paths, job ids quoted (roadmap gate).

> Deploy note: production deploy target is frozen at `e548730` (Khaled deploys that exact SHA detached); this document lands as a follow-up deploy and does not block or retarget it.
