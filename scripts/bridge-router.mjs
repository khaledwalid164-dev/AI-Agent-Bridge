#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { executeLlmMeshCascade, invokeOpenAiMeshProvider, MESH_PROVIDER_CONFIGS } from '../src/llm-mesh.mjs';
import { readDaemonSecret } from './lib/vault-secret.mjs';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';
import { spawnInWinLowIlSandbox } from './lib/win-low-il-sandbox.mjs';
import { detectFalseSuccessOutput, RUNTIME_FAILURE_RE, validateProviderOutput } from '../src/output-classifier.mjs';
import { readBoundedJsonBody } from '../src/security.mjs'; // round12 capped provider bodies

export const COOLDOWN_MS = 16 * 60 * 1000;
export const MAX_FIX_ITERATIONS = 2;
const DEFAULT_ENDPOINT = String(process.env.BRIDGE_WORKER_URL || process.env.BRIDGE_URL || '').trim().replace(/\/+$/, '');
const DEFAULT_STATE_DIR = process.env.BRIDGE_STATE_DIR ?? 'E:\\AI-Workspace\\state';
const DEFAULT_WORKTREE_DIR = process.env.BRIDGE_WORKTREE_DIR ?? 'E:\\AI-Workspace\\worktrees';
const DEFAULT_TEMP_DIR = process.env.BRIDGE_TEMP_DIR ?? 'E:\\AI-Workspace\\tmp';
const DEFAULT_PROVIDER_TIMEOUT_MS = 180_000;

// Expand-2051 C: shared authority in src/output-classifier.mjs —
// no per-surface copy to drift (was verbatim-duplicated in both surfaces).
export { RUNTIME_FAILURE_RE };
const STDERR_FAILURE_RE = /\bENOENT\b|\bEAI_AGAIN\b|local execution helper exited|before Node started|No command stderr was captured|CreateProcessWithLogonW failed|setup refresh had errors|app runtime provisioning service is unavailable|provisioning service is unavailable/i;

// N132 parity: router validates with the same shared classifier as
// cloud/worker/daemon — no router-only shape list.
export function assertValidOutput(providerName, stdout, stderr = '') {
  const out = String(stdout ?? '').trim();
  const err = String(stderr ?? '').trim();
  if (RUNTIME_FAILURE_RE.test(out)) {
    throw new Error(`${providerName} runtime error: ${out.slice(0, 300)}`);
  }
  if (out) {
    const verdict = detectFalseSuccessOutput(out, { expectedAgent: providerName }); // expand-1417 router parity
    if (verdict.invalid) {
      throw new Error(`${providerName} false-success output (${verdict.reason}): ${out.slice(0, 300)}`);
    }
  }
  if (!out && STDERR_FAILURE_RE.test(err)) {
    throw new Error(`${providerName} runtime error: ${err.slice(0, 300)}`);
  }
}

export function codexArgs(_task, mode = 'ask') {
  const readOnlyModes = new Set(['ask', 'solo', 'router', 'parallel-research', 'plan', 'review', 'council', 'autonomous-pipeline']);
  if (!readOnlyModes.has(mode) && (mode === 'builder-reviewer' || process.env.BRIDGE_ALLOW_WRITE === '1')) {
    return [...CODEX_CAP_ARGS, 'exec', '--skip-git-repo-check', '-'];
  }
  return [...CODEX_CAP_ARGS, 'exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'];
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function validateBridgeEndpointUrl(rawUrl, label = 'BRIDGE_WORKER_URL') {
  const trimmed = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid ${label}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label} must not contain embedded credentials`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLoopbackHttp) {
    throw new Error(`${label} must use https: or strict loopback http://`);
  }
  return trimmed;
}

export async function runGeminiApi(task, options = {}) {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');
  const request = options.fetch ?? fetch;
  const response = await request('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: task }] }] }),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000),
  });
  if (!response.ok) throw new Error(`gemini-api HTTP ${response.status}`);
  const data = await readBoundedJsonBody(response, 1_048_576);
  const text = data.candidates?.[0]?.content?.parts?.map(part => part.text ?? '').join('');
  if (!text) throw new Error('gemini-api returned no text');
  return text;
}

export async function runLocalLlm(task, options = {}) {
  const request = options.fetch ?? fetch;
  const response = await request('http://127.0.0.1:1234/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: options.model ?? 'local-model', messages: [{ role: 'user', content: task }], stream: false }),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 120_000),
  });
  if (!response.ok) throw new Error(`local-llm HTTP ${response.status}`);
  const data = await readBoundedJsonBody(response, 1_048_576);
  const text = data.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('local-llm returned no text');
  return text;
}

