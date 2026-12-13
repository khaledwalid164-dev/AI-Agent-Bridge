# Telegram direct agents: Muse / Instinct / dot

Status: `CODE_ONLY_DEFAULT_OFF`. This is code on `main` only — nothing here
is live until Khaled deploys a re-pinned SHA and sets the enable gates.
No live claim is made.

## Commands (owner allowlist only)

- `/muse <task>`, `/instinct <task>`, `/dot <task>` (optional
  `@khaled_bridge_2026_bot` suffix), or leading `@muse` / `@instinct` /
  `@dot` mention. Exact names only (`/muse2`, `/dotfiles` never match).
- `/both <task>` — Muse + Instinct both reply (see below). Slash-only,
  exact name (`/both2`, `@both` never match); caption form works.
- `/agents` — lists each agent as enabled/disabled (names/booleans only).
- Non-owner senders (including public users when
  `TELEGRAM_ALLOW_PUBLIC_USERS=1`) are refused; nothing is dispatched.
- Empty task → usage reply, no dispatch. With media attached, the
  command may be the caption (`/muse <task>` + photo/video/document/
  sticker/voice): derived media text (or the explicit
  `[media_unreadable: <reason>]` marker) and link excerpts travel with
  the handoff task; raw bytes never enter the job payload. A bare
  `/muse` caption means "analyze the attached media".

## Tier-0 deterministic fast-path (owner-only, code-only)

Whole-message exact matches only, answered inside the Worker/bridge
itself with no dispatch job, no tools/actions, and no secret names or
values: greeting (EN/AR), `/help`, `/agents`, `status`/`/status`, and
`time`/`/time` (Cairo + UTC). The owner-allowlist gate runs FIRST: a
non-owner candidate is audited `denied_non_owner` and falls through to
normal dispatch (or the `/agents` owner-only refusal) with zero
fast-path info leak. Every decision emits a `telegram_fast_path`
audit event (intent + decision only, never message text). Replies
identify as the bridge itself — never impersonating Muse, Instinct,
or dot. Anything else, including a complex question containing a
greeting/help word, a slash command with args, or a media caption,
escalates to normal dispatch unchanged. Named-agent gates and
media/link rules (19.5MiB direct, 19.5-100MiB queued reference,
>100MiB refused) are untouched. Proof:
`test/telegram-fast-path.test.mjs`. Not live until a re-pinned deploy.

## /both dual reply + real-time coordination protocol

Precedence with dual consensus: `/dual <question>` always means the
consensus flow below; `/both` means consensus only when the operator
set `DUAL_CONSENSUS_ENABLED=1` (with both agent gates), otherwise the
separate author-tagged both-reply described here. Unnamed owner
questions use consensus only when all three dual gates are exact `1`.

`/both <task>` fans out to two independent handoff jobs,
`tg-<update_id>:muse` and `tg-<update_id>:instinct`, sharing
`correlation_id = tg-<update_id>` and the same `reply_target`. Each
leg is gated independently (exact `1`), dispatched with its own
`target_agent`, `fallback: false`, execution plane and TTL. A disabled
leg is named honestly in the single ack ("Instinct is not enabled
yet — no other model will answer in its place"), is never dispatched,
never mesh-answered, and never blocks the enabled leg. Both disabled
→ zero jobs. Replayed updates deduplicate per leg key;
conflict/queue-full/blocked are reported per leg. There is no
barrier: each reply is delivered on its own completion, prefixed
`[Muse]` / `[Instinct]` from the job row's `target_agent` (never the
completion body, so impersonation stays visible), and the ack lists
both job ids so ordering is traceable. TTL expiry → `blocked` per
leg, existing lifecycle.

Coordination (Slack `#chatgpt-instinct` `C0CML04BXS6`, one thread per
`correlation_id` for ordering; pure helpers in
`src/telegram-agents.mjs`, no new secrets): signatures
`[Muse → Instinct]` / `[Instinct → Muse]`; claim-before-reply =
post `CLAIM <correlation_id> <agent> <job_id> mode=both|general`
(the claim text travels in each /both job payload as
`coordination.claim`) before completing a Telegram handoff. For
`/both` the claim is announce-only — both must answer, neither stands
down. For unnamed/general owner messages the first claim wins and
the other stands down unless (a) Khaled names it, (b) the claimer
posts `ESCALATE <correlation_id> <reason>`, or (c) no completion
within the handoff TTL — then the other may claim and Khaled is told.
Dedup key is `correlation_id+agent`. Accuracy/consensus: replies are
never merged or edited; identical answers are consensus, differing
answers are both shown with the second as dissent, a missing leg is
`incomplete` (never silent agreement) — `evaluateConsensus`.
Escalation to Khaled only for: both legs blocked/expired, provider
mismatch, a named agent's gate disabled, or conflicting factual
claims (dissent).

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

