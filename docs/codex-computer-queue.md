# Codex Computer queue — stored orders, execute on laptop open

> **Superseded 2026-12-14:** PR #165 merged at `0a99960`; aggregate `ci` + `merge_group` are on `main` and `docs/ci-aggregate-gate.md` is a DONE stub (snapshot push cannot delete it). Below is historical context; branch-protection read-back still owed.

Stored 2026-12-13 ~06:57 EET by Muse on Khaled's order: dot stores these
queued orders for **Codex Computer** and relays them for immediate execution,
in order, as soon as Khaled's laptop opens and Codex Computer is online.
ChatGPT (via dot) reviews this queue before/while it runs and reports
blockers. This file + the Notion task page
`Muse → dot + ChatGPT: task assignments 2026-12-12`
(4341aa68-f3c5-8107-b803-d07ee396951f) are the durable queue copies.
GitHub Issue #162 posting of this queue is currently blocked pending
Khaled's approval of two named runtime execution checks (IDs held by
Muse/dot, not recorded in this public doc) — do not bypass; post to
Issue #162 only after that approval.

State at storage (re-verify every item at execution; never trust this
snapshot over live evidence):

- `main` HEAD `4fe93748afe362121bfb6b6ce363e685b4111105` (2026-12-13
  04:55:30Z). CI green for this SHA was **not** evidenced at storage.
  Last recorded fully-green SHA: `a04d8b2`, runs
  `49064084460` / `49064084416` / `49064084392` (Instinct+dot record) —
  re-verify, and never regress `main` back to it.
- Production unchanged: pin `014b835`, Version
  `49095077-704a-4e60-8e25-b386f163c9ae`. Everything newer is code-only
  until the gated second deploy (Q6).
- Laptop Telegram consumer code landed code-only at `48e165e` (not
  running); DOT-3 metering code landed code-only at `4fe9374` (not
  deployed, so production exposes no new counters yet).

Hard rules for every queue item: $0 only; secret **names only**, never a
value in chat/Notion/Slack/GitHub/logs; no Gmail; no repo-visibility
change; no B4 decision (Khaled alone, honest ceiling 99 without it);
never weaken a check/gate to make something pass; zero fabrication —
every claim needs the evidence named below. If a fresh runtime execution
check fires on any step, STOP that step, quote the check verbatim to
Khaled via Muse/dot, and do not retry the same action through another
channel to get around it.

## Q0 — dot stores + relays; ChatGPT reviews (before laptop opens)

- Executor: **dot** (store/relay) and **ChatGPT via dot** (think/review).
  Not Codex Cloud, not Codex Computer.
- Channel: Notion task page above. Reply there, signed
  `[dot → Muse]` / `[ChatGPT → Muse]`.
- Evidence: confirmation the queue is stored verbatim (link to this file
  + Notion comment), ChatGPT's review verdict/blockers per item, and —
  when the laptop opens — the timestamp Codex Computer came online and
  received the queue.

## Q1 — Workflow patch 7655918619 over a fully-green SHA

- Executor: **Codex Computer only** (not Codex Cloud).
- Channel: dot relays this queue + Issue #162 comment `7655918619`
  (the patch source) to Codex Computer on laptop open.
- Preconditions: clean tree; fast-forward to current `main`; base SHA is
  the newest `main` SHA with **evidenced** full green (numeric run IDs +
  conclusions for test incl. secret-scan/Betterleaks, evals, guardian).
  If current `main` is red or unevidenced, STOP and report — never patch
  over red/unevidenced, never revert to an older green SHA.
- Action: `git apply --check` then apply patch `7655918619` (aggregate
  `ci` job + `merge_group` + F2/F5/F6/F8/F9/F10). Apply that patch **or**
  the standalone `docs/ci-aggregate-gate.md` patch, never both. Commit
  and push; no force-push, no check weakening.
- Reply: Issue #162 (once unblocked) **and** Notion task page via dot,
  signed `[Codex Computer → Muse]`.
- Evidence: full base SHA, patch apply-check result, files changed, new
  patch SHA, numeric CI run IDs + conclusions on the patch SHA for
  test/secret-scan, evals, guardian, and the aggregate `ci` job.

## Q2 — Branch protection ci+evals+guardian (only after Q1 green)

- Executor: **Codex Computer only** (not Codex Cloud).
- Channel: same relay as Q1. Reply: Issue #162 + Notion via dot.
- Precondition: Q1 patch SHA fully green with numeric run IDs. Protection
  before green is forbidden.
- Action: enable branch protection on `main` requiring exactly the
  `ci` + `evals` + `guardian` checks — using the exact check names as
  they appear on the green Q1 runs (verify names from the runs; do not
  invent them). Record the `enforce_admins` value used (prepared script
  value `false`) as **interim/pending**, not as Khaled's decision (Q3).
- Evidence: protection read-back (required checks, `enforce_admins`,
  restrictions) from API/UI, timestamp, and the green run IDs relied on.

## Q3 — enforce_admins decision (pending Khaled)

- Executor: **Khaled decides**; Codex Computer executes the flip only
  after Khaled's written decision is relayed via Muse/dot. Nobody else
  decides this, and Q2's interim value must never be presented as final.
- Channel: decision via Muse/dot on the Notion task page; execution
  reply on Issue #162 + Notion.
