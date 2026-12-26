# Troubleshooting & `$0` Quota Guide

> **Hand off a task between AI tools. Go offline. Catch up in order.**

Operational companion to [README.md](../README.md) and [README.ar.md](../README.ar.md) for teams running AI-Agent-Bridge on **Cloudflare Workers Free** + **SQLite Durable Objects** at `$0`. Related guides: [Self-Hosting](SELF-HOSTING.md), [Security Policy](../SECURITY.md), [System Flowsheet & Rules](SYSTEM-FLOWSHEET-AND-RULES.md).

---

## 1. Transparent `$0` Capacity Model

### Reference limits (Cloudflare Workers Free + SQLite Durable Objects)

- **`5M` `rowsRead` per day** (5,000,000 SQLite rows read per account/day)
- **`100k` `rowsWritten` per day** (100,000 SQLite rows written per account/day)
- Workers Free request limits and Durable Object free allocations apply on top; verify current official Cloudflare limits before sizing production traffic. No paid overage is ever enabled implicitly.

### Assumptions behind the model

This is a **capacity planning model**, not a benchmark or SLA. It assumes one owner/tenant per Worker deployment and one `BridgeState` Durable Object:

- **Idle/chat-heavy mix:** ~50–200 `rowsRead` per active user/day after the O(1) quota guard and status caching, and ~5–20 `rowsWritten` per active user/day from deduped jobs, delivery intents, and bounded 1,000-row audit windows.
- **No idle writes:** read-only paths and guest interactions avoid `rowsWritten`; idle `rowsRead` is reduced by status caching and keyset pagination.
- **Audit window bounded:** rolling `1,000` audit rows, `traces.enabled: false`, `logs.invocation_logs: false`.
- **Background work** (digests, recommendations, alarms) is the first thing skipped under quota pressure.
- **Not all users are active at once:** daily active fraction (typically 20–40%) drives reads/writes more than registered seats.

| Scale (users) | Est. `rowsRead`/day | vs `5M` reference | Est. `rowsWritten`/day | vs `100k` reference | Verdict / action |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **10** | ~10k–20k | ~0.2–0.4% | ~500–2k | ~0.5–2% | Comfortable within `$0`; single shared DO is fine. |
| **100** | ~100k–400k | ~2–8% | ~5k–20k | ~5–20% | Safe within `$0` with status caching on; watch peak bursts. |
| **1,000** | ~1M–4M | ~20–80% | ~25k–80k | ~25–80% | Feasible only with cache-first reads, skipped background recs, and deferred alarms; monitor daily headroom. |
| **10,000** | ~8M–20M | **~160–400% (exceeds `5M`)** | ~150k–400k | **~150–400% (exceeds `100k`)** | Exceeds `$0` limits on one account. Scale out before launch. |

### Self-hosting scale-out advice

- **Shard by tenant/workspace:** deploy a separate isolated Worker (and therefore separate DO SQLite + Limits) per workspace or team; never share one maintainer endpoint.
- **Keep hot paths read-light:** serve `/status`, `/health`, and cached lookups from cache; use keyset pagination with UTF-8 byte caps instead of scanning full tables.
- **Batch and coalesce writes:** dedupe ingress by `idempotency_key`, keep one completion transaction, and avoid write-on-read patterns.
- **Move background work off-peak or local:** run digests/recommendations from an optional local runner or skip them under pressure; keep alarms non-critical deferred.
- **If sustained load exceeds `$0`:** either shard across free deployments you operate within provider terms, or self-fund a paid plan. The repository does not silently escalate to paid resources.

---

## 2. Automatic Graceful Degradation Ladder

When quota headroom, request budgets, or upstream free-provider limits tighten, the bridge steps down in this exact order — no manual toggle required:

**Ladder:** `cache` -> `skip background recs` -> `defer non-critical alarms` -> `503 Retry-After` load-shed.

1. **Cache** — serve status, profile, and repeated lookups from in-memory/SQLite cache and stop unnecessary reads.
2. **Skip background recommendations** — omit proactive digests, recommendation scoring, and non-essential enrichment to protect foreground replies.
3. **Defer non-critical alarms** — postpone reminder/alarm delivery ticks that are not due now; preserve durable rows so they fire after recovery.
4. **503 `Retry-After` load-shed** — reject excess load with HTTP `503` and an explicit `Retry-After` header instead of corrupting state or exceeding `$0` limits. Upstream/provider or per-client rate limits similarly emit **`HTTP 429` with `Retry-After`**, which callers and the outbox honor deterministically before retrying.

All stages are observable and reversible: once usage drops, normal behavior resumes on the next tick with no data loss.

