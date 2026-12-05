import { existsSync } from 'node:fs';
import path from 'node:path';
import { buildSanitizedChildEnv, runProvider } from '../../scripts/bridge-router.mjs';
import { buildDiagnosticErrorDetails, isHelperFailureOutput, sanitizeProviderError } from '../lib/resilience.mjs';

const DEFAULT_DSH_HOME = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\.dsh'
  : path.join(process.env.HOME || '/tmp', '.dsh');

const DEFAULT_DSH_CMD = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\node_modules\\.bin\\dsh.cmd'
  : 'dsh';

const DEFAULT_DSH_DIRECT_ENTRY = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\dsh\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js'
  : 'dsh';

const READ_ONLY_MODES = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research']);

export function resolveDshInvocation(env = process.env, exists = existsSync) {
  const configured = env.DSH_BIN;
  if (configured && configured.endsWith('.js') && exists(configured)) {
    return { command: process.execPath, prefixArgs: [configured] };
  }
  if (process.platform === 'win32' && exists(DEFAULT_DSH_DIRECT_ENTRY)) {
    return { command: process.execPath, prefixArgs: [DEFAULT_DSH_DIRECT_ENTRY] };
  }
  if (configured && exists(configured)) return { command: configured, prefixArgs: [] };
  if (process.platform === 'win32' && exists(DEFAULT_DSH_CMD)) return { command: DEFAULT_DSH_CMD, prefixArgs: [] };
  return { command: 'dsh', prefixArgs: [] };
}

export function buildDshArgs({ readOnly = true } = {}) {
  const args = ['--profile', 'headless'];
  if (readOnly) {
    args.push('--permission-mode', 'read-only', '--approval-policy', 'ask');
  } else {
    args.push('--permission-mode', 'workspace-write', '--approval-policy', 'ask');
  }
  args.push('-');
  return args;
}

export function buildDshChildEnv({ baseEnv = process.env, extraEnv = {}, readOnly = true, dshHome = baseEnv.DSH_HOME || DEFAULT_DSH_HOME } = {}) {
  const sanitized = buildSanitizedChildEnv('dsh', extraEnv, readOnly);
  // Ensure DSH stays cleanly isolated on E:\AI-Workspace\dsh\.dsh and telemetry is disabled.
  sanitized.DSH_HOME = dshHome;
  sanitized.DSH_PERMISSION_MODE = readOnly ? 'read-only' : 'workspace-write';
  sanitized.DSH_TELEMETRY_MODE = baseEnv.DSH_TELEMETRY_MODE || 'DISABLED';
  // Forward only configured $0 BYOK provider keys requested in baseEnv (never bridge master or connector tokens).
  for (const key of ['NVIDIA_NIM_API_KEY', 'ZAI_API_KEY', 'SAMBANOVA_API_KEY', 'GROQ_API_KEY']) {
    if (typeof extraEnv[key] === 'string' && extraEnv[key]) {
      sanitized[key] = extraEnv[key];
    } else if (typeof baseEnv[key] === 'string' && baseEnv[key]) {
      sanitized[key] = baseEnv[key];
    }
  }
  return sanitized;
}

export async function runDshHarness(task, {
  mode = 'ask',
  cwd,
  runner = runProvider,
  env: extraEnv = {},
  timeoutMs = 120_000,
  platform = process.platform,
  exists = existsSync,
  spawn,
} = {}) {
  if (typeof task !== 'string' || !task.trim()) {
    throw new Error('task is required');
  }
  const readOnly = READ_ONLY_MODES.has(mode) || process.env.BRIDGE_ALLOW_WRITE !== '1';
  const { command, prefixArgs } = resolveDshInvocation(process.env, exists);
  const childEnv = buildDshChildEnv({ baseEnv: process.env, extraEnv, readOnly });
  const providerSpec = {
    name: 'dsh',
    command,
    args: () => [...prefixArgs, ...buildDshArgs({ readOnly })],
    stdinMode: 'pipe',
  };

  try {
    const output = await runner(providerSpec, task, {
      cwd,
      mode,
      readOnly,
      timeoutMs,
      platform,
      env: childEnv,
      ...(exists ? { exists } : {}),
      ...(spawn ? { spawn } : {}),
    });
    if (isHelperFailureOutput(output)) {
      throw new Error(String(output ?? '').trim() || 'dsh returned empty or helper-failure output');
    }
    return { status: 'succeeded', provider: 'dsh', output: String(output) };
  } catch (error) {
    const secrets = [
      process.env.BRIDGE_SECRET,
      process.env.BRIDGE_MASTER_TOKEN,
      process.env.NVIDIA_NIM_API_KEY,
      process.env.ZAI_API_KEY,
      process.env.SAMBANOVA_API_KEY,
      process.env.GROQ_API_KEY,
    ];
    const rawMsg = error?.message ?? error;
    return {
      status: 'failed',
      provider: 'dsh',
      error: sanitizeProviderError(rawMsg, secrets),
      error_details: buildDiagnosticErrorDetails({
        provider: 'dsh',
        stage: 'dsh-headless',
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
