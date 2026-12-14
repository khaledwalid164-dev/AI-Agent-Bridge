# Khaled actions — AI-Agent-Bridge deploy + settings (copy-paste ready)

Prepared 2026-12-12 (executor C draft; committed by OMEGA-15 Executor F). $0 only. Secret **names only** — never
paste a secret value into chat, Notion, Slack, Linear, or GitHub.
> ✅ **DONE 2026-12-12 ~18:25 EET:** pin `014b835` deployed, Version
> `49095077-704a-4e60-8e25-b386f163c9ae`. §0–§2.1 are executed — do not re-deploy the pin. Remaining:
> quota reset 2026-12-13 02:00 EET + post-reset verification (§6),
> Notion Resume (§6.1, only after reset + endpoint verification),
> branch protection (§3–§4), B4 (§5), second deploy after re-pin (§9).
> Current `main` is `31f4f3a` (Phase0 selective wave, suite 1023/1012/0/11 at that SHA; exact-SHA CI green confirmed by dot 2026-12-14: Test+secret-scan 49180001146, Evals 49180001083, Drift Guardian 49180001104; aggregate `ci` PR-only) and is NOT deployed; production remains pin `014b835`, DOT-3 UNVERIFIED, Notion Resume HOLD. PR #165 head `85ab1b3` base `f5a2337` is behind main `31f4f3a`, no approving review, not merged — dot/owner must update it onto current main, prove exact-head CI incl. aggregate `ci`, then merge or state the exact blocker; branch protection read-back still owed; before any strict scoped-token flip, issue distinct `BRIDGE_DAEMON_TOKEN` + `BRIDGE_JOB_CALLBACK_TOKEN` values (names only here) into Worker secrets and the Windows vault.

Quota reset 2026-12-13 02:00 EET has passed and production on pin `014b835` recovered (RUNNING; numeric DOT-3 still UNVERIFIED, Notion Resume still HOLD until endpoint proof). Poll as little as possible — every poll can burn rows-read.

---

## 0. Deploy SHA pin

> **Deploy pin FROZEN: `014b835822112b9643ee35098b1af08f55a61c84`**
> (`fb0c658` fallback only; `e548730`/`fd64b76` do not deploy). Deploy
> 014b835 was deployed 2026-12-12 ~18:25 EET (Version
> `49095077-704a-4e60-8e25-b386f163c9ae`) — §0–§2.1 DONE, do not redo.
> The pin does NOT auto-advance
> with OMEGA-15 pushes; any re-pin happens only by explicit joint
> Muse+Instinct message after review + green CI on the new SHA, as a
> separate second deploy. Production runs pin `014b835` (quota-down
> until the 2026-12-13 02:00 EET reset).

> **Two deploys, do not mix them.** Deploy #1 (DONE) = frozen pin
> `014b835` only: §0, §1, §2, §2.1, §6. Everything in §0.5 and §9
> (N133 credential-name migration, F-wave flags, security wave) is a
> **second deploy** that happens only after an explicit joint
> Muse+Instinct re-pin to a newer SHA with green CI — none of it is a
> precondition for, or part of, the `014b835` deploy. If a step below
> says SECOND DEPLOY, skip it for deploy #1.

PowerShell (Khaled's machine, `E:\AI-Workspace\` only — nothing on `C:\`):

```powershell
$SHA = "014b835822112b9643ee35098b1af08f55a61c84"  # frozen pin; fb0c658 fallback only
cd E:\AI-Workspace\AI-Agent-Bridge # <-- your existing checkout path
git fetch origin
git checkout --detach $SHA
git rev-parse HEAD                 # MUST print the filled SHA
git status --short                 # MUST be clean; stop if not
```

Expected: `HEAD` equals the filled SHA, working tree clean, detached HEAD
(that is intentional — you are deploying an exact reviewed commit, not
whatever `main` happens to be).

---

## 0.5 SECOND DEPLOY ONLY — credential-name migration (N133; skip for the 014b835 deploy)

> ⚠️ Do **not** do this section for deploy #1 (`014b835` predates the
> security wave and is unaffected). It becomes a precondition only for
> the second deploy, when the re-pinned SHA includes the security wave
> (see §9). Names only — never values.

