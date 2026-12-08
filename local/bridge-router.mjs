import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { runChatgptCodex } from './providers/chatgpt-codex-bridge.mjs';
import { runDshHarness } from './providers/dsh-bridge.mjs';
import { runClaudeCode } from './providers/claude-bridge.mjs';
import { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS } from './lib/resilience.mjs';
import { sanitizeProviderError } from './lib/resilience.mjs';
import { routeTask, runParallelResearch, runAutonomousPipeline } from '../scripts/bridge-router.mjs';

export { ProviderSemaphore, ProviderCircuitBreaker, PROVIDER_LIMITS };
export const semaphore = new ProviderSemaphore();
export const circuitBreaker = new ProviderCircuitBreaker();

const aliases = { agy: 'antigravity', chatgpt: 'codex', 'gemini-api': 'gemini', 'antigravity-cloud': 'antigravity', 'deepseek-harness': 'dsh', claude: 'claude-code' };
const READ_ONLY_MODES = new Set(['ask', 'plan', 'review', 'council', 'solo', 'router', 'parallel-research', 'autonomous-pipeline']);
export async function routeLocalTask(task, { provider = 'auto', mode = 'ask', runner, executeProvider, ...options } = {}) {
  const isReadOnly = READ_ONLY_MODES.has(mode);
  if (provider === 'auto') {
    const failures = [];
    for (const candidate of ['chatgpt', 'goose', 'dsh']) {
      try {
        const result = executeProvider
          ? await executeProvider(candidate, task, { mode, ...options })
          : await routeLocalTask(task, { provider: candidate, mode, runner, ...options });
        if (result.status === 'succeeded') return result;
        if (result.status === 'blocked' && mode !== 'builder-reviewer') return result;
        if (result.status === 'blocked' && (candidate === 'chatgpt' || candidate === 'codex')) return result;
        failures.push(`${candidate}: ${result.error ?? result.reason ?? 'failed'}`);
      } catch (error) {
        failures.push(`${candidate}: ${error.message}`);
      }
    }
    throw new Error(`No local provider completed the task. ${failures.join(' | ')}`);
  }
  const canonical = aliases[provider] ?? provider;
  if (mode === 'builder-reviewer' && canonical !== 'chatgpt' && canonical !== 'codex') {
    return { status: 'blocked', provider: canonical, reason: 'This provider has no isolated builder and reviewer execution contract' };
  }
  return semaphore.withPermit(canonical, () => circuitBreaker.run(canonical, async () => {
    if (canonical === 'chatgpt' || canonical === 'codex') {
      const result = await runChatgptCodex(task, { mode, runner, ...options });
      if (result.status === 'failed') {
        const error = new Error(result.error);
        error.exitCode = result.error_details?.exit_code;
        error.stderr = result.error_details?.stderr_tail ?? '';
        error.stdout = result.error_details?.stdout_tail ?? '';
        const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|CreateProcessWithLogonW|provisioning service|local execution helper/i.test(result.error || '');
        if (typeof error.exitCode === 'number' && error.exitCode !== 0 && !providerFault) {
          error.isTaskFailure = true;
        }
        throw error;
      }
      return result;
    }
    if (canonical === 'dsh' || canonical === 'claude-code') {
      const result = canonical === 'claude-code'
        ? await runClaudeCode(task, { mode, runner, ...options })
        : await runDshHarness(task, { mode, runner, ...options });
      if (result.status === 'failed') {
        const error = new Error(result.error);
        error.exitCode = result.error_details?.exit_code;
        error.stderr = result.error_details?.stderr_tail ?? '';
        error.stdout = result.error_details?.stdout_tail ?? '';
        const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|MISSING_CREDENTIAL|local execution helper/i.test(result.error || '');
        if (typeof error.exitCode === 'number' && error.exitCode !== 0 && !providerFault) {
          error.isTaskFailure = true;
        }
        throw error;
      }
      return result;
    }
    if (isReadOnly && (canonical === 'antigravity' || canonical === 'agy') && process.env.BRIDGE_ALLOW_WRITE !== '1') {
      return { status: 'blocked', provider: canonical, reason: 'Antigravity CLI has no enforced read-only sandbox for read-only modes' };
    }
    const readOnlyEnv = isReadOnly
      ? { GOOSE_MODE: 'chat', GOOSE_ENABLE_CODE_EXECUTION: 'false', GEMINI_CLI_TRUST_WORKSPACE: 'false' }
      : {};
    if (mode === 'parallel-research' && !options.runProvider && !runner) {
      const pr = await runParallelResearch(task, { readOnly: isReadOnly, ...options, env: { ...readOnlyEnv, ...(options.env ?? {}) } });
      return { status: 'succeeded', provider: canonical, output: JSON.stringify(pr) };
    }
    if (mode === 'autonomous-pipeline' && !options.runProvider && !runner) {
      const ap = await runAutonomousPipeline(task, { readOnly: isReadOnly, ...options, env: { ...readOnlyEnv, ...(options.env ?? {}) } });
      return { status: 'succeeded', provider: canonical, output: JSON.stringify(ap) };
    }
    try {
      const result = await routeTask(task, {
        targetAgent: canonical === 'antigravity' ? 'agy' : canonical,
        mode,
        readOnly: isReadOnly,
        ...(runner ? { runProvider: runner } : {}),
        ...options,
        env: { ...readOnlyEnv, ...(options.env ?? {}) },
      });
      return { status: 'succeeded', provider: result.provider, output: result.output };
    } catch (err) {
      const providerFault = /timeout|timed out|quota|429|rate[_ ]?limit|ENOENT|spawn|circuit|CreateProcessWithLogonW|provisioning service|local execution helper|unavailable|cooldown/i.test(err?.message || '');
      if (typeof err?.exitCode === 'number' && err.exitCode !== 0 && !providerFault) {
        err.isTaskFailure = true;
      }
      throw err;
    }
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
  main().catch(error => { process.stderr.write(`${sanitizeProviderError(error.message, [process.env.BRIDGE_SECRET, process.env.GEMINI_API_KEY])}\n`); process.exitCode = 1; });
}
