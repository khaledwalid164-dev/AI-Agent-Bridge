export const PROVIDER_LIMITS = Object.freeze({ chatgpt: 1, codex: 1, goose: 1, antigravity: 2, gemini: 3, 'workers-ai': 5 });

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
    this.#active.set(provider, this.active(provider) + 1);
    try { return await task(); }
    finally {
      this.#active.set(provider, this.active(provider) - 1);
      this.#waiting.get(provider)?.shift()?.();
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

export function sanitizeProviderError(value, secrets = []) {
  let text = String(value ?? '').replace(/#< CLIXML[\s\S]*$/i, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[REDACTED]');
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]').replace(/\b(?:ghp_|github_pat_|xoxb-|xapp-|AIza)[\w-]{12,}/g, '[REDACTED]').slice(0, 2048);
}
