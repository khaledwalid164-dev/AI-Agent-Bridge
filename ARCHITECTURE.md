# Architecture and Threat Model

## Source of truth

Git is authoritative for code and reviewed decisions. The Cloudflare `BridgeState` SQLite Durable Object is authoritative for operational task state, idempotency, and run records. Local Graphify and Obsidian material are derived indexes. Slack, Gmail, and Notion are authenticated triggers or human-readable projections; they do not reconcile state back into the ledger.

## Trust boundaries

| Boundary | Threat | Control |
|---|---|---|
| Public webhook to Worker | Forged, replayed, oversized, or duplicate event | HMAC verification, five-minute timestamp checks where supported, bounded Slack body, event dedupe |
| Worker to external API | SSRF and redirect pivots | HTTPS-only public URL validation and manual redirects |
| Message to agent | Prompt injection or false authorization | Treat text as untrusted; require an authenticated task grant |
| Agent to repository | Unreviewed changes | Isolated worktree, diff-only review, at most two repair iterations, human merge approval |
| Local configuration | Credential disclosure | Secrets stay in user configuration or provider secret stores; never commit them |

## Cost limits

The deployment targets Cloudflare Workers Free and GitHub Actions free allowances, with local execution and free-tier credentials where available. Actual quotas vary by account and can change. Do not enable paid Workers plans, Containers, metered model APIs, or Zapier. Keep workflows bounded and fail closed when credentials or quotas are unavailable. Do not assume a particular CPU, storage, or Actions-minute quota without checking the current provider plan.

## Operational rules

- Keep the `BridgeState` Durable Object binding and migrations stable.
- Persist idempotency and run state in the Durable Object, not in transient prompts.
- Apply provider cooldowns for 16 minutes on explicit quota responses.
- Cap automated fix iterations in executable code at two.
- Reviewers receive only the code diff and necessary target files.
- Require owner approval before merges, destructive cleanup, or external messages.