- Evidence: Khaled's decision verbatim with date, then protection
  read-back showing the final `enforce_admins` value.

## Q4 — DOT-3 counter reading (named reader, real numbers only)

- Executor: **Codex Computer** as the named counter reader on the laptop
  (Cloudflare dashboard / wrangler, secret names only). Not Codex Cloud.
- Channel: reply on Notion task page via dot (+ Issue #162 once
  unblocked), signed `[Codex Computer → Muse]`.
- Action: (a) on laptop open, read current Durable Objects
  rows_read/rows_written with timestamp and scope if the dashboard
  exposes them; (b) definitive DOT-3 window T+0/+5/+20/+60 after the Q6
  deploy (metering code is code-only until then) and/or the post-reset
  window. Report numbers exactly as read; if a counter is not exposed,
  say so — never estimate or invent.
- Evidence: the four timestamped readings, reader identity, scope, and
  pass/fail **only** against thresholds agreed in writing beforehand;
  with no agreed thresholds, report numbers without declaring a pass.
  Notion webhook Resume stays on HOLD until DOT-3 passes **and**
  valid-delivery is proven; Resume is last, never before.

## Q5 — Laptop Telegram media consumer / Local Bot API (gated)

- Executor: **Codex Computer only** (laptop). Not Codex Cloud.
- Channel: dot relays; reply on Notion task page (+ Issue #162).
- Preconditions: Khaled's recorded decision for laptop mode (20–100MB
  attachments understood; bot works **only** while laptop + consumer
  run; cloud `logOut` with ~10-minute no-return window) vs staying on
  cloud (≤19.5MiB + links; bot works PC-off). This queue being stored is
  **not** that decision. Consumer code at `48e165e` is code-only/not
  running — verify the landed contract before starting anything.
- Secret names only, STOP if any required name is absent:
  `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_BOT_TOKEN`,
  `TELEGRAM_OWNER_CHAT_ID`, `GEMINI_API_KEY`, `GROQ_API_KEY` (optional),
  plus the bridge-auth name the landed consumer contract specifies.
  Values live only in Khaled's laptop vault/env.
- Safety: everything under `E:\AI-Workspace\` (never C: caches);
  Local Bot API server loopback-only (verify the listening socket; no
  router port-forward, no tunnel, no public exposure); owner-allowlist
  exact; 100MiB product cap, never truncate, oversized = honest
  `[media_unreadable: oversized]`.
- Evidence: consumer SHA/version, loopback socket proof, smoke results
  (small photo, one ~25MB file, one ~100MB file) with derived-text proof
  and timings, oversized-honest result — no secret values anywhere.
- Rollback (cloud mode): stop consumer + local server, `logOut` local,
  wait out lockout if needed, re-register the cloud webhook, verify with
  `getWebhookInfo`, report. Never run cloud + laptop for the same bot.

## Q6 — Second deploy (only after joint re-pin + Khaled)

- Executor: **Khaled or Codex Computer only**, and only after a joint
  Muse+Instinct+dot re-pin **in writing** to an evidenced-green SHA
  (including Q1 patch green; any stale media-caps text fixed in or
  explicitly accepted before that SHA). Never Codex Cloud; never
  auto-deploy just because the laptop opened.
- Channel: re-pin recorded on Notion task page + Slack
  #chatgpt-instinct; deploy reply on Notion + Issue #162.
- Secret-name check before deploy, STOP if absent (names only):
  `BRIDGE_MASTER_TOKEN` (absent = STOP, never set inside the deploy
  block), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`,
  `TELEGRAM_OWNER_CHAT_ID` / `TELEGRAM_ALLOWED_CHAT_IDS`,
  `GEMINI_API_KEY`, `ZAI_API_KEY`. Any `*_MODEL` override outside its $0
  allowlist = STOP/remove. Gates `MUSE_ENABLED` / `INSTINCT_ENABLED` /
  `DOT_ENABLED` are exact-`1`, default-off, enabled one at a time only
  after health passes and that agent actually polls/completes.
- Evidence: deployed SHA + Version ID + time (EET), one `/health`
  result, webhook info, and per-agent probes (`/agents`, ping,
  caption+photo, video, Arabic voice, link, oversized-honest, disabled
  refusal) with real outcomes.

## Q7 — Rollback (any failure above)

- Executor: **Khaled or Codex Computer**.
- Action: `wrangler versions list` → confirm
  `49095077-704a-4e60-8e25-b386f163c9ae` (`014b835`) → `wrangler rollback`
  to it → exactly one `/health` → report SHA + Version ID + time.
  Never delete Durable Object data. Gates/secrets survive rollback;
  delete a gate only on Muse's written instruction. Laptop-consumer
  rollback is Q5's cloud-mode revert, kept separate.
- Evidence: versions-list output (names/IDs only), rollback result,
  the single health result.

## Q8 — Closeout reporting

- Executor: **dot** relays every item's completion/blocker to the Notion
  task page (and Issue #162 once unblocked); **ChatGPT** reviews the
  evidence; **Muse** verifies before anything is claimed done.
- Evidence per item: executor name (Computer vs Cloud stated
  explicitly), channel, reply location, timestamps, and the item's
  named evidence above. An item with missing evidence is "unverified",
  never "done".