---

## 3. Troubleshooting Matrix

| Symptom | Likely cause | Safe fix |
| :--- | :--- | :--- |
| **Offline sync** stalls or replays out of order | Cached cursor behind pruned history, or partial page loss | Reconnect the peer, request catch-up from last committed `seq`, paginate with UTF-8 byte caps, and let the durable FIFO outbox deliver in order. Confirm gap detection reports the pruned floor instead of silently skipping events. |
| **`401` / `403` scoped token** failures | Missing or mismatched per-purpose token, legacy shared-secret fallback disabled by `SCOPED_TOKENS_STRICT=1` | Issue all `8/8` distinct tokens in your own secret store, confirm the caller uses the correct scope, and rotate only the failing token. Never paste token values into issues or logs. |
| **`429` with `Retry-After`** | Free-tier provider or platform rate limit | Honor `Retry-After` exactly, persist the backoff deadline in the outbox, and retry after it expires. Do not tight-loop retries or bypass the limit with another paid key. |
| Reminder returns **`ambiguous`** | Vague time, missing timezone, past date, or unclear locale | Reply with the explicit ambiguous-review disambiguation prompt (e.g., confirm time/timezone) and save only after confirmation. The bot must not guess silently. |
| `wrangler.local.jsonc` rejected or ignored | Missing file, wrong `--config`, or placeholder IDs left unchanged | Copy `wrangler.selfhost.example.jsonc` to untracked `wrangler.local.jsonc`, fill your own IDs, and always pass `--config wrangler.local.jsonc`. Run `npx wrangler deploy --dry-run --config wrangler.local.jsonc` first. |
| **CRLF/LF** diffs or script failures on Windows | Git autocrlf mixed line endings in scripts/fixtures | Normalize to LF for `.mjs`/`.jsonc`/`.md` where CI expects it, configure `.gitattributes`/`core.autocrlf` for your clone, and re-run `npm test` after normalization. Do not commit generated CRLF churn. |

---

## 4. Multi-Agent Handoff Cookbook

A deterministic pipeline that keeps one artifact trail and avoids duplicate work:

1. **OpenCode** — explore the repo, draft the minimal patch, and write a handoff note with touched paths, open questions, and the verification command. Do not claim tests passed if not run.
2. **Antigravity** — slice the work, review diffs, and route parallel subtasks to isolated worktrees; it owns coordination, not bulk edits.
3. **Claude Code** — implement or review the assigned slice with focused file reads and real test output.
4. **Goose** — run secondary checks or documentation/consistency passes in chat mode; keep writes scoped to its worktree.
5. **Codex (`<= gpt-6-luna low`)** — final verification, security scan, and commit/PR hygiene. Keep model pinned to `gpt-6-luna` and reasoning `low`; never exceed the ceiling.

Handoff checklist:
- Leave a short state note: goal, changed files, commands run, remaining blockers.
- Keep secrets in the operator's local vault only; share variable **names**, never values.
- Re-run `npm test` (or the slice's exact test command) on the receiving side before marking done.
- Never let two agents write the same files concurrently; merge or rebase before landing.

---

## 5. Safe Local-Only Sync Separation (`FIX-17`)

**`FIX-17`** separates **public demo state** from **live `.agents/` runtime state** without breaking existing sync:

- `node examples/demo.mjs` uses in-memory `node:sqlite`, disables outbound `fetch`, and never reads or writes `.agents/` files, operators' runtime logs, or live sync cursors.
- Live cross-session sync (`agent-live-sync.mjs`, `cross-session-sync.mjs`, `LIVE_CHAT.md`, `HANDOFF_LOG.md`, workspace state feeds) continues to operate on `.agents/` and the operator workspace exactly as before — the demo is not wired into it.
- Keep demo runs and tests pointed at temporary or in-memory paths; never pass a live workspace state file as demo input, and never make public tests depend on private `.agents/` contents.
- Store local caches/logs/worktrees under an explicit `AI_BRIDGE_WORKSPACE` path you control, and keep secrets outside Git.
- When adding sync features, preserve both sides: public demo remains zero-key and offline; local runtime sync keeps its cursors, ordering, and existing endpoints. Verify by running the demo and the existing sync tests independently.

---

## Related Links

- [English README](../README.md)
- [الدليل العربي — Arabic README](../README.ar.md)
- [Security Policy](../SECURITY.md)
- [Self-Hosting Guide](SELF-HOSTING.md)
- [System Flowsheet & Rules](SYSTEM-FLOWSHEET-AND-RULES.md)
- [Skills Catalog](../skills/README.md)
