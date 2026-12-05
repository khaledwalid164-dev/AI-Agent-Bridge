# Install AI-Agent-Bridge on Windows

This guide is for a personal, single-owner installation. The repository's live Worker is a demonstration endpoint; deploy your own Worker before sending private data.

## Before you start

- Windows 10/11 and PowerShell.
- Node.js 22 or newer and Git.
- A workspace folder with free space for logs and temporary files. A second drive is recommended; this guide uses `E:\AI-Workspace` as an example.
- Optional: Goose, Codex CLI, Gemini CLI, Python 3.11+ (for the Chemical Engineering example), and a Cloudflare account. You can run the credentialless test/eval checks with only Node.js.

## 1. Get the project

Install Git and Node.js from their official sites if they are not already installed. Then open PowerShell and run:

```powershell
git clone https://github.com/khaledwalid164-dev/AI-Agent-Bridge.git
Set-Location AI-Agent-Bridge
```

## 2. Choose a workspace and run setup

The workspace contains runtime logs, caches, worktrees, and state; it is separate from the Git repository. Set it to a path that exists on your computer. For example:

```powershell
$env:AI_BRIDGE_WORKSPACE = 'E:\AI-Workspace'
.\scripts\setup-windows.ps1 -WorkspaceRoot $env:AI_BRIDGE_WORKSPACE
```

If your computer has no `E:` drive, choose another suitable path, such as a folder on another drive. The installer creates workspace subfolders, sets User cache/workspace variables, installs locked Node dependencies using the workspace npm cache, copies the bundled Goose recipes, creates example configuration only when missing, and runs tests plus a Wrangler dry run. A new Goose config defaults to chat mode with code execution disabled; existing settings are preserved. The installer does not install third-party AI CLIs.

## 3. Check the installation

```powershell
node --version
npm test
node scripts/bridge-doctor.mjs --lint --json
```

The doctor reports missing optional tools as unavailable; that does not prevent the core protocol tests from running.

## 4. Connect only the parts you want

The bridge can be used in layers. Start with the local router, then add a Worker, then add incoming services. Each row is optional unless your chosen workflow needs it.

| You want to… | Add/configure | Can be left out? |
|---|---|---|
| Run a local task | Install and sign in to one supported local CLI, then run the router | Yes; use the credentialless test and eval commands to inspect the code without provider credentials |
| Receive tasks from a cloud endpoint | Deploy your own Cloudflare Worker and configure its required secrets | Yes for local-only use |
| Receive Slack, Notion, Linear, Telegram, or email events | Configure that provider's app/webhook and its signing secret | Yes; integrations are independent |
| Run without your PC online | Configure an eligible cloud runner/provider | Yes; local execution stops when the PC is off |
| Use ChemEng calculations | Install the optional Python environment and required open-source packages | Yes |

Never copy the maintainer's credentials or use the maintainer's live endpoint for private tasks. Store your own secrets in a local secret manager or the supported vault workflow; do not put them in `.env`, issue reports, screenshots, or Git.

## 5. First task

Use a local read-only task first:

```powershell
node scripts/bridge-router.mjs --mode router --task "Read README.md and explain the project in five plain-language bullets. Do not modify files."
```

Once you have configured your own authenticated ingress and daemon, send this to your own connected bot/MCP client:

```text
/router Read README.md and INSTALL.md. Explain how a beginner can run one read-only task, which integrations are optional, and what can incur a cost. Do not modify files. Cite the sections you used.
```

Track the job through the authenticated status/MCP surface. A successful enqueue only means the task entered the queue; wait for a terminal `succeeded`, `blocked`, or `dead_letter` result before calling the full loop verified.

## Remove an integration

Integrations are optional. Disable an ingress in its provider's app settings, remove its Worker secret using Wrangler's secret-management command, and remove its local CLI/config entry. Keep the core Worker, MCP, or local router if you still use the remaining paths. Back up required local configuration before removing it.

See [README](README.md), [DEPLOYMENT](DEPLOYMENT.md), [ARCHITECTURE](ARCHITECTURE.md), and [CLAIMS](docs/CLAIMS.md) for detailed operation and verified limitations.