export async function runWorkersAi(task, options = {}) {
  const runtimeEnv = options.env ?? process.env;
  let secret = options.secret ?? '';
  if (!secret) {
    // N133: /ai/complete is daemon-surface only.
    try { secret = readDaemonSecret({ env: runtimeEnv, platform: options.platform ?? process.platform }); } catch {}
  }
  if (!secret) throw new Error('workers-ai bridge secret is not configured');
  const rawEndpoint = String(options.endpoint ?? DEFAULT_ENDPOINT).trim().replace(/\/+$/, '');
  if (!rawEndpoint) throw new Error('BRIDGE_WORKER_URL or BRIDGE_URL is required for workers-ai requests');
  const endpoint = validateBridgeEndpointUrl(rawEndpoint, 'BRIDGE_WORKER_URL');
  const request = options.fetch ?? fetch;
  const response = await request(`${endpoint}/ai/complete`, {
    method: 'POST',
    redirect: 'error',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ task, model: options.model }),
    signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });
  if (!response.ok) throw new Error(`workers-ai HTTP ${response.status}`);
  const data = await readBoundedJsonBody(response, 1_048_576);
  if (typeof data?.output !== 'string' || !data.output.trim()) throw new Error('workers-ai returned no text');
  return data.output;
}

export function isTrustedFreeLlmLoopbackUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:'
      && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
      && parsed.port === '3131'
      && !parsed.username
      && !parsed.password
      && (parsed.pathname === '/' || parsed.pathname === '')
      && !parsed.search
      && !parsed.hash;
  } catch {
    return false;
  }
}

export function agyArgs(task, _mode = 'ask', options = {}) {
  if (options?.readOnly) {
    return [
      '--no-server',
      '--disable-slash-commands',
      '--sandbox',
      ...(options.agent ? ['--agent', options.agent] : []),
      '--mode',
      'plan',
      '--output-format',
      'stream-json',
      `-p=${String(task ?? '')}`,
    ];
  }
  return typeof task === 'string' && /^\s*-/.test(task) ? ['-p', '--', task] : ['-p', task];
}

export const PROVIDERS = [
  { name: 'codex', command: 'codex', args: codexArgs },
  { name: 'agy', command: 'agy', args: agyArgs },
  { name: 'gemini', command: 'gemini', args: () => ['-m', process.env.BRIDGE_GEMINI_MODEL ?? 'gemini-3.1-flash-lite', '-p', ''] },
  { name: 'gemini-api', run: runGeminiApi },
  { name: 'goose', command: 'goose', args: () => ['run', '--no-profile', '--no-session', '--quiet', '--max-turns', '1', '--instructions', '-'] },
  { name: 'local-llm', run: runLocalLlm },
  { name: 'ollama', command: 'ollama', args: () => ['run', 'codellama'] },
  { name: 'workers-ai', run: runWorkersAi },
];

export function isQuotaError(error) {
  const message = String(error ?? '').trim().slice(-1500);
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

const MESH_TARGETS = new Map(
  Object.keys(MESH_PROVIDER_CONFIGS).map(name => [
    name,
    {
      name,
      run: async (task, opts = {}) => {
        const res = await invokeOpenAiMeshProvider(name, {
          task,
          mode: opts.mode || 'router',
          env: { ...process.env, ...(opts.env ?? {}) },
          fetchImpl: opts.fetch,
          timeoutMs: opts.timeoutMs,
        });
        return res.output;
      },
    },
  ]),
);

const LLM_MESH_PROVIDER = {
  name: 'llm-mesh',
  run: async (task, opts = {}) => {
    const res = await executeLlmMeshCascade({
      task,
      mode: opts.mode || 'router',
      env: { ...process.env, ...(opts.env ?? {}) },
      fetchImpl: opts.fetch,
      timeoutMs: opts.timeoutMs,
    });
    return res.output;
  },
};

const DSH_PROVIDER = {
  name: 'dsh',
  run: async (task, opts = {}) => {
    const { runDshHarness } = await import('../local/providers/dsh-bridge.mjs');
    const res = await runDshHarness(task, opts);
    if (res.status !== 'succeeded') throw new Error(res.error || 'dsh failed');
    return res.output;
  },
};

const CLAUDE_PROVIDER = {
  name: 'claude-code',
  run: async (task, opts = {}) => {
    const { runClaudeCode } = await import('../local/providers/claude-bridge.mjs');
    const res = await runClaudeCode(task, opts);
    if (res.status !== 'succeeded') throw new Error(res.error || 'claude-code failed');
    return res.output;
  },
};

const MUSE_PROVIDER = {
  name: 'muse',
  run: async (task, opts = {}) => {
    const { routeLocalTask } = await import('../local/bridge-router.mjs');
    const res = await routeLocalTask(task, { ...opts, provider: 'muse' });
    if (res.status !== 'succeeded') throw new Error(res.error || res.reason || 'muse failed');
    return res.output;
  },
};

export function selectProvidersForTarget(targetAgent = 'auto', providers = PROVIDERS) {
  const normalized = String(targetAgent ?? '').trim();
  if (!normalized || normalized === 'auto' || normalized === 'default') return providers;
  if (normalized === 'dsh' || normalized === 'deepseek-harness') return [DSH_PROVIDER];
  if (normalized === 'claude' || normalized === 'claude-code') return [CLAUDE_PROVIDER];
  if (normalized === 'muse') return [MUSE_PROVIDER];
  if (normalized === 'llm-mesh') return [LLM_MESH_PROVIDER];
  if (MESH_TARGETS.has(normalized)) return [MESH_TARGETS.get(normalized)];
  const exact = providers.filter(p => p.name === normalized);
  if (exact.length) return exact;
  if (normalized === 'antigravity' || normalized === 'antigravity-cloud') {
    return providers.filter(p => p.name === 'agy');
  }
  if (normalized === 'chatgpt') {
    return providers.filter(p => p.name === 'codex');
  }
  return [];
}

export function parseArgs(argv) {
  const modeIndex = argv.indexOf('--mode');
  const taskIndex = argv.indexOf('--task');
  const targetIndex = argv.indexOf('--target-agent');
  const rawMode = (modeIndex >= 0 ? argv[modeIndex + 1] : 'solo')?.toLowerCase();
  const modeAliases = { code: 'router', ops: 'router', linear: 'router', research: 'parallel-research', review: 'builder-reviewer' };
  const mode = modeAliases[rawMode] ?? rawMode;
  const task = taskIndex >= 0 ? argv[taskIndex + 1] : '';
  const targetAgent = targetIndex >= 0 ? argv[targetIndex + 1] : 'auto';
  if (!['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'].includes(mode)) {
    throw new Error(`Unsupported mode: ${rawMode}`);
  }
  if (!task) throw new Error('Provide --task "<directive>"');
  return { mode, task, targetAgent };
}

function terminateChildTree(child, platform) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  child.kill('SIGTERM');
  const killTimer = setTimeout(() => {
    try { if (!child.killed) child.kill('SIGKILL'); } catch {}
  }, 3000);
  killTimer.unref?.();
}

