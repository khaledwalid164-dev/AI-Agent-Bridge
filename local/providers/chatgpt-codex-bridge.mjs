import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { runProvider, runBuilderReviewer, routeTask, PROVIDERS } from '../../scripts/bridge-router-core.mjs';
import { buildDiagnosticErrorDetails, isHelperFailureOutput, sanitizeProviderError } from '../lib/resilience.mjs';
import { CODEX_CAP_ARGS } from '../lib/codex-launch-policy.mjs';

const readOnlyModes = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research']);

function authArgs() {
  const home = process.env.CODEX_HOME || (process.platform === 'win32' && existsSync('E:\\AI-Workspace\\codex-home') ? 'E:\\AI-Workspace\\codex-home' : '');
  return home && existsSync(path.join(home, 'auth.json')) ? ['-c', 'cli_auth_credentials_store="file"'] : [];
}

function terminateTimedOutChild(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  child.kill('SIGTERM');
}

export const MAX_COMMAND_OUTPUT_BYTES = 2 * 1024 * 1024;
const OUTPUT_TRUNCATION_MARKER = '\n...[truncated: output exceeded 2 MiB]';

export function createCappedOutputCollector(maxBytes = MAX_COMMAND_OUTPUT_BYTES, marker = OUTPUT_TRUNCATION_MARKER) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (truncated || chunk == null) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.byteLength === 0) return;
      if (bytes + buf.byteLength <= maxBytes) {
        chunks.push(buf);
        bytes += buf.byteLength;
        return;
      }
      const remaining = maxBytes - bytes;
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        bytes += remaining;
      }
      truncated = true;
      chunks.push(Buffer.from(marker, 'utf8'));
    },
    toString() {
      return Buffer.concat(chunks).toString('utf8');
    },
    get truncated() {
      return truncated;
    },
    get bytes() {
      return bytes;
    },
  };
}

export function runCommandWithTimeout(command, args, { cwd, timeoutMs = 120_000, collectStdout = false, label = command, maxOutputBytes = MAX_COMMAND_OUTPUT_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const outCollector = collectStdout ? createCappedOutputCollector(maxOutputBytes) : null;
    const errCollector = createCappedOutputCollector(maxOutputBytes);
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      terminateTimedOutChild(child);
      if (!settled) {
        settled = true;
        reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      }
    }, Math.max(10, Number(timeoutMs) || 120_000));
    if (outCollector) child.stdout.on('data', chunk => { outCollector.push(chunk); });
    child.stderr.on('data', chunk => { errCollector.push(chunk); });
    child.on('error', error => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (timedOut) return reject(new Error(`${label} timed out after ${timeoutMs}ms`));
      if (code !== 0) return reject(new Error(errCollector.toString() || `${label} exited ${code}`));
      resolve(outCollector ? outCollector.toString() : undefined);
    });
  });
}

export async function executeBuilderCommand(command, args, cwd, timeoutMs = 120_000) {
  if (command === 'codex') {
    return runProvider({ name: 'codex', command: 'codex', args: () => [...authArgs(), ...CODEX_CAP_ARGS, 'exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', '-'] }, args[1], { cwd });
  }
  return runCommandWithTimeout(command, args, { cwd, timeoutMs, collectStdout: false, label: command });
}

export const REVIEW_DIFF_MAX_CHARS = 12_000;

const DIFF_EXCLUDE_PATHSPECS = [
  ':(exclude).env',
  ':(exclude).env.*',
  ':(exclude,glob)**/.env',
  ':(exclude,glob)**/.env.*',
  ':(exclude,glob)**/*.key',
  ':(exclude,glob)**/*.pem',
  ':(exclude,glob)**/*.pfx',
];

export async function collectDiff(worktree, timeoutMs = 120_000) {
  await runCommandWithTimeout('git', ['add', '-A', '--', '.', ...DIFF_EXCLUDE_PATHSPECS], { cwd: worktree, timeoutMs, collectStdout: false, label: 'git add' });
  return runCommandWithTimeout('git', ['diff', '--cached', 'HEAD'], { cwd: worktree, timeoutMs, collectStdout: true, label: 'git diff' });
}

export async function reviewDiff(diff) {
  const rawDiff = String(diff ?? '');
  if (rawDiff.length > REVIEW_DIFF_MAX_CHARS) {
    return {
      approved: false,
      feedback: `diff_truncated: ${rawDiff.length} chars exceeds review cap ${REVIEW_DIFF_MAX_CHARS}; split the change`,
    };
  }
  const reviewerProviders = PROVIDERS.filter(provider => provider.name !== 'codex');
  const prompt = `Review this Git diff only. Reply with strict JSON: {"approved":boolean,"feedback":"..."}. Reject unresolved defects.\n\n${rawDiff}`;
  const verdict = await routeTask(prompt, {
    providers: reviewerProviders,
    readOnly: true,
    env: { GOOSE_MODE: 'chat', GOOSE_ENABLE_CODE_EXECUTION: 'false', GEMINI_CLI_TRUST_WORKSPACE: 'false' },
  });
  try {
    const raw = String(verdict.output ?? '').trim();
    const fenced = /^\s*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(raw);
    const parsed = JSON.parse(fenced?.[1] ?? raw);
    return { approved: parsed.approved === true, feedback: String(parsed.feedback ?? '') };
  } catch { return { approved: false, feedback: 'Reviewer did not return valid JSON' }; }
}

export async function runChatgptCodex(task, { mode = 'ask', worktree, runner = runProvider, builderRun = runBuilderReviewer, getDiff = collectDiff, review = reviewDiff, ...options } = {}) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task is required');
  if (!readOnlyModes.has(mode) && mode !== 'builder-reviewer') throw new Error(`Unsupported mode: ${mode}`);
  if (mode === 'builder-reviewer') {
    try {
      const result = await builderRun(task, { ...options, ...(worktree ? { worktree } : {}), getDiff, review, exec: options.exec ?? executeBuilderCommand });
      return result.approved === true
        ? { status: 'succeeded', approved: true, provider: 'codex', output: JSON.stringify(result) }
        : { status: 'blocked', approved: false, provider: 'codex', reason: String(result.feedback ?? 'Reviewer did not approve') };
    } catch (error) {
      return { status: 'failed', approved: false, provider: 'codex', error: sanitizeProviderError(error?.message ?? error, [process.env.BRIDGE_SECRET]) };
    }
  }
  const provider = {
    name: 'codex', command: 'codex',
    args: () => [...authArgs(), ...CODEX_CAP_ARGS, 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  };
  try {
    const output = await runner(provider, task, { ...options, cwd: options.cwd });
    if (isHelperFailureOutput(output)) {
      throw new Error(String(output ?? '').trim() || 'Codex returned empty or helper-failure output');
    }
    return { status: 'succeeded', provider: 'codex', output: String(output) };
  } catch (error) {
    const secrets = [process.env.BRIDGE_SECRET, process.env.GEMINI_API_KEY];
    const rawMsg = error?.message ?? error;
    return {
      status: 'failed',
      provider: 'codex',
      error: sanitizeProviderError(rawMsg, secrets),
      error_details: buildDiagnosticErrorDetails({
        provider: 'codex',
        stage: 'codex-exec',
        mode,
        exitCode: error?.exitCode ?? null,
        rootCause: rawMsg,
        stderr: error?.stderr ?? '',
        stdout: error?.stdout ?? '',
        secrets,
      }),
    };
  }
}
