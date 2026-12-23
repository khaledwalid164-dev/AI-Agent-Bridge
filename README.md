# AI-Agent-Bridge

**Durable multi-agent orchestration & recovery bridge across AI coding CLIs, cloud workers, and chat.**

AI-Agent-Bridge gives solo builders and small engineering teams one authenticated, idempotent control plane connecting local coding CLIs (Codex, Claude Code, DeepSeek Harness `dsh`, Goose), Cloudflare Workers + SQLite Durable Objects (`BridgeState`, `OAuthState`), and chat/issue channels (Telegram, Slack, Notion, Linear, GitHub, signed email). It prevents duplicate execution, fences stale retries with monotonic lease tokens, keeps delivery intents durable across crashes, and targets `$0` operation on eligible free tiers.

> **Version & Deploy Transparency (2026-12-23):** Audited `main` snapshot is [`ce4b828`](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/commit/ce4b828a2b378e7e03bad613721f7d71f4d1d040) (`PR #206`). Maintainer production Worker v515 is `c22a15a8-6aa9-4792-8528-31f096e24794` (deployed `2026-12-19T04:57:01Z`). A 38-item engineering audit (`B01–B38`: 12 P0, 18 P1, 8 P2) is open and actively tracked in [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md). This README does **not** claim production is defect-free; see the honest capability matrix and known limits below.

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

## Architecture

```mermaid
flowchart LR
  subgraph Channels["Authenticated Ingress & Clients"]
    TG["Telegram Bot"]
    SL["Slack Events / HITL"]
    GH["GitHub / Linear / Notion"]
    MCP["MCP OAuth 2.1 Clients"]
    EM["Signed Email"]
  end

  subgraph Edge["Cloudflare Edge (Workers Free, $0)"]
    Worker["Cloudflare Worker"]
    BS[("BridgeState DO (SQLite)")]
    OS[("OAuthState DO (SQLite)")]
    WAI["Workers AI / $0 LLM Mesh"]
  end

  subgraph Local["Local Host / Optional Runner"]
    Daemon["Local Daemon (WS + HTTPS)"]
    CLI["Codex / Claude Code / DSH / Goose"]
  end

  TG --> Worker
  SL --> Worker
  GH --> Worker
  EM --> Worker
  MCP --> OS
  MCP --> Worker
  Worker --> BS
  Worker --> WAI
  Daemon <-->|lease-fenced jobs| Worker
  Daemon --> CLI
```

- **Idempotent ingress:** Events are keyed by `idempotency_key`; duplicate deliveries collapse cleanly.
- **Lease-token fencing:** Every job claim issues a `lease_token` and monotonic `lease_generation`; stale completions are rejected.
- **Durable delivery outbox:** Completion writes the reply intent inside the same SQLite transaction to avoid duplicate sends.
- **Ordered offline catch-up:** Clients recover missed live-sync events via monotonic `since_seq` cursors.
- **Strict scoped tokens:** Supports 8 distinct per-purpose tokens (`SCOPED_TOKENS_STRICT=1`), disabling legacy shared-secret fallbacks.

---

## Honest Capability Matrix

| Capability | Status | Scope / Caveat |
|---|---|---|
| Core `BridgeState` dedupe, lease fencing, replay, sync catch-up | **PROVEN** | Verified offline in `node examples/demo.mjs` and `npm test` |
| Scoped per-purpose auth (`8/8` tokens, `SCOPED_TOKENS_STRICT=1`) | **PROVEN** | Live-enforced on maintainer Worker; self-hosters must issue 8 distinct tokens |
| Cloudflare Worker + SQLite DO ingress (`/inbox`, `/mcp`, `/webhooks/*`) | **PROVEN** | Single-owner `BridgeState` DO; free-tier `rowsRead`/`rowsWritten` quotas apply |
| Telegram Tier-0 fast-path & Bot API transport | **PROVEN** | Owner allowlist first; public users default-off |
| Telegram `/muse`, `/instinct`, `/dot`, `/dual`, `/trio`, `/quad` | **LIVE-UNPROVEN / CODE-ONLY** | Exact-`1` default-off gates; not all legs verified live |
| Oversized Telegram media consumer (`19.5–100 MiB`) | **CODE-ONLY** | Requires owner-run Local Bot API Server; disabled by default |
| Notion inbound webhook on maintainer instance | **BLOCKED / HOLD** | Paused since 2026-12-12 pending endpoint verification |
| Multi-tenant team isolation | **NOT YET (Tracked: B09)** | Current design uses one `BridgeState` per deployment; deploy separate Workers for lab vs prod |
| Zero-config Windows installer | **PARTIAL (Tracked: B20/B21)** | Core setup works; optional vault/service steps require explicit config |
| ChatGPT custom MCP OAuth | **WORKSPACE-GATED** | Requires a ChatGPT workspace tier that supports custom OAuth MCP apps |