const STRIPPED_CHILD_ENV_RE = /^(?:BRIDGE_SECRET|BRIDGE_MASTER_TOKEN|BRIDGE_DAEMON_TOKEN|BRIDGE_JOB_CALLBACK_TOKEN|BRIDGE_INTERNAL_DO_TOKEN|BRIDGE_INTERNAL_MCP_TOKEN|BRIDGE_MESH_[A-Z_]*_TOKEN|CLOUD_CALLBACK_SECRET|OPENCLAW_API_TOKEN|BRIDGE_SECRET_FILE|CF_WEBHOOK_SHARED_SECRET|CF_OAUTH_OWNER_PIN|A2A_JWS_PRIVATE_JWK|TELEGRAM_.*|SLACK_.*|NOTION_.*|LINEAR_.*|GITHUB_DISPATCH_TOKEN|OPENALEX_API_KEY)$/i;
const DSH_ONLY_LLM_ENV_RE = /^(?:GROQ_API_KEY|ZAI_API_KEY|NVIDIA_NIM_API_KEY|SAMBANOVA_API_KEY|OPENROUTER_API_KEY|COHERE_API_KEY|CLOUDFLARE_AI_API_TOKEN)$/i;
const CLAUDE_ONLY_ENV_RE = /^(?:ANTHROPIC_AUTH_TOKEN|ANTHROPIC_API_KEY)$/i;

const GOOSE_ONLY_ENV_RE = /^(?:OPENAI_HOST|OPENAI_BASE_PATH|OPENAI_API_KEY)$/i;

