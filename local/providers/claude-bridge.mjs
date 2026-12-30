import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSanitizedChildEnv, runProvider } from '../../scripts/bridge-router-core.mjs';
import { readVaultSecrets } from '../../scripts/lib/vault-secret.mjs';
import {
  buildDiagnosticErrorDetails,
  createCmdSpawnWrapper,
  formatCmdExeCommandLine,
  isHelperFailureOutput,
  notifyLiveSyncAsync,
  resolveWindowsCmdInvocation,
  sanitizeProviderError,
} from '../lib/resilience.mjs';

export const CLAUDE_BYOK_KEYS = Object.freeze(['FREELLMAPI_UNIFIED_KEY']);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const LIVE_SYNC_SCRIPT = path.join(REPO_ROOT, 'scripts', 'agent-live-sync.mjs');

const DEFAULT_CLAUDE_HOME = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\claude-home'
  : path.join(process.env.HOME || '/tmp', '.claude');

const DEFAULT_CLAUDE_EXE = process.platform === 'win32'
  ? 'E:\\AI-Workspace\\npm-global\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'
  : 'claude';

const READ_ONLY_MODES = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research']);
const DEFAULT_BASE_URL = 'http://127.0.0.1:3131';

function syncClaudeWorkspace(mode, repo = REPO_ROOT, env = process.env) {
  return notifyLiveSyncAsync(LIVE_SYNC_SCRIPT, 'claude-code', mode, repo, env);
}

/** Resolve isolated Claude Code executable; wraps .cmd safely on Windows Node 24+ (CVE-2024-27980). */
export function resolveClaudeInvocation(env = process.env, exists = existsSync, platform = process.platform) {
  const configured = env.CLAUDE_BIN;
  if (configured && exists(configured)) {
    return resolveWindowsCmdInvocation(configured, { env, platform, exists });
  }
  if (platform === 'win32' && exists(DEFAULT_CLAUDE_EXE)) {
    return { command: DEFAULT_CLAUDE_EXE, prefixArgs: [], isCmdWrapper: false };
  }
  if (platform === 'win32') {
    const pathDirs = String(env.PATH ?? env.Path ?? '').split(path.win32.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const exeCandidate = path.win32.join(dir, 'claude.exe');
      if (exists(exeCandidate)) return { command: exeCandidate, prefixArgs: [], isCmdWrapper: false };
      const cmdCandidate = path.win32.join(dir, 'claude.cmd');
      if (exists(cmdCandidate)) return resolveWindowsCmdInvocation(cmdCandidate, { env, platform, exists });
    }
  }
  return { command: 'claude', prefixArgs: [], isCmdWrapper: false };
}

/** Build non-interactive CLI flags for Claude Code via FreeLLMAPI ($0 Free). */
export function buildClaudeArgs({ readOnly = true, model = 'claude-haiku-4-5', mcpConfigPath = '' } = {}) {
  const args = ['-p', '--output-format', 'text', '--permission-mode', readOnly ? 'plan' : 'acceptEdits', '--model', model];
  if (readOnly) {
    args.push('--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash,WebFetch,WebSearch,Agent,Task,TodoWrite');
  }
  if (mcpConfigPath) {
    args.push('--mcp-config', mcpConfigPath);
  }
  return args;
}

