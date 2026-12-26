# Self-Hosting & Workspace Isolation Guide

This guide explains how to deploy your own isolated instance of **AI-Agent-Bridge** without touching the maintainer's deployment, bot, or workspace IDs.

> **Never commit secret values.** All entries below use environment variable and Cloudflare secret **NAMES only**. Store real secrets with `npx wrangler secret put <NAME>` (Cloudflare Worker) or your OS keychain/vault locally.

---

## 1. Audit of `wrangler.jsonc` (B24)

The repository's default [`wrangler.jsonc`](../wrangler.jsonc) retains the maintainer's live production bindings so CI checks and existing deployments remain intact. It contains **zero secrets**, but the following non-secret `vars` are owner-specific and **must be replaced** when self-hosting:

| Var in `wrangler.jsonc` | Owner-Specific? | Self-Hosted Action |
|---|---|---|
| `name` (`ai-agent-bridge`) | Yes (Worker name) | Choose your own Worker name (e.g. `my-ai-agent-bridge`) |
| `BRIDGE_ENV` | No | Keep `"production"` (or `"staging"` for a lab Worker) |
| `SLACK_CHANNEL_ID` | Yes (Slack channel ID) | Replace with your Slack channel ID or remove if unused |
| `NOTION_DB_DAILY_OPS` | Yes (Notion DB ID) | Replace with your database ID or placeholder |
| `NOTION_DB_CONTENT_PIPELINE` | Yes (Notion DB ID) | Replace with your database ID or placeholder |
| `NOTION_DB_AGENT_LEDGER` | Yes (Notion DB ID) | Replace with your database ID or placeholder |
| `GITHUB_REPO` | Yes (`owner/repo`) | Replace with your repository or placeholder |

The `env.staging` block inside `wrangler.jsonc` already isolates staging with `STAGING_NOT_CONFIGURED` placeholders.

For a completely neutral starting point, copy [`wrangler.selfhost.example.jsonc`](../wrangler.selfhost.example.jsonc) to `wrangler.local.jsonc` (untracked) and fill in only the values for your own account.

---

## 2. Clean Self-Hosted Deployment Steps

Prerequisites: Node.js `>= 24`, a free Cloudflare account, `npx wrangler login`, and **`compatibility_flags: ["nodejs_compat"]`** (already configured in both `wrangler.jsonc` and `wrangler.selfhost.example.jsonc` — required for `node:crypto` and runtime compatibility).

1. **Try the offline demo first (zero accounts, zero API keys):**
   ```sh
   node examples/demo.mjs
   ```
2. **Create your neutral Worker config:**
   ```sh
   cp wrangler.selfhost.example.jsonc wrangler.local.jsonc
   ```
   Edit `name` and any non-secret `vars` you intend to use (`SLACK_CHANNEL_ID`, `NOTION_DB_*`, `GITHUB_REPO`). Leave unused integrations as placeholders. To stay well under Cloudflare's 64 vars+secrets binding ceiling, pack the 20 boolean feature gates into the single `BRIDGE_FEATURE_FLAGS_JSON` var (see [`.env.example`](../.env.example) for the complete list of allowed keys; direct env bindings still override JSON entries).
3. **Generate scoped per-purpose tokens (8 distinct random values recommended):**
   Bind each secret name with `npx wrangler secret put <NAME> --config wrangler.local.jsonc`:
   - Core operator & internal boundary: `BRIDGE_MASTER_TOKEN`, `BRIDGE_INTERNAL_DO_TOKEN`, `BRIDGE_INTERNAL_MCP_TOKEN`
   - Local daemon & job callbacks: `BRIDGE_DAEMON_TOKEN`, `BRIDGE_JOB_CALLBACK_TOKEN`
   - Cloud runner & relay: `CLOUD_CALLBACK_SECRET`, `BRIDGE_MESH_RELAY_TOKEN`, `OPENCLAW_API_TOKEN`
   - Enable strict separation once all 8 distinct tokens are set: `SCOPED_TOKENS_STRICT` (`1`)
   - Optional OAuth consent PIN: `CF_OAUTH_OWNER_PIN`
   - Optional webhook HMAC secret: `CF_HMAC_SECRET`
4. **Deploy your Worker:**
   ```sh
   npx wrangler deploy --config wrangler.local.jsonc
   ```
   Verify health at `https://<your-worker>.<your-subdomain>.workers.dev/health`.
5. **Point local tools explicitly at your own endpoint:**
   Copy `.env.example` to an untracked `.env` and set `BRIDGE_WORKER_URL`, `BRIDGE_BASE_URL`, and `AI_BRIDGE_WORKSPACE` explicitly so no client defaults to another deployment.

