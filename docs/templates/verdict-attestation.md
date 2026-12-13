# Structured verdict / attestation template (own words; attribution below)

Every job, probe, access decision, and audit step ends in exactly one
verdict. Prose may accompany it; prose never replaces it.

```json
{
  "verdict_version": 1,
  "job_id": "…", "trace_id": "…", "ts": "ISO-8601 with offset",
  "actor": "muse|instinct|dot|codex-cloud|codex-computer|khaled|system",
  "subject": {"kind": "job|commit|deploy|message|integration", "ref": "…", "digest_sha256": "…"},
  "status": "succeeded|failed|blocked|partial|unknown",
  "materials": [{"ref": "input ref", "digest_sha256": "…"}],
  "products":  [{"ref": "output ref", "digest_sha256": "…"}],
  "evidence":  [{"kind": "commit|ci_run|test|url|message_id|health", "ref": "…"}],
  "error": {"code": "…", "retryable": false, "message": "…"},
  "quota": {"rows_read_est": 0, "rows_written_est": 0},
  "prev_verdict_hash": "sha256 of previous verdict in this chain",
  "hash": "sha256(prev_verdict_hash || canonical_json_without_hash)"
}
```

Hard rules:
1. `succeeded` requires ≥1 evidence ref and ≥1 product or explicit
   `products: []` with reason. No evidence => `unknown`, never upgraded.
2. `success:false` or an `error` object anywhere in raw agent output
   (fenced, prose, nested) => never `succeeded` (shape-independent).
3. Validation is strict: unknown fields rejected, enums closed, digests
   hex-64. A verdict that fails validation is stored raw, hashed, and
   routed to re-ask once, then human review.
4. Hash chain: append-only; periodic checkpoint hash exported outside the
   Durable Object (GitHub doc / Notion) so tampering is detectable.
   Verification recomputes in batches (quota-aware), never full scans on
   a 1-second alarm.
5. Materials→products chaining: step N+1 materials must match step N
   products by digest, or the chain verdict is `blocked`, not `partial`.
6. No secret values, token-bearing URLs, or raw credentials in any field;
   secret names only.

Pattern attribution (ideas in own words, no code/text copied): in-toto
layout/link materials-products chaining + Attestation Framework
statement/predicate split (Apache-2.0 code, CC BY 4.0 spec text — not
copied; https://softwsp.com/guides/in-toto-attestation-framework/);
Ajv/JSON-Schema strict validation with structured errors (MIT;
https://agentgid.com/tools/ajv/ — note Ajv code-gen/eval caveat: prefer
hand-rolled validator or standalone-compiled schema in Workers, never
compile untrusted schemas); Sigstore/Rekor append-only log idea via
docs/OSS-PATTERN-ADOPTION.md lineage (Apache-2.0).
