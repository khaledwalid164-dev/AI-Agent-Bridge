# Security Policy

## Reporting a Vulnerability
Please do **not** open public issues containing exploit details, secrets, webhook signing keys, personal data, or raw stack traces. Use GitHub's private vulnerability reporting for this repository when available; otherwise contact the repository owner (`@khaledwalid164-dev`) privately. Include the affected commit or version, impact, and reproducible steps, but redact credentials and customer data. The maintainer will acknowledge reports and coordinate a fix and disclosure timeline with the reporter.

Never commit credentials, tokens, OAuth files, `.env` files, or local runtime state. If a credential is exposed, revoke or rotate it immediately; removing it from the current tree does not remove it from Git history.

## Security Controls Enforced
- **Fail-Closed Ingress:** All webhook endpoints validate cryptographic HMAC signatures (`verifyBridgeHmac`, `verifySlackSignature`, `verifyNotionSignature`, Linear SHA-256 hex) and 32 KiB body caps before Durable Object storage.
- **SSRF Protection:** `assertPublicUrl()` + manual redirects reject private, loopback, link-local, metadata, and IPv4-mapped IPv6 targets.
- **Monotonic Lease Fencing:** `claimNextJob()` issues a monotonically increasing `lease_token` verified on `/jobs/complete` to prevent stale daemon attempts from overwriting reclaimed jobs.
- **Secret Hygiene:** `redactSensitiveText()` strips tokens/keys from SQLite error records, Slack completion posts, and rotating logs on `E:\AI-Workspace\logs`.
