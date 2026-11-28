# Cloudflare deployment

The Worker uses a SQLite-backed Durable Object supported on Workers Free. Confirm the selected Cloudflare account is on Workers Free before publishing. The project has no verified connected Cloudflare account. A temporary preview account is outside the project deployment workflow.

## Authenticate and check the target

Use a securely bound Cloudflare API token with the narrowest supported Workers deployment role and resource scope, and bind the intended account ID as `CLOUDFLARE_ACCOUNT_ID`. For initial creation, Cloudflare may require account-level Workers deployment permission. Narrow the role to the created Worker when supported. Do not put token values in files or command arguments.

```sh
WRANGLER_SEND_METRICS=false npm exec --yes --package=wrangler@4.169.0 -- wrangler whoami
WRANGLER_SEND_METRICS=false npm exec --yes --package=wrangler@4.169.0 -- wrangler deploy --dry-run --outdir /tmp/ai-agent-bridge-worker-build
```

## Publish the intake Worker

Run only after account and plan verification. The initial deployment has no Slack app ID, team ID, or signing secret, so intake fails closed. It has no task dispatch routes.

```sh
WRANGLER_SEND_METRICS=false npm exec --yes --package=wrangler@4.169.0 -- wrangler deploy
```

Before enabling Slack, configure retention for inbox records and verify the dedicated Slack app identity. Store the signing secret through Wrangler's secure prompt: `wrangler secret put SLACK_SIGNING_SECRET`. Deploy with verified `SLACK_TEAM_ID` and `SLACK_APP_ID` variables, then use the emitted URL with the `/webhooks/slack` path. Read the [ingress contract](docs/ingress-contract.md) for status codes and boundaries.
