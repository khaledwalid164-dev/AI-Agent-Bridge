# Safe self-healing

Run `npm run self-check` to inspect the local workspace and service, or `npm run self-heal` to apply the small set of repairs that are safe to automate.

The repair mode can recreate missing directories under `E:\AI-Workspace\` and start the already-registered `AI-Agent-Bridge-Daemon` scheduled task when Windows reports it as stopped and the authenticated Worker status confirms zero connected daemons. The DPAPI bridge credential is read in memory only for the MCP status request. If the scheduled task reports that it is already running without a connected daemon, the tool will not kill it; it reports the condition for review so it cannot interrupt an active task. It retries live Worker health and Agent Card probes three times, then reruns the complete verification set after any repair. The report is written to `E:\AI-Workspace\logs\self-heal\latest.json` and contains check IDs, outcomes, and bounded sanitized diagnostics; it does not capture command transcripts or inherit secret-bearing environment variables.

Every run checks `node --test`, zero-cost evals, the Dynamic MCP Gateway self-test, Bridge Doctor lint, Drift Guardian CI mode, full-history Gitleaks, and the live Worker health and Agent Card endpoints. The loop is capped at two repair passes.

Code changes, secret rotation, Cloudflare deployment, GitHub merges, and changes to protected branches are not automatic repairs. A failed test, invariant, or secret scan is reported as `needs_action`; the tool does not weaken tests, edit source based on guesses, commit, push, or bypass review. This keeps a bad automatic patch from replacing the running system. Use the reported failure ID to have the coding agent make an isolated, tested change and open a PR.

On Windows, the command refuses to run if `AI_BRIDGE_WORKSPACE` points outside `E:\AI-Workspace\`. On Linux CI, temporary workspace paths use the system temporary directory.
