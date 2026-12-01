import { spawn } from 'node:child_process';
import { runProvider, runBuilderReviewer, routeTask, PROVIDERS } from '../../scripts/bridge-router.mjs';
import { sanitizeProviderError } from '../lib/resilience.mjs';

const readOnlyModes = new Set(['ask', 'plan', 'review', 'council']);

async function collectDiff(worktree) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['diff', 'HEAD'], { cwd: worktree, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(err || `git diff exited ${code}`)));
  });
}

async function reviewDiff(diff) {
  const reviewerProviders = PROVIDERS.filter(provider => provider.name !== 'codex');
  const prompt = `Review this Git diff only. Reply with strict JSON: {"approved":boolean,"feedback":"..."}. Reject unresolved defects.\n\n${diff.slice(0, 12_000)}`;
  const verdict = await routeTask(prompt, { providers: reviewerProviders });
  try {
    const parsed = JSON.parse(verdict.output.trim());
    return { approved: parsed.approved === true, feedback: String(parsed.feedback ?? '') };
  } catch { return { approved: false, feedback: 'Reviewer did not return valid JSON' }; }
}

export async function runChatgptCodex(task, { mode = 'ask', worktree, runner = runProvider, builderRun = runBuilderReviewer, getDiff = collectDiff, review = reviewDiff, ...options } = {}) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task is required');
  if (!readOnlyModes.has(mode) && mode !== 'builder-reviewer') throw new Error(`Unsupported mode: ${mode}`);
  if (mode === 'builder-reviewer') {
    try {
      const result = await builderRun(task, { ...options, ...(worktree ? { worktree } : {}), getDiff, review });
      return result.approved === true
        ? { status: 'succeeded', approved: true, provider: 'codex', output: JSON.stringify(result) }
        : { status: 'blocked', approved: false, provider: 'codex', reason: String(result.feedback ?? 'Reviewer did not approve') };
    } catch (error) {
      return { status: 'blocked', approved: false, provider: 'codex', reason: sanitizeProviderError(error?.message ?? error, [process.env.BRIDGE_SECRET]) };
    }
  }
  const provider = {
    name: 'codex', command: 'codex',
    args: () => mode === 'builder-reviewer'
      ? ['exec', '--skip-git-repo-check', '-']
      : ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'],
  };
  try {
    const output = await runner(provider, task, { ...options, cwd: mode === 'builder-reviewer' ? worktree : options.cwd });
    if (!String(output).trim()) throw new Error('Codex returned empty output');
    return { status: 'succeeded', provider: 'codex', output: String(output) };
  } catch (error) {
    return { status: 'failed', provider: 'codex', error: sanitizeProviderError(error?.message ?? error, [process.env.BRIDGE_SECRET, process.env.GEMINI_API_KEY]) };
  }
}
