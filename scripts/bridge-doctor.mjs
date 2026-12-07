#!/usr/bin/env node
import { access, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const args = new Set(process.argv.slice(2));
const lintMode = args.has('--lint');
const jsonMode = args.has('--json');
const fixMode = args.has('--fix');
const liveMode = !lintMode && !args.has('--offline');
const base = 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const workspaceRoot = process.env.AI_BRIDGE_WORKSPACE ?? (process.platform === 'win32' ? 'E:\\AI-Workspace' : path.join(os.tmpdir(), 'ai-agent-bridge'));
const gooseExecutable = process.platform === 'win32' ? 'goose.exe' : 'goose';
const requiredDirs = ['logs', 'state', 'tmp', 'worktrees', 'backups', 'models', 'chemeng-runs', 'outputs']
  .map(dir => path.join(workspaceRoot, dir));

async function http(pathname) {
  try {
    const r = await fetch(base + pathname, { signal: AbortSignal.timeout(10000) });
    return { ok: r.ok, status: r.status };
  } catch {
    return { ok: false, status: 'offline' };
  }
}

function command(name, cmdArgs = ['--version']) {
  const r = spawnSync(name, cmdArgs, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  return r.status === 0 ? (r.stdout || r.stderr).trim().split(/\r?\n/)[0] : 'missing';
}

function gooseCommand() {
  const candidates = [
    process.env.GOOSE_EXE,
    process.env.GOOSE_BIN_DIR ? path.join(process.env.GOOSE_BIN_DIR, gooseExecutable) : null,
    process.platform === 'win32' ? path.join('E:\\Downloads\\Goose\\resources\\bin', gooseExecutable) : null,
    path.join(process.env.USERPROFILE ?? os.homedir(), '.local', 'bin', gooseExecutable),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const r = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
    if (r.status === 0) return (r.stdout || r.stderr).trim().split(/\r?\n/)[0];
  }
  return command('goose');
}

async function backupAndFixWrangler() {
  const wranglerPath = path.join(repoRoot, 'wrangler.jsonc');
  const content = await readFile(wranglerPath, 'utf8');
  const backupDir = path.join(workspaceRoot, 'backups', 'doctor-bak');
  await mkdir(backupDir, { recursive: true });
  await copyFile(wranglerPath, path.join(backupDir, `wrangler.jsonc.${Date.now()}.bak`));
  return { backedUp: true, bytes: content.length };
}

const wranglerRaw = await readFile(path.join(repoRoot, 'wrangler.jsonc'), 'utf8').catch(() => '');
const manifestRaw = await readFile(path.join(repoRoot, 'local/slack/manifest.json'), 'utf8').catch(() => '');
const checks = {
  mode: lintMode ? 'lint' : (fixMode ? 'fix' : (liveMode ? 'live' : 'offline')),
  wranglerTracesDisabled: /"traces"\s*:\s*\{[^}]*"enabled"\s*:\s*false/.test(wranglerRaw),
  slackSocketModeDisabled: /"socket_mode_enabled"\s*:\s*false/.test(manifestRaw),
  workspaceDirs: {},
};

for (const dir of requiredDirs) {
  let exists = Boolean(await stat(dir).catch(() => null));
  if (!exists && fixMode) {
    await mkdir(dir, { recursive: true });
    exists = true;
  }
  checks.workspaceDirs[dir] = exists ? 'available' : 'missing';
}

if (fixMode) {
  checks.wranglerBackup = await backupAndFixWrangler();
}

if (liveMode) {
  checks.health = await http('/health');
  checks.status = await http('/status');
  checks.agentCard = await http('/.well-known/agent-card.json');
}

if (!lintMode) {
  checks.goose = gooseCommand();
  checks.ccConnect = command('cc-connect');
  checks.a2abridge = command('a2abridge');
  for (const skill of ['graphify', 'llm-council']) {
    checks[`skill_${skill}`] = await access(path.join(os.homedir(), '.agents', 'skills', skill, 'SKILL.md')).then(() => true).catch(() => false);
  }
}

if (jsonMode || !lintMode) {
  console.log(JSON.stringify(checks, null, 2));
} else {
  console.log(`bridge-doctor --lint: tracesDisabled=${checks.wranglerTracesDisabled} slackEventsOnly=${checks.slackSocketModeDisabled}`);
}

const lintFailed = !checks.wranglerTracesDisabled || !checks.slackSocketModeDisabled;
const liveFailed = liveMode && (!checks.health?.ok || !checks.agentCard?.ok);
if (lintFailed || liveFailed) process.exitCode = 1;