const CHILD_ENV_ALLOW_RE = /^(?:PATH|Path|HOME|USERPROFILE|USERNAME|TEMP|TMP|TMPDIR|SystemRoot|WINDIR|COMSPEC|PATHEXT|LOCALAPPDATA|APPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|LANG|LC_ALL|TERM|SHELL|CODEX_HOME|GOOSE_.*|GEMINI_.*|BRIDGE_(?:STATE_DIR|WORKTREE_DIR|TEMP_DIR|GEMINI_MODEL|ALLOW_WRITE|COOLDOWN_FILE))$/i;
export function buildSanitizedChildEnv(providerName, extraEnv = {}, readOnly = false, options = {}) {
  const env = {};
  const isolateConfig = options.isolateConfig !== false;
  for (const [k, v] of Object.entries({ ...process.env, ...extraEnv })) {
    if (v === undefined) continue;
    // N147: allowlist, not denylist — unknown secrets never reach child.
    const providerKey = DSH_ONLY_LLM_ENV_RE.test(k) || CLAUDE_ONLY_ENV_RE.test(k) || GOOSE_ONLY_ENV_RE.test(k) || k === 'FREELLMAPI_UNIFIED_KEY' || k === 'GEMINI_API_KEY';
    if (!CHILD_ENV_ALLOW_RE.test(k) && !providerKey) continue;
    if (STRIPPED_CHILD_ENV_RE.test(k)) continue;
    if (DSH_ONLY_LLM_ENV_RE.test(k) && providerName !== 'dsh') continue;
    if (GOOSE_ONLY_ENV_RE.test(k) && providerName !== 'goose') continue;
    if (k === 'FREELLMAPI_UNIFIED_KEY' && !['dsh', 'claude-code'].includes(providerName)) continue;
    if (CLAUDE_ONLY_ENV_RE.test(k) && providerName !== 'claude-code') continue;
    if (k === 'GEMINI_API_KEY' && !['gemini', 'gemini-api', 'dsh'].includes(providerName)) continue;
    env[k] = v;
  }
  env.GEMINI_CLI_TRUST_WORKSPACE = readOnly ? 'false' : (env.GEMINI_CLI_TRUST_WORKSPACE ?? 'true');
  if (providerName === 'goose') {
    if (isolateConfig) {
      env.GOOSE_DISABLE_KEYRING = String(extraEnv.GOOSE_DISABLE_KEYRING ?? env.GOOSE_DISABLE_KEYRING ?? '1');
      const requestedProvider = String(extraEnv.GOOSE_PROVIDER ?? '').trim();
      const rawOpenAiHost = String(extraEnv.OPENAI_HOST ?? env.OPENAI_HOST ?? '').trim();
      const freellmapiTargeted = requestedProvider.toLowerCase() === 'freellmapi'
        || isTrustedFreeLlmLoopbackUrl(rawOpenAiHost)
        || Boolean(String(extraEnv.FREELLMAPI_UNIFIED_KEY ?? '').trim());
      if (requestedProvider && !/^(?:codex|chatgpt_codex|freellmapi)$/i.test(requestedProvider)) {
        env.GOOSE_PROVIDER = requestedProvider;
      } else if (!env.GOOSE_PROVIDER || /^(?:codex|chatgpt_codex|freellmapi)$/i.test(String(env.GOOSE_PROVIDER).trim())) {
        env.GOOSE_PROVIDER = 'openai';
      }
      if (extraEnv.GOOSE_MODEL) {
        env.GOOSE_MODEL = extraEnv.GOOSE_MODEL;
      } else if (env.GOOSE_PROVIDER === 'openai' && (!env.GOOSE_MODEL || /^gpt-6-/i.test(String(env.GOOSE_MODEL).trim()))) {
        env.GOOSE_MODEL = 'auto';
      }
      if (env.GOOSE_PROVIDER === 'openai' && (freellmapiTargeted || (!env.OPENAI_HOST && !env.OPENAI_API_KEY))) {
        const targetHost = env.OPENAI_HOST ?? 'http://127.0.0.1:3131';
        env.OPENAI_HOST = targetHost;
        env.OPENAI_BASE_PATH = env.OPENAI_BASE_PATH ?? 'v1/chat/completions';
        if (!env.OPENAI_API_KEY && isTrustedFreeLlmLoopbackUrl(targetHost)) {
          const freeKey = String(extraEnv.FREELLMAPI_UNIFIED_KEY ?? process.env.FREELLMAPI_UNIFIED_KEY ?? '').trim();
          if (freeKey) env.OPENAI_API_KEY = freeKey;
        }
      }
    }
    if (readOnly) {
      env.GOOSE_MODE = 'chat';
      env.GOOSE_ENABLE_CODE_EXECUTION = 'false';
    } else if (!extraEnv.GOOSE_MODE && (!env.GOOSE_MODE || /^(?:smart_)?approve$/i.test(env.GOOSE_MODE))) {
      env.GOOSE_MODE = 'auto';
    }
  }
  return env;
}