/** Confine Claude Code home, FreeLLMAPI loopback URL, telemetry-off, and in-memory DPAPI token. */
export function buildClaudeChildEnv({ baseEnv = process.env, extraEnv = {}, readOnly = true, platform = process.platform } = {}) {
  const childEnv = buildSanitizedChildEnv('claude-code', { ...baseEnv, ...extraEnv }, readOnly);
  const winPaths = platform === 'win32' ? path.win32 : path;
  const defaultHome = platform === 'win32' ? 'E:\\AI-Workspace\\claude-home' : DEFAULT_CLAUDE_HOME;
  const resolvedHome = extraEnv.CLAUDE_CONFIG_DIR || baseEnv.CLAUDE_CONFIG_DIR || defaultHome;
  if (platform === 'win32') {
    const normalized = winPaths.resolve(resolvedHome);
    const workspaceRoot = winPaths.resolve('E:\\AI-Workspace');
    const rel = winPaths.relative(workspaceRoot, normalized);
    const insideWorkspace = Boolean(rel && rel !== '..' && !rel.startsWith(`..${winPaths.sep}`) && !winPaths.isAbsolute(rel));
    childEnv.CLAUDE_CONFIG_DIR = insideWorkspace ? normalized : 'E:\\AI-Workspace\\claude-home';
  } else {
    childEnv.CLAUDE_CONFIG_DIR = resolvedHome;
  }
  const token = String(extraEnv.ANTHROPIC_AUTH_TOKEN || extraEnv.FREELLMAPI_UNIFIED_KEY || baseEnv.ANTHROPIC_AUTH_TOKEN || baseEnv.FREELLMAPI_UNIFIED_KEY || '').trim();
  const rawBaseUrl = String(extraEnv.ANTHROPIC_BASE_URL || baseEnv.ANTHROPIC_BASE_URL || DEFAULT_BASE_URL).trim();
  const allowRemoteAnthropic = (extraEnv.BRIDGE_ALLOW_REMOTE_ANTHROPIC ?? baseEnv.BRIDGE_ALLOW_REMOTE_ANTHROPIC) === '1';
  let parsedBaseUrl;
  try {
    parsedBaseUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error('ANTHROPIC_BASE_URL must be a valid URL');
  }
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedBaseUrl.hostname.toLowerCase());
  if (!['http:', 'https:'].includes(parsedBaseUrl.protocol) || parsedBaseUrl.username || parsedBaseUrl.password || (!isLoopback && !allowRemoteAnthropic)) {
    throw new Error('ANTHROPIC_BASE_URL must target loopback (127.0.0.1, localhost, or ::1) unless BRIDGE_ALLOW_REMOTE_ANTHROPIC=1');
  }
  childEnv.ANTHROPIC_BASE_URL = rawBaseUrl;
  if (token) {
    childEnv.ANTHROPIC_AUTH_TOKEN = token;
    childEnv.ANTHROPIC_API_KEY = token;
  } else {
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.ANTHROPIC_API_KEY;
  }
  childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  childEnv.DISABLE_TELEMETRY = '1';
  childEnv.DISABLE_ERROR_REPORTING = '1';
  childEnv.BRIDGE_SKIP_SYNC_HOOK = '1';
  return childEnv;
}

/** Confine Claude Code working directory to E:\AI-Workspace\ on win32. */
export function resolveConfinedClaudeCwd(cwd, platform = process.platform) {
  if (platform !== 'win32') return cwd || REPO_ROOT;
  const winPaths = path.win32;
  const workspaceRoot = winPaths.resolve('E:\\AI-Workspace');
  const candidate = winPaths.resolve(String(cwd || workspaceRoot));
  const rel = winPaths.relative(workspaceRoot, candidate);
  const insideWorkspace = rel === '' || (!rel.startsWith(`..${winPaths.sep}`) && rel !== '..' && !winPaths.isAbsolute(rel));
  return insideWorkspace ? candidate : workspaceRoot;
}

