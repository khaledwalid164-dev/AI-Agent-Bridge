# ChatGPT and Codex integration

The Bridge exposes a Streamable HTTP MCP endpoint at `https://ai-agent-bridge.khaledwalid164.workers.dev/mcp`. Its OAuth discovery, dynamic registration, PIN consent, PKCE S256 authorization code exchange, and bearer MCP calls have credentialless end-to-end tests in `test/chatgpt-oauth-mcp.test.mjs`.

## ChatGPT workspace connection

Current OpenAI documentation says custom MCP server connections are available to ChatGPT Business and Enterprise/Edu workspaces, subject to workspace permissions. A ChatGPT Plus subscription alone does not establish that this connection can be added. In a supported workspace, open **Plugins → + → Add custom MCP server**, enter the Bridge `/mcp` URL, select OAuth, review the permissions, and complete the owner PIN prompt. Never paste the PIN into chat.

The Bridge currently issues 30-day access tokens but does not implement a refresh-token grant. Reauthorization may be necessary after expiry. Its authorization-server metadata must not advertise refresh-token support until that grant is implemented. Verify the connection in the ChatGPT UI before claiming it works end to end.

## Codex CLI as a local provider

The local `chatgpt-codex-bridge.mjs` adapter uses the installed Codex CLI session. Read-only modes invoke `codex exec --sandbox read-only` with the prompt on stdin. `builder-reviewer` returns `blocked` unless the isolated worktree workflow verifies a non-empty diff and reviewer approval. This local CLI integration uses the signed-in Codex account and does not require a paid OpenAI API key. Subscription entitlements and usage limits still apply. If `CODEX_HOME` points to `E:\AI-Workspace\home\.codex`, that directory needs its own authorized CLI session; the adapter does not copy credentials from another profile.

Run `node --test test/chatgpt-oauth-mcp.test.mjs test/chatgpt-codex-bridge.test.mjs` to verify the credentialless contract. Live connectivity requires a supported ChatGPT workspace and a deployed Worker.
