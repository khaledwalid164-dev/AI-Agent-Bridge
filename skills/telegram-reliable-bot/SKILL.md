---
name: telegram-reliable-bot
version: "1.0.0"
license: MIT
description: "Builds reliable, privacy-safe Telegram webhook bots with update_id receipts that store zero message text, explicit ambiguous delivery states, fair round-robin chat_id scheduling honoring retry_after, and guest-first B25 data deletion. Use when implementing or hardening Telegram bots."
requires:
  bins: ["node"]
  env: []
---

# Telegram Reliable Bot

Hardening blueprint for production Telegram webhook bots that must deduplicate retries, avoid duplicate replies, respect per-chat rate limits, and delete user data on request. Pattern extracted from `AI-Agent-Bridge` (`src/ingress.mjs`, `src/telegram-command-plane.mjs`, `src/telegram-privacy-commands.mjs`).

## When to Use

- When Telegram webhooks may retry updates and duplicate replies are unacceptable.
- When outbound sends can time out after Telegram may already have accepted them.
- When many chats compete for sends after a rate limit (`retry_after`).
- When users expect guest-first privacy and one-command deletion across all tables.

## Do NOT

- Do NOT store raw message text, captions, or attachments in receipts, dedupe tables, logs, or error traces.
- Do NOT treat a send timeout or `5xx` as a definitive failure and blindly resend.
- Do NOT process updates in arrival order without fair per-chat scheduling; one noisy `chat_id` must not starve others.
- Do NOT ignore Telegram's `retry_after`; honor it for that `chat_id` before any next send.
- Do NOT silently retain guest data by default or skip tables during deletion.
- Do NOT verify webhook secret tokens with naive string comparison; use constant-time equality.

## Core Invariants

1. **Privacy-safe `update_id` receipts (zero stored text):** Persist only a receipt keyed by `(bot_id, update_id)` with metadata such as status, timestamps, `chat_id` hash/id, and command name. Never persist message bodies. Duplicate `update_id` returns the recorded receipt outcome without re-executing side effects.
2. **Explicit `ambiguous` delivery states:** Before sending, write a durable intent. If the send times out or returns an unclear error after transmission, record `ambiguous` (not `failed`) with the method and idempotency context. Do not auto-resend; reconcile (e.g., check message state or require operator/user confirmation) and resolve explicitly.
3. **Fair round-robin `chat_id` scheduling honoring `retry_after`:** Maintain per-`chat_id` queues and a rotating scheduler over ready chats. When Telegram returns `retry_after` (or `429`), persist `blocked_until[chat_id]` and rotate to other ready chats. When all are blocked, wait until the earliest deadline. Bound batch size per tick.
4. **Guest-first B25 privacy and deletion:** Default to ephemeral guest handling with no silent persistence. Only explicit commands (`/memory on`, `/remind`, etc.) may write user-scoped rows. `/mydata delete` deletes across every user-scoped table, including reminders, preferences, and receipts that map to the user, then confirms only counts.
5. **Webhook authenticity and idempotent ingress:** Verify the secret token header in constant time, parse bounded JSON bodies, reject unknown methods, and enqueue work durably rather than doing slow network calls inline.

## Delivery State Machine

- `received` -> `queued` -> `sending` -> `delivered`
- `sending` -> `ambiguous` when outcome is unknown (timeout/disconnect/`5xx`)
- `sending` -> `rate_limited` with persisted `retry_after` deadline for the `chat_id`
- `sending` -> `failed` only on definitive rejection (e.g., explicit `400`/`403` with no delivery)
- Terminal receipts keep only identifiers and status, never message text.

## Explore -> Act -> Verify

1. **Explore:** Audit every table, log line, and error payload for stored Telegram text. Inspect send paths for retries, `429` handling, and webhook secret verification.
2. **Act:** Add the `update_id` receipt store, explicit `ambiguous` transitions, per-chat round-robin queues with persisted `retry_after`, and complete cross-table deletion for `/mydata delete`.
3. **Verify:**
   - Replay the same `update_id` 100 times -> one side effect, receipts contain zero message text.
   - Simulate timeout after send -> state is `ambiguous`, no automatic duplicate send.
   - Block one `chat_id` with `retry_after`; confirm other chats keep progressing and the blocked chat resumes only after the deadline.
   - Create guest data, run `/mydata delete`, and assert zero rows remain across all user-scoped tables.
   - Send a bad webhook secret token; assert rejection without processing.

## Operations Notes

- Keep receipts bounded with a short TTL to protect free-tier `rowsWritten`/`rowsRead` quotas.
- Log `update_id`-level status and counts only; redact identifiers where not needed.
- Prefer edit-in-place for retries of already-sent messages when a message id is known and state is clear.
- Test with mocked Telegram API responses; never call live bots from unit tests.
