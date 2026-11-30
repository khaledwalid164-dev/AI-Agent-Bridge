# Agent-Executable Installation Guide (`AI-Agent-Bridge` v3.0)

## Constraints
- **Budget:** Strictly `$0` (Cloudflare Workers Free, Workers AI 10k Neurons/day, Gemini AI Studio Free, Groq Whisper Free, local OSS CLIs).
- **Storage (Windows):** All runtime logs, state, worktrees, temp files, models, and backups MUST reside on `E:\AI-Workspace\` (`C:` is reserved for OS/existing repo).

## 1. Prerequisites
- Node.js `>=22` (`node -v`)
- Python `>=3.11` (`python --version`) for `plugins/chemeng-core-mcp/`
- Wrangler CLI authenticated via `npx.cmd wrangler login` (no API token stored in repo)

## 2. Windows `E:` Workspace Setup
```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup-windows.ps1
```
This creates `E:\AI-Workspace\{logs,state,tmp,worktrees,backups,models,chemeng-runs,outputs,secrets}`, configures `OLLAMA_MODELS`, `LLAMA_CACHE`, and `HF_HOME` to `E:\AI-Workspace\models`, registers crash-safe Task Scheduler supervisor tasks under `\AgentStack\AI-Agent-Bridge-Daemon`, and executes `npm.cmd test` + `wrangler deploy --dry-run`.

## 3. Secrets Provisioning
Store the shared bridge secret outside Git at `E:\AI-Workspace\secrets\bridge-secret.txt` (600/owner-only ACL), and configure Worker secrets via Wrangler:
```powershell
npx.cmd wrangler secret put CF_WEBHOOK_SHARED_SECRET
npx.cmd wrangler secret put SLACK_SIGNING_SECRET
npx.cmd wrangler secret put SLACK_BOT_TOKEN
npx.cmd wrangler secret put SLACK_TEAM_ID
npx.cmd wrangler secret put SLACK_APP_ID
```

## 4. Verify & Deploy
```powershell
node --test
node scripts/bridge-doctor.mjs --lint --json
npx.cmd --no-install wrangler deploy --dry-run --outdir E:\AI-Workspace\tmp\wrangler-dry-run
npx.cmd --no-install wrangler deploy
```
