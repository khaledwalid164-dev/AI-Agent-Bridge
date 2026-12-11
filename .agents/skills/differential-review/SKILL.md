---
name: differential-review
description: "Performs security-focused differential review of code changes. Adapts analysis depth to codebase size, uses git blame for context, calculates blast radius by counting callers, checks test coverage of modified code, and generates a markdown report. Use when reviewing a PR, commit, or diff for security vulnerabilities, checking whether a change re-introduces a previously fixed bug, asking what else a change could break, or finding which modified code has no test covering it."
allowed-tools: Read Write Grep Glob Bash
---

# Differential Security Review

Security-focused code review for PRs, commits, and diffs.

## Core Principles

1. **Risk-First**: Focus on auth, crypto, value transfer, external calls
2. **Evidence-Based**: Every finding backed by git history, line numbers, attack scenarios
3. **Adaptive**: Scale to codebase size (SMALL/MEDIUM/LARGE)
4. **Honest**: Explicitly state coverage limits and confidence level
5. **Output-Driven**: Always generate comprehensive markdown report file (never chat-only)

## Rationalizations (Do Not Skip)

| Rationalization | Why It's Wrong | Required Action |
|-----------------|----------------|-----------------|
| "Small PR, quick review" | Heartbleed was 2 lines | Classify by RISK, not size |
| "I know this codebase" | Familiarity breeds blind spots | Build explicit baseline context |
| "Git history takes too long" | History reveals regressions | Never skip Phase 1 |
| "Blast radius is obvious" | You'll miss transitive callers | Calculate quantitatively |
| "No tests = not my problem" | Missing tests = elevated risk rating | Flag in report, elevate severity |
| "Just a refactor, no security impact" | Refactors break invariants | Analyze as HIGH until proven LOW |
| "I'll explain verbally" | No artifact = findings lost | Always write report |

## Quick Reference

### Codebase Size Strategy

| Codebase Size | Strategy | Approach |
|---------------|----------|----------|
| SMALL (<20 files) | DEEP | Read all deps, full git blame |
| MEDIUM (20-200) | FOCUSED | 1-hop deps, priority files |
| LARGE (200+) | SURGICAL | Critical paths only |

### Risk Level Triggers

| Risk Level | Triggers |
|------------|----------|
| HIGH | Auth, crypto, external calls, value transfer, validation removal |
| MEDIUM | Business logic, state changes, new public APIs |
| LOW | Comments, tests, UI, logging |

## Workflow & Decision Tree

`Pre-Analysis → Phase 0: Triage → Phase 1: Code Analysis → Phase 2: Test Coverage → Phase 3: Blast Radius → Phase 4: Deep Context → Phase 5: Adversarial → Phase 6: Report`

- **Detailed Phases 0–4**: Read [methodology.md](methodology.md)
- **HIGH RISK / Phase 5**: Read [adversarial.md](adversarial.md) or delegate to `differential-review:adversarial-modeler` (pass full namespaced name as `subagent_type`; bare `adversarial-modeler` fails at runtime)
- **Final Report / Phase 6**: Read [reporting.md](reporting.md)
- **Vulnerability Patterns**: Read [patterns.md](patterns.md) (regressions, reentrancy, access control, overflow)
- **Quick triage only**: Use Quick Reference above, skip detailed docs

## Red Flags (Stop and Investigate)

Immediate escalation triggers (require adversarial analysis even in quick triage):
- Removed code from "security", "CVE", or "fix" commits
- Access control modifiers removed (`onlyOwner`, `internal → external`)
- Validation removed without replacement
- External calls added without checks
- High blast radius (50+ callers) + HIGH risk change

## When NOT to Use This Skill

- Greenfield code (no baseline), documentation-only changes, formatting/linting, or user explicitly requests a quick summary only (accepting risk).

## Quality Checklist & Integration

- [ ] All changed files analyzed; git blame run on removed security code
- [ ] Blast radius calculated for HIGH risk; test coverage checked
- [ ] Concrete attack scenarios with line numbers + commits
- [ ] Report file generated and user notified with summary

Integrates with `audit-context-building` (Pre-Analysis / Phase 4) and `issue-writer --input DIFFERENTIAL_REVIEW_REPORT.md --format audit-report`.

## Supporting Documentation

- [methodology.md](methodology.md) — Detailed phase-by-phase workflow (Phases 0-4)
- [adversarial.md](adversarial.md) — Attacker modeling and exploit scenarios (Phase 5)
- [reporting.md](reporting.md) — Report structure and formatting (Phase 6)
- [patterns.md](patterns.md) — Common vulnerability patterns reference
- [references/examples-and-tips.md](references/examples-and-tips.md) — Example review workflows (small/medium/deep) and best-practice dos/don'ts
