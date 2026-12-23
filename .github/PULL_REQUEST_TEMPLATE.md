## Summary
- Describe what changed, why, and link any related issue or audit item (`B01–B38`).

## Verification Evidence
- [ ] `npm test` (or targeted `node --test ...`) output passes without external API credentials
- [ ] `node examples/demo.mjs` passes (if core `BridgeState` / delivery / sync changed)
- [ ] `npx --no-install wrangler deploy --dry-run` passes (if Worker / Wrangler / ingress changed)
- [ ] `0243` dead-module check passes (zero unwired `src/*.mjs` modules added)

## Ratchets, Security & License Hygiene
- [ ] Monolith & doc ratchets preserved (`src/worker.mjs <= 3841 L`, `src/ingress.mjs <= 2989 L`, `src/mcp.mjs <= 1020 L`, `src/output-classifier.mjs <= 902 L / <= 138521 LF B`, `AGENTS.md < 8192 B`)
- [ ] Zero secrets, tokens, OAuth PINs, or owner emails committed (`gitleaks protect --staged --redact` passes)
- [ ] License hygiene verified (`MIT` / `Apache-2.0` / `BSD` / `ISC` only; zero GPL/AGPL bundling)
- [ ] Strict `$0` recurring budget preserved (zero paid APIs or Cloudflare Paid features)
- [ ] Zero project runtime writes to `C:\` on Windows (`E:\AI-Workspace\` only)
- [ ] Respects task taxonomy (`src/task-taxonomy.mjs`), B25 guest-first privacy, and Codex ceiling (`<= gpt-6-luna low/medium`)

## AI Assistance Disclosure
- List any AI agents/models used and summarize what was human-reviewed.
