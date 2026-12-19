# Idle sync recovery: lock safety and proof boundaries

This branch is code-only; it does not deploy the Worker, install or restart
the Windows scheduled task, change hook trust, grant permissions, or edit
agent/MCP configuration. No credentials are required by the regression tests.

## Fixes
- The interprocess file mutex never expires a live owner based on lock age.
  Reclaim only a positively dead PID, serialize reclamation, and release only
  one's own token. Unreadable locks, PID-reuse ambiguity and abandoned reaping
  guards fail closed. Windows permission/sharing races are bounded by the
  acquisition deadline. Do not force-remove a lock whose owner is unknown.
- Codex hooks emit event-specific JSON for actual hook stdin, not plain text.
  Stop returns an empty valid response; SessionStart and PreToolUse supply
  context without granting permissions. Explicit lock conflicts still block.
  Human CLI and MCP behavior are kept separate.
- Independent named-agent preflight reports all six directed readiness rows
  even when one agent fails. Provider substitutions, incorrect challenge
  responses and blocked providers never count as proof.

## Verification
Run the two targeted suites:
`node --test test/agent-live-sync.test.mjs test/live-sync-recovery.test.mjs`

Optional, on the owner Windows machine with existing authenticated CLIs:
`node local/idle-sync-preflight.mjs`
This creates at most one harmless synthetic prompt per named agent; ordinary
provider usage limits apply. It never starts a relay or modifies configuration.
It reports readiness only, never 6/6 live delivery.

The existing Antigravity read-only router guard remains unchanged: a CLI
exposing tools without enforced isolation remains blocked. A named-agent
response, transport ACK, or cloud fallback cannot prove an idle-peer response.
Goose quota/credential/CLI failures must be diagnosed independently; do not
reset usage counters or label an unavailable provider successful.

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
