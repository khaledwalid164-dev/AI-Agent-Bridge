# ChatGPT and Codex integration

The Bridge exposes a Streamable HTTP MCP endpoint at `https://ai-agent-bridge.khaledwalid164.workers.dev/mcp`. Its OAuth discovery, dynamic registration, PIN consent, PKCE S256 authorization code exchange, and bearer MCP calls have credentialless end-to-end tests in `test/chatgpt-oauth-mcp.test.mjs`.

## ChatGPT workspace connection

Current OpenAI documentation says custom MCP server connections are available to ChatGPT Business and Enterprise/Edu workspaces, subject to workspace permissions. A ChatGPT Plus subscription alone does not establish that this connection can be added. In a supported workspace, open **Plugins → + → Add custom MCP server**, enter the Bridge `/mcp` URL, select OAuth, review the permissions, and complete the owner PIN prompt. Never paste the PIN into chat.

The Bridge issues 1-hour access tokens and rotating `refresh_token` grants when `offline_access` scope is requested (stored hashed per token family with replay revocation in `OAuthState`). Its authorization-server metadata advertises both `authorization_code` and `refresh_token` grants. Verify the connection in the ChatGPT UI before claiming it works end to end.

## Live Project Brief & Quick-Sync (`v3.22.0` / `W30`)

For instant architecture and multi-AI sync context (zero secrets, zero PII):

- **Public endpoints (no auth, `max-age=300`):**
  - `GET /llms.txt` — concise plain-text Markdown index of endpoints, live Worker Version ID, MCP tools, and architecture.
  - `GET /project-brief.json` — structured JSON project brief including endpoints, verified capabilities, and the ordered ChatGPT sync protocol.
- **MCP tools (`POST /mcp`):**
  - `bridge_project_brief` (`mcp:read`, optional `{ include_chat, chat_limit }` with `chat_limit` `1..25`) — returns the live project brief plus trimmed `live_state`. `recent_sync_chat` is included **only** when the caller has `mcp:private` scope and `include_chat !== false`.
  - `fetch({ id: 'project-brief' })` — ChatGPT-compatible fetch returning the same scope-gated live project brief. `search` prepends `project-brief` for empty or overview/sync/version/architecture/status/latest queries.
- **Quick-sync guide:** See [`docs/CHATGPT_SYNC_CONTEXT.md`](./CHATGPT_SYNC_CONTEXT.md) for the self-contained English + Arabic guide covering `bridge_chat_read`, `bridge_chat_post`, Telegram capabilities, Rust CLI, and sync rules.

## Codex CLI as a local provider

The local `chatgpt-codex-bridge.mjs` adapter uses the installed Codex CLI session under the owner cap (`gpt-6-luna` / `model_reasoning_effort = "low"`). Read-only modes invoke `codex exec --sandbox read-only` with the prompt on stdin. `builder-reviewer` returns `blocked` unless the isolated worktree workflow verifies a non-empty diff and reviewer approval. This local CLI integration uses the signed-in Codex account and does not require a paid OpenAI API key. Subscription entitlements and usage limits still apply. With `CODEX_HOME=E:\AI-Workspace\codex-home`, the adapter uses a user-restricted `auth.json` in that directory when present, overriding the config's keyring mode for that CLI process only. Keep this credential file outside Git and restrict its filesystem permissions to the account owner.

Run `node --test test/chatgpt-oauth-mcp.test.mjs test/chatgpt-codex-bridge.test.mjs` to verify the credentialless contract. Live connectivity requires a supported ChatGPT workspace and a deployed Worker.
