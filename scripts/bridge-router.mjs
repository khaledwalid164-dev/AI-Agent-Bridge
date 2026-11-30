#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const COOLDOWN_MS = 16 * 60 * 1000;
export const MAX_FIX_ITERATIONS = 2;
export async function runGeminiApi(task, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');
  const request = options.fetch ?? fetch;
  const response = await request('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: task }] }] }),
  });
  if (!response.ok) throw new Error(`gemini-api HTTP ${response.status}`);
  const data = await response.json();
  const text = data.candidates?.[0]?.content?.parts?.map(part => part.text ?? '').join('');
  if (!text) throw new Error('gemini-api returned no text');
  return text;
}

export async function runLocalLlm(task, options = {}) {
  const request = options.fetch ?? fetch;
  const response = await request('http://127.0.0.1:1234/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: options.model ?? 'local-model', messages: [{ role: 'user', content: task }], stream: false }),
  });
  if (!response.ok) throw new Error(`local-llm HTTP ${response.status}`);
  const data = await response.json();
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('local-llm returned no text');
  return text;
}

export const PROVIDERS = [
  { name: 'codex', command: 'codex', args: task => ['exec', '--skip-git-repo-check', task] },
  { name: 'agy', command: 'agy', args: task => ['-p', task] },
  { name: 'gemini', command: 'gemini', args: task => ['-p', task] },
  { name: 'gemini-api', run: runGeminiApi },
  { name: 'goose', command: 'goose', args: task => ['run', '--text', task] },
  { name: 'local-llm', run: runLocalLlm },
  { name: 'ollama', command: 'ollama', args: task => ['run', 'codellama', task] },
];

export function isQuotaError(error) {
  const message = String(error ?? '').trim();
  if (!message) return false;
  return /rate[_ -]?limit|usage[_ -]?limit|too many requests|quota|insufficient[_ -]?quota|token\s*plan|resource exhausted|rate_limit_error/i.test(message) ||
    /(?:error|http|status|code)[^\n]{0,12}\b429\b/i.test(message);
}

export async function readCooldowns(file, now = Date.now()) {
  let state = {};
  try { state = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const [provider, until] of Object.entries(state)) if (!Number.isFinite(until) || until <= now) delete state[provider];
  return state;
}

export async function recordCooldown(file, provider, now = Date.now()) {
  await mkdir(path.dirname(file), { recursive: true });
  const state = await readCooldowns(file, now);
  state[provider] = now + COOLDOWN_MS;
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  return state[provider];
}

export async function failoverOrder(file, now = Date.now(), providers = PROVIDERS) {
  const cooldowns = await readCooldowns(file, now);
  return providers.filter(provider => !cooldowns[provider.name]);
}

export function parseArgs(argv) {
  const modeIndex = argv.indexOf('--mode');
  const taskIndex = argv.indexOf('--task');
  const mode = modeIndex >= 0 ? argv[modeIndex + 1] : 'solo';
  const task = taskIndex >= 0 ? argv[taskIndex + 1] : '';
  if (!['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'].includes(mode)) {
    throw new Error(`Unsupported mode: ${mode}`);
  }
  if (!task) throw new Error('Provide --task "<directive>"');
  return { mode, task };
}

