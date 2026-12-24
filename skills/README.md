# Public Reusable Skills (MIT)

Portable, audited agent skills extracted from production invariants in **AI-Agent-Bridge**. Every skill follows the [agentskills.io](https://agentskills.io) / OpenClaw progressive-disclosure standard (lean YAML frontmatter `<100` tokens, explicit `requires` gating, negative constraints, and `<150`-line bodies).

Licensed under the repository's [MIT License](../LICENSE). All **8 MIT skills** live under `skills/*/SKILL.md`.

| # | Skill | Purpose | Runtime Requirements | Anchor Code |
| :--- | :--- | :--- | :--- | :--- |
| 1 | [durable-bridge-orchestrator](./durable-bridge-orchestrator/SKILL.md) | Idempotent ingress, monotonic lease-token fencing, transactional outbox, ordered catch-up | `node` | `src/worker.mjs`, `examples/demo.mjs` |
| 2 | [zero-cost-llm-mesh](./zero-cost-llm-mesh/SKILL.md) | Multi-provider `$0` failover, strict cost guards, exact attribution, laptop-off cloud routing | `node` | `src/llm-mesh.mjs`, `src/smart-task-router.mjs` |
| 3 | [cloudflare-do-quota-guard](./cloudflare-do-quota-guard/SKILL.md) | O(1) trigger counters, quota-aware backoff, keyset pushdown, UTF-8 byte pagination | `node` | `src/do-quota-guard.mjs`, `src/sync-catchup.mjs` |
| 4 | [chemeng-physics-verifier](./chemeng-physics-verifier/SKILL.md) | Deterministic mass, energy, dimensional, and 2nd-law checks for engineering LLM outputs | none (pattern) | `src/smart-task-router.mjs`, `src/verdict.mjs` |
| 5 | [safe-agent-sandbox](./safe-agent-sandbox/SKILL.md) | SSRF, redirect, HMAC, secret-redaction, bounded-body, prompt-injection, and verdict defenses | `node` | `src/security.mjs`, `src/verdict.mjs` |
| 6 | [public-life-assistant-apis](./public-life-assistant-apis/SKILL.md) | Zero-key public APIs (weather, FX, papers, holidays, clock), EN/AR reminders, XSS-safe SVG stickers | `node` | `src/public-apis-toolkit.mjs`, `src/telegram-reminders.mjs`, `src/telegram-stickers.mjs` |
| 7 | [offline-sync-outbox](./offline-sync-outbox/SKILL.md) | Durable FIFO outbox, pinned destination identity, strict ACK validation, quarantine-before-advance, persistent `Retry-After` backoff, pruned-floor gap detection | `node` | `src/sync-catchup.mjs`, `src/do-quota-guard.mjs` |
| 8 | [telegram-reliable-bot](./telegram-reliable-bot/SKILL.md) | Privacy-safe `update_id` receipts (zero stored text), `ambiguous` delivery states, fair round-robin `chat_id` scheduling honoring `retry_after`, guest-first B25 deletion | `node` | `src/ingress.mjs`, `src/telegram-command-plane.mjs`, `src/telegram-privacy-commands.mjs` |

## Quick Install

Copy the `skills/` folders into any agentskills.io-compatible skill root (Claude Code, Codex, Antigravity, DeepSeek Harness, Goose, OpenClaw):

```sh
git clone --depth 1 https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
cp -r AI-Agent-Bridge/skills/* ~/.agents/skills/
```

Windows PowerShell:

```powershell
git clone --depth 1 https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
Copy-Item -Recurse AI-Agent-Bridge\skills\* "$HOME\.agents\skills\"
```

See [docs/PUBLIC-SKILLS-AND-SERVICES.md](../docs/PUBLIC-SKILLS-AND-SERVICES.md) for adoption recipes, the zero-key local demo, and self-hosting notes. For `$0` quota limits, degradation, and troubleshooting, see [docs/TROUBLESHOOTING-AND-QUOTA.md](../docs/TROUBLESHOOTING-AND-QUOTA.md). Arabic overview: [README.ar.md](../README.ar.md).
