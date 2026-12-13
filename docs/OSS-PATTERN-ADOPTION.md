# OSS pattern review and adoption

Reviewed on 2026-12-06 against upstream GitHub repository metadata and the current AI-Agent-Bridge source. This records architecture patterns, not copied source code. Recheck upstream licenses and behavior before future code reuse.

| Upstream | License / status observed | Pattern and status in AI-Agent-Bridge |
|---|---|---|
| [PleasePrompto/ductor](https://github.com/PleasePrompto/ductor) | MIT; Python; Telegram control of coding CLIs | Adopted a user-level Windows Task Scheduler health/repair loop (`scripts/register-self-heal-task.ps1`) alongside existing Telegram webhook and reply delivery. Ductor source was not copied. |
| [nanocoai/nanoclaw](https://github.com/nanocoai/nanoclaw) | MIT; TypeScript; per-agent containers and channel adapters | Adopted isolation principles through read-only Codex execution, constrained child environments, provider/target allowlists, F2 cloud-only claim exclusion, and isolated worktrees. Docker isolation parity is not implemented; native Windows boundaries are not equivalent to per-agent containers. |
| [selesnow/acpgram](https://github.com/selesnow/acpgram) | MIT; Node.js; Telegram gateway over ACP | ACP is not implemented. The Bridge exposes MCP and A2A contracts; adding ACP requires a separately tested adapter. No ACPgram source was copied. |
| [gyorgysh/myagens](https://github.com/gyorgysh/myagens) | GitHub metadata reports GPL-3.0 and archived | Its interchangeable-provider/failover and local-panel ideas were evaluated. Provider failover and DPAPI-backed credentials already exist; a local dashboard does not. No source was copied because GPL-3.0 is outside this repository's MIT/Apache/BSD-only rule. |

| Resilience4j / Polly / Envoy outlier ejection | Architecture pattern only | Adopted circuit-breaker shape in `src/resilience.mjs`: escalating provider cooldown by consecutive-failure streak, exactly one half-open probe when every mesh candidate is ejected, honest circuit-open errors. No source copied. |
| Sigstore Rekor / Certificate Transparency | Architecture pattern only | Adopted hash-chain shape for `audit_events`/`oauth_audit_events` (prev/entry SHA-256, operator-triggered verification, legacy-prefix and trimmed-anchor semantics). No Merkle tree, no source copied. |
| Kubernetes readiness / Envoy degraded state | Architecture pattern only | Adopted degraded-mode health derivation in `status().health` (state + machine-readable reasons, zero extra SQL). No source copied. |

## User-facing boundary

`npm run self-check` reports current check results. `npm run self-heal` applies only explicitly allowlisted, reversible local repairs. The scheduled task makes these bounded checks recurring; it does not autonomously edit source, install arbitrary packages, rotate credentials, send messages, or deploy. Those actions require review, tests, and deployment evidence so a bad diagnosis cannot become an unsafe repair.
