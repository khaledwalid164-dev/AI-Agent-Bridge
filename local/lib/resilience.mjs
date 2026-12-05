export const PROVIDER_LIMITS = Object.freeze({ chatgpt: 1, codex: 1, goose: 1, antigravity: 2, gemini: 3, 'workers-ai': 5 });

export const CLOUD_ONLY_TARGET_AGENTS = new Set([
  'workers-ai',
  'gemini',
  'antigravity-cloud',
  'github-runner',
  'antigravity-runner',
  'chemeng-cloud',
  'muse',
]);

export const HELPER_FAILURE_RE = /The local execution helper exited with status|local execution helper exited|exited with status \d+ before Node started|No command stderr was captured|CreateProcessWithLogonW failed|setup refresh had errors|app runtime provisioning service is unavailable|provisioning service is unavailable|failed to initialize runtime/i;
export const PROSE_RUNTIME_FAILURE_RE = /\bMODULE_NOT_FOUND\b|Cannot find module ['"`]|^Traceback \(most recent call last\):|\bError:\s*ENOENT\b|\bENOENT:\s*no such file or directory\b|\bSyntaxError:\s*Unexpected token|\bcommand not found\b|is not recognized as an internal or external command/im;

export function isHelperFailureOutput(value) {
  const text = String(value ?? '').trim();
  if (!text || HELPER_FAILURE_RE.test(text) || PROSE_RUNTIME_FAILURE_RE.test(text)) return true;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && typeof parsed.exit_code === 'number' && parsed.exit_code !== 0) {
      return true;
    }
  } catch {}
  return false;
}

export class ProviderSemaphore {
  #active = new Map();
  #waiting = new Map();
  constructor(limits = PROVIDER_LIMITS) { this.limits = limits; }
  active(provider) { return this.#active.get(provider) ?? 0; }
  async withPermit(provider, task) {
    const limit = this.limits[provider] ?? 1;
    if (this.active(provider) >= limit) await new Promise(resolve => {
      const queue = this.#waiting.get(provider) ?? [];
      queue.push(resolve);
      this.#waiting.set(provider, queue);
    });
    else this.#active.set(provider, this.active(provider) + 1);
    try { return await task(); }
    finally {
      const next = this.#waiting.get(provider)?.shift();
      // Transfer the reserved permit directly; a newcomer cannot overtake it.
      if (next) next();
      else this.#active.set(provider, this.active(provider) - 1);
    }
  }
}

export class ProviderCircuitBreaker {
  #state = new Map();
  constructor({ threshold = 3, cooldownMs = 120_000, clock = Date.now } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.clock = clock;
  }
  isOpen(provider) { return (this.#state.get(provider)?.until ?? 0) > this.clock(); }
  async run(provider, task) {
    if (this.isOpen(provider)) throw new Error(`${provider} circuit open`);
    try {
      const result = await task();
      this.#state.delete(provider);
      return result;
    } catch (error) {
      const current = this.#state.get(provider) ?? { failures: 0, until: 0 };
      const failures = current.failures + 1;
      this.#state.set(provider, { failures, until: failures >= this.threshold ? this.clock() + this.cooldownMs : 0 });
      throw error;
    }
  }
}

export function sanitizeProviderError(value, secrets = [], maxLength = 2048) {
  let text = String(value ?? '')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const secret of secrets) if (typeof secret === 'string' && secret.length >= 6) text = text.replaceAll(secret, '[REDACTED]');
  text = text
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:ghp_|github_pat_|xox[baprs]-|xapp-|AIza|sk-|ntn_)[\w-]{12,}/g, '[REDACTED]')
    .replace(/(api[_-]?key|secret|token)(\s*[=:]\s*)[^\s,;]+/gi, '$1$2[REDACTED]');
  if (text.length <= maxLength) return text;
  return text.slice(-maxLength);
}

export function buildDiagnosticErrorDetails({
  provider = null,
  stage = 'exec',
  mode = 'ask',
  exitCode = null,
  rootCause = '',
  stderr = '',
  stdout = '',
  secrets = [],
} = {}) {
  const cleanRoot = sanitizeProviderError(rootCause || stderr || stdout, secrets, 1024);
  const details = {
    provider,
    stage,
    mode,
    ...(exitCode !== null && exitCode !== undefined ? { exit_code: Number(exitCode) } : {}),
    root_cause: cleanRoot,
  };
  if (stderr) details.stderr_tail = sanitizeProviderError(stderr, secrets, 800);
  if (stdout) details.stdout_tail = sanitizeProviderError(stdout, secrets, 800);
  return details;
}
