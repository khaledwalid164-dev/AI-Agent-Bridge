# Security Policy

## Supported Versions

| Version / Branch | Support Status | Notes |
|---|---|---|
| `main` (`v3.20.x` / `v3.21.x` hardening) | Supported | Active security patches and hardening (`>= c5a17926`) |
| Self-hosted forks from latest `main` | Supported (best effort) | Must use neutral [`wrangler.selfhost.example.jsonc`](wrangler.selfhost.example.jsonc) |
| Legacy pre-Wave-3 commits (`< 78dd8c1f`) | End of life | Upgrade to latest `main` for B01–B38 and B25 privacy fixes |

## Reporting a Vulnerability

Please do **not** open public issues containing exploit details, secrets, webhook signing keys, personal data, or raw stack traces.

1. Use **GitHub Private Vulnerability Reporting** at [https://github.com/khaledwalid164-dev/AI-Agent-Bridge/security/advisories/new](https://github.com/khaledwalid164-dev/AI-Agent-Bridge/security/advisories/new) (`Security` tab -> `Report a vulnerability`) when available.
2. Otherwise contact the repository maintainer (`@khaledwalid164-dev`) privately through GitHub.
3. Include the affected commit SHA, component, impact assessment, and redacted reproduction steps.

The maintainer will acknowledge vulnerability reports **within 7 days**, coordinate triage, and target a **30 to 90 days** coordinated disclosure timeline with the reporter.

Never commit credentials, tokens, OAuth files, `.env` files, DPAPI vaults, or local runtime state. If a credential is exposed, **revoke or rotate it immediately**; deleting it from HEAD does not purge it from Git history.

## Security Architecture & Enforced Invariants

For the full machine-readable rules and diagrams, see [docs/SYSTEM-FLOWSHEET-AND-RULES.md](docs/SYSTEM-FLOWSHEET-AND-RULES.md) and [`src/task-taxonomy.mjs`](src/task-taxonomy.mjs).

- **Scoped Per-Purpose Tokens (`SCOPED_TOKENS_STRICT=1`):** 8 distinct per-purpose tokens (`BRIDGE_DAEMON_TOKEN`, `BRIDGE_JOB_CALLBACK_TOKEN`, `BRIDGE_INTERNAL_DO_TOKEN`, `BRIDGE_INTERNAL_MCP_TOKEN`, `CLOUD_CALLBACK_SECRET`, `BRIDGE_MESH_RELAY_TOKEN`, `OPENCLAW_API_TOKEN`, `BRIDGE_MASTER_TOKEN`). Legacy shared-secret fallbacks are disabled under strict mode.
- **Fail-Closed Ingress & HMAC:** All webhook endpoints verify constant-time cryptographic HMAC signatures (`verifyBridgeHmac`, `verifySlackSignature`, `verifyNotionSignature`, Linear SHA-256 hex) **before** `JSON.parse()`, enforcing `32 KiB` ingress and `256 KiB` callback body caps prior to Durable Object storage.
- **SSRF & Prompt-Injection Isolation:** `assertPublicUrl()` permits `https:` port `443` only, uses `redirect: 'manual'`, blocks private/loopback/link-local/metadata and IPv4-mapped IPv6 addresses, strips cookies/auth headers, and wraps fetched web text in `<untrusted_web_content>` tags.
- **Monotonic Lease Fencing & B14 Conflict Rejection:** `claimNextJob()` issues monotonic `lease_token` and `lease_generation` values; stale completions and conflicting duplicate `output_fingerprint` submissions are rejected with `409`.
- **Guest-First Privacy (B25):** Non-owner chats default to ephemeral mode with zero auto-save. Persistent memory and reminders require explicit opt-in (`/memory on`, `/remind`), and `/mydata delete` wipes all **15** user-scoped tables in `PRIVACY_DELETE_TABLES` (`telegram_reminders`, `telegram_user_events`, `telegram_user_interests`, `client_memory_notes`, `client_plans`, `sent_digests`, `conversation_turns`, `telegram_chat_context`, `telegram_users`, `client_profiles`, `user_preferences`, `cross_channel_interests`, `proactive_recommendations`, `telegram_album_buffer`, `telegram_inbox`).
- **Per-Job Sandbox & Secret Hygiene:** Local daemon jobs execute in isolated per-job directories excluding `.env`, `.key`, `.pem`, and `.dpapi` artifacts. `redactSensitiveText()` strips tokens/keys from SQLite error records, outbound notifications, and logs.
- **Enforceable Policy Blocks:** `src/task-taxonomy.mjs` enforces policy gates and caps Codex at `<= gpt-6-luna` `medium` (prefer `low`); `muse` is disabled by default and requires explicit `MUSE_ENABLED=1` opt-in (`hasMuseBacking()` fails closed when unset; `paused_by_owner` on the maintainer instance), and `hex` remains `temp_mic_locked`.

## Known Open Security / Operational Items

- **B4 residual risk (open):** Live prompt-injection probing (B4) has not been executed and is not performed without explicit owner authorization; injection defenses are currently verified by code review and automated unit tests only.
- **Notion inbound webhook (HOLD):** Paused since `2026-12-12 11:11 EET` pending endpoint verification and explicit resume.
- **Single-tenant Durable Object:** Deploy separate Workers for lab/testing vs. personal/production workloads (see [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)).