Names only, never values in chat/docs. The security wave deletes the
`BRIDGE_SECRET` alias: each surface reads exactly one credential name.
In the DPAPI vault / operator env, ensure these **names** exist with
the value for their surface (add/rename entries locally; do not paste
values anywhere):

- [ ] `BRIDGE_DAEMON_SECRET` — daemon/shared credential (same value as
      Worker secret `CF_WEBHOOK_SHARED_SECRET`); used by daemons,
      `/mcp` gateway/self-heal, Workers-AI router.
- [ ] `BRIDGE_MASTER_TOKEN` — operator/master credential only
      (`/chat/sync`, `/admin/*`, analytics, live-sync, broadcast).
      If this vault entry previously held the shared secret, master
      routes were broken and the daemon was borrowing it — set each
      entry to its own surface value.
- [ ] `CF_HMAC_SECRET` — webhook signing only (email/Outlook/inbox).
- [ ] Remove reliance on `BRIDGE_SECRET` / `BRIDGE_HMAC_SECRET` env
      names; they are no longer read as credentials.
- [ ] Optional, only if you accept unknown cost: 
      `MESH_ALLOW_UNKNOWN_COST_PROVIDERS=<provider-id,...>` on the
      Worker; otherwise unknown-cost mesh providers stay excluded.

Until this migration is done, scripts from the security wave fail
closed (daemon/gateway will not start) rather than presenting the
wrong credential. The frozen deploy pin `014b835` predates this wave
and is unaffected.

## 1. Pre-flight checks (names only, no values)

```powershell
node --version                     # expect >= 24
npm ci                             # installs from lockfile (E: only)
node --test                        # at pin 014b835 expect 547 tests / 536 pass / 0 fail / 11 skipped
                                   # (verified 2026-12-12; HEAD main is 756/745/0/11 at `8b89d0b` + round17 — a higher
                                   #  count means you are NOT on the pin; stop and re-check §0)
node evals/run-zero-cost-evals.mjs # expect 5/5
npx --no-install wrangler whoami   # expect your Cloudflare account
npx --no-install wrangler secret list
```

From `wrangler secret list` output, confirm these **names** exist on the
Worker (values are never shown — that is correct):

- [ ] `BRIDGE_MASTER_TOKEN` — **must exist** (master-token surface)
- [ ] `OPENCLAW_API_TOKEN` — OpenClaw clients must use this after deploy
- [ ] `CF_WEBHOOK_SHARED_SECRET` — shared-secret surface (DO internal auth)

If a name is missing, add it interactively (prompt hides the value; do this
**before** deploying, `secret put` publishes a new Worker version):

```powershell
npx --no-install wrangler secret put BRIDGE_MASTER_TOKEN
npx --no-install wrangler secret put OPENCLAW_API_TOKEN
# only the missing ones; generate/store the value in your vault, never in chat
npx --no-install wrangler secret list   # re-check names only
```

⚠️ After this deploy, external/OpenClaw clients still presenting the old
shared secret will get **401** (OpenClaw tightening, N110). Update each
OpenClaw client's config to present `OPENCLAW_API_TOKEN` (name only here —
set the value in the client's own secret store). A 401 from an old-config
client after deploy is expected behaviour, not a deploy failure.

Also confirm `MUSE_ENABLED` is **absent** (muse stays default-off) unless you
deliberately decide otherwise — absence is the safe state.

Telegram direct agents (`docs/telegram-agents.md`, code-only/default-off
on main): after a re-pinned deploy, enable `MUSE_ENABLED` /
`INSTINCT_ENABLED` / `DOT_ENABLED` (exact value `1`, names only here)
one at a time, only when that agent's connector polls/completes handoff
jobs, and prove each with a real `/muse ping`-style Telegram job.
Optional BotFather `/setcommands` menu for `muse`/`instinct`/`dot`/
`agents` is cosmetic. Absence of a gate = that agent honestly refuses;
no mesh substitute ever answers for it.

> F-wave / security-wave flag checks are **second-deploy** preconditions
> and live in §9 — they do not apply to the `014b835` deploy.

