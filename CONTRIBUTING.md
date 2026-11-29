# Contributing

- Keep adapters behind a small contract: `name`, availability check, and `run(task)` returning text or a typed failure. No adapter may bypass the task grant or budget.
- CI and local verification must run `node --test` without external API credentials.
- Never commit secrets, tokens, raw provider errors containing credentials, or unredacted tool output. Add secret-bearing paths to `.gitignore`.
- Keep automated repair loops capped at two iterations in executable code.
- Preserve the `BridgeState` Durable Object name and migrations unless a reviewed migration is included.
- Document upstream code or patterns in `ATTRIBUTION.md`; distinguish copied code from conceptual references.
- Do not add paid APIs or services without an explicit project decision.
