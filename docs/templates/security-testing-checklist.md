# Security-testing checklist template (own words; attribution below)

Run per release candidate SHA. A check is `pass` only with numeric evidence
(run id / report ref); otherwise `unverified`. Never weaken a check to pass.

| # | Check | Evidence required | Status |
|---|---|---|---|
| 1 | Unit+integration suite green on exact SHA | run id + counts | |
| 2 | Zero-cost evals green | run id | |
| 3 | Secret scan full history (gitleaks/Betterleaks) | run id, 0 findings | |
| 4 | Branch protection: required checks exactly as named on green runs; enforce_admins recorded as interim vs Khaled decision | API/UI read-back | |
| 5 | Workflow token permissions least-privilege; no dangerous triggers (pull_request_target + untrusted checkout) | workflow diff review | |
| 6 | Actions pinned (SHA) or pinning gap explicitly accepted | workflow grep | |
| 7 | Dependency update tooling present; known-vuln scan | config + scan ref | |
| 8 | SAST: own pattern rules for bridge invariants (no secret logging, auth before handler, exact-1 gates) | rule files + run id | |
| 9 | Fuzz/property tests on classifier + ingress parsers | counts, 0 escapes | |
| 10 | False-success shapes: fenced, prose+fenced, pure success:false, errtrigger, paused-trap | probe verdicts | |
| 11 | Authz: per-agent scoped tokens, revoked-token refusal, disabled-gate refusal | probe verdicts | |
| 12 | Quota abuse: alarm scan audit, rows/job drift alert | metering snapshot | |
| 13 | Signed provenance/attestation for release artifact (SLSA-style) | attestation ref | |
| 14 | Scorecard-style posture review (branch protection, code review, pinned deps, SAST, signed releases) — heuristics, not a grade to game | dated snapshot | |

License guardrails: Semgrep CE engine is LGPL-2.1 and its maintained rules
carry a restrictive rules license — run as external CLI only if adopted,
write bridge rules ourselves, never vendor engine/rules into this MIT repo
(https://zakariaelahbabi.com/en/semgrep-static-analysis-guide/). OpenSSF
Scorecard is Apache-2.0, free for public repos, heuristic 0–10 checks
(https://rywalker.com/research/openssf-scorecard). OWASP ASVS text is
CC BY-SA — cite requirement IDs + link, own words only.
