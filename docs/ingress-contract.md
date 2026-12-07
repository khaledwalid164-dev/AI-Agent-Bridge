# Slack ingress contract

Slack sends `POST /webhooks/slack` with its usual timestamp and signature headers. The Worker caps the UTF-8 request at 32 KiB, validates the signature and five-minute timestamp window, and checks the configured workspace, app, and channel before passing a normalized message to the SQLite Durable Object.

The inbox stores at most one record per Slack event ID. The endpoint responds with 200 after persistence. Replays of a persisted event ID also return 200. Storage failures return 503 so Slack can retry. Missing configuration returns 503, malformed or out-of-scope requests return 400, and bot messages and unsupported message variants receive 200 without creating a record. Slack URL verification requires a valid request signature.

Inbox records retain Slack user and thread identifiers. Their message text can contain claims about the agent or task. A downstream consumer must independently verify a task grant before routing any work. This endpoint does not dispatch tasks or open a public read API.

## Deployment settings

Set `SLACK_SIGNING_SECRET` through the Worker secret store. Supply `SLACK_TEAM_ID`, `SLACK_APP_ID`, and `SLACK_CHANNEL_ID` (`C0CML04BXS6`) for the installed bridge app, plus `SLACK_BOT_TOKEN` for HITL notifications and replies. Note `local/slack/manifest.json` keeps Socket Mode disabled (`socket_mode_enabled: false`) so Slack stays serverless HTTP under `$0` guardrails.
