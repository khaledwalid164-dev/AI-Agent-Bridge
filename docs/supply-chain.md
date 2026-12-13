# Supply chain (SPEC-7, Muse-safe part)

Honest level: **SLSA ~L1**. No L2/L3 claim is made anywhere until
`gh attestation verify` output is quoted here with a subject digest
matching the artifact from the same CI run. Scorecard/OSV/CodeQL/
attestation workflow jobs are Codex Computer/Khaled territory
(Q1 aggregate gate -> Q2 branch protection -> Q3 enforce_admins);
they are additive and never replace secret-scan/Betterleaks.

Landed in this wave (code-only, main ahead of deployed pin `014b835`):

- `scripts/generate-sbom.mjs` — deterministic CycloneDX 1.5 SBOM from
  `package-lock.json` only (no network, $0). Direct vs transitive
  marked; license from lockfile or explicit `NOASSERTION`, never guessed.
  Tests C-01..C-03 in `test/p0-spec-wave.test.mjs`.
- Claims lint C-07: this file + `docs/CLAIMS.md` must not contain an
  L2/L3 level claim before attestation evidence exists.

Open: OSV-Scanner SARIF job, Scorecard run (publish only with Khaled
approval, quoted with date+SHA), `attest-build-provenance`, Actions
pinned by SHA audit (C-04..C-06, C-08 — workflow-gated).
