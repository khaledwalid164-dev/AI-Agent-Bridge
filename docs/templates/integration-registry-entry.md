# Integration registry entry template (own words; pattern attribution below)

One entry per external integration/agent/provider. Registry is the single
source of truth for access: if it is not registered, it does not get a token,
a route, or a fallback slot. Secret **names only** — never values.

```yaml
id: telegram-bot            # stable kebab-case, never reused
kind: channel|provider|agent|tool|webhook
owner: khaled               # accountable human
lifecycle: experimental|production|deprecated|retired
auth:
  method: hmac|bearer|oauth|none
  secret_names: [TELEGRAM_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET]  # names only
  scopes: [send_message, get_file]        # least privilege, explicit
  rotation: dual-accept window, revoke = per-entry, others unaffected
access:
  routes: [/webhooks/telegram]            # allowlist, default deny
  agents_allowed: [muse, instinct, dot]   # who may use it
  consequential: false                    # true => human interrupt before act
limits:
  quota_budget: {rows_read_day: 0, rows_written_day: 0, requests_day: 0}
  rate: {max_concurrent: 4, max_pending: 16}   # bulkhead, excess = fast reject
  timeout_ms: 10000
resilience:
  retry: {max_attempts: 3, backoff: exponential+jitter, retryable: [429, 5xx, timeout], non_retryable: [400, 401, 403, validation]}
  eject: {consecutive_failures: 5, base_eject_s: 30, max_eject_percent: 50}
  fallback: [entry-id-2, queued-outbox, honest-failure]   # ordered ladder
evidence:
  health_probe: "GET /health leg name"
  last_verified: "YYYY-MM-DD + evidence ref (run id / message id / SHA)"
  verdict_schema: docs/templates/verdict-attestation.md
degraded_mode: "what still works when this entry is down, in one sentence"
kill_switch: "gate/flag name, exact-1 default-off where applicable"
```

Rules: (1) default-deny — new route/scope needs a registry diff reviewed like
code; (2) `last_verified` goes stale after 30 days => lifecycle demoted to
experimental until re-probed; (3) every entry names its degraded mode and
terminal honest failure — silent success is forbidden; (4) access decisions
are logged as structured verdicts (allow/deny + reasons), never prose only.

Pattern attribution (ideas re-implemented in own words, no code/text copied):
Backstage Software Catalog entity model (Apache-2.0,
https://hysenlabs.com/projects/backstage-backstage); Open Policy Agent
decoupled decision + decision logs (Apache-2.0,
https://zairalabs.ai/guide/tools/open-policy-agent/); Envoy outlier
detection / circuit-breaker thresholds (Apache-2.0 project; analysis at
https://infrarunbook.com/article/envoy-circuit-breaker-outlier-detection-explained).
