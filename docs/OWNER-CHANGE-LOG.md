# Owner change log (Khaled), PRs #121..#200

Compiled 2026-12-18 from `gh pr list` on origin/main `0000e33`. Secrets never recorded.

## Worker Version IDs (owner-supplied sequence)

49095077 -> b19f3ac4 -> 7a76967e -> b81a80be -> 0f326bc7 -> 33eb767d

- `49095077-704a-4e60-8e25-b386f163c9ae`: pin `014b835` deployed 2026-12-12 ~18:25 EET (`docs/khaled-actions.md`).
- The later five IDs are listed as supplied; their mapping to specific PRs/SHAs is not read back in this document (UNVERIFIED - fill from `wrangler deployments list`).

## Gate states

- Production pin `014b835`; many later PRs marked code-only/default-off (see CHANGELOG).
- DOT-3 numeric UNVERIFIED; Notion Resume HOLD until endpoint proof.
- Scoped-token strict flip requires distinct `BRIDGE_DAEMON_TOKEN` and `BRIDGE_JOB_CALLBACK_TOKEN` (names only).
- Merge policy: no merge without exact-head CI 5/5 (guardian, test, evals, secret-scan, ci).

## Competition attempts (Codeforces 2291 / ICPC 2291-A)

| ID | Time (UTC+2) | Verdict | Points | Version (PR #193 README) |
|----|--------------|---------|--------|---------|
| 402556943 | Dec/17 10:56 | Partial | 826.129 | v2 (in repo) |
| 402558626 | Dec/17 11:13 | Partial | 853.552 | v3 (in repo) |
| 402560139 | Dec/17 11:28 | Partial | 860.238 | v4 (in repo) |
| 402568162 | Dec/17 12:50 | Partial | 858.498 | v5 (in repo) |
| 402584139 | Dec/17 15:20 | Partial | 870.685 | v5 (in repo) |
| 402621794 | Dec/17 21:00 | Partial | 872.196 | v7 (in repo) |
| 402626206 | Dec/17 21:55 | Partial | 876.02 (best; rank 3553 per page, README says 3533) | v8 (in repo) |
| 402631696 | Dec/17 23:17 | Partial | 873.887 | v9 presumed - **MISSING from PR #193 README** |

Read-only read of `codeforces.com/contest/2291/my` on 2026-12-17 (signed in as the owner; 8 submissions). ICPC page: not signed in on icpc.global, no attempts visible. Nothing was submitted by this task.

## PRs

| PR | State | Merge SHA | Title |
|----|-------|-----------|-------|
| #121 | MERGED | 417d9e7 | fix(brokers,mcp,oauth): auth callBridgeState, gateway allowlist, Slack interactivity, cc-connect, and Outlook forwarder |
| #122 | MERGED | 61542ec | feat(mesh): decentralized 24/7 failover, OpenClaw adapter, task router, and free multimodal gen |
| #123 | MERGED | 41065eb | feat(intelligence): per-client DB, life-category analytics, proactive digests, and SVG/Mermaid charts |
| #124 | MERGED | 6b0407e | feat(local): lock-free sync, Muse local routing, and higher harness concurrency |
| #125 | MERGED | e103a3a | feat(personalization): bilingual user interests, preferences, proactive recommendations, and llm-mesh cascade fix |
| #126 | CLOSED |  | feat(worker,delivery): DO migrations 0005/0006, proactive alarms, and multimodal delivery |
| #127 | MERGED | bdfb253 | fix(telegram,email): Gemini header multimodal fallback, video thumbnail cascade, and Outlook digest webhook |
| #128 | MERGED | 6c57bd4 | docs(claims,memory): sync verified personalization, multimodal, cross-sync, and free mesh claims |
| #129 | CLOSED |  | feat(ingress): OpenClaw routes, Telegram multimodal gen/URL, and autonomous participation |
| #130 | MERGED | 5faabbc | feat(worker,delivery): DO migrations 0005/0006, proactive alarms/digests, analytics report, and multimodal/email delivery |
| #131 | MERGED | f19cf15 | feat(ingress): OpenClaw routes, Telegram multimodal gen/URL, and autonomous participation |
| #132 | MERGED | 332b7f6 | feat(mesh,cloud): Cloud Parallel Council, Gemini 4096/Workers AI 2500, OpenAlex research, and 0008 parity |
| #133 | MERGED | 0b3d3d5 | feat(worker,mcp): bidirectional conversation parity and 20s lid-close failover |
| #134 | MERGED | 163359d | fix(oauth,worker): reject empty resource refresh bypass, clean Worker retries, and add residual security tests |
| #135 | MERGED | bfc863b | fix(delivery,analytics,outlook): preserve Slack fallback, route outlook prefix, and unify analytics auth |
| #136 | MERGED | 9501b6a | feat(ops): live Codex delta sync, multi-platform broadcast, encrypted E: backups, Gmail/Outlook/Muse loop |
| #137 | MERGED | 37a8134 | fix(security,council): streaming cap, MINJA quarantine, HMAC Instinct, and live Muse/Instinct council |
| #138 | MERGED | b0d1558 | fix(worker,ingress,mcp): fail-closed email, explicit fallback, unified DO auth, CSP SVG, and race guards |
| #140 | MERGED | e79be10 | fix(p2): deadline-bounded mesh cascade & chunked Telegram/digest replies |
| #141 | MERGED | f767262 | fix(mesh): align Gemini, LLM7, Kilo, and OVH defaults with live $0 models |
| #142 | MERGED | dd59f43 | fix(sync): safe dead-PID stale mutex reclamation and betterleaks alignment |
| #143 | MERGED | fc89430 | perf(cloud): cap interactive mesh cascade to 14s and clean council synthesis timers |
| #144 | MERGED | 318e98f | feat(telegram): native Gemini PDF extraction, live typing actions, and 1-tap callback onboarding |
| #145 | MERGED | 4cd1f3e | feat(ops): skill quality linting & self-heal stale lock / FreeLLMAPI recovery |
| #146 | MERGED | 5d9447a | fix(resilience): local daemon/router parity, sandbox guard, Z.ai/Groq fallback, and overall budget |
| #147 | MERGED | ab5176e | feat(mesh): live EWMA provider_health routing & prefix-stable prompt caching |
| #148 | MERGED | f1b95fa | fix(openclaw): deterministic hook cloud scheduling & post-complete health persistence |
| #149 | MERGED | b988924 | chore(skills): OpenClaw progressive disclosure across 6 verbose skills (0 warnings) |
| #150 | MERGED | 620b205 | fix(security): remove *.workers.dev wildcard in gateway & cross-platform chemeng/registry paths |
| #151 | MERGED | 9b5732a | fix(runners): fix ClaudeCode=0b, Muse grounding, DSH -SelfCheckOnly, and headless Goose CLI priority |
| #152 | MERGED | 1cda230 | fix(self-heal): guard nested test recursion via BRIDGE_SELF_HEAL_DEPTH |
| #153 | MERGED | 3d58ea8 | feat(reliability,ux): bound laptop-off Telegram deadlines, cloud retry/backoff, and bilingual personal chart UX |
| #154 | MERGED | 42b9dd3 | fix(scripts): stabilize audit quoting, copilot default model, goose headless mode, and live-sync outbox |
| #155 | MERGED | 4704fb0 | feat(resilience): enforce P0 false-success guard, lease_generation fence, Groq fallthrough, council scaling, and PII scrub |
| #156 | MERGED | 8833e2c | fix(reply-delivery): wave3 Telegram multi-chunk resilience, email fallback, Slack 40k guard, and media cap |
| #157 | MERGED | 2c4d02b | fix(wave2): harden cloud-executor, ingress, mcp, and client-intelligence |
| #158 | MERGED | 00f0fd9 | fix(wave1): catchup mode, end-to-end lease_generation fencing, alarm multiplexer, and DO SQLite hardening |
| #159 | MERGED | 5d0f969 | feat(telegram): full multimodal formats, instant typing, 1-shot cloud routing, and OS-agnostic UX |
| #160 | MERGED | 4d98e2c | feat(telegram): unlimited UX, 19.5MB cap, office extraction, typing heartbeat, and owner routing |
| #161 | MERGED | a589f93 | feat(mcp): wave5 expose bridge_chat_read and bridge_chat_post on remote /mcp and gateway with gitleaks allowlist |
| #163 | MERGED | 75982f7 | fix(ci): runner uses the exact CF_WEBHOOK_SHARED_SECRET surface; bounded secret-scan installer retries |
| #164 | CLOSED |  | ci: bump the actions group across 1 directory with 3 updates |
| #165 | MERGED | 0a99960 | Require aggregate CI and add merge-group coverage (#162) |
| #166 | MERGED | f700046 | Muse CI fix: mutation anchor explicit_error_indicator |
| #167 | MERGED | 122f601 | Muse CI fix: mutation anchor preflight and widened-marker cases |
| #168 | MERGED | 209c0b0 | Wave-0040: SSRF redirect hops, Telegram chunk cap, classifier escapes, office cap, daemon lock, skills lint |
| #169 | CLOSED |  | expand-0051: terminal-predicate classifier grammar + multiword/count/XML shapes |
| #170 | MERGED | d8899e3 | expand-0051: terminal-predicate classifier grammar + multiword/count/XML shapes (union wave-0040) |
| #171 | MERGED | f1d269a | expand-0144: Telegram chunk balance/oversized-tag hang fix + classifier escapes |
| #172 | MERGED | a8faa81 | expand-0243: classifier escapes, signature attribution, Telegram formatting, monolith byte ratchet, interconnect dead-code inventory |
| #173 | MERGED | 7b888d6 | expand-1417 PR1: extract classifier tables verbatim, tighten byte ratchet |
| #174 | MERGED | 8fe784a | expand-1417 PR2: classifier corpus, trigger parity, expectedAgent daemon/router/cloud parity |
| #175 | MERGED | 02e4a63 | expand-residual: residual corpus, generated trigger parity, signature forms, openclaw expectedAgent |
| #176 | MERGED | 6e4f119 | policy-C: partial-success split classification (B-anchored) |
| #177 | MERGED | 7dc7364 | public-reach: bridge_public_reach MCP tool (flag default-off, allowlist web/rss, fixed github/youtube-oEmbed) |
| #178 | MERGED | 3b73c2d | fix: F1-F5, Telegram author binding and quality |
| #179 | MERGED | 69cc793 | decentralization: signed pair round-trip proof verifier, offline-only, live:false |
| #180 | MERGED | 638281d | fix: Telegram silent-consensus sweep, durable inbox (default-off), reduced-size photo fallback |
| #181 | MERGED | 982a074 | feat: skill-patterns pure offline default-off module (Track B) |
| #182 | MERGED | 2da9fad | Track D post-638281d1: author/lease/media/pair-binding gaps |
| #183 | MERGED | 08500ec | Track B: strip foreign leading author tags on Telegram replies (code-only) |
| #184 | MERGED | 2fd1cee | fix: mark consensus final_delivered_at on callback and retry Windows queue rename [Antigravity] |
| #185 | MERGED | a833637 | test(reliability): Track A regression suite |
| #186 | MERGED | ff031a7 | fix(p0): partition false-success SQL triggers (SQLITE_TOOBIG) & guard consensus final delivery |
| #187 | MERGED | d6b0482 | fix(mcp): remove duplicate state key in deliverViaOutbox call |
| #188 | CLOSED |  | fix(track-a): enforce auto fallback:false single-attempt & reconcile agent registries |
| #189 | MERGED | e2f3d6f | ci(f6): PR #164 action SHA bumps + zero-cost-evals workflow dedup |
| #190 | MERGED | 4fd5b55 | fix(track-a): enforce auto fallback:false single-attempt & reconcile agent registries |
| #191 | MERGED | a4add1b | fix(p0): keep false-success triggers under workerd SQLite limits and wrap DO prototype methods |
| #192 | OPEN |  | feat(agent-video): modular loop checkpoint, trace persistence, JSON salvage, batched usage ledger & calibration evals |
| #193 | OPEN |  | chore(challenges): add ICPC 2291-A solver v2 and 30-case benchmark |
| #194 | MERGED | 7e5283b | feat(telegram): Phase 1 deterministic command plane from registry |
| #195 | MERGED | e7d45ab | feat(telegram): Phases 2, 4, 5 — routing, context isolation, and renderer |
| #196 | MERGED | 32a8ee1 | fix(phase3): DO auth on /ws/daemon, scoped MCP gateway tokens, and runner callback token |
| #197 | MERGED | 9a75e9f | fix(oauth): omit bridge:control from discovery scopes_supported unless enabled |
| #198 | MERGED | fb8de77 | fix(security): apply 7 gemini-share hardening fixes |
| #199 | MERGED | 0000e33 | fix(telegram): route Arabic status variants to Tier-0 /status and tighten chat guardrails |
| #200 | MERGED | f0f796f | fix(telegram): Gemini vision models, video thumbnail fallback, media_unreadable telemetry, and connector handoff isolation |

CI run IDs per PR are in each PR's checks; example exact-head 5/5 for PR #193: runs 50158482625 (guardian), 50158482544 (test/secret-scan/ci), 50158482609 (evals).