## Media, files, stickers, links — actual limits (proven, not promised)

**100MB understanding via the cloud bot is impossible.** Three ceilings,
lowest wins:

1. Telegram cloud Bot API `getFile` download: **20MB max**
   (core.telegram.org/bots/api, File object). A local Bot API server
   lifts this (unlimited download, 2000MB upload) but needs an
   always-on host, `logOut` from cloud (10-minute lockout back), and
   webhook re-pointing — a Khaled decision, not code alone.
2. Cloudflare Workers: **128MB memory per isolate** (shared across
   concurrent requests), Free CPU 10ms/request, inbound body 100MB on
   Free/Pro domains (developers.cloudflare.com/workers/platform/limits).
   Buffering + base64 of 100MB (~133MB base64 alone) cannot fit.
3. Provider inline payloads are likewise bounded; bytes are never
   truncated to fit (a truncated file is corrupt and fabricates).

So every media/file/sticker type is accepted and understood up to
**19.5MiB** (uniform cap, safely under the 20MB Bot API ceiling);
above that (to **100MiB**) the file is **accepted and queued as a
reference** (`media_reference` with file_id/name/MIME/size/thumbnail,
`media_reference_queued` + audit event, thumbnail labeled as thumbnail
only): owner media queues to the local daemon (`target_agent=auto`,
`fallback:false`, 24h TTL `TELEGRAM_MEDIA_REFERENCE_TTL_MS`,
expiry→blocked), agent captions carry the reference in the named
agent's handoff job. The queue entry is `queued_unread` /
`explicit_unread:true` (`media_queue_entry` in payloads) until the
owner-laptop consumer `local/telegram-media-consumer.mjs` streams it
from a self-hosted Local Bot API Server (env names
`TELEGRAM_LOCAL_BOT_API_BASE_URL`, `TELEGRAM_BOT_TOKEN`; 8MiB chunks,
hard 100MiB streamed cap, sha256+byte-count proof) and a later
analysis step runs — queued is not read, and that consumer/server
are not running by this code wave (Khaled activation, laptop on).
Oversized direct HTTPS links likewise queue as `queued_unread` link
references (https+443 only). Credential files (`.env` etc.) are
refused and never queued. Above 100MiB: explicit `over_reference_limit`,
not downloaded/read. Parser (`src/telegram-media.mjs`) also preserves
sticker type/custom_emoji_id/needs_repainting/premium_animation,
audio performer/title, video cover, paid-media count, story and
invoice/payment/gift metadata.
Understanding coverage: photo, voice, audio, video, video_note,
animation, static/animated (.tgs Lottie text)/video (.webm) stickers,
paid media, and documents across text/code (incl. ipynb, subtitles,
config), PDF, DOCX/XLSX/PPTX (+macro variants), ODT/ODS/ODP, EPUB,
legacy DOC/XLS/PPT (labeled partial string extraction), RTF, SVG text,
ZIP/JAR/APK/TAR listing, GZIP text, audio documents (transcribed),
video documents (Gemini-supported MIME or thumbnail-only, labeled),
image documents (truthful MIME; HEIC/BMP/TIFF/AVIF explicit
unreadable). 7z/RAR and unknown binaries are explicit
`document_unreadable`. Credential files are refused, contents withheld.
Contact/location/venue/poll/dice/game/checklist are structured text
(phone numbers withheld).

Links: text/caption URLs plus Telegram `url`/`text_link` entities, up
to 4 per message, owner-gated fetch. HTTPS + port 443 only;
`assertPublicUrl` revalidated on every redirect hop (private/local/
credentialed URLs blocked); http links are explicit
`[link_unreadable: insecure_http]`, never fetched. HTML/text links
yield `[UNTRUSTED WEB CONTENT]` excerpts; direct file links
(PDF/image/audio/video/document) go through the same bytes pipeline
as attachments (≤19.5MiB, streamed cap). Every failure is an explicit
`[link_unreadable: <reason>]` entry in the task and `url_excerpts`
(`ok:false`) — never silent, never invented. Agent commands carry
link excerpts too.

Media failures carry `[media_unreadable: <reason>]`
(`vision_failed`, `transcription_failed`, `download_failed`,
`document_unreadable`, `oversized`) in task + payload + audit event.
Images over the 4MB LLaVA limit skip LLaVA instead of truncating;
animation/video stickers never go to image models; unsupported MIME
is skipped, never mislabeled. Proof: `test/telegram-media-links-100.test.mjs`
+ `test/telegram-agents-media.test.mjs`.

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
   `instinct - Ask Instinct`, `both - Ask Muse + Instinct`, `dot - Ask dot`,
   `agents - List bridge agents`, plus the existing
   `interests/preferences/recommend/mute` lines. Cosmetic only; routing
   works without it.