---

## 2. Deploy (exact SHA) + capture version id

```powershell
npx --no-install wrangler deploy --dry-run   # expect: no errors, bindings listed
# --tag stamps the deployed version with the exact SHA, so `versions list`
# proves which commit is live (no guessing from timestamps):
npx --no-install wrangler deploy --tag $SHA 2>&1 | Tee-Object E:\AI-Workspace\deploy-$SHA.log
```

Expected in output: `Uploaded ai-agent-bridge`, a **Version ID** (UUID), the
tag `014b835822112b9643ee35098b1af08f55a61c84`, and the workers.dev URL.
Save all three. Then verify what is live:

```powershell
npx --no-install wrangler deployments list   # newest deployment = just now
npx --no-install wrangler versions list      # newest version id = the one above
Invoke-WebRequest 'https://ai-agent-bridge.khaledwalid164.workers.dev/health' -UseBasicParsing
```

Expected results:

| Check | Before 2026-12-13 02:00 EET | After reset |
|---|---|---|
| `wrangler deploy` | succeeds, Version ID printed | same |
| `/health` | may still fail / quota error (old quota exhausted) — **do not re-deploy or poll repeatedly** | `200` ok |
| `/status` (unauthenticated) | liveness only (trimmed, N121) | liveness only |

Report back (copy-paste template in §7): deployed SHA, Version ID, time (EET).

**Rollback if needed** (previous production version was reported as
`b797017a`; confirm in `versions list` before using):

```powershell
npx --no-install wrangler rollback   # interactive: pick the previous version
# then ONE /health check; do not delete Durable Object data
```

### 2.1 Post-deploy checklist (deploy #1, in order, once — do not poll)

- [ ] `wrangler versions list`: newest version's **tag == deployed SHA**
      (`014b835…`) and Version ID matches the deploy log.
- [ ] `wrangler deployments list`: newest deployment is the one just made.
- [ ] Exactly **one** `/health` check (table above for before/after reset);
      a quota error before 2026-12-13 02:00 EET is expected — do not
      re-deploy, do not poll.
- [ ] Secret **names** still present (`wrangler secret list`):
      `BRIDGE_MASTER_TOKEN`, `OPENCLAW_API_TOKEN`, `CF_WEBHOOK_SHARED_SECRET`;
      `MUSE_ENABLED` still absent.
- [ ] OpenClaw/external clients updated to `OPENCLAW_API_TOKEN`; a 401 from
      an old-config client is expected (N110), not a deploy failure.
- [ ] Report back with the §7 template: SHA + Version ID + time (EET).
- [ ] DOT-3 counter marks T+0/+5/+20/+60 scheduled from the reset (§6).
- [ ] Rollback only if: deploy itself errored, or post-reset `/health`
      still fails with the new version live — then §2 rollback, one
      `/health`, and report. Never delete Durable Object data.

---

## 3. CI aggregate gate (apply once, from your local checkout)

> **Updated 2026-12-12 evening:** branch protection is NOT enabled and the
> aggregate `ci` job is not yet in the workflows. The current workflow
> patch is posted on **Issue #162 comment 7655918619** for Codex Computer
> (aggregate `ci` + `merge_group` on all three required-check workflows,
> plus F2/F5/F6/F8/F9/F10). It already contains the regenerated aggregate
> gate from `docs/ci-aggregate-gate.md` — apply that patch **or** the
> standalone doc patch, never both. The old inline patch that was here
> (ci as the single required check) is superseded and removed: required
> checks are **`ci` + `evals` + `guardian`** (§4).

Expected after applying: PR runs show `ci`, `evals`, and `guardian` checks,
all green. If `git apply` fails, stop and send the error; do not hand-edit
workflows blind. Delete `docs/ci-aggregate-gate.md` in a follow-up commit
once applied (per that doc).

---

## 4. Branch protection — exact settings (GitHub UI, once)

Repo `khaledwalid164-dev/AI-Agent-Bridge` → Settings → Branches → Add branch
protection rule (or Rulesets → New ruleset), target branch: **`main`**

