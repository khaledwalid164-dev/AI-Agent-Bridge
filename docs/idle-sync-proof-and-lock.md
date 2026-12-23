# Idle sync recovery: lock safety, isolation, and proof boundaries

This branch (`fix/idle-sync-proof-and-lock-20261220`) contains code-only Worker/DO
changes (NOT deployed to production) plus local isolation, routing, MCP gating,
and verification updates. No credentials are printed or required by the
regression tests.

## Fixes & Security Controls

### Mutex & Hook Recovery
- **Interprocess file mutex:** never expires a live owner based on lock age.
  Reclaim only a positively dead PID, serialize reclamation with a `.reap`
  guard, and release only one's own token. Unreadable locks, PID-reuse
  ambiguity, and abandoned reaping guards fail closed. Windows
  permission/sharing races are bounded by the acquisition deadline. Do not
  force-remove a lock whose owner is unknown.
  - **`.reap` guard limitation:** the `.reap` guard file has no owner PID or
    expiry timestamp. If a reaper process is killed mid-reap, confirm no live
    reaper is running on the host before manually removing the stale `.reap`
    file so subsequent lock reclamation can proceed.
- **Codex hooks:** emit event-specific JSON for actual hook stdin, not plain
  text. `Stop` returns an empty valid response; `SessionStart` and `PreToolUse`
  supply context without granting permissions. Explicit lock conflicts still
  block. Human CLI and MCP behavior remain separate.
  - **`250ms` Codex stdin budget (`LIVE-UNPROVEN`):** the `250ms` stdin read
    budget has not yet been verified against a live Codex hook timing boundary.

### Router Attribution, Forwarding & Isolation
- **`local/bridge-router.mjs` & `scripts/bridge-router.mjs`:**
  - Fail-closed `selectProvidersForTarget` prevents unapproved provider
    substitutions.
  - `options.cwd` is forwarded through routing calls so trusted working
    directories are respected.
  - Canonical `antigravity` attribution (note: in write-capable runs, `agy`
    self-maps to canonical `antigravity`).
  - Headless Goose isolation: routed to `openai` / `http://127.0.0.1:3131` with
    `--quiet --max-turns 1` and DPAPI-sourced `FREELLMAPI_UNIFIED_KEY`.
  - Strict `isTrustedFreeLlmLoopbackUrl` (`new URL`-based) SSRF guard restricts
    loopback FreeLLMAPI requests to validated local loopback origins only.

### Dynamic MCP Gateway Controls (`scripts/mcp-dynamic-gateway.mjs`)
- **`hex`:** 5 read-only meeting tools, gated behind `BRIDGE_ALLOW_HEX_READ=1`.
- **`freefall`:** 3 read-only observation tools, gated behind
  `BRIDGE_ALLOW_FREEFALL_OBSERVE=1`. Screenshots are stripped unless
  `BRIDGE_ALLOW_FREEFALL_SCREENSHOT=1`. Action tools are strictly blocked.
  Responses pass through `redactSensitiveText` and argument clamps apply
  (`limit <= 25`, `max_chars <= 4000`).

### Win32 Low-IL Sandbox (`scripts/lib/win-low-il-sandbox.mjs` + `win-low-il-launcher.ps1`)
- Launches isolated child processes with Win32 `CreateRestrictedToken`,
  `S-1-16-4096` (Low Mandatory Integrity Level), and a `JobObject` with
  `KILL_ON_JOB_CLOSE`.
- **Key boundaries:**
  - (a) `preserveUserProfile: true` enables read-only keyring authentication
    for CLI harnesses that require existing user auth material.
  - (b) Low-IL alone enforces `NW` (No-Write-Up). `NR` (No-Read-Up) requires an
    explicit Windows Mandatory Integrity SACL `S:(ML;OICI;NRNW;;;ME)` on
    sensitive directories such as `E:\AI-Workspace\secrets`.
  - (c) `requireZeroTools: false` is used for `agy 1.6.1` because it lists
    built-in tools in `init.tools` even under `--mode plan`; the runtime monitor
    aborts immediately on any `tool_call`, `tool_result`, or `step_type=tool`.
  - (d) Editing the pinned `agent.md` fails closed on SHA-256 mismatch.

