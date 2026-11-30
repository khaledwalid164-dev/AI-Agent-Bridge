# Security Policy

## Reporting a Vulnerability
This repository is currently **Private** while historical commit audits and token rotations complete. Do **not** open public issues containing secrets, webhook signing keys, or raw stack traces. Report security issues directly to the repository owner (`@khaledwalid164-dev`).

## Security Controls Enforced
- **Fail-Closed Ingress:** All webhook endpoints validate cryptographic HMAC signatures (`verifyBridgeHmac`, `verifySlackSignature`, `verifyNotionSignature`, Linear SHA-256 hex) and 32 KiB body caps before Durable Object storage.
- **SSRF Protection:** `assertPublicUrl()` + manual redirects reject private, loopback, link-local, metadata, and IPv4-mapped IPv6 targets.
- **Monotonic Lease Fencing:** `claimNextJob()` issues a monotonically increasing `lease_token` verified on `/jobs/complete` to prevent stale daemon attempts from overwriting reclaimed jobs.
- **Secret Hygiene:** `redactSensitiveText()` strips tokens/keys from SQLite error records, Slack completion posts, and rotating logs on `E:\AI-Workspace\logs`.