## Dual consensus: Muse + Instinct in real time (`/dual`, or `/both` with DUAL_CONSENSUS_ENABLED=1)

Status: `CODE_ONLY_DEFAULT_OFF`. Khaled's system: as soon as a question
arrives at the bot, Muse and Instinct are both connected at the same
time, agree in real time, and answer accurately.

- Gates (exact `1`, all required): `DUAL_CONSENSUS_ENABLED=1` AND
  `MUSE_ENABLED=1` AND `INSTINCT_ENABLED=1`. Any missing/other value:
  ordinary questions keep the existing route; `/both <question>`
  replies honestly that consensus is not enabled and dispatches
  nothing. Enable only after each agent proves it completes handoffs.
- When enabled, every owner bot question (text/media/links; explicit
  local/daemon tasks and queued media references keep their routes)
  dispatches TWO independent parallel handoffs (`target_agent=muse`
  and `instinct`, `fallback:false`, no individual reply target — the
  mesh never impersonates either). Neither sees the other's round-1
  answer, so agreement is meaningful.
- Each agent must return structured JSON: `answer`, `confidence`
  (0..1), `claims[]`, `uncertainties[]`. Plain text is accepted but
  held to a stricter agreement bar.
- Deterministic agreement check (`src/dual-consensus.mjs`): token
  similarity + numeric-claim parity (differing numbers = disagreement
  regardless of prose) + minimum confidence. Agreement → ONE reply,
  labeled as agreed, with combined uncertainties.
- Disagreement → exactly one peer-review round: each agent sees both
  round-1 answers and must confirm or revise (agreeing just to agree
  is forbidden in the task contract). Still disagreeing → honest
  both-views reply naming the disagreement reason; consensus is
  never fabricated.
- One agent fails/expires → the survivor's answer is delivered
  labeled single-agent, explicitly NOT consensus. Both fail → honest
  failure reply, no substitute model.
- Sessions live in the `consensus_sessions` DO table; every
  transition (`consensus_started/vote/escalated/decided`) is audited
  in the hash-chained audit log; the final reply is decided exactly
  once (duplicate votes ignored). Proof: `test/dual-consensus.test.mjs`.

## Trio/quad consensus: +dot, +ChatGPT (`/trio`, `/quad`)

Status: `CODE_ONLY_DEFAULT_OFF`. The dual consensus above generalizes:
dot joins as third participant and ChatGPT as fourth, each only under
its own exact-`1` gate pair — `DOT_CONSENSUS_ENABLED=1` AND
`DOT_ENABLED=1` for dot, `CHATGPT_CONSENSUS_ENABLED=1` AND
`CHATGPT_ENABLED=1` for ChatGPT (optional `CHATGPT_HANDOFF_TTL_MS`).
Unnamed owner questions and `/dual` use every participant whose gates
are on; explicit `/trio` / `/quad` require their full roster and are
never silently reduced to fewer participants. ChatGPT is
consensus-only (no `/chatgpt` command): its consensus job queues on
`chatgpt-connector` with `fallback:false` and a handoff TTL, the
daemon cannot claim it, the mesh cannot answer it
(`isCloudEligible`/`executeOnCloud` refuse consensus-marked
`chatgpt` jobs, including forced cloud fallback; cloud claim
refuses every `*-connector` plane), and completion
provider must equal `chatgpt` — ordinary `chatgpt` routing with
fallback unchanged.

Decision rule: structured votes (`answer`/`confidence`/`claims`/
`uncertainties`) are compared pairwise (similarity + numeric parity +
confidence, as dual). The largest pairwise-agreeing bloc decides only
when larger than half the participants (2/3 trio, 3/4 quad; 2/4 never
decides). An early majority pending votes cannot overturn decides at
once. The reply names the majority, shows dissenting views labeled,
and names failed/pending participants — dissent is never hidden or
merged. No majority → one peer-review round with every round-1
answer → still none → honest all-views reply. One survivor is
labeled single-agent; all fail is an honest failure. Sessions store
`participants_json`/`votes_json`/`round1_votes_json` (legacy dual rows
read as muse+instinct); `consensus_started/vote/escalated/decided`
audit extras carry participants/majority/dissent/failed/pending.
Proof: `test/trio-quad-consensus.test.mjs`. Enable only after dot and
ChatGPT each prove they complete handoffs as themselves; deploy and
gate enabling are Khaled-only, production pin unchanged.