### Worker / DO / Daemon Drain Optimizations (Code-Only — NOT Deployed)
- **`src/worker.mjs`:** constructor `stream_epoch` write is gated behind a
  schema stamp to avoid redundant writes on cold/re-instantiated isolates.
- **`src/do-quota-guard.mjs`:** `_statusDetailCache` TTL increased from
  `15s -> 60s` (`+/-60s` status lag window after future deploy).
- **`local/daemon.mjs`:** fallback HTTP poll interval increased from
  `60s -> 600s` when WebSocket is connected (residual risk: a dropped wake on
  an apparently healthy socket can introduce up to 10m lag).
- None of these production Worker/DO changes have been deployed to production.

### Harnesses & Trust Checks
- **`scripts/agent-live-sync.mjs`:** added `opencode`, `openbot`, and `gemini`
  harnesses.
- **Gemini CLI trust check:** verified `GEMINI_TRUST_OK` (`exit 0`) from the
  trusted directory `C:\Users\khale\AI-Agent-Bridge` WITHOUT `--skip-trust`
  (`exit 55` from untrusted `workspace\antigravity-v2`).

### Live Verification Summary (2026-12-20)
- **NR SACL on `E:\AI-Workspace\secrets`:** applied `S:(ML;OICI;NRNW;;;ME)`
  (`SET_RC: 0`; inherited `S:AI(ML;ID;NWNR;;;ME)` on `master-keys.dpapi`; DACL
  `KHALED\khale:(OI)(CI)(F)` intact). Medium/High read succeeded (`exists=True`,
  `length=4006`, `read_ok=True`, zero bytes printed). Low-IL (`S-1-16-4096`,
  `preserveUserProfile: true`) open was **BLOCKED** (`EPERM`).
- **6-direction live cloud sync (`idle-sync-cloud-six-20261220.json`):** all 6
  directions passed (`codex<->antigravity`, `codex<->goose`,
  `antigravity<->goose`) with matching nonces, `send_seq`/`reply_seq`, and
  `reply_id`s.
- **Soak test (`idle-sync-soak-20261220.json`):** honest duration
  `144,197 ms`; all 4 invariants (`deduplication`, `loop_prevention`,
  `restart_recovery`, `quota_accounting`) passed with `0` dead letters.

## Verification
Run the targeted regression suites:
`node --test test/idle-sync-ecosystem-repair.test.mjs test/live-sync-recovery.test.mjs test/do-quota-optimization.test.mjs`
and `node --test test/agent-live-sync.test.mjs test/live-sync-recovery.test.mjs`.

Optional, on the owner Windows machine with existing authenticated CLIs:
`node local/idle-sync-preflight.mjs`
This creates at most one harmless synthetic prompt per named agent; ordinary
provider usage limits apply. It never starts a relay or modifies configuration.
It reports readiness only, never 6/6 live delivery.

## Owner-machine acceptance
Use an isolated worktree and separate test topic, no production worker
replacement. Before a future installation avoid mixed old/new mutex writers.
Validate actual CLI isolation and identity, send a fresh nonce from each
named agent to the other two, wait for independent recipient model responses,
and validate each sender, recipient, nonce, message ID and execution plane.
No automatic ACK loops, no provider substitution, no secret values in logs.
Report each direction separately as VERIFIED, BLOCKED or UNVERIFIED.
Only six genuine matching receipts establish the six-direction test.
Existing sessions and cloud deployment remain unchanged until separately
authorized and validated. Mobile device pairing and new hook trust are
separate authenticated user approval boundaries.