export async function runProvider(provider, task, options = {}) {
  const run = options.spawn ?? spawn;
  const platform = options.platform ?? process.platform;
  const tempDir = options.tempDir ?? DEFAULT_TEMP_DIR;
  let command = options.commandPath || provider.command;
  let args = provider.args(task, options.mode ?? 'ask', options);
  const shell = false;
  let tempPayloadFile = null;
  if (platform === 'win32' && !options.commandPath) {
    // npm installs both PowerShell and cmd shims; cmd is safe for Codex's
    // non-interactive stdin handling and should win when both are present.
    const extensions = ['.cmd', '.bat', '.exe', '.ps1'];
    const candidates = [];
    const searchDirs = (options.pathValue ?? process.env.PATH ?? '').split(path.win32.delimiter);
    if (provider.name === 'agy') {
      const localAppData = options.localAppData ?? process.env.LOCALAPPDATA ?? '';
      const root = options.antigravityRoot ?? path.win32.join(localAppData, 'Programs', 'antigravity');
      searchDirs.unshift(root, path.win32.join(root, 'resources', 'app', 'bin'));
      if (!options.antigravityRoot && localAppData) {
        searchDirs.unshift(path.win32.join(localAppData, 'agy', 'bin'));
      }
    }
    if (provider.name === 'goose') {
      const cliGooseDirs = [
        'E:\\Downloads\\Goose\\resources\\bin',
        path.win32.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Goose', 'resources', 'bin'),
        path.win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Goose', 'resources', 'bin'),
      ].filter(Boolean);
      const localGooseDir = path.win32.join(process.env.USERPROFILE ?? '', '.local', 'bin');
      if (process.env.GOOSE_BIN_DIR) searchDirs.unshift(process.env.GOOSE_BIN_DIR);
      else {
        const exists = options.exists ?? existsSync;
        const cliGooseDir = cliGooseDirs.find(dir => exists(path.win32.join(dir, 'goose.exe')));
        if (cliGooseDir) searchDirs.unshift(cliGooseDir);
      }
      if (localGooseDir) searchDirs.push(localGooseDir);
    }
    for (const dir of searchDirs) {
      if (!dir) continue;
      for (const ext of extensions) candidates.push(path.win32.join(dir, provider.command.toLowerCase().endsWith(ext) ? provider.command : provider.command + ext));
      if (provider.name === 'agy') candidates.push(path.win32.join(dir, 'antigravity.cmd'));
    }
    const fileExists = options.exists ?? existsSync;
    const shim = candidates.find(fileExists) ?? (fileExists(provider.command) ? provider.command : null);
    let directNodeScript = null;
    if (shim?.toLowerCase().match(/\.(cmd|ps1)$/)) {
      try {
        const shimContent = (options.readShim ?? readFileSync)(shim, 'utf8');
        const match = shimContent.match(/(?:%dp0%\\|\$basedir\/)([^"'\r\n]+?\.(?:js|mjs|cjs))/i);
        if (match) {
          const resolved = path.win32.resolve(path.win32.dirname(shim), match[1]);
          if (fileExists(resolved)) directNodeScript = resolved;
        }
      } catch {}
    }
    if (directNodeScript) {
      command = process.execPath;
      args = [directNodeScript, ...args];
    } else if (shim?.toLowerCase().match(/\.(ps1|cmd|bat)$/)) {
      throw new Error(`${provider.name} has only a shell shim; install its direct executable or Node entry point`);
    } else if (shim) command = shim;
  }

  const env = buildSanitizedChildEnv(provider.name, options.env, options.readOnly === true, { isolateConfig: options.isolateConfig });
  if (platform === 'win32') {
    delete env.TERM;
    if (provider.name === 'codex' && !env.CODEX_HOME && existsSync('E:\\AI-Workspace\\codex-home')) {
      env.CODEX_HOME = 'E:\\AI-Workspace\\codex-home';
    }
  }
  const timeoutMs = Math.max(1000, Number(options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS));
  if (provider.name === 'agy' && options.readOnly === true) {
    if (platform !== 'win32' && typeof options.spawnInLowIlSandbox !== 'function') {
      throw new Error('Antigravity CLI has no enforced read-only sandbox for read-only modes');
    }
    const sandboxRunner = options.spawnInLowIlSandbox ?? spawnInWinLowIlSandbox;
    let verifiedInit = false;
    let streamResult = null;
    let stderrTail = '';
    const sandboxRes = await sandboxRunner(command, args, {
      platform,
      cwd: options.cwd,
      env,
      preserveUserProfile: true,
      timeoutMs,
      signal: options.signal,
      sandboxRoot: options.sandboxRoot,
      activeProcessLimit: options.activeProcessLimit ?? 32,
      onStderrChunk: (chunk, abortRun) => {
        stderrTail = (stderrTail + String(chunk)).slice(-4096);
        if (/Authentication required\.\s*Please visit the URL|Waiting for authentication/i.test(stderrTail)) {
          abortRun('Antigravity authentication required in isolated Low-IL profile');
        }
      },
      onStdoutLine: (line, abortRun) => {
        const trimmed = String(line ?? '').trim();
        if (!trimmed) return;
        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          abortRun('Antigravity unexpected non-JSON output in read-only sandbox');
          return;
        }
        if (event.event === 'init') {
          const init = event.init ?? {};
          if (options.agent && init.agent !== options.agent) {
            abortRun('Antigravity agent isolation not verified');
            return;
          }
          if (!['plan', 'request-review'].includes(String(init.permission_mode || ''))) {
            abortRun(`Antigravity permission_mode not read-only: ${init.permission_mode || 'unknown'}`);
            return;
          }
          if (options.requireZeroTools && (!Array.isArray(init.tools) || init.tools.length > 0)) {
            abortRun('Antigravity zero-tool isolation not verified');
            return;
          }
          verifiedInit = true;
          return;
        }
        if (
          event.event === 'tool_call'
          || event.event === 'tool_result'
          || event.step_type === 'tool'
          || (event.event === 'step_update' && (
            event.step_update?.step_type === 'tool'
            || Boolean(event.step_update?.tool_call)
            || Boolean(event.step_update?.tool_name)
          ))
        ) {
          abortRun('Antigravity tool invocation blocked in read-only sandbox');
          return;
        }
        if (event.event === 'result') {
          streamResult = event.result ?? null;
        }
      },
    });
    if (sandboxRes.exitCode !== 0) {
      const combined = [streamResult?.error, sandboxRes.stderr?.trim(), sandboxRes.stdout?.trim()].filter(Boolean).join('\n')
        || `agy exited ${sandboxRes.exitCode}`;
      const err = new Error(combined);
      err.exitCode = sandboxRes.exitCode;
      err.stderr = sandboxRes.stderr ?? '';
      err.stdout = sandboxRes.stdout ?? '';
      throw err;
    }
    if (!verifiedInit || streamResult?.status !== 'SUCCESS') {
      throw new Error(streamResult?.error || 'Antigravity read-only sandbox output verification failed');
    }
    const responseText = String(streamResult.response ?? '').trim();
    assertValidOutput(provider.name, responseText, sandboxRes.stderr ?? '');
    return responseText;
  }
  const useStdinPipe = ['codex', 'dsh', 'goose', 'gemini', 'ollama', 'claude-code'].includes(provider.name);
  try {
    return await new Promise((resolve, reject) => {
      const child = run(command, args, { shell, env, cwd: options.cwd, windowsHide: true, stdio: [useStdinPipe ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
      if (useStdinPipe) {
        if (typeof child.stdin?.on === 'function') child.stdin.on('error', () => {});
        child.stdin?.end(task);
      }
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      // Child output cap (root0919 Track C): the deleted scripts
      // daemon capped its router child at 1MiB; the canonical
      // in-process path accumulated provider stdout unbounded.
      const MAX_CHILD_OUTPUT = 1024 * 1024;
      let outputOverflow = false;
      const appendCapped = (current, chunk) => {
        const next = current + chunk;
        if (next.length > MAX_CHILD_OUTPUT && !outputOverflow) {
          outputOverflow = true;
          terminateChildTree(child, platform);
        }
        return next.slice(0, MAX_CHILD_OUTPUT);
      };
      const onAbort = () => {
        aborted = true;
        terminateChildTree(child, platform);
      };
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        terminateChildTree(child, platform);
      }, timeoutMs);
      child.stdout?.on('data', chunk => { stdout = appendCapped(stdout, chunk); });
      child.stderr?.on('data', chunk => { stderr = appendCapped(stderr, chunk); });
      child.on('error', err => { clearTimeout(timer); options.signal?.removeEventListener?.('abort', onAbort); reject(err); });
      child.on('close', code => {
        clearTimeout(timer);
        options.signal?.removeEventListener?.('abort', onAbort);
        if (outputOverflow) return reject(new Error(`${provider.name} output exceeded 1MiB cap`));
        if (aborted) return reject(new Error(`${provider.name} aborted due to lost lease or cancellation`));
        if (timedOut) return reject(new Error(`${provider.name} timed out after ${timeoutMs}ms`));
        if (code !== 0) {
          const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n') || `${provider.name} exited ${code}`;
          const err = new Error(combined);
          err.exitCode = code;
          err.stderr = stderr;
          err.stdout = stdout;
          return reject(err);
        }
        try {
          assertValidOutput(provider.name, stdout, stderr);
          return resolve(stdout);
        } catch (err) {
          return reject(err);
        }
      });
    });
  } finally {
    if (tempPayloadFile) await rm(tempPayloadFile, { force: true }).catch(() => {});
  }
}

export async function routeTask(task, options = {}) {
  const providers = selectProvidersForTarget(options.targetAgent, options.providers ?? PROVIDERS);
  if (!providers.length) {
    throw new Error(`No provider matched targetAgent=${options.targetAgent}`);
  }
  const cooldownFile = options.cooldownFile ?? process.env.BRIDGE_COOLDOWN_FILE ?? path.join(DEFAULT_STATE_DIR, 'cooldowns.json');
  const now = options.now ?? Date.now();
  const available = await failoverOrder(cooldownFile, now, providers);
  const providerOptions = {
    ...(options.providerOptions ?? {}),
    ...(options.cwd !== undefined && options.providerOptions?.cwd === undefined ? { cwd: options.cwd } : {}),
  };
  const mergedEnv = { ...(providerOptions.env ?? {}), ...(options.env ?? {}) };
  const errors = [];
  for (const provider of available) {
    try {
      const output = options.runProvider
        ? await options.runProvider(provider, task)
        : provider.run
          ? await provider.run(task, {
              fetch: options.fetch,
              apiKey: options.apiKey,
              timeoutMs: options.timeoutMs,
              mode: options.mode,
              ...(providerOptions.cwd !== undefined ? { cwd: providerOptions.cwd } : {}),
              env: mergedEnv,
            })
          : await runProvider(provider, task, {
              ...providerOptions,
              ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
              env: mergedEnv,
            });
      if (!String(output ?? '').trim()) throw new Error(`${provider.name} returned empty output`);
      assertValidOutput(provider.name, output);
      return { provider: provider.name, output };
    } catch (error) {
      errors.push(`${provider.name}: ${error.message}`);
      if (isQuotaError(error)) await recordCooldown(cooldownFile, provider.name, now);
    }
  }
  throw new Error(`No provider completed the task. ${errors.join(' | ')}`);
}

export async function runParallelResearch(task, options = {}) {
  const cooldownFile = options.cooldownFile ?? process.env.BRIDGE_COOLDOWN_FILE ?? path.join(DEFAULT_STATE_DIR, 'cooldowns.json');
  const available = await failoverOrder(cooldownFile, options.now ?? Date.now(), options.providers ?? PROVIDERS);
  const selected = available.slice(0, options.maxProviders ?? 3);
  if (!selected.length) throw new Error('No providers available for parallel-research');
  const providerOptions = {
    ...(options.providerOptions ?? {}),
    ...(options.cwd !== undefined && options.providerOptions?.cwd === undefined ? { cwd: options.cwd } : {}),
  };
  const mergedEnv = { ...(providerOptions.env ?? {}), ...(options.env ?? {}) };
  const runs = await Promise.allSettled(selected.map(async provider => {
    const output = options.runProvider
      ? await options.runProvider(provider, task)
      : provider.run
        ? await provider.run(task, {
            fetch: options.fetch,
            apiKey: options.apiKey,
            timeoutMs: options.timeoutMs,
            mode: options.mode,
            ...(providerOptions.cwd !== undefined ? { cwd: providerOptions.cwd } : {}),
            env: mergedEnv,
          })
        : await runProvider(provider, task, { ...providerOptions, env: mergedEnv });
    if (!String(output ?? '').trim()) throw new Error(`${provider.name} returned empty output`);
    assertValidOutput(provider.name, output);
    return { provider: provider.name, output };
  }));
  const successes = runs.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!successes.length) {
    const reasons = runs.map((r, i) => `${selected[i].name}: ${r.reason?.message ?? r.reason}`);
    throw new Error(`parallel-research failed across all providers. ${reasons.join(' | ')}`);
  }
  const merged = successes.map(item => `## Provider: ${item.provider}\n\n${item.output.trim()}`).join('\n\n---\n\n');
  return { provider: successes.map(s => s.provider).join('+'), output: merged };
}

export async function runAutonomousPipeline(task, options = {}) {
  const runner = options.route ?? routeTask;
  const plan = await runner(`Step 1 (Plan only, no side effects): Produce a concise numbered verification plan for:\n${task}`, options);
  const execution = await runner(`Step 2 (Execute within authorized scope):\nTask: ${task}\n\nPlan:\n${plan.output}`, options);
  const verification = await runner(`Step 3 (Verify result against task and plan — report concrete gaps or PASS; end with exactly one line: VERDICT: PASS, VERDICT: FAIL, or VERDICT: NEEDS_REVISION):\nTask: ${task}\n\nPlan:\n${plan.output}\n\nOutput:\n${execution.output}`, options);
  // External review: a FAIL verdict must not ride out as success; extract
  // the final line-anchored VERDICT and fail closed on conflicting lines.
  const verdictMatches = [...String(verification.output ?? '').matchAll(/^[ \t]*VERDICT:\s*(PASS|FAIL|NEEDS_REVISION)\b[^\r\n]*$/gim)]
    .map(m => m[1].toUpperCase());
  const uniqueVerdicts = new Set(verdictMatches);
  let verdict;
  if (uniqueVerdicts.size > 1) {
    verdict = 'UNVERIFIED';
  } else if (verdictMatches.length > 0) {
    verdict = verdictMatches[verdictMatches.length - 1];
  } else {
    const fallbackMatch = /\b(FAIL|NEEDS_REVISION)\b/i.exec(String(verification.output ?? ''));
    verdict = fallbackMatch ? fallbackMatch[1].toUpperCase() : 'UNVERIFIED';
  }
  const blocked = verdict !== 'PASS';
  return {
    provider: execution.provider,
    ok: !blocked,
    ...(blocked ? { status: 'blocked', error: `autonomous-pipeline verification ${verdict}` } : {}),
    verdict,
    stages: [
      { stage: 'plan', provider: plan.provider },
      { stage: 'execution', provider: execution.provider },
      { stage: 'verification', provider: verification.provider },
    ],
    output: `### Plan (${plan.provider})\n${plan.output}\n\n### Execution (${execution.provider})\n${execution.output}\n\n### Verification (${verification.provider})\n${verification.output}`,
  };
}

export const REVIEW_DIFF_MAX_CHARS = 12000;
export function defaultReviewCollector(worktree, options = {}) {
  // Stage everything in the isolated worktree first so untracked new
  // files appear in the diff (git diff HEAD alone hides them).
  const spawnImpl = options.spawn ?? spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
  const maxBytes = REVIEW_DIFF_MAX_CHARS + 1;
  return new Promise((resolve, reject) => {
    let settled = false;
    let activeChild = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      try { activeChild?.kill(); } catch {}
      finish(new Error(`git diff timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const add = spawnImpl('git', ['add', '-A'], { cwd: worktree, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    activeChild = add;
    add.on('error', err => finish(err));
    add.on('close', addCode => {
      if (settled) return;
      if (addCode !== 0) return finish(new Error(`git add exited ${addCode}`));
      const child = spawnImpl('git', ['diff', '--cached', 'HEAD'], { cwd: worktree, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      activeChild = child;
      const stdoutChunks = [];
      let stdoutBytes = 0;
      let stderr = '';
      child.stdout.on('data', chunk => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        const remaining = maxBytes - stdoutBytes;
        if (remaining > 0) {
          stdoutChunks.push(buf.subarray(0, remaining));
          stdoutBytes += Math.min(buf.length, remaining);
        }
        if (stdoutBytes >= maxBytes) {
          try { child.kill(); } catch {}
          finish(null, Buffer.concat(stdoutChunks, maxBytes).toString('utf8'));
        }
      });
      child.stderr.on('data', chunk => {
        if (stderr.length < 16384) stderr += String(chunk).slice(0, 16384 - stderr.length);
      });
      child.on('error', err => finish(err));
      child.on('close', code => {
        if (settled) return;
        if (code === 0) finish(null, Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'));
        else finish(new Error(stderr || `git diff exited ${code}`));
      });
    });
  });
}
export function parseDiffFiles(diff) {
  return [...String(diff ?? '').matchAll(/^diff --git a\/(.+?) b\//gm)].map(m => m[1]);
}
export async function exportReviewPatch(diff, patchPath) {
  await mkdir(path.dirname(patchPath), { recursive: true });
  await writeFile(patchPath, diff, 'utf8');
  return {
    patch_path: patchPath,
    patch_sha256: createHash('sha256').update(diff).digest('hex'),
    files: parseDiffFiles(diff),
  };
}

export async function defaultDiffReviewer(diff, options = {}) {
  // Never approve a truncated review: the unseen tail is unreviewed.
  if (String(diff).length > REVIEW_DIFF_MAX_CHARS) {
    return { approved: false, feedback: `diff_truncated: ${String(diff).length} chars exceeds review cap ${REVIEW_DIFF_MAX_CHARS}; split the change` };
  }
  const prompt = `Review only this git diff for security flaws, bugs, and missing tests. Respond strictly as JSON {"approved":boolean,"feedback":"..."}.\n\n${diff}`;
  if (typeof options.route === 'function') {
    const res = await options.route(prompt);
    return parseReviewVerdict(res?.output ?? res);
  }
  const reviewProviders = PROVIDERS.filter(p => p.name !== 'codex');
  const res = await routeTask(prompt, { providers: reviewProviders });
  return parseReviewVerdict(res.output);
}
// Strict boolean approval: the string "false" (truthy in JS) and any
// non-boolean must never approve (external review P0).
export function parseReviewVerdict(output) {
  const text = String(output ?? '').trim();
  const fenced = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/i.exec(text);
  const candidates = [];
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  candidates.push(text);
  // No fragment scanning: a prose-embedded example object must never approve.
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'approved')) {
        return { approved: parsed.approved === true, feedback: String(parsed.feedback ?? '') };
      }
    } catch {}
  }
  return { approved: false, feedback: text.slice(0, 500) };
}

export async function runBuilderReviewer(task, options = {}) {
  if (typeof options.getDiff !== 'function' || typeof options.review !== 'function') {
    throw new Error('builder-reviewer requires an explicit diff collector and reviewer; refusing implicit approval');
  }
  const exec = options.exec ?? (async (command, args, cwd) => {
    if (command === 'codex') {
      return runProvider({ name: 'codex', command: 'codex', args: value => [...CODEX_CAP_ARGS, '--ask-for-approval', 'never', 'exec', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--', value] }, args[1] ?? task, { cwd });
    }
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    return new Promise((resolve, reject) => {
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve() : reject(new Error(stderr || `${command} exited ${code}`)));
    });
  });
  const root = options.root ?? process.cwd();
  const worktree = options.worktree ?? path.join(DEFAULT_WORKTREE_DIR, `bridge-review-${Date.now()}`);
  await mkdir(path.dirname(worktree), { recursive: true });
  await exec('git', ['worktree', 'add', '--detach', worktree, 'HEAD'], root);
  try {
    let currentPrompt = task;
    for (let iteration = 0; iteration <= MAX_FIX_ITERATIONS; iteration += 1) {
      await exec('codex', ['exec', currentPrompt], worktree);
      const diff = await options.getDiff(worktree);
      if (typeof diff !== 'string' || !diff.trim()) {
        return { approved: false, iterations: iteration, worktree, feedback: 'No diff was produced; review cannot approve an empty change.' };
      }
      // Persist the work BEFORE the finally-cleanup deletes the
      // worktree: an approved change must survive as a re-appliable
      // patch with hash + file list, never a dangling path.
      const patchPath = options.patchPath ?? `${worktree}.patch`;
      let exported;
      try {
        exported = await exportReviewPatch(diff, patchPath);
      } catch (err) {
        return { approved: false, iterations: iteration, worktree, feedback: `patch_export_failed: ${err.message}` };
      }
      const verdict = await options.review(diff, worktree);
      if (verdict?.approved === true) return { approved: true, iterations: iteration, worktree, ...exported };
      if (iteration === MAX_FIX_ITERATIONS) return { approved: false, iterations: iteration, worktree, feedback: verdict?.feedback, ...exported };
      currentPrompt = `Fix only these review findings:\n${verdict?.feedback ?? ''}`;
    }
    throw new Error('Unreachable review loop state');
  } finally {
    await exec('git', ['worktree', 'remove', '--force', worktree], root).catch(() => {});
  }
}

async function main() {
  const { mode, task, targetAgent } = parseArgs(process.argv.slice(2));
  if (mode === 'council') {
    const skillPath = path.join(os.homedir(), '.agents', 'skills', 'llm-council', 'SKILL.md');
    let skillBody = '';
    try { skillBody = await readFile(skillPath, 'utf8'); } catch { throw new Error(`llm-council skill not found at ${skillPath}`); }
    const councilProviders = PROVIDERS.filter(p => !['gemini-api', 'local-llm', 'ollama', 'workers-ai'].includes(p.name));
    const result = await routeTask(`Apply the llm-council methodology below to deliberate on: ${task}\n\n${skillBody.slice(0, 4000)}`, { providers: councilProviders, targetAgent });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  if (mode === 'builder-reviewer') {
    const res = await runBuilderReviewer(task, { getDiff: defaultReviewCollector, review: defaultDiffReviewer });
    process.stdout.write(`${JSON.stringify(res.approved
      ? { ok: true, provider: 'codex', output: JSON.stringify(res), ...res }
      : { ok: false, status: 'blocked', provider: 'codex', error: res.feedback || 'Builder review did not approve a change', output: JSON.stringify(res), ...res })}\n`);
    return;
  }
  if (mode === 'parallel-research') {
    process.stdout.write(`${JSON.stringify(await runParallelResearch(task))}\n`);
    return;
  }
  if (mode === 'autonomous-pipeline') {
    process.stdout.write(`${JSON.stringify(await runAutonomousPipeline(task, { targetAgent }))}\n`);
    return;
  }
  const singleProvider = mode === 'solo' ? selectProvidersForTarget(targetAgent, PROVIDERS).slice(0, 1) : PROVIDERS;
  const result = await routeTask(task, { providers: singleProvider, targetAgent });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