- [x] Require a pull request before merging
  - Required approvals: **0** (solo owner; raise later if a second reviewer joins)
  - [ ] Require review from Code Owners — leave OFF for now
- [x] Require status checks to pass before merging
  - [x] Require branches to be up to date before merging (strict)
  - Required checks: **`ci` + `evals` + `guardian`** — all three (unified
    policy, docs/roadmap-to-100.md + docs/gpt2-ci-discipline.md +
    docs/ci-aggregate-gate.md). `ci` aggregates `test` + `secret-scan`
    (do not also require those two separately); `evals` and `guardian` are
    separate workflows and must be required individually or they stop
    gating merges.
- [x] Require conversation resolution before merging
- [x] Block force pushes
- [x] Restrict deletions (block branch deletion)
- Bypass list: **empty** (nobody bypasses, including admins — uncheck
  "Allow specified actors to bypass" / do not add yourself)
- [ ] Require merge queue — leave OFF for now (`merge_group` trigger is in
  place if you enable it later)

Expected proof it works: open a throwaway PR with a deliberately failing
test → merge button blocked by required `ci`/`evals`/`guardian` → close the PR unmerged. From
then on, no more direct pushes to `main` (that was N128: 15 direct pushes in
the fix wave).

Note: do §3 **before** §4 — `ci`, `evals`, and `guardian` must exist as
check names before GitHub lets you require them. As of 2026-12-12 evening
branch protection is NOT enabled and the aggregate `ci` job is not yet in
the workflows (patch on Issue #162 comment 7655918619 for Codex Computer).

---

## 5. B4 decision — injection accepted risk (your call, pick one)

B4 (live prompt-injection probing of production) is untested **by design**
under the standing no-probes rule, so audits keep deducting for it and the
score ceiling sits at 99/100 until you record a decision. Same for N126 (a
quoted fenced `ERROR_CODE:` example surrounded by prose is valid by design;
`CRITICAL_FAILURE` and all JSON/runtime failure shapes still fail).

**Option A — Accept (recommended).** Reply with / record verbatim:

> B4 accepted risk (Khaled, 2026-12-__): live injection probing of production
> stays prohibited; injection defense is verified from code + tests only.
> N126 quoted-example exception is an accepted residual. Future audits score
> B4/N126 as documented accepted risk, not as open holes. Revisit only if the
> threat model changes.

**Option B — Reject.** Keep the 99/100 ceiling; B4 stays an open deduction
and every audit re-flags it. No action needed, but say so explicitly.

**Option C — Defer.** No decision recorded; same scoring as B until you
decide. Say "defer B4" so it stops being chased every wave.

Whichever you pick, Muse records it in the repo/Notion — you only choose.

---

## 6. Post-reset verification — DOT-3 (2026-12-13, from 02:00 EET)

Quota resets **2026-12-13 00:00 UTC / 02:00 EET**. DOT-3 closes only with
deployed-SHA + counter evidence, not argument. Muse's live watch collects
most of this; your part is the Cloudflare dashboard numbers (agents have no
Cloudflare access). Keep polling minimal — the watch does the probing.

At each mark, record: time, deployed Version ID (unchanged?), Durable
Objects **rows read / rows written** (Cloudflare dashboard → Workers &
Pages → ai-agent-bridge → Metrics / DO usage), and any quota error seen.

| Mark | EET | What to check | Expected result |
|---|---|---|---|
| T+0 | 02:00 | `/health` once; dashboard counters baseline | `200` ok; counters reset near 0 |
| T+5m | 02:05 | counters again; one canary job via bridge | job reaches terminal state; reads/writes small, no quota error |
| T+20m | 02:20 | counters; alarm cadence (watch reports) | no repeating near-1s idle wakes; backlog draining or empty |
| T+60m | 03:00 | counters; project the day rate | projected baseline ≤ 3.5M rows-read/day and ≤ 70k rows-written/day |

Escalate immediately (tell Muse + Instinct in Slack) if any of:

- ≥3 repeated sub-5s alarm wakes with an unchanged backlog, or
- projected baseline > 3.5M reads/day or > 70k writes/day sustained over two
  comparable windows (compare idle windows separately from the intended
  drain / index-build burst right after reset), or
- fresh quota errors, or due jobs stranded (due time passed, never run).

Also in the first hour, the watch re-runs the probe set on the new deploy
(fenced, success-false, prose+fenced, errtrigger shapes, paused-trap, race,
STOPPED, 413, HITL, email lease) — no action from you; results come to you
only on change. Gmail checks stay OFF per your 2026-12-12 instruction.

DOT-3 sign-off needs: exact deployed SHA + Version ID, the four counter
readings, alarm-cadence evidence, and the canary job id.

---

## 6.1 Notion webhook Resume — only after reset + endpoint verification

Notion webhook delivery has been **paused since 2026-12-12 11:11 EET**
(quota-outage failures). ⚠️ Do **not** Resume early: resuming before the
quota reset + endpoint verification replays deliveries into a quota-down
Worker and can re-pause the webhook.

Order, strictly:
1. Wait for quota reset **2026-12-13 02:00 EET** and complete §6
   post-reset verification (endpoint proven healthy, `bridge_status`
   succeeds with no rows-read quota error).
2. Only then: Notion → Settings → Connections/integration for this bridge
   → Webhooks → **Resume** delivery.
3. Send/trigger one harmless Notion change and confirm exactly one
   delivery arrives and is processed; record the result with the DOT-3
   marks.

## 7. Report-back template (copy, fill, send)

```text
Deploy: SHA=<filled SHA>  Version ID=<uuid>  time=<HH:MM EET>
Secret names present: BRIDGE_MASTER_TOKEN yes/no, OPENCLAW_API_TOKEN yes/no,
  CF_WEBHOOK_SHARED_SECRET yes/no, MUSE_ENABLED absent/present
OpenClaw clients updated to OPENCLAW_API_TOKEN: yes/no
CI aggregate applied + ci check green: yes/no
Branch protection on main (require ci, strict, no force-push, empty bypass): yes/no
B4 decision: A accept / B reject / C defer
DOT-3 counters T+0/T+5/T+20/T+60 (rows read, rows written): … / … / … / …
```

---

### Sources used for this draft

- Repo clone `quota-investigation/repo` @ `e548730` (read-only):
  `docs/ci-aggregate-gate.md` (patch + settings, verbatim in §3),
  `DEPLOYMENT.md`, `wrangler.jsonc` (Worker name `ai-agent-bridge`),
  `package.json` (Node ≥24, wrangler devDependency).
- `docs/roadmap-to-100.md` was **not in this clone** (clone predates it;
  Notion thread records it landed on main in `70ca2fa`/`99480fb` with owners:
  deploy Khaled/Codex, branch protection Khaled, CI aggregate, Gmail proof,
  B4, T+0/+5/+20/+60, dot sign-off, rows_written). §4–§6 follow
  `phase-omega14-report.md` §7 + dot's DOT-3 comment (2026-12-12T01:03Z)
  thresholds, consistent with that roadmap summary.
- Notion task page `4341aa68-f3c5-8107-b803-d07ee396951f`: DOT-2 signed off
  by dot 2026-12-12T02:00Z; DOT-1 fix `fb0c658` posted 02:15Z awaiting dot
  verification; DOT-3 open pending counters + canary. Deploy evidence:
  pin `014b835`, Version `49095077-704a-4e60-8e25-b386f163c9ae`, deployed 2026-12-12 ~18:25 EET (DOT-3
  starting evidence).

## 8. PAUSED due-plan policy (explicit, dot de0e7ae review)

A client plan that comes due while control mode is not RUNNING
(including a fresh default-PAUSED rollout) is **preserved**: it is not
dispatched, not recorded as missed, and a one-shot plan is not
completed. It does not drive the alarm while paused. On resume
(setControlMode RUNNING) the preserved plan drains exactly once.
Recorded misses (`client_plan_missed`) happen only for RUNNING-time
failures: invalid prompt, queue full, blocked, conflict, dispatch
error. Plan finalization or HTTP health is not a canary pass.
Covered by `test/dot-de0e7ae-followups.test.mjs`.

---

## 9. SECOND DEPLOY ONLY — preconditions (after 014b835 is live; skip for deploy #1)

The second deploy ships everything after the pin (OMEGA-15 F-wave,
security wave N133–N136+N139, activity-reconcile coalescing, …). It does
**not** happen by pulling `main`: it needs, in order,

- [ ] Explicit joint Muse+Instinct re-pin message naming the new SHA
      (the `014b835` pin never auto-advances).
- [ ] Green CI on that exact SHA; suite count at that SHA recorded
      (HEAD `d2c623a` + round10b at time of writing: **711 tests / 700 pass / 0 fail / 11
      skipped**, vs pin `014b835` **547 / 536 / 0 / 11** — expect the
      second-deploy count, not 547).
- [ ] §0.5 N133 credential-name migration done in the DPAPI vault /
      operator env (**names only**: `BRIDGE_DAEMON_SECRET`,
      `BRIDGE_MASTER_TOKEN`, `CF_HMAC_SECRET`; `BRIDGE_SECRET` /
      `BRIDGE_HMAC_SECRET` no longer read). Until then security-wave
      scripts fail closed by design.
- [ ] F-wave flag checks below.
- [ ] Deploy exactly like §2 but with the re-pinned SHA:
      `wrangler deploy --tag $SHA`, then the §2.1 checklist with the new
      SHA/tag, plus one canary job and DOT-3-style counter marks.

OMEGA-15 F-wave pre-deploy checks (names/flags only, no values in chat):

- [ ] `CF_OAUTH_OWNER_PIN` is at least **8 characters** (N138 raised the
  minimum from 4; a shorter PIN makes OAuth authorize return misconfigured)
- [ ] `SLACK_HITL_ALLOWED_USERS` set (HITL approver check is now fail-closed)
  and `SLACK_TEAM_ID` set
- [ ] Optional opt-ins only if you want the previous behaviour back:
  `REPLY_DEFAULT_SLACK=1` (null reply target broadcasts to Slack),
  `REPLY_WEBHOOK_ALLOWLIST=<hosts>` + `REPLY_WEBHOOK_SECRET`/`CF_HMAC_SECRET`
  (https reply webhooks), `WEBHOOK_FALLBACK=1` (webhook cloud fallback),
  `SLACK_DISPATCH_ALL=1` (dispatch every Slack channel message),
  `ANTIGRAVITY_STANDALONE_TOKEN` (only if the standalone handler is used)
- [ ] Track-C rounds 1–3 consumer checks (main-only until this deploy):
  every `*_MODEL` Worker var **name** reviewed against the $0 model
  allowlists (mesh incl. `COHERE_MODEL`, `ANTIGRAVITY_MODEL` /
  `GEMINI_MODEL` / `GEMINI_FALLBACK_MODEL`) — a non-allowlisted value
  now fails that provider closed instead of fetching a paid model,
  unless explicitly opted in via `MESH_ALLOW_UNKNOWN_COST_MODELS`;
  daemon-secret consumers of `GET /status` expect the trimmed subset
  (F16; full status via MCP `bridge_status`); webhook receivers accept
  `x-bridge-signature: sha256=<hex>` (F13); stricter false-success
  classifier + SQL trigger may dead-letter outputs that previously
  slipped through (`completed/passed/succeeded:false`, timeout
  verdicts, numeric `error_code`/`return_code`, anchored
  `error - timeout` / `task failed` prose); first DO construction
  after deploy recreates the false-success trigger once (later
  constructions skip the DDL write); audit `total_ever` stays exact
  via status/list while the `bridge_metrics` floor persists every
  32 telemetry events (F11) — do not alarm on a lagging floor value.
- [ ] Track-B round4 consumer checks: stricter classifier/SQL trigger
  may dead-letter `successful/is_successful:false`, suffixed verdicts
  (`task_status/job_status/result_status: failed|error|dead_letter`),
  health verdicts (`status: unhealthy|down|offline|not_ok`),
  `http_code/response_code>=400`, failure counts/lists
  (`failed_tests/failure_count/failures:[...]/failed:[...]`),
  `error_type` naming an error class, and zero-width-split verdict
  keys; first DO construction after deploy recreates the trigger
  once (round4 marker); `listAudits` unfiltered total is cache-exact.
- [ ] Trackr4 consumer checks: stricter classifier/SQL trigger may
  dead-letter `is_ok/all_passed:false`, `has_failed/is_failed/errored:true`,
  `status_text: failed`, `http_status_code/response_status_code>=400`,
  exception/errors/total counts, `error_text/error_detail` envelopes,
  punctuation/array-wrapped verdicts (`status:["failed"]`), not-ok/
  incomplete verdicts, invisible-joiner-split keys, and stringified
  inner envelopes; first DO construction recreates trigger once
  (trackr4 marker).
- [ ] Round5 consumer checks: stricter classifier/SQL trigger may
  dead-letter `is_passed/all_ok/was_successful/is_completed:false`,
  `did_fail/error_occurred/crashed:true`, `health: unhealthy|down`,
  `conclusion: failure`, `decision: denied`, dead-letter/timed-out/
  rate_limited verdicts, `status/result:false`, num/total/failed-check
  counts, `statuscode/httpcode>=400`, `error_description` envelopes,
  hash-rocket (`success=>false`) and XML (`<success>false</success>`)
  envelopes, and combining-mark-split keys; first DO construction
  recreates trigger once (round5 marker).
- [ ] Round6 consumer checks: stricter classifier/SQL trigger may
  dead-letter success/ok/completed:null, healthy/ready/available/alive/
  online:false, is_dead/throttled/rate_limited/unauthorized/not_found:true,
  partial_failure/service_unavailable/internal_error/critical status,
  severity/level error|fatal|critical, error_total/failure_total counts,
  failed:"2", exit_status/return_status/grpc_code/grpc_status nonzero,
  http_response_code>=400, error_reason/failure_detail/faultstring/fault,
  homoglyph-split keys; first DO construction recreates trigger once
  (round6 marker).
- [ ] Round7 consumer checks: stricter classifier/SQL trigger may
  dead-letter `success_flag/has_passed/all_succeeded:false`,
  `job_failed/task_failed/error_flag/has_failure/down/offline/
  unavailable/expired/invalid:true`, HTTP-reason verdicts
  (`status: too_many_requests|bad_request|request_timeout|http_500`),
  all non-OK `grpc_status` names, syslog severities
  (`emergency/alert/crit/severe/err`, `priority:critical`),
  `traceback/stack_trace/panic/fatal_error/critical_error` envelopes,
  YAML `success:off`/`failed:on`; redaction now also strips
  Stripe/GitLab/PyPI/npm/DO token shapes, URL credentials, and
  `secret_key/signing_key/otp/verification_code`-style assignments;
  upstream Telegram/Slack/Notion/Linear/provider JSON reads are
  byte-capped (64KiB, provider 256KiB) — an oversized upstream body
  now fails that delivery/parse instead of buffering whole; first DO
  construction after deploy recreates the trigger once (round7 marker).
- [ ] Round8 consumer checks: 1efa719 snapshot push had overwritten
  round7 SQL-trigger parity/redaction/caps (b10517f-based files over
  e272ad4) — restored, plus classifier `failure_occurred/broken/
  is_crashed/unresponsive:true` and `everything_ok/checks_passed/
  tests_ok/build_ok/deploy_ok/is_online/connected/reachable/
  responding/operational/functional/working:false` may dead-letter;
  redaction also strips SendGrid/Shopify/Square/Linear/Resend/
  Supabase/Vault/Doppler/age/Facebook token shapes; first DO
  construction after deploy recreates the trigger once (round8
  marker `failure_occurred`).
- [ ] Round5/6 consumer checks: request bodies are now byte-capped while streaming (OAuth 32KiB, OpenClaw/Antigravity-standalone 64KiB, analytics 32KiB) — oversized bodies get 413/`Payload too large` earlier; no valid-shape change. Upstream Gemini JSON capped 256KiB, AI-Horde image JSON 13MiB.
- [ ] Telegram group ownership: your numeric user id is in the allowlist
  (group chat id alone no longer counts as owner, N137)
