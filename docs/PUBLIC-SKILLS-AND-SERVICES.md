# Public Reusable Skills & Services Guide

AI-Agent-Bridge ships two things you can adopt independently under the [MIT License](../LICENSE):

1. **Six portable agent skills (`skills/`)** that work in any agentskills.io / OpenClaw-compatible coding harness (Claude Code, Codex, Antigravity, DeepSeek Harness, Goose, OpenClaw).
2. **A durable, `$0`-first orchestration core** you can verify locally in 30 seconds with zero API keys and zero network access, then self-host on Cloudflare Workers Free + SQLite Durable Objects.

---

## 1. Install the Public Skills

```sh
git clone --depth 1 https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
cp -r AI-Agent-Bridge/skills/* ~/.agents/skills/
```

On Windows PowerShell:

```powershell
git clone --depth 1 https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
Copy-Item -Recurse AI-Agent-Bridge\skills\* "$HOME\.agents\skills\"
```

Remove the folder copy if you only want a single skill (for example, `skills/cloudflare-do-quota-guard/`). Every `SKILL.md` is self-contained, under 120 lines, and carries zero embedded secrets.

| Skill | Use It When You Need |
| :--- | :--- |
| [durable-bridge-orchestrator](../skills/durable-bridge-orchestrator/SKILL.md) | Idempotent webhooks, monotonic lease fencing, transactional outbox, ordered catch-up |
| [zero-cost-llm-mesh](../skills/zero-cost-llm-mesh/SKILL.md) | `$0` multi-provider failover, strict cost guards, exact model attribution, laptop-off cloud routing |
| [cloudflare-do-quota-guard](../skills/cloudflare-do-quota-guard/SKILL.md) | O(1) SQLite trigger counters, quota-aware backoff, keyset + UTF-8 byte-capped pagination |
| [chemeng-physics-verifier](../skills/chemeng-physics-verifier/SKILL.md) | Deterministic mass/energy/dimensional/2nd-law checks before trusting engineering LLM answers |
| [safe-agent-sandbox](../skills/safe-agent-sandbox/SKILL.md) | SSRF/redirect defense, constant-time HMAC verification, secret redaction, fail-closed verdicts |
| [public-life-assistant-apis](../skills/public-life-assistant-apis/SKILL.md) | Zero-key public APIs (weather, FX, papers, holidays, world clock), EN/AR reminders, XSS-safe SVG stickers |

---

## 2. Try the Core Bridge Offline (30 Seconds, Zero Keys)

Requires **Node.js `>= 24`**. Outbound `fetch` is disabled inside the demo so it makes zero network requests:

```sh
node examples/demo.mjs
```

It exercises the real `BridgeState` Durable Object class against in-memory `node:sqlite`:
1. **100 duplicate deliveries** of one event -> **1 queued job, 99 deduplicated**.
2. **Stale `lease_generation` completion** -> rejected with **`fenced: true`**.
3. **Repeated valid completion** -> **1 durable `delivery_outbox` intent** (zero duplicate sends).
4. **Offline catch-up pagination** -> **all 100 messages recovered strictly in sequence**.

---

## 3. Adopt Individual Reusable Modules

All modules below are pure ESM with minimal dependencies and run in both Cloudflare Workers and Node.js `>= 24`:

- **Fail-Closed Verdict Gate (`src/verdict.mjs`)**: Supports both `verdict_version: 1` and `bridge.review.v1` JSON schemas, Arabic negative rejection corpus (`detectArabicRejection`), and strict escalation (`evaluateStrictVerdictGate` returning `'pass' | 'reject' | 'needs_human'`).
- **Laptop-Off Smart Router (`src/smart-task-router.mjs`)**: Maps 11 domains (`fast-chat`, `code`, `math-physics`, `chemeng`, `medical-literature`, `deep-research`, `url-analysis`, `image-gen`, `video-analysis`, `file-gen`, `multilingual`) to healthy `$0` cloud chains with optional local harness boost when a daemon is online and honest offline notices.
- **Privacy Controls (`src/telegram-privacy-commands.mjs` + `src/telegram-identity.mjs`)**: Ephemeral guest mode by default with explicit `/memory on`, `/memory off`, `/mydata export`, and `/mydata delete` commands (Arabic & English).
- **DO Quota Guard & Catch-Up (`src/do-quota-guard.mjs`, `src/sync-catchup.mjs`)**: Drop-in SQLite trigger counters, backoff calculators, and UTF-8 byte-bounded keyset pagination.
- **Security Primitives (`src/security.mjs`)**: `assertPublicUrl`, `safeFetch`, `redactSensitiveText`, `timingSafeEqual`, `verifyBridgeHmac`, and `readBoundedJsonBody`.

---

## 4. Token-Lean GitIngest Digests

This repository ships [`.gitingestignore`](../.gitingestignore) to exclude test suites, lockfiles, local state, and historical audit logs so GitIngest / LLM context digests cut token count by **>70%** while keeping `src/`, `skills/`, `examples/`, and core docs intact.

---

## 5. Self-Hosting & Security Policy

- Deployment & Worker bindings: [SELF-HOSTING.md](./SELF-HOSTING.md) and [DEPLOYMENT.md](../DEPLOYMENT.md).
- Honest capability limits & open audit items: [CLAIMS.md](./CLAIMS.md) and [README.md](../README.md).
- Vulnerability reporting: [SECURITY.md](../SECURITY.md).
