# Contributing to AI-Agent-Bridge

Thank you for contributing to **AI-Agent-Bridge**! This project is built for durable, `$0`-first multi-agent orchestration under the [MIT License](LICENSE).

## 1. Local Development Setup

- **Node.js `>= 24`** (required for built-in `node:sqlite` and `node:test`)
- **Zero API keys required** for offline development, the demo, and the unit test suite.
- Works out of the box on **Windows**, **macOS**, and **Linux**. Keep untracked caches, worktrees, and local `.env` / `wrangler.local.jsonc` files outside git-tracked source directories.

```sh
git clone https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
cd AI-Agent-Bridge
node examples/demo.mjs
```

Enable repository git hooks (optional but recommended):

```sh
git config core.hooksPath .githooks
```

## 2. Verification Commands

Run these checks before opening a pull request:

```sh
# Full offline unit test suite (zero credentials, zero network)
npm test

# Zero-cost evaluation harness
node evals/run-zero-cost-evals.mjs

# Drift & invariant check
node scripts/drift-guardian.mjs --mode=stop

# Wrangler dry-run (required if src/worker.mjs, src/ingress.mjs, or wrangler*.jsonc changed)
npx --no-install wrangler deploy --dry-run

# Secret scan (must exit 0 with zero findings)
gitleaks protect --staged --redact
```

## 3. Architecture & Governance Rules

- **Review the flowsheet first:** Read [docs/SYSTEM-FLOWSHEET-AND-RULES.md](docs/SYSTEM-FLOWSHEET-AND-RULES.md) and [src/task-taxonomy.mjs](src/task-taxonomy.mjs) before adding routes, task classes, or agent targets.
- **Adapter contract:** Keep provider/harness adapters behind a small contract (`name`, availability check, `run(task)` returning text or a typed failure). No adapter may bypass task grants, taxonomy rules, or the `$0` budget.
- **Zero dead modules:** Every new module under `src/` must be wired into production code (checked by `test/expand-0243-wave.test.mjs`).
- **Durable Object stability:** Preserve the `BridgeState` and `OAuthState` Durable Object names and migrations unless a reviewed migration is included.
- **Monolith & instruction ratchets:** Keep `src/worker.mjs <= 3841 L`, `src/ingress.mjs <= 2989 L`, `src/mcp.mjs <= 1020 L`, `src/output-classifier.mjs <= 902 L / <= 138521 LF B`, and `AGENTS.md < 8192 B`. Extract cohesive modules instead of growing monoliths.
- **Automated repair cap:** Keep automated repair loops capped at 2 iterations in executable code.
- **No test tampering:** Never weaken, delete, or skip assertions to make CI pass.

## 4. License Hygiene (MIT / Apache-2.0 Only)

- Contributions must be compatible with the project's **MIT License**.
- **Allowed bundled/adopted licenses:** `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`.
- **Forbidden to bundle or vendor:** `GPL`, `AGPL`, `LGPL` (static), `SSPL`, or proprietary code without explicit maintainer approval.
- Record copied code and conceptual references in [ATTRIBUTION.md](ATTRIBUTION.md), distinguishing verbatim copies from conceptual inspiration.
- Do **not** introduce paid APIs, paid SaaS dependencies, or Cloudflare Paid plan requirements without an explicit project decision.

## 5. Secrets, Privacy & Security

- Never commit API keys, bearer tokens, webhook signing secrets, OAuth PINs, `.env` files, DPAPI vaults, or personal email addresses.
- Documentation and PR descriptions must reference secret **NAMES only**.
- Follow [SECURITY.md](SECURITY.md) to report vulnerabilities privately.

## 6. Pull Request Checklist

- [ ] Focused diff with clear motivation and linked issue/audit ID (if applicable)
- [ ] `npm test` and relevant targeted suites pass without external credentials
- [ ] `gitleaks protect --staged --redact` passes with zero leaks
- [ ] License hygiene verified (`MIT`/`Apache-2.0`/`BSD`/`ISC` only; zero GPL/AGPL bundling)
- [ ] Monolith line/byte ratchets and `0243` dead-module check pass
- [ ] Docs updated when behavior, routes, policies, or task taxonomy change
- [ ] AI assistance disclosure included in the PR template
