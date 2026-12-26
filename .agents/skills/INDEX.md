# Skills index

Precedence: task-specific skill > general skill > AGENTS.md defaults. Conflicting always/never directives in the same scope must be resolved here before use.

Overlap routing (Gemini P5Hn verify): security-audit-skill = whole-repo security audit; differential-review = diff-scoped review; mcp-server-review = MCP server surface only. workers-best-practices = Worker code patterns; wrangler = CLI/config/deploy commands (owner-only deploy). cantera/coolprop-db/pycalphad = respective thermo backend only; literature-review must not require new paid/API keys ($0 rule wins). Project rules > skill defaults: report-file only when owner asked (differential-review vs security guidance); caveman never overrides bridge sync/reporting; database-lookup never inspects .env/secrets (vault names only); design-doc never uploads externally without owner order; wrangler deploy/secret-put owner-only hard stop; no external network/installs when $0/no-download rule applies.

- ai-agent-bridge-live — .agents/skills/ai-agent-bridge-live/SKILL.md
- cantera — .agents/skills/cantera/SKILL.md
- caveman — .agents/skills/caveman/SKILL.md
- coolprop-db — .agents/skills/coolprop-db/SKILL.md
- database-lookup — .agents/skills/database-lookup/SKILL.md
- design-doc-mermaid — .agents/skills/design-doc-mermaid/SKILL.md
- differential-review — .agents/skills/differential-review/SKILL.md
- literature-review — .agents/skills/literature-review/SKILL.md
- mcp-server-review — .agents/skills/mcp-server-review/SKILL.md
- pycalphad — .agents/skills/pycalphad/SKILL.md
- scientific-visualization — .agents/skills/scientific-visualization/SKILL.md
- security-audit-skill — .agents/skills/security-audit-skill/SKILL.md
- workers-best-practices — .agents/skills/workers-best-practices/SKILL.md
- wrangler — .agents/skills/wrangler/SKILL.md

## Size budget (measured 2026-12-26, LF bytes, enforced by test/code-wave-0847.test.mjs)

| Skill | Files | Bytes |
|---|---:|---:|
| ai-agent-bridge-live | 1 | 6306 |
| cantera | 5 | 23097 |
| caveman | 2 | 8011 |
| coolprop-db | 5 | 50937 |
| database-lookup | 87 | 400481 |
| design-doc-mermaid | 25 | 321593 |
| differential-review | 8 | 35307 |
| literature-review | 14 | 131266 |
| mcp-server-review | 2 | 2493 |
| pycalphad | 6 | 30570 |
| scientific-visualization | 20 | 201574 |
| security-audit-skill | 21 | 314723 |
| workers-best-practices | 5 | 34075 |
| wrangler | 2 | 14594 |
| **Total** | **203** | **1575027** |

Budget ceilings: total <= 1750000 bytes and <= 220 files; per-skill <= 450000 bytes. Growth beyond a ceiling fails CI; pruning remains an owner decision (no automatic deletion).
