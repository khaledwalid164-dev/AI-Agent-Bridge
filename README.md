# AI-Agent-Bridge

[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Budget: $0 Free-Tier](https://img.shields.io/badge/budget-%240%20free--tier-success.svg)](docs/SYSTEM-FLOWSHEET-AND-RULES.md)
[![Offline Demo: Zero Keys](https://img.shields.io/badge/demo-zero%20API%20keys-brightgreen.svg)](examples/demo.mjs)

**Durable multi-agent orchestration, enforceable task taxonomy & recovery bridge across AI coding CLIs, cloud workers, and 21-language chat.**

AI-Agent-Bridge gives solo builders and small engineering teams one authenticated, idempotent control plane connecting local coding CLIs (`Antigravity`, `Codex`, `Claude Code`, DeepSeek Harness `dsh`, `Goose`, `OpenCode`, `OpenBot`, read-only `Freefall`), Cloudflare Workers + SQLite Durable Objects (`BridgeState`, `OAuthState`), and chat/issue channels (`Telegram`, `Slack`, `Notion`, `Linear`, `GitHub`, signed email). It prevents duplicate execution, fences stale retries with monotonic lease tokens, enforces machine-readable task policies (`src/task-taxonomy.mjs`), keeps delivery intents durable across crashes, and targets `$0` operation on eligible free tiers.

**Quick Links:** [System Flowsheet & Rules](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [Public Skills](docs/PUBLIC-SKILLS-AND-SERVICES.md) · [Free Public APIs](docs/FREE-PUBLIC-APIS-CATALOG.md) · [Self-Hosting](docs/SELF-HOSTING.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

> **Version & Deploy Transparency (2026-12-23):** Audited `origin/main` snapshot is [`c5a17926`](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/commit/c5a179268e9ce782bebc9ede9b4cfb88e8680103) (`PR #223`, Wave 6 Track 3; prior Wave 5 baseline `64358e55` / `PR #222`, live Worker `e60d6a18`; Wave 6 branch/doc milestone ref `dcd44fef`). Production rollback chain: `e60d6a18` -> `a752ee5b` -> `c22a15a8` (`v515`). The 38-item engineering audit (`B01–B38`) and active gates are tracked transparently in [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md).

---

## Try It in 30 Seconds (Zero API Keys, Zero Network)

Requires **Node.js `>= 24`**. Runs the real `BridgeState` Durable Object class against in-memory `node:sqlite` with outbound `fetch` disabled:

```sh
node examples/demo.mjs
```

Expected output:

```text
01   100 duplicate deliveries of one event -> 1 queued job, 99 deduplicated.
02   Completion from wrong lease_generation rejected (fenced=true).
03   Repeated valid completion -> 1 durable delivery intent (no external send attempted).
04   Ordered offline catch-up -> all 100 messages recovered in sequence.
PASS   Node.js + in-memory SQLite. Simulated execution. Zero API keys, zero network.
```

Run the automated test suite and live preflight checks:

```sh
npm test
npm run doctor
```

---

## Architecture & Enforceable Governance

See **[docs/SYSTEM-FLOWSHEET-AND-RULES.md](docs/SYSTEM-FLOWSHEET-AND-RULES.md)** for the full Mermaid diagrams (end-to-end request flow, job lifecycle state machine, bidirectional 8-agent mesh topology), all 17 task classes, tier rules (`T0`–`T3`), hard invariants, and rollback playbook.

```mermaid
flowchart LR
  subgraph Channels["Authenticated Ingress & Clients"]
    TG["Telegram Bot (21 langs)"]
    SL["Slack Events / HITL"]
    GH["GitHub / Linear / Notion"]
    MCP["MCP OAuth 2.1 Clients"]
    EM["Signed Email"]
  end

  subgraph Edge["Cloudflare Edge (Workers Free, $0)"]
    Worker["Cloudflare Worker"]
    Tax["task-taxonomy.mjs + smart-task-router.mjs"]
    BS[("BridgeState DO (SQLite)")]
    OS[("OAuthState DO (SQLite)")]
    WAI["Workers AI / $0 LLM Mesh"]
  end

  subgraph Local["Local Host / Optional Runner"]
    Daemon["Local Daemon (WS + HTTPS)"]
    CLI["Antigravity / Codex / Claude / DSH / Goose / OpenCode / OpenBot / Freefall"]
  end

  TG --> Worker
  SL --> Worker
  GH --> Worker
  EM --> Worker
  MCP --> OS
  MCP --> Worker
  Worker --> Tax
  Tax --> BS
  Tax --> WAI
  Daemon <-->|lease-fenced jobs| Worker
  Daemon --> CLI
```

- **17-class task taxonomy (`src/task-taxonomy.mjs`):** Wired live into `src/smart-task-router.mjs` — enforces `T0`–`T3` tiers, sensitivity levels, B25 guest opt-in, verifiers (`physics_2nd_law`, `medical_citation_guard`, `strict_verdict_v1`, `artifact_receipt`), and hard blocks (`muse` paused by owner, `hex` temp-mic-locked).
- **Idempotent ingress & durable outbox:** Events collapse by `idempotency_key`; completions write `delivery_outbox` intents inside the same SQLite transaction with B02 per-attachment receipts.
- **Lease-token fencing & B14 conflict rejection:** Every job claim issues a monotonic `lease_token` and `lease_generation`; stale or conflicting `output_fingerprint` completions return `409`.
- **Strict scoped tokens:** `8/8` distinct per-purpose tokens (`SCOPED_TOKENS_STRICT=1`), disabling legacy shared-secret fallbacks.

---

## Universal 21-Language Telegram Super-Assistant

- **21 languages & scripts (`src/telegram-language.mjs`):** Zero-network, B25 guest-safe detection for `ar` (MSA + Egyptian/Gulf dialects), `en`, `fr`, `es`, `de`, `it`, `pt`, `ru`, `zh`, `ja`, `ko`, `tr`, `hi`, `ur`, `fa`, `he`, `el`, `th`, `id`, `nl`, `pl` with same-language response directives.
- **Keyless daily-life APIs (`src/public-apis-toolkit.mjs`, `src/telegram-life-handlers.mjs`):** Live HTTPS-allowlisted `/weather`, `/fx`, `/define`, `/paper`, `/holiday`, `/nasa`, `/country`, and zero-network `/time`.
- **Scoped EN/AR reminders & SVG stickers:** `/remind`, `/reminders`, `/remind delete <id>` persisted in DO SQLite (and wiped cleanly by `/mydata delete`), plus deterministic XSS-safe `512x512` SVG stickers (`/sticker`).
- **Guest-first privacy (B25):** Ephemeral by default; explicit `/memory on`, `/memory off`, `/mydata export`, and `/mydata delete` commands across all 10 user-scoped tables.

---

## Honest Capability Matrix

| Capability | Status | Scope / Caveat |
|---|---|---|
| Core `BridgeState` dedupe, lease fencing, replay, sync catch-up | **PROVEN** | Verified offline in `node examples/demo.mjs` and `npm test` |
| Scoped per-purpose auth (`8/8` tokens, `SCOPED_TOKENS_STRICT=1`) | **PROVEN** | Live-enforced on maintainer Worker; self-hosters must issue 8 distinct tokens |
| Cloudflare Worker + SQLite DO ingress & DO quota guard (`-92%` idle `rowsRead`) | **PROVEN** | Single-owner `BridgeState` DO; free-tier quotas apply (`e60d6a18` telemetry) |
| 17-class task taxonomy & smart router policy enforcement | **CODE-ONLY (Wave 7)** | Wired live in `src/smart-task-router.mjs`; covered by unit tests |
| 21-language Telegram engine, life APIs, reminders, SVG stickers | **MERGED (`#221`–`#223`)** | Live webhook handlers wired in `src/ingress.mjs`; verify live post-deploy |
| Telegram `/muse` & `hex` | **PAUSED / RESTRICTED** | `muse` is `paused_by_owner`; `hex` is `temp_mic_locked` |
| Oversized Telegram media consumer (`19.5–100 MiB`) | **CODE-ONLY** | Requires owner-run Local Bot API Server; disabled by default |
| Notion inbound webhook on maintainer instance | **BLOCKED / HOLD** | Paused since `2026-12-12` pending endpoint verification |
| Multi-tenant team isolation | **NOT YET (Tracked: B09)** | Deploy separate Workers for lab vs. production workloads |
| ChatGPT custom MCP OAuth | **WORKSPACE-GATED** | Requires a ChatGPT workspace tier supporting custom OAuth MCP apps |

Full evidence and proof definitions live in [docs/CLAIMS.md](docs/CLAIMS.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md).

---

## Self-Hosted Setup

The maintainer's `wrangler.jsonc` retains live deployment bindings for CI compatibility. **Do not send private tasks to the maintainer's endpoint.** Deploy your own isolated Worker instead:

1. Copy [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) to `wrangler.local.jsonc` (untracked) and replace placeholder IDs.
2. Review [`.env.example`](.env.example) for required vs. optional variables and default-off feature gates (secret **NAMES only**).
3. Follow **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)** (including separate lab/production workspace isolation).
4. New to coding? Start with **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)**.

On Windows, optional local setup uses:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-windows.ps1
npm test
npx wrangler deploy --dry-run --config wrangler.local.jsonc
```

Set `AI_BRIDGE_WORKSPACE` (or pass `-WorkspaceRoot`) to keep logs, caches, worktrees, and job sandboxes in your chosen directory.

---

## Privacy, Data Flow & Deletion

- **Offline demo:** `node examples/demo.mjs` makes zero network requests and sends nothing off your machine.
- **Self-hosted Worker:** Task state, idempotency keys, lease metadata, delivery intents, and a rolling window of `1,000` audit rows reside in **your own** Cloudflare SQLite Durable Objects. Trace persistence and invocation logs are disabled by default (`traces.enabled: false`, `invocation_logs: false`).
- **External providers:** Text leaves your Worker only to channels or `$0` LLM providers you explicitly configure and enable.
- **Deletion:** Run `/mydata delete` in Telegram to wipe user-scoped data across all 10 tables, remove your Worker with `npx wrangler delete --config wrangler.local.jsonc`, delete your local `AI_BRIDGE_WORKSPACE` runtime directory, and revoke any tokens/webhooks in external dashboards.

---

## Orchestration Modes

```sh
node local/bridge-router.mjs --mode router --task "Review the current bridge and report actionable fixes"
```

Supported modes: `solo`, `router`, `council`, `builder-reviewer`, `parallel-research`, and `autonomous-pipeline`. Humans remain responsible for approvals, secrets, deploys, and merges.

---

## Further Documentation

- [System Flowsheet, Task Taxonomy & Rules](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [`src/task-taxonomy.mjs`](src/task-taxonomy.mjs)
- [Public Reusable Skills & Services](docs/PUBLIC-SKILLS-AND-SERVICES.md) (`skills/`, 6 portable MIT skills)
- [Free Public APIs & Zero-Key MCP Catalog](docs/FREE-PUBLIC-APIS-CATALOG.md)
- [Self-Hosting & Isolation Guide](docs/SELF-HOSTING.md) (`wrangler.selfhost.example.jsonc`, `.env.example`)
- [Getting Started](docs/GETTING-STARTED.md) · [Architecture](ARCHITECTURE.md) · [Deployment](DEPLOYMENT.md)
- [Ecosystem Interlinks](docs/ECOSYSTEM-INTERLINKS.md) · [Owner Change Log](docs/OWNER-CHANGE-LOG.md) · [Changelog](CHANGELOG.md)
- [Verified Claims](docs/CLAIMS.md) · [OSS Pattern Adoption](docs/OSS-PATTERN-ADOPTION.md) · [Attribution](ATTRIBUTION.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

## License

MIT — see [LICENSE](LICENSE). Bundled/adopted dependencies must stay `MIT`, `Apache-2.0`, `BSD`, or `ISC` (zero GPL/AGPL bundling).
