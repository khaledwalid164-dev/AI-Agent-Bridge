# Public Reusable Skills (MIT)

Portable, audited agent skills extracted from production invariants in **AI-Agent-Bridge**. Every skill follows the [agentskills.io](https://agentskills.io) / OpenClaw progressive-disclosure standard (lean YAML frontmatter `<100` tokens, explicit `requires` gating, negative constraints, and `<120`-line bodies).

Licensed under the repository's [MIT License](../LICENSE).

| Skill | Purpose | Runtime Requirements | Anchor Code |
| :--- | :--- | :--- | :--- |
| [durable-bridge-orchestrator](./durable-bridge-orchestrator/SKILL.md) | Idempotent ingress, monotonic lease-token fencing, transactional outbox, ordered catch-up | `node` | `src/worker.mjs`, `examples/demo.mjs` |
| [zero-cost-llm-mesh](./zero-cost-llm-mesh/SKILL.md) | Multi-provider `$0` failover, strict cost guards, exact attribution, laptop-off cloud routing | `node` | `src/llm-mesh.mjs`, `src/smart-task-router.mjs` |
| [cloudflare-do-quota-guard](./cloudflare-do-quota-guard/SKILL.md) | O(1) trigger counters, quota-aware backoff, keyset pushdown, UTF-8 byte pagination | `node` | `src/do-quota-guard.mjs`, `src/sync-catchup.mjs` |
| [chemeng-physics-verifier](./chemeng-physics-verifier/SKILL.md) | Deterministic mass, energy, dimensional, and 2nd-law checks for engineering LLM outputs | none (pattern) | `src/smart-task-router.mjs`, `src/verdict.mjs` |
| [safe-agent-sandbox](./safe-agent-sandbox/SKILL.md) | SSRF, redirect, HMAC, secret-redaction, bounded-body, prompt-injection, and verdict defenses | `node` | `src/security.mjs`, `src/verdict.mjs` |
| [public-life-assistant-apis](./public-life-assistant-apis/SKILL.md) | Zero-key public APIs (weather, FX, papers, holidays, clock), EN/AR reminders, XSS-safe SVG stickers | `node` | `src/public-apis-toolkit.mjs`, `src/telegram-reminders.mjs`, `src/telegram-stickers.mjs` |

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

See [docs/PUBLIC-SKILLS-AND-SERVICES.md](../docs/PUBLIC-SKILLS-AND-SERVICES.md) for adoption recipes, the zero-key local demo, and self-hosting notes.
