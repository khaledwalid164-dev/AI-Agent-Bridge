# AI-Agent-Bridge in 10 minutes

This is a personal agent bridge, not a hosted account you can safely share. You choose which local AI tools and optional services to connect. Start with a local task; add cloud or messaging services only when you need them.

## What happens to a task

1. It arrives from a local command, an authenticated MCP client, or an enabled webhook.
2. The Worker validates it and records it in its SQLite-backed queue.
3. A connected local daemon or configured cloud runner claims it.
4. The selected provider runs it and reports the result.
5. The result appears in job status and may be sent to a configured reply target.

Queueing is not completion. Look for a terminal `succeeded`, `blocked`, or `dead_letter` status and check which provider actually ran it.

## Start without connecting accounts

Install Git and Node.js 22+, clone the repository, and follow [INSTALL.md](../INSTALL.md). Then try a local read-only task:

```powershell
node scripts/bridge-router.mjs --mode router --task "Explain what this project does in five plain-language bullets. Do not change any files."
```

This needs a provider installed and signed in. To inspect the project without AI credentials, run `npm test` and `node evals/run-zero-cost-evals.mjs`; those checks do not require provider keys.

## Add only what you need

| Optional choice | What it adds | What you need |
|---|---|---|
| Local Codex, Goose, Gemini, or another supported CLI | Local task execution | Install and authenticate that CLI yourself |
| Cloudflare Worker | Webhooks, MCP, queue, status, optional Workers AI | Your Cloudflare account and Worker secrets |
| Slack, Notion, Linear, or Telegram | Task intake and/or replies | Your own app/webhook and matching signing credentials |
| Gmail/Instinct trigger | Email-based task intake | Your Google Apps Script authorization and sender allowlist |
| GitHub Actions runner | Event-driven off-device tasks | Your repo configuration, secrets, and available free minutes |
| ChemEng tools | Local scientific calculations | Optional Python environment and dependencies |

You can leave every row disconnected. To remove an integration, disable its provider-side webhook/app and remove its local/Worker configuration. Do not delete shared queue or OAuth Durable Object bindings while you still use those features.

## Try one end-to-end task

After you configure your own Worker, daemon, and one authenticated entry point, send this exact text to your own connected Telegram bot or MCP client:

```text
/router Read README.md and INSTALL.md. Explain in plain language how a beginner can run one read-only task, which integrations are optional, and what could incur a cost. Do not modify files. Cite the sections you used.
```

Expected result: a queued job is claimed by the daemon or configured runner, the result names the provider, and a readable answer returns. If it stays queued, check daemon connection. If it is blocked or fails, use the returned reason. Do not send private data to the maintainer's demonstration Worker.

## Cost, privacy, and limits

- The project aims for `$0` with eligible free tiers and local tools. Quotas are finite and can change; zero cost is not guaranteed.
- Cloud execution needs a configured runner/provider. GitHub Actions is event-driven and limited by account minutes; it is not an always-on computer.
- Local execution depends on the PC being awake and provider login/quota.
- Keep secrets in your OS/provider secret store. Never put them in Git, task text, issue reports, or screenshots.
- The default deployment is single-owner; it is not a multi-tenant hosted service.

Before relying on any capability, read [the claims ledger](CLAIMS.md). When reporting a bug, include sanitized output and reproduction steps, without secrets or personal data.
