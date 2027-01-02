# AI-Agent-Bridge

[![Version: v3.23.0](https://img.shields.io/badge/version-v3.23.0-00d4aa.svg)](CHANGELOG.md)
[![Node.js >= 24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Budget: $0 Free-Tier](https://img.shields.io/badge/budget-%240%20free--tier-success.svg)](docs/SYSTEM-FLOWSHEET-AND-RULES.md)
[![Zero Runtime Deps](https://img.shields.io/badge/dependencies-0%20runtime-16a34a.svg)](package.json)
[![Live Edge Dashboard](https://img.shields.io/badge/edge%20dashboard-%240%20live-0ea5e9.svg)](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard)
[![Live Workbench](https://img.shields.io/badge/workbench-%240%20browser%20tools-7c3aed.svg)](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench)
[![BloomDay v12.6.1](https://img.shields.io/badge/BloomDay-v12.6.1%20live-f472b6.svg)](https://bloomday-api.khaledwalid164.workers.dev)
[![Codeforces 2291](https://img.shields.io/badge/CF%202291-878.233%20pts-f59e0b.svg)](docs/CODEFORCES-2291-CASE-STUDY.md)
[![Discussions](https://img.shields.io/badge/community-discussions-2563eb.svg)](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/khaledwalid164-dev/AI-Agent-Bridge)

> **Stop losing context between AI coding tools — run one `$0`, zero-dependency control plane on Cloudflare Workers + SQLite Durable Objects, with live browser tools you can use right now.**
>
> **Real-World Proof:** Both **[BloomDay (`v12.6.1`)](https://github.com/khaledwalid164-dev/bloomday)** (live cross-platform `$0` companion app) and **[Codeforces 2291 / ICPC Solver](https://github.com/khaledwalid164-dev/codeforces-2291-solver)** (`878.233 pts` live, `v12 +64.416 pts` local) were engineered, audited, and shipped using `AI-Agent-Bridge` multi-agent orchestration.
>
> **Hand off a task between AI tools. Go offline. Catch up in order.**

AI-Agent-Bridge gives solo builders and small engineering teams one authenticated, idempotent control plane connecting local coding CLIs (`Antigravity`, `Codex`, `Claude Code`, DeepSeek Harness `dsh`, `Goose`, `OpenCode`, `OpenBot`, read-only `Freefall`), Cloudflare Workers + SQLite Durable Objects (`BridgeState`, `OAuthState`), and chat/issue channels (`Telegram`, `Slack`, `Notion`, `Linear`, `GitHub`, signed email). It prevents duplicate execution, fences stale retries with monotonic lease tokens, enforces machine-readable task policies (`src/task-taxonomy.mjs`), keeps delivery intents durable across crashes, survives offline gaps with ordered catch-up, and runs at `$0` on eligible free tiers.

## Live `$0` Products You Can Use Right Now

Zero login, zero credit card, and zero API keys required to try these live surfaces right from GitHub:

| Product | What You Get Right Now (`$0`) | Launch / Source |
| :--- | :--- | :--- |
| **GitHub Pages Interactive Workbench** | **6 live browser-side tools:** Live A2A v1.0 & MCP Discovery Verifier (`ES256` `kid` + skills), `$0` Public API Workbench (Open-Meteo, 166-Currency FX, PubChem, Wikipedia EN/AR, Hacker News Top 5), `O(n)` False-Success & Secret Redactor Sandbox, Deterministic ChemEng/Physics Calculator (`PV=nRT`, Carnot, LMTD, Units), **AI Prompt & Handoff Cache Linter**, and **`$0` Free-Tier Quota & Routing Calculator** | [Open Live Workbench](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench) · [`docs/index.html`](docs/index.html) |
| **Live `$0` Edge Dashboard** | Nonce-CSP read-only Worker telemetry (`/health`, `/status`, A2A discovery), capability flags, `$0` Health & Quota Shield, and one-click Command Explorer | [Open Edge Dashboard](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard) · [`src/edge-dashboard.mjs`](src/edge-dashboard.mjs) |
| **`bridge-rs` Rust CLI** | Fast native terminal companion for status probes, lease-fenced dispatch, and live sync across Windows, Linux, and macOS | [Releases & Quickstart](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/releases) · [Interactive Quickstart](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#products-spotlight) |
| **Codeforces 2291 Showcase & Postmortem** | `v2`–`v13` C++20 solvers: `878.233 pts` live `v11_final` (`#402642550`), `v12` `+64.416 pts` over `350/350` valid local cases (`13.7–18.8M moves/sec` Lagrangian SA, `k=12` Bitmask DP + ALNS), `v13` narrow-window frontier DP + 3 opt-in `-D` ablation switches (`README_v13.md`), plus honest postmortem of contest bottlenecks fixed by releases from `v3.20.0` through Wave 31 | [Case Study](docs/CODEFORCES-2291-CASE-STUDY.md) · [`codeforces-2291-solver`](https://github.com/khaledwalid164-dev/codeforces-2291-solver) |

### Built with AI-Agent-Bridge — Open-Source Ecosystem

All public projects under the `AI-Agent-Bridge` umbrella (private contest sandboxes such as `cp-challenges` remain private):

| Project | Highlights | Links |
| :--- | :--- | :--- |
| **BloomDay (`v12.6.1`)** | **Built with AI-Agent-Bridge:** Bilingual Arabic RTL / English LTR daily companion & tracker (200 countries, 530 USDA recipes, 200 travel itineraries, 12,000 game Qs, 84 badges), NotebookLM-grade Study Studio, E2EE chunked vault, neural voice, printable A4 PDF, `0` TS errors, signed Android APK/AAB, Windows Portable, iOS Simulator & live `$0` PWA | [Live PWA](https://bloomday-api.khaledwalid164.workers.dev) · [GitHub Repo](https://github.com/khaledwalid164-dev/bloomday) · [Releases (APK/AAB)](https://github.com/khaledwalid164-dev/bloomday/releases) |
| **Codeforces 2291 / ICPC Solvers (`v2`–`v13`)** | **Built with AI-Agent-Bridge:** C++20 solver suite orchestrated across multi-agent runs: verified live `v11_final` (`#402642550`) = `878.233 pts`, `v12` = `+64.416 pts` over `v11_final` across `350/350` valid local cases, `v13` narrow-window frontier DP default ON + 3 opt-in `-D` ablation switches (`solvers/solver_2291_a_v13.cpp`, `README_v13.md`) | [Repo](https://github.com/khaledwalid164-dev/codeforces-2291-solver) · [`README_v13.md`](https://github.com/khaledwalid164-dev/codeforces-2291-solver/blob/main/README_v13.md) · [Case Study](docs/CODEFORCES-2291-CASE-STUDY.md) |
| **`bridge-rs` Rust CLI** | Native terminal companion for status probes, lease-fenced dispatch, and live sync across Windows, Linux, and macOS | [Releases](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/releases) · [Quickstart](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#products-spotlight) |
| **`chemeng-core-mcp` Scientific MCP** | Deterministic CoolProp / Cantera / ChemEng thermodynamic & physics verification MCP server | [`plugins/chemeng-core-mcp/README.md`](plugins/chemeng-core-mcp/README.md) |
| **GitHub Pages Interactive Workbench & Live `$0` Edge Dashboard** | 6 zero-login browser tools (A2A/MCP verifier, public APIs, `O(n)` redactor, ChemEng math, handoff cache linter, `$0` quota estimator) + read-only Worker telemetry | [Workbench](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench) · [Edge Dashboard](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard) |
| **Handoff & Prompt Cache Linter** | Zero-dependency linear `O(n)` linter for `AGENTS.md` / `CLAUDE.md` / handoff prompts: KV prefix cache stability (first 35%), token bloat tiers (`2k`/`4k`/`8k`), secret-literal hygiene, and handoff contract cues. CLI: `node src/handoff-lint.mjs AGENTS.md` (or `--stdin --json`) | [`src/handoff-lint.mjs`](src/handoff-lint.mjs) · [Try in Browser](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench) |
| **`$0` Free-Tier Quota Estimator** | Zero-dependency Cloudflare Workers Free + DO SQLite capacity calculator (`100k` req/day, `100k` `rowsWritten`, `5M` `rowsRead`, `10k` Neurons, `64` bindings) with bottleneck detection and packed `BRIDGE_FEATURE_FLAGS_JSON` snippet. CLI: `node src/cost-estimator.mjs --users 50 --msgs 10 --tools 2 --json` | [`src/cost-estimator.mjs`](src/cost-estimator.mjs) · [Try in Browser](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/#workbench) |
| **Drop-in GitHub Guard & `AGENTS.md` Starter** | Ready-to-copy read-only GitHub Actions workflow (`permissions: contents: read`, pinned SHAs, zero secrets) + cache-stable, zero-trust `AGENTS.md` starter template | [`templates/ai-agent-handoff-guard.yml`](templates/ai-agent-handoff-guard.yml) · [`templates/AGENTS.starter.md`](templates/AGENTS.starter.md) |

**Start Here:**
- **Live `$0` Edge Dashboard:** [https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard](https://ai-agent-bridge.khaledwalid164.workers.dev/dashboard)
- **Live Interactive Workbench & Showcase (GitHub Pages):** [https://khaledwalid164-dev.github.io/AI-Agent-Bridge/](https://khaledwalid164-dev.github.io/AI-Agent-Bridge/)
- **60-Second Self-Host:** `npm run init` ([docs/SELF-HOSTING.md](docs/SELF-HOSTING.md) · [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc))
- **Zero-Key Local Demo:** `node examples/demo.mjs`
- **Verify Live A2A & OAuth Discovery:** `npm run verify-a2a`
- **Codeforces 2291 Technical Case Study:** [docs/CODEFORCES-2291-CASE-STUDY.md](docs/CODEFORCES-2291-CASE-STUDY.md)
- **ChemEng Scientific MCP Showcase:** [plugins/chemeng-core-mcp/README.md](plugins/chemeng-core-mcp/README.md)
- **Plugin SDK (`v1.0.0`):** [docs/PLUGIN-SDK.md](docs/PLUGIN-SDK.md)
- **Agent Engineering Contract:** [AGENTS.md](AGENTS.md)
- **Good First Issues:** [Browse `good first issue` tickets](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) · [Contributor Guide](CONTRIBUTING.md)

**Quick Links:** [GitHub Discussions](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/discussions) · [Public Launch Kit](docs/LAUNCH-KIT.md) · [System Flowsheet & Rules](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [Troubleshooting & Quota](docs/TROUBLESHOOTING-AND-QUOTA.md) · [Public Skills](docs/PUBLIC-SKILLS-AND-SERVICES.md) · [Free Public APIs](docs/FREE-PUBLIC-APIS-CATALOG.md) · [Self-Hosting](docs/SELF-HOSTING.md) · [Security](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

> **Version & Provenance (`v3.23.0` / `W32`):** This release aligns `BRIDGE_VERSION = '3.23.0'` across `package.json`, `Cargo.toml`, `/`, `/health`, `/version`, `/dashboard`, and MCP `initialize.serverInfo.version` and builds on Wave 30 live ChatGPT sync (`/llms.txt`, `/project-brief.json`, `bridge_project_brief`) and Wave 31 Pass 12+13 hardening (26/26 closure, `/version` `no-store`, DO `state` threading into media extraction, dashboard probe timeout, and `drift-guardian` version-parity gate). Wave 31, earlier releases including `v3.21.1` (Wave 29), `v3.21.0` (hardening prep superseding Git tag `v3.20.0`), `v3.19.1`, `v3.19.0`, `v3.11.0` (`b7bebf59` / `bede5255`), [`c5a17926`](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/commit/c5a179268e9ce782bebc9ede9b4cfb88e8680103) (`PR #223`), and `dcd44fef` are documented in [CHANGELOG.md](CHANGELOG.md), [docs/OWNER-CHANGE-LOG.md](docs/OWNER-CHANGE-LOG.md), and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md) for provenance. Live capability claims and proof levels are tracked in [docs/CLAIMS.md](docs/CLAIMS.md).

---

## 60-Second Zero-Key Local Demo

Requires **Node.js `>= 24`**. The demo runs the real `BridgeState` Durable Object class against in-memory `node:sqlite` with outbound `fetch` disabled — **zero API keys, zero Cloudflare account, zero network calls**:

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

Run the automated test suite, doctor preflight, and A2A/OAuth endpoint verifier:

```sh
npm test
npm run doctor
npm run verify-a2a -- https://your-worker.workers.dev
```

### 60-Second Self-Host (`npm run init` or Deploy Button)

Click **Deploy to Cloudflare** above (configured via clean template [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) with zero personal IDs or secrets), or generate a clean, gitignored `wrangler.local.jsonc` and deploy to your own Cloudflare Workers free-tier account (stays online **24/7 even when your laptop is closed**):

```sh
npm run init -- --name my-ai-agent-bridge
npx wrangler deploy -c wrangler.local.jsonc
npm run verify-a2a -- https://my-ai-agent-bridge.<your-subdomain>.workers.dev
```

---

## Architecture Overview

See **[docs/SYSTEM-FLOWSHEET-AND-RULES.md](docs/SYSTEM-FLOWSHEET-AND-RULES.md)** for full Mermaid diagrams, all 17 task classes, tier rules (`T0`–`T3`), hard invariants, and rollback playbooks.

```mermaid
flowchart LR
  subgraph Channels["Authenticated Ingress & Clients"]
    TG["Telegram Bot (21 langs)"]
    SL["Slack Events / HITL"]
    GH["GitHub / Linear / Notion"]
    MCP["MCP OAuth 2.1 / A2A v1.0"]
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
    Chem["ChemEng Core MCP (CoolProp/Cantera)"]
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
  Daemon --> Chem
```

- **17-class task taxonomy (`src/task-taxonomy.mjs`):** Wired live into `src/smart-task-router.mjs` — enforces `T0`–`T3` tiers, sensitivity levels, B25 guest opt-in, verifiers (`physics_2nd_law`, `medical_citation_guard`, `strict_verdict_v1`, `artifact_receipt`), and hard blocks (`muse` paused by owner, `hex` temp-mic-locked).
- **Idempotent ingress & durable outbox:** Events collapse by `idempotency_key`; completions write `delivery_outbox` intents inside the same SQLite transaction with per-attachment receipts.
- **Lease-token fencing & conflict rejection:** Every job claim issues a monotonic `lease_token` and `lease_generation`; stale or conflicting `output_fingerprint` completions return `409`.
- **Ordered offline catch-up:** Monotonic `seq` cursors let an offline peer replay missed work strictly in order with UTF-8 byte-bounded pagination.
- **Strict scoped tokens:** `8/8` distinct per-purpose tokens (`SCOPED_TOKENS_STRICT=1`), disabling legacy shared-secret fallbacks.

---

## Transparent `$0` Cloudflare Free-Tier Limits Table

Designed from day one to stay strictly within Cloudflare Workers Free + Durable Objects SQLite quotas without silent billing escalation:

| Resource / Limit | Free-Tier Ceiling | Bridge Mitigation & Behavior |
| :--- | :--- | :--- |
| **Worker Requests** | `100k` req/day | Static cache-first reads, edge fast-path commands, and `503 Retry-After` load-shed under pressure |
| **Worker CPU Time** | `10ms` CPU target per invocation | Zero runtime npm dependencies, O(1) routing, and async DO/LLM offload |
| **DO SQLite Reads** | `5M` `rowsRead`/day | O(1) status counters, keyset + UTF-8 byte-capped pagination, and `-92%` idle read reduction |
| **DO SQLite Writes** | `100k` `rowsWritten`/day (writes halt until `00:00 UTC` if exceeded) | Zero idle writes, transactional dedupe, rolling `1,000`-row audit prune, and deferred non-critical alarms |
| **DO SQLite Storage** | `5 GB` storage | `14`-day terminal job prune, `512 KiB` outbox attachment cap, and rolling audit retention |
| **Worker Vars / Secrets** | `64` vars/secrets cap per Worker | Packed feature gates via `BRIDGE_FEATURE_FLAGS_JSON` (frees **`20` free slots** for provider/channel secrets) |

For the `10` / `100` / `1,000` / `10,000`-user capacity planning model, degradation ladder, and runbooks, see [docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md).

---

## 8 Reusable MIT Agent Skills

Portable, audited skills (`< 150` lines each) following the agentskills.io / OpenClaw format — lean third-person YAML frontmatter, explicit `requires` gating, negative constraints, and MIT licensing. Full catalog: [skills/README.md](skills/README.md) and [docs/PUBLIC-SKILLS-AND-SERVICES.md](docs/PUBLIC-SKILLS-AND-SERVICES.md).

| # | Skill | What It Solves |
| :--- | :--- | :--- |
| 1 | [durable-bridge-orchestrator](skills/durable-bridge-orchestrator/SKILL.md) | Idempotent ingress, monotonic lease fencing, transactional outbox, ordered catch-up |
| 2 | [zero-cost-llm-mesh](skills/zero-cost-llm-mesh/SKILL.md) | `$0` multi-provider failover, strict cost guards, exact model attribution, laptop-off routing |
| 3 | [cloudflare-do-quota-guard](skills/cloudflare-do-quota-guard/SKILL.md) | O(1) SQLite trigger counters, quota-aware backoff, keyset + UTF-8 byte pagination |
| 4 | [chemeng-physics-verifier](skills/chemeng-physics-verifier/SKILL.md) | Deterministic mass, energy, dimensional, and 2nd-law checks for engineering outputs |
| 5 | [safe-agent-sandbox](skills/safe-agent-sandbox/SKILL.md) | SSRF/redirect defense, constant-time HMAC, secret redaction, fail-closed verdicts |
| 6 | [public-life-assistant-apis](skills/public-life-assistant-apis/SKILL.md) | Zero-key public APIs (weather, FX, papers, holidays, clock), EN/AR reminders, SVG stickers |
| 7 | [offline-sync-outbox](skills/offline-sync-outbox/SKILL.md) | Durable FIFO outboxes, pinned destination identity, strict ACK validation, quarantine-before-advance, persistent `Retry-After` backoff, pruned-floor gap detection |
| 8 | [telegram-reliable-bot](skills/telegram-reliable-bot/SKILL.md) | Privacy-safe `update_id` receipts (zero stored text), `ambiguous` delivery states, fair round-robin `chat_id` scheduling, guest-first B25 deletion |

---

## Telegram Control Center & 21-Language Super-Assistant

Runs **24/7 on Cloudflare Edge even when your laptop is closed** (`Muse: paused_by_owner`).

### Telegram Super-Bot Commands

| Command | Aliases | What It Does (24/7 Cloud Edge) |
| :--- | :--- | :--- |
| `/council` | — | Multi-model consensus synthesis across `$0` cloud models |
| `/deep` | — | Deep multi-step reasoning & research synthesis on the edge |
| `/chatgpt` | `/gpt` | Direct cloud route via virtual `chatgpt-cloud` (`$0` Groq/OVH `openai/gpt-oss-120b`) |
| `/image` | `/draw`, `/img` | Zero-cost Gemini / Flux image generation delivered in-chat |
| `/voice` | `/tts`, `/say` | Expressive native TTS voice reply in detected language |
| `/file` | `/doc`, `/html`, `/pdf` | Generate and send structured cloud files, HTML5 guides, & PDFs |
| `/profile` | — | View or manage your persistent 24/7 Cloud SQLite DB profile |
| `/remember` | — | Save durable user preferences/facts in 24/7 Cloud SQLite DB |
| `/agents` | — | Live bridge mesh & agent availability check |
| `/remind` | `/reminders` | Scoped EN/AR reminders in DO SQLite (with ambiguous-time review) |
| `/fx` | — | Keyless live foreign-exchange conversion |
| `/weather` | — | Keyless live weather forecast |
| `/paper` | — | Keyless scientific paper lookup & summary (OpenAlex / arXiv) |
| `/chem` | `/pubchem` | Keyless PubChem molecular formula, MW, IUPAC & SMILES lookup |
| `/arxiv` | — | Keyless arXiv Atom preprint search (linear $O(n)$ XML parser) |
| `/hn` | `/hackernews` | Keyless Hacker News Top 5 stories (bounded subrequests) |
| `/wiki` | `/wikipedia` | Keyless Wikipedia REST v1 EN/AR concise summaries |

- **21 languages & scripts (`src/telegram-language.mjs`):** Zero-network, B25 guest-safe detection for `ar` (MSA + Egyptian/Gulf dialects), `en`, `fr`, `es`, `de`, `it`, `pt`, `ru`, `zh`, `ja`, `ko`, `tr`, `hi`, `ur`, `fa`, `he`, `el`, `th`, `id`, `nl`, `pl` with same-language response directives.
- **Guided control center:** `/demo` runs a safe in-chat tour without sending private data or requiring keys; `/help` and command menus answer in the detected language.
- **Keyless daily-life commands (`src/public-apis-toolkit.mjs`, `src/telegram-life-handlers.mjs`):** Live HTTPS-allowlisted `/weather`, `/fx`, `/define`, `/paper`, `/holiday`, `/nasa`, `/country`, `/chem`, `/arxiv`, `/hn`, `/wiki`, and zero-network `/time`.
- **Scoped EN/AR reminders with ambiguous review:** `/remind`, `/reminders`, `/remind delete <id>` persist in DO SQLite. Expressions that cannot be resolved deterministically (missing timezone, vague date, past time, or unclear locale) surface an explicit **ambiguous review** prompt instead of silently guessing; confirmed reminders are wiped by `/mydata delete`.
- **Deterministic SVG stickers:** `/sticker` generates XSS-safe `512x512` SVG output with strict XML escaping.
- **Guest-first privacy (B25):** Ephemeral by default; explicit `/memory on`, `/memory off`, `/mydata export`, and `/mydata delete` across all 15 user-scoped tables. No guest reminder is saved without an explicit command.

---

## Compatibility Matrix

| Surface | Supported / Target | Notes |
| :--- | :--- | :--- |
| Runtime | **Node.js 24+** | ESM, built-in `node:sqlite` and `node --test`; offline demo and bridge scripts |
| Scientific MCP runtime | **Python 3.12+** | CoolProp / Cantera / ChemEng MCP showcase under [`plugins/chemeng-core-mcp/README.md`](plugins/chemeng-core-mcp/README.md) (optional) |
| Host OS | **Windows 11**, **Linux**, **macOS** | Local daemon, CLI routers, and scripts; Windows PowerShell helpers are optional |
| Cloud compute | **Cloudflare Workers Free** + SQLite Durable Objects | No paid add-ons, no KV namespaces, `traces` and invocation logs disabled by default |
| Agent protocols | **MCP** (OAuth 2.1) and **A2A v1.0** | Scoped per-purpose tokens; `/.well-known/agent.json` & `agent-card.json` verified via `npm run verify-a2a` |
| Chat surface | Telegram (21 languages), Slack, Notion, Linear, GitHub | Notion webhook is hold on maintainer instance; self-hosters wire their own secrets |
| Budget | **`$0` Free Tier** | Free providers only; finite GitHub Actions minutes; graceful degradation documented below |

---

## Privacy, Retention & Safe Degradation (`$0` Free Tier)

- **Offline demo:** `node examples/demo.mjs` makes zero network requests, stores nothing on disk, and sends nothing off your machine.
- **Self-hosted Worker:** Task state, idempotency keys, lease metadata, delivery intents, and a rolling window of `1,000` audit rows reside in **your own** Cloudflare SQLite Durable Objects. Trace persistence and invocation logs are disabled by default (`traces.enabled: false`, `invocation_logs: false`).
- **Retention:** Audit history is bounded; `/mydata delete` removes user-scoped rows across all 15 tables, and operator deletion steps cover Worker removal, local workspace cleanup, and token/webhook revocation.
- **External providers:** Text leaves your Worker only to channels or `$0` LLM providers you explicitly configure and enable. Per-purpose scoped tokens replace shared secrets.
- **Safe degradation ladder:** When `$0` quotas tighten, the system degrades in order — serve from cache -> skip background recommendations -> defer non-critical alarms -> return `503` with `Retry-After` load-shed. No paid overage is triggered silently.
- **Capacity & runbooks:** Read [docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md) for the transparent `10` / `100` / `1,000` / `10,000`-user `$0` capacity model, degradation details, troubleshooting matrix, and multi-agent handoff cookbook. Report vulnerabilities per [SECURITY.md](SECURITY.md).

---

## Honest Capability Matrix

| Capability | Status | Scope / Caveat |
|---|---|---|
| Core `BridgeState` dedupe, lease fencing, replay, sync catch-up | **PROVEN** | Verified offline in `node examples/demo.mjs` and `npm test` |
| Scoped per-purpose auth (`8/8` tokens, `SCOPED_TOKENS_STRICT=1`) | **PROVEN** | Live-enforced on maintainer Worker; self-hosters must issue 8 distinct tokens |
| Cloudflare Worker + SQLite DO ingress & DO quota guard (`-92%` idle `rowsRead`) | **PROVEN** | Single-owner `BridgeState` DO; free-tier quotas apply |
| A2A v1.0 & OAuth 2.1 discovery (`agent-card.json` + `agent.json`) | **PROVEN** | `HTTP 200` alias supported on Worker and standalone adapter (`npm run verify-a2a`) |
| 17-class task taxonomy & smart router policy enforcement | **CODE-ONLY** | Wired in `src/smart-task-router.mjs`; covered by unit tests |
| 21-language Telegram engine, life APIs, reminders, SVG stickers | **MERGED** | Live webhook handlers wired in `src/ingress.mjs`; verify live after your own deploy |
| Telegram `/muse` & `hex` | **PAUSED / RESTRICTED** | `muse` is `paused_by_owner`; `hex` is `temp_mic_locked` |
| Oversized Telegram media consumer (`19.5–100 MiB`) | **CODE-ONLY** | Requires owner-run Local Bot API Server; disabled by default |
| Notion inbound webhook on maintainer instance | **BLOCKED / HOLD** | Paused pending endpoint verification |
| Multi-tenant team isolation | **NOT YET (Tracked)** | Deploy separate Workers for lab vs. production workloads |
| ChatGPT custom MCP OAuth | **WORKSPACE-GATED** | Requires a ChatGPT workspace tier supporting custom OAuth MCP apps |

Full evidence and proof definitions live in [docs/CLAIMS.md](docs/CLAIMS.md) and [docs/ECOSYSTEM-INTERLINKS.md](docs/ECOSYSTEM-INTERLINKS.md).

---

## Self-Hosted Setup & Contributing

The maintainer's `wrangler.jsonc` retains live deployment bindings for CI compatibility. **Do not send private tasks to the maintainer's endpoint.** Deploy your own isolated Worker instead:

1. Copy [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) to `wrangler.local.jsonc` (untracked) and replace placeholder IDs (or run `npm run init`).
2. Review [`.env.example`](.env.example) for required vs. optional variables and default-off feature gates (secret **NAMES only**).
3. Follow **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)** and the [Troubleshooting & Quota Guide](docs/TROUBLESHOOTING-AND-QUOTA.md).
4. Want to contribute? Read [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and pick a [`good first issue`](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22). New to coding? Start with **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)**.

---

## Orchestration Modes

```sh
node local/bridge-router.mjs --mode router --task "Review the current bridge and report actionable fixes"
```

Supported modes: `solo`, `router`, `council`, `builder-reviewer`, `parallel-research`, and `autonomous-pipeline`. Humans remain responsible for approvals, secrets, deploys, and merges. See the multi-agent handoff cookbook in [docs/TROUBLESHOOTING-AND-QUOTA.md](docs/TROUBLESHOOTING-AND-QUOTA.md) for `OpenCode` -> `Antigravity` -> `Claude Code` -> `Goose` -> `Codex <= gpt-6-luna low` handoffs.

---

## Further Documentation

- [System Flowsheet, Task Taxonomy & Rules](docs/SYSTEM-FLOWSHEET-AND-RULES.md) · [`src/task-taxonomy.mjs`](src/task-taxonomy.mjs)
- [Plugin SDK v1.0](docs/PLUGIN-SDK.md) · [ChemEng Core MCP Showcase](plugins/chemeng-core-mcp/README.md) · [Agent Contract (`AGENTS.md`)](AGENTS.md)
- [Troubleshooting & `$0` Quota Guide](docs/TROUBLESHOOTING-AND-QUOTA.md) · [Arabic Translation (`README.ar.md`)](README.ar.md)
- [Public Reusable Skills & Services](docs/PUBLIC-SKILLS-AND-SERVICES.md) (`skills/`, 8 portable MIT skills)
- [Free Public APIs & Zero-Key MCP Catalog](docs/FREE-PUBLIC-APIS-CATALOG.md)
- [Self-Hosting & Isolation Guide](docs/SELF-HOSTING.md) (`wrangler.selfhost.example.jsonc`, `.env.example`)
- [Getting Started](docs/GETTING-STARTED.md) · [Architecture](ARCHITECTURE.md) · [Deployment](DEPLOYMENT.md)
- [Ecosystem Interlinks](docs/ECOSYSTEM-INTERLINKS.md) · [Owner Change Log](docs/OWNER-CHANGE-LOG.md) · [Changelog](CHANGELOG.md)
- [Verified Claims](docs/CLAIMS.md) · [OSS Pattern Adoption](docs/OSS-PATTERN-ADOPTION.md) · [Attribution](ATTRIBUTION.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

## License

MIT — see [LICENSE](LICENSE). Bundled/adopted dependencies must stay `MIT`, `Apache-2.0`, `BSD`, or `ISC` (zero GPL/AGPL bundling).
