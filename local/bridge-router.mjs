import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { runChatgptCodex } from './providers/chatgpt-codex-bridge.mjs';
import { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS } from './lib/resilience.mjs';
import { routeTask } from '../scripts/bridge-router.mjs';

export { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS };
export const semaphore = new ProviderSemaphore();
export const circuitBreaker = new ProviderCircuitBreaker();

const aliases = { agy: 'antigravity', 'gemini-api': 'gemini', 'antigravity-cloud': 'antigravity' };
export async function routeLocalTask(task, { provider = 'chatgpt', mode = 'ask', runner, ...options } = {}) {
  const canonical = aliases[provider] ?? provider;
  return semaphore.withPermit(canonical, () => circuitBreaker.run(canonical, async () => {
    if (canonical === 'chatgpt' || canonical === 'codex') {
      const result = await runChatgptCodex(task, { mode, runner, ...options });
      if (result.status === 'failed') throw new Error(result.error);
      return result;
    }
    const result = await routeTask(task, { targetAgent: provider === 'antigravity' ? 'agy' : provider, ...options });
    return { status: 'succeeded', provider: result.provider, output: result.output };
  }));
}

async function main() {
  const argv = process.argv.slice(2);
  const get = (flag, fallback) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : fallback;
  const task = get('--task', '');
  const provider = get('--provider', get('--target-agent', 'chatgpt'));
  const mode = get('--mode', 'ask');
  const result = await routeLocalTask(task, { provider, mode });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.status !== 'succeeded') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
