# Telegram direct agents: Muse / Instinct / dot

Status: `CODE_ONLY_DEFAULT_OFF`. This is code on `main` only — nothing here
is live until Khaled deploys a re-pinned SHA and sets the enable gates.
No live claim is made.

## Commands (owner allowlist only)

- `/muse <task>`, `/instinct <task>`, `/dot <task>` (optional
  `@khaled_bridge_2026_bot` suffix), or leading `@muse` / `@instinct` /
  `@dot` mention. Exact names only (`/muse2`, `/dotfiles` never match).
- `/agents` — lists each agent as enabled/disabled (names/booleans only).
- Non-owner senders (including public users when
  `TELEGRAM_ALLOW_PUBLIC_USERS=1`) are refused; nothing is dispatched.
- Empty task → usage reply, no dispatch.

## Enable gates (fail-closed, exact `1`)

| Agent | Gate | Optional TTL var |
|---|---|---|
| Muse | `MUSE_ENABLED=1` | `MUSE_HANDOFF_TTL_MS` |
| Instinct | `INSTINCT_ENABLED=1` | `INSTINCT_HANDOFF_TTL_MS` |
| dot | `DOT_ENABLED=1` | `DOT_HANDOFF_TTL_MS` |

Any other value (`0`, `true`, absent) means disabled. A disabled agent
replies honestly that it is not enabled yet — no dispatch, and no other
model answers in its place. The same gates guard `target_agent`
validation on `/inbox`, MCP `bridge_dispatch`, and A2A ingress.

## Handoff lifecycle

Enabled owner commands dispatch with `target_agent=<agent>` and
`fallback: false` (mandatory). The job queues on execution plane
`<agent>-connector` with a handoff TTL (default 24h); it has no 10-minute
Telegram offline deadline, no daemon can claim it, cloud resume never
schedules it, and the mesh never impersonates it (`isCloudEligible` is
false for instinct/dot unconditionally; `executeOnCloud` throws a
terminal `unsupported target_agent: <agent> (external handoff only)`;
muse with `fallback: false` likewise). On TTL expiry (or a legacy row
with no TTL) the job becomes `blocked`, never `succeeded`.

## Completion contract

Each agent's connector polls bridge jobs for its `target_agent` and
completes via `POST /jobs/cloud-callback` with the dedicated callback
secret (`CLOUD_CALLBACK_SECRET` name only; never paste values). The
completion `provider` must equal the job's `target_agent` exactly — an
instinct job cannot be completed as muse/dot or by a mesh provider
(`provider_mismatch`, job unchanged). When `provider` is omitted it
defaults to the target agent. All false-success / exit-code / SQL-trigger
checks apply unchanged. On completion the reply is delivered to the
originating Telegram chat.

## Media honesty (same wave)

When Telegram media cannot be read, the dispatched task carries an
explicit `[media_unreadable: <reason>]` marker (`vision_failed`,
`transcription_failed`, `download_failed`, `document_unreadable`,
`oversized`), the payload carries `media_unreadable` +
`media_unreadable_reason`, and a `media_unreadable` audit event records
the reason — no fabricated description is inserted. Per-type size limits
are photo 6MB, sticker 2MB, voice/audio 10MB, video/animation 12MB,
document 8MB (19.5MB is only the Bot API download ceiling). Images over
the 4MB LLaVA limit skip LLaVA instead of being truncated; animation is
video and is never sent to image models; unsupported MIME types are
skipped rather than mislabeled (e.g. HEIC is never sent as JPEG).

## Khaled-only activation (after deploy of a re-pinned SHA)

1. Deploy himself; report the Version ID. Confirm by name only that
   `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`,
   `TELEGRAM_ALLOWED_CHAT_ID`, `BRIDGE_MASTER_TOKEN`,
   `CF_WEBHOOK_SHARED_SECRET`, and `CLOUD_CALLBACK_SECRET` exist.
2. Set each gate to exact `1` only when that agent's connector actually
   polls/completes handoff jobs — one at a time, proven with a real
   `/muse ping`-style job completing end-to-end in Telegram. Enabling an
   agent with no live connector queues jobs that expire to `blocked`.
3. Optional BotFather command menu (`/setcommands` on
   `@khaled_bridge_2026_bot`): `muse - Ask Muse`,
   `instinct - Ask Instinct`, `dot - Ask dot`,
   `agents - List bridge agents`, plus the existing
   `interests/preferences/recommend/mute` lines. Cosmetic only; routing
   works without it.
