# Deploy your own Cloudflare Worker

The Worker in this repository is configured for a single owner's deployment. Its public source does not contain the owner's secrets. Do not send private or sensitive tasks to the maintainer's shared live Worker; deploy a separate instance and bind your own credentials.

## Prerequisites

- A Cloudflare account with Workers and SQLite Durable Objects available on the plan you intend to use.
- Node.js 22+ and the dependencies installed from the repository lockfile.
- Wrangler authenticated to the account that will own the Worker.
- Review the current Cloudflare pricing and free-tier quotas before deployment. `$0` is a target under eligible free allowances, not a guarantee: quota exhaustion, optional providers, Actions minutes, and future pricing can change availability or cost.

## Build and deploy

From the repository root:

```powershell
npm ci
node --test
node evals/run-zero-cost-evals.mjs
npx wrangler whoami
npx wrangler deploy --dry-run
npx wrangler deploy
```

Keep `traces.enabled`, `traces.persist`, and `logs.invocation_logs` disabled as specified in `wrangler.jsonc`. Keep the `BridgeState` and `OAuthState` Durable Object bindings/migrations intact. Do not add paid storage or KV bindings without revisiting the project's cost policy and tests.

## Configure integrations selectively

Use Wrangler's interactive secret prompt to bind only the values required for your use case; never pass secret values as command-line text or commit them. Typical integrations may need a Worker bearer/HMAC secret, OAuth owner PIN/signing configuration, or provider-specific webhook secrets. Consult [the ingress contract](docs/ingress-contract.md) and each provider's current setup documentation for exact names and signature requirements. The sample environment file contains names/placeholders only.

You do not need Slack, Notion, Linear, Telegram, an email trigger, GitHub Actions, or a cloud model to run local-only tasks. Add one integration at a time and verify its signature/replay behavior before enabling it.

## Verify the deployed instance

Replace `<your-worker-url>` with the URL Wrangler reports:

```powershell
Invoke-WebRequest 'https://<your-worker-url>/health' -UseBasicParsing
Invoke-WebRequest 'https://<your-worker-url>/.well-known/agent-card.json' -UseBasicParsing
```

Use an OAuth-enabled MCP client for `/mcp`; do not place a long-lived bearer token in a shared URL or documentation. Configure your own daemon/runner to connect to your own Worker. Check that a test task reaches a terminal status and that the reported provider/execution plane matches the execution you actually enabled.

## Operations and rollback

- Review Cloudflare usage and provider quotas; free-tier limits are finite.
- Back up only non-secret configuration and export any audit evidence you need before the configured bounded retention window expires.
- To roll back, deploy a previously reviewed commit with Wrangler and verify `/health`; do not delete Durable Object data unless you intend to discard queued jobs, OAuth sessions, and audit history.
- If a provider credential is exposed, revoke/rotate it at the provider and update the Worker secret store. A Git ignore rule does not remove a credential from Git history.

See [INSTALL.md](INSTALL.md) for local setup and [docs/CLAIMS.md](docs/CLAIMS.md) for which integrations have been verified on the maintainer's instance versus what a new owner must configure.