export async function runProvider(provider, task, options = {}) {
  const run = options.spawn ?? spawn;
  const platform = options.platform ?? process.platform;
  let command = provider.command;
  let args = provider.args(task);
  let shell = false;
  if (platform === 'win32') {
    // npm installs both PowerShell and cmd shims; cmd is safe for Codex's
    // non-interactive stdin handling and should win when both are present.
    const extensions = ['.cmd', '.bat', '.exe', '.ps1'];
    const candidates = [];
    const searchDirs = (options.pathValue ?? process.env.PATH ?? '').split(path.win32.delimiter);
    if (provider.name === 'agy') {
      const root = options.antigravityRoot ?? path.win32.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'antigravity');
      searchDirs.unshift(root, path.win32.join(root, 'resources', 'app', 'bin'));
    }
    for (const dir of searchDirs) {
      if (!dir) continue;
      for (const ext of extensions) candidates.push(path.win32.join(dir, provider.command.toLowerCase().endsWith(ext) ? provider.command : provider.command + ext));
      if (provider.name === 'agy') candidates.push(path.win32.join(dir, 'antigravity.cmd'));
    }
    const fileExists = options.exists ?? existsSync;
    const shim = candidates.find(fileExists) ?? (fileExists(provider.command) ? provider.command : null);
    if (shim?.toLowerCase().match(/\.(ps1|cmd|bat)$/)) {
      command = options.powershell ?? process.env.POWERSHELL_EXE ?? 'powershell.exe';
      const payload = Buffer.from(JSON.stringify({ shim, args }), 'utf16le').toString('base64');
      const script = `$p=[Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${payload}'))|ConvertFrom-Json; & $p.shim @($p.args); exit $LASTEXITCODE`;
      args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    } else if (shim) command = shim;
  }
  const env = { ...process.env, ...(options.env ?? {}) };
  if (platform === 'win32') delete env.TERM;
  return new Promise((resolve, reject) => {
    const child = run(command, args, { shell, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(stderr || `${provider.name} exited ${code}`)));
  });
}

export async function routeTask(task, options = {}) {
  const providers = options.providers ?? PROVIDERS;
  const cooldownFile = options.cooldownFile ?? path.join(os.homedir(), '.config', 'ai-agent-bridge', 'cooldowns.json');
  const now = options.now ?? Date.now();
  const available = await failoverOrder(cooldownFile, now, providers);
  const errors = [];
  for (const provider of available) {
    try {
      const output = options.runProvider
        ? await options.runProvider(provider, task)
        : provider.run
          ? await provider.run(task, { fetch: options.fetch, apiKey: options.apiKey })
          : await runProvider(provider, task, options.providerOptions);
      return { provider: provider.name, output };
    }
    catch (error) {
      errors.push(`${provider.name}: ${error.message}`);
      if (isQuotaError(error)) await recordCooldown(cooldownFile, provider.name, now);
    }
  }
  throw new Error(`No provider completed the task. ${errors.join(' | ')}`);
}

export async function runBuilderReviewer(task, options = {}) {
  if (typeof options.getDiff !== 'function' || typeof options.review !== 'function') {
    throw new Error('builder-reviewer requires an explicit diff collector and reviewer; refusing implicit approval');
  }
  const exec = options.exec ?? (async (command, args, cwd) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit', shell: false });
    return new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)));
    });
  });
  const root = options.root ?? process.cwd();
  const worktree = options.worktree ?? path.join(os.tmpdir(), `bridge-review-${Date.now()}`);
  await exec('git', ['worktree', 'add', '-b', `bridge-review-${Date.now()}`, worktree, 'HEAD'], root);
  try {
    for (let iteration = 0; iteration <= MAX_FIX_ITERATIONS; iteration += 1) {
      await exec('codex', ['exec', task], worktree);
      const diff = await options.getDiff(worktree);
      if (typeof diff !== 'string' || !diff.trim()) {
        return { approved: false, iterations: iteration, worktree, feedback: 'No diff was produced; review cannot approve an empty change.' };
      }
      const verdict = await options.review(diff, worktree);
      if (verdict.approved) return { approved: true, iterations: iteration, worktree };
      if (iteration === MAX_FIX_ITERATIONS) return { approved: false, iterations: iteration, worktree, feedback: verdict.feedback };
      await exec('codex', ['exec', `Fix only these review findings:\n${verdict.feedback}`], worktree);
    }
    throw new Error('Unreachable review loop state');
  } finally {
    await exec('git', ['worktree', 'remove', '--force', worktree], root).catch(() => {});
  }
}

async function main() {
  const { mode, task } = parseArgs(process.argv.slice(2));
  if (mode === 'council') {
    const skillPath = path.join(os.homedir(), '.agents', 'skills', 'llm-council', 'SKILL.md');
    try { await readFile(skillPath, 'utf8'); } catch { throw new Error(`llm-council skill not found at ${skillPath}`); }
  }
  if (mode === 'builder-reviewer') {
    process.stdout.write(`${JSON.stringify(await runBuilderReviewer(task))}\n`);
    return;
  }
  const routedTask = mode === 'council' ? `Use the installed llm-council skill to deliberate on: ${task}` : task;
  const result = await routeTask(routedTask);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}