> **Important:** Verify your Worker URL in every connected daemon, runner, and webhook before sending private tasks. Never send private work to the maintainer's public URL.

---

## 3. Isolated Lab / Testing Workspace (Recommended)

Do not share a single `BridgeState` Durable Object between production tasks and experiments or public testers (see audit item **B09**):

- Deploy a **second Worker** (for example `my-ai-agent-bridge-lab`) with its own `BRIDGE_STATE` and `OAUTH_STATE` Durable Objects.
- Use a separate Telegram bot (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_WEBHOOK_SECRET`), separate Slack channel, and completely distinct token values.
- Do **not** attach your personal laptop daemon or filesystem permissions to the lab Worker.
- Track its URL under `BRIDGE_LAB_WORKER_URL` and local scratch dir under `BRIDGE_LAB_WORKSPACE` in your untracked `.env`.

---

## 4. Optional Integrations & Secret Names

| Integration | Required Secret Names (values never committed) | Default State |
|---|---|---|
| Telegram | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ALLOWED_CHAT_ID` | Off / allowlist-only |
| Slack | `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_APP_TOKEN`, `SLACK_HITL_ALLOWED_USERS` | Off |
| Notion | `NOTION_TOKEN`, `NOTION_WEBHOOK_SECRET` | Off (`NOTION_ALLOW_VERIFICATION` setup-only) |
| Linear | `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SECRET` | Off |
| GitHub Actions Runner | `GITHUB_DISPATCH_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `CLOUD_CALLBACK_SECRET` | Off |
| Email | `EMAIL_WEBHOOK_SECRET`, `ALLOWED_EMAIL_SENDERS` (fails closed when empty) | Off |
| `$0` / External LLM APIs | `GEMINI_API_KEY`, `GROQ_API_KEY`, `COHERE_API_KEY`, `ZAI_API_KEY`, `OVHCLOUD_API_KEY`, `LLM7_API_KEY`, `OPENROUTER_API_KEY` | Optional |

See [`.env.example`](../.env.example) for the complete list of default-off exact-`1` feature gates.

---

## 5. Privacy, Data Flow, Retention & Deletion

### What stays local vs. what leaves your device
- **Offline demo (`examples/demo.mjs`):** Nothing leaves your machine. Network calls are explicitly disabled.
- **Self-hosted Worker:** Task payloads, idempotency keys, lease metadata, delivery intents, and rolling audit rows are stored in **your own** Cloudflare SQLite Durable Objects (`BridgeState` and `OAuthState`).
- **Configured reply channels / LLM providers:** Task text is sent to whichever provider or channel you explicitly enable (for example Telegram, Slack, Workers AI, Gemini, Groq, or your local CLI daemon). `wrangler.selfhost.example.jsonc` disables Cloudflare trace persistence (`traces.enabled: false`, `invocation_logs: false`).
- **Local daemon:** Keeps logs, job sandboxes, and secrets inside your configured `AI_BRIDGE_WORKSPACE`. On Windows, secret values can be stored encrypted in DPAPI rather than plaintext `.env` files.

### Retention
- `BridgeState` keeps a bounded rolling window of `1,000` audit rows (oldest rows pruned transactionally on insert).
- Terminal jobs are pruned on maintenance alarms (14-day window; see audit item **B16** for ongoing per-table retention mapping across outbox/sync tables).
- Cloud trace retention is disabled in both `wrangler.jsonc` and `wrangler.selfhost.example.jsonc`.

### Deleting your data
- **Worker state:** Delete or purge the Worker and its Durable Object namespaces from your Cloudflare dashboard (`npx wrangler delete --config wrangler.local.jsonc`).
- **Local state:** Remove your configured `AI_BRIDGE_WORKSPACE` job folders, caches, and untracked `.env` file.
- **External providers:** Revoke tokens and webhooks in Telegram BotFather, Slack, Notion, Linear, GitHub, and any LLM provider dashboards you enabled.

---

## 6. Operational Quota Guardrails ($0 Free Tier)

Cloudflare Workers Free enforces daily SQLite Durable Object quotas on both `rowsRead` and `rowsWritten`. Polling loops (`/status`, `/sync`, `/daemon`) can exhaust `rowsRead` even when `rowsWritten` is low (see the 2026-12-19 incident recorded in [`docs/OWNER-CHANGE-LOG.md`](OWNER-CHANGE-LOG.md)).

Recommended self-hosted habits:
- Prefer push/WebSocket hibernation (`/ws/daemon`) and cursor-based catch-up (`since_seq`) over tight polling intervals.
- Keep `observability.traces.enabled: false` and `logs.invocation_logs: false`.
- Monitor daily `rowsRead` and `rowsWritten` in Cloudflare Analytics before scaling traffic.