Full evidence and proof definitions live in [docs/CLAIMS.md](docs/CLAIMS.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md).

---

## Self-Hosted Setup

The maintainer's `wrangler.jsonc` retains live deployment bindings for CI compatibility. **Do not send private tasks to the maintainer's endpoint.** Deploy your own isolated Worker instead:

1. Copy [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) to `wrangler.local.jsonc` (untracked) and replace placeholder IDs.
2. Review [`.env.example`](.env.example) for required vs. optional variables and default-off feature gates (secret **NAMES only**).
3. Follow the complete walkthrough in **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)** (including separate lab/production workspace isolation).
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
- **External providers:** Text leaves your Worker only to channels or LLM providers you explicitly configure and enable. Email ingress fails closed when `ALLOWED_EMAIL_SENDERS` is empty.
- **Deletion:** Remove your Worker and DO state with `npx wrangler delete --config wrangler.local.jsonc`, delete your local `AI_BRIDGE_WORKSPACE` runtime directory, and revoke any tokens/webhooks in external dashboards. See [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md#5-privacy-data-flow-retention--deletion) for full retention details.

---

## Orchestration Modes

```sh
node local/bridge-router.mjs --mode router --task "Review the current bridge and report actionable fixes"
```

Supported modes: `solo`, `router`, `council`, `builder-reviewer`, `parallel-research`, and `autonomous-pipeline`. Humans remain responsible for approvals, secrets, deploys, and merges.

---

## Known Limitations & Free-Tier Guardrails

- **Cloudflare DO quotas:** Free-tier `rowsRead` and `rowsWritten` caps are enforced daily. Excessive polling caused the 2026-12-19 `rowsRead` quota incident (`5,072,489` rows read in one day); see [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md).
- **Single-scope Worker:** Sharing one Worker mixes queue capacity across callers; deploy separate Workers for lab/testing and personal use.
- **Audit window:** `BridgeState` retains the latest `1,000` audit rows in a rolling ring buffer — it is not a permanent archive.
- **Local daemon availability:** Local CLI agents run only while your host machine is online and authenticated.
- **GitHub Actions runner:** Event-driven and fair-use quota-bound; not an always-on VM.

---

## Further Documentation

- [Self-Hosting & Isolation Guide](docs/SELF-HOSTING.md) (`wrangler.selfhost.example.jsonc`, `.env.example`)
- [Getting Started](docs/GETTING-STARTED.md)
- [Architecture](ARCHITECTURE.md) · [Deployment](DEPLOYMENT.md) · [Security](SECURITY.md) · [Attribution](ATTRIBUTION.md)
- [Ecosystem Interlinks](docs/ECOSYSTEM-INTERLINKS.md) · [Owner Change Log](docs/OWNER-CHANGE-LOG.md) · [Changelog](CHANGELOG.md)
- [Verified Claims](docs/CLAIMS.md) · [Safe Self-Healing](docs/self-healing.md) · [ChatGPT Integration](docs/chatgpt-integration.md)
- [OSS Pattern Adoption](docs/OSS-PATTERN-ADOPTION.md)

## License

MIT — see [LICENSE](LICENSE).
