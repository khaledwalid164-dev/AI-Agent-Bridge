# AI-Agent-Bridge — Shared Project Memory

Updated: 2026-12-03. This is the concise shared source of project intent and current evidence for Codex, Antigravity, Goose, Git, and CI. Read this and `.agents/target-invariants.json` before editing.

## North Star

Deliver a dependable, private-by-default, zero-incremental-cost ($0) 24/7 agent bridge: Cloudflare Workers Free + SQLite Durable Objects at the edge, with optional local Windows execution and documented external integrations. No paid add-ons, trials, or unstated credentials. “24/7” is the target; it does not mean every local or external runner is currently online.

## Canonical IDs

- Notion collaboration hub: `4261aa68-f3c5-81ae-baa2-c829bef3eeb3`.
- Notion Apps Map: `4271aa68-f3c5-812a-a4ab-d999782b43e5`.
- Slack project channel: `C0CML04BXS6` (Slack transport currently disabled; see inventory).
- Linear project: `P-KHA-1`.
- Live Worker: `https://ai-agent-bridge.khaledwalid164.workers.dev`.

## Ground-Truth Inventory (22 Components)

Counts follow the requested current baseline: **8 LIVE, 10 PARTIAL, 1 DISABLED, 3 EXTERNAL/RECIPES**. Live rows were probed on 2026-12-03; HTTP 401 means the route exists and enforces authentication, not that an authenticated workflow was exercised. Partial means implementation or local tests exist without current end-to-end proof. The older Notion map is dated 2026-11-29 and is historical evidence only.

| # | Component | State | Evidence / limit |
|---:|---|---|---|
| 1 | Worker health endpoint | LIVE | `GET /health` returned 200. |
| 2 | BridgeState-backed status | LIVE | `GET /status` returned 200. |
| 3 | MCP Streamable HTTP route | LIVE | `GET /mcp` returned 401, expected auth gate. |
| 4 | RFC 9728 protected-resource metadata | LIVE | GET returned 200. |
| 5 | RFC 8414 authorization-server metadata | LIVE | GET returned 200. |
| 6 | A2A Agent Card | LIVE | GET returned 200. |
| 7 | A2A JWKS endpoint | LIVE | GET returned 200. |
| 8 | Durable job claim route | LIVE | unauthenticated POST returned 401, expected auth gate. |
| 9 | OAuth authorization-code PKCE flow | PARTIAL | Unit/integration tests pass; live owner-PIN flow not exercised in this audit. |
| 10 | OAuth rotating refresh-token flow | PARTIAL | Local tests pass; live rotation not exercised in this audit. |
| 11 | Resource/audience enforcement | PARTIAL | Local tests pass; multi-resource deployment is not configured. |
| 12 | Local daemon polling and WebSocket wake | PARTIAL | Implementation/tests exist; continuous uptime not asserted. |
| 13 | Local bridge router | PARTIAL | Router and fallback tests exist; all providers are not live-verified. |
| 14 | Codex CLI provider | PARTIAL | Adapter exists; current authenticated unattended execution is unverified. |
| 15 | Goose provider | PARTIAL | Adapter/recipe support exists; scheduled production runs are unverified. |
| 16 | Gemini API provider | PARTIAL | Adapter exists; current live request is unverified. |
| 17 | Workers AI cloud execution | PARTIAL | Cloud path/tests exist; present live execution is unverified. |
| 18 | GitHub Actions cloud runner | PARTIAL | Workflow exists; current dispatch and completion are unverified. |
| 19 | Slack integration | DISABLED | `/webhooks/slack` returned 503 in the latest unauthenticated probe; no active Slack E2E is claimed. |
| 20 | ChemEng Core MCP | EXTERNAL/RECIPES | Separate plugin/runtime; not part of the Worker’s verified live surface. |
| 21 | Goose recipe collection | EXTERNAL/RECIPES | Local recipe assets; recipe execution/schedules not proven live here. |
| 22 | Notion/Linear connector recipes | EXTERNAL/RECIPES | External account/OAuth configuration; route existence alone is not connectivity proof. |

## Non-Negotiable Engineering Invariants

1. **Zero guessing:** inspect active source, schemas, tool contracts, and primary documentation before changing behavior. Mark stale or conflicting evidence with dates; never turn an assumption into a PASS.
2. **Strict `$0`:** Cloudflare Free and local MIT/Apache/BSD tools only. Do not enable paid tracing, invocation logs, paid APIs, trials, or paid fallback routes.
3. **Edge telemetry off:** `observability.logs.invocation_logs=false`, `observability.traces.enabled=false`, and `observability.traces.persist=false`; do not add KV namespaces.
4. **Strict E isolation:** new caches, temp files, worktrees, logs, test artifacts, models, and databases live under `E:\AI-Workspace\`. The existing repository at `C:\Users\khale\AI-Agent-Bridge` is the only allowed project write location on C:.
5. **Secrets:** never print, commit, or copy secret values into project memory. Use Windows DPAPI CurrentUser vault; discover key names from `.agents/vault-manifest.json` and invoke authenticated commands through `E:\AI-Workspace\scripts\use-vault-secret.ps1`.
6. **Deterministic verification:** do not weaken/delete assertions to obtain green. Run focused tests, `node --test`, and `node scripts/drift-guardian.mjs --mode=stop` before declaring completion.
7. **One-shot fixes:** identify root cause, add regression coverage, make the smallest coherent fix, then rerun the full relevant gate set. Leave unrelated/untracked work untouched.

## Evidence and Drift Policy

The Worker route probe above is point-in-time evidence, not a guarantee of external integrations, provider credentials, or local daemon availability. For a new claim, collect fresh command/HTTP evidence and update the relevant row and date. Keep this file under 150 lines.