/** Execute Claude Code non-interactively via the $0 FreeLLMAPI router; fails closed without a key. */
export async function runClaudeCode(task, {
  mode = 'ask',
  cwd = REPO_ROOT,
  timeoutMs = 180_000,
  signal,
  runner = runProvider,
  exists = existsSync,
  spawn,
  platform = process.platform,
  env: extraEnv = {},
  baseEnv = process.env,
  useVault = platform === 'win32',
  syncLive = true,
  model = '',
} = {}) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task is required');
  const readOnly = READ_ONLY_MODES.has(String(mode || '').toLowerCase()) || baseEnv.BRIDGE_ALLOW_WRITE !== '1';
  const invocation = resolveClaudeInvocation(baseEnv, exists, platform);
  const vaultKeys = useVault ? readVaultSecrets(CLAUDE_BYOK_KEYS, { env: { ...baseEnv, ...extraEnv }, platform }) : {};
  const mergedExtra = { ...vaultKeys, ...extraEnv };
  const childEnv = buildClaudeChildEnv({ baseEnv, extraEnv: mergedExtra, readOnly, platform });

  if (!childEnv.ANTHROPIC_AUTH_TOKEN) {
    const error = 'No FreeLLMAPI key configured for Claude Code; refusing paid Anthropic fallback';
    return {
      status: 'failed',
      provider: 'claude-code',
      error,
      error_details: buildDiagnosticErrorDetails({ provider: 'claude-code', stage: 'provider-selection', mode, rootCause: error }),
    };
  }

  const chosenModel = String(model || mergedExtra.CLAUDE_MODEL || baseEnv.CLAUDE_MODEL || (readOnly ? 'claude-haiku-4-5' : 'claude-sonnet-4-5')).trim();
  const mcpCandidate = path.join(childEnv.CLAUDE_CONFIG_DIR, 'mcp.json');
  const mcpConfigPath = exists(mcpCandidate) ? mcpCandidate : '';
  const safeCwd = resolveConfinedClaudeCwd(cwd, platform);
  const syncRepo = safeCwd && exists(path.join(safeCwd, '.git')) ? safeCwd : (platform === 'win32' ? safeCwd : REPO_ROOT);
  if (syncLive) syncClaudeWorkspace('session-start', syncRepo, { ...baseEnv, ...mergedExtra });

  const claudeArgs = buildClaudeArgs({ readOnly, model: chosenModel, mcpConfigPath });
  const providerSpec = {
    name: 'claude-code',
    command: invocation.command,
    args: () => (invocation.isCmdWrapper
      ? [...invocation.prefixArgs, formatCmdExeCommandLine(invocation.cmdTarget, claudeArgs)]
      : [...invocation.prefixArgs, ...claudeArgs]),
    stdinMode: 'pipe',
  };
  const effectiveSpawn = invocation.isCmdWrapper
    ? createCmdSpawnWrapper(spawn ?? nodeSpawn, invocation.command)
    : spawn;

  try {
    const output = await runner(providerSpec, task, {
      cwd: safeCwd,
      mode,
      readOnly,
      timeoutMs,
      ...(signal ? { signal } : {}),
      platform,
      env: childEnv,
      ...(exists ? { exists } : {}),
      ...(effectiveSpawn ? { spawn: effectiveSpawn } : {}),
    });
    if (isHelperFailureOutput(output)) {
      throw new Error(String(output ?? '').trim() || 'claude-code returned empty or helper-failure output');
    }
    return { status: 'succeeded', provider: 'claude-code', output: String(output) };
  } catch (error) {
    const secrets = [
      baseEnv.BRIDGE_SECRET,
      baseEnv.BRIDGE_MASTER_TOKEN,
      baseEnv.BRIDGE_DAEMON_TOKEN,
      baseEnv.BRIDGE_JOB_CALLBACK_TOKEN,
      baseEnv.CF_WEBHOOK_SHARED_SECRET,
      mergedExtra.BRIDGE_DAEMON_TOKEN,
      mergedExtra.BRIDGE_JOB_CALLBACK_TOKEN,
      mergedExtra.CF_WEBHOOK_SHARED_SECRET,
      childEnv.FREELLMAPI_UNIFIED_KEY,
      childEnv.ANTHROPIC_AUTH_TOKEN,
    ];
    const rawMsg = error?.message ?? error;
    return {
      status: 'failed',
      provider: 'claude-code',
      error: sanitizeProviderError(rawMsg, secrets),
      error_details: buildDiagnosticErrorDetails({
        provider: 'claude-code',
        stage: 'claude-exec',
        mode,
        exitCode: error?.exitCode ?? null,
        rootCause: rawMsg,
        stderr: error?.stderr ?? '',
        stdout: error?.stdout ?? '',
        secrets,
      }),
    };
  } finally {
    if (syncLive) syncClaudeWorkspace('stop', syncRepo, { ...baseEnv, ...mergedExtra });
  }
}
