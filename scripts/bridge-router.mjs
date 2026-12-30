#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  COOLDOWN_MS,
  MAX_FIX_ITERATIONS,
  RUNTIME_FAILURE_RE,
  assertValidOutput,
  codexArgs,
  runGeminiApi,
  runLocalLlm,
  runWorkersAi,
  isTrustedFreeLlmLoopbackUrl,
  agyArgs,
  PROVIDERS,
  isQuotaError,
  readCooldowns,
  recordCooldown,
  failoverOrder,
  selectProvidersForTarget as selectCoreProvidersForTarget,
  parseArgs,
  buildSanitizedChildEnv,
  runProvider,
  routeTask,
  runParallelResearch,
  runAutonomousPipeline,
  REVIEW_DIFF_MAX_CHARS,
  defaultReviewCollector,
  parseDiffFiles,
  exportReviewPatch,
  defaultDiffReviewer,
  parseReviewVerdict,
  runBuilderReviewer,
} from './bridge-router-core.mjs';

export {
  COOLDOWN_MS,
  MAX_FIX_ITERATIONS,
  RUNTIME_FAILURE_RE,
  assertValidOutput,
  codexArgs,
  runGeminiApi,
  runLocalLlm,
  runWorkersAi,
  isTrustedFreeLlmLoopbackUrl,
  agyArgs,
  PROVIDERS,
  isQuotaError,
  readCooldowns,
  recordCooldown,
  failoverOrder,
  parseArgs,
  buildSanitizedChildEnv,
  runProvider,
  routeTask,
  runParallelResearch,
  runAutonomousPipeline,
  REVIEW_DIFF_MAX_CHARS,
  defaultReviewCollector,
  parseDiffFiles,
  exportReviewPatch,
  defaultDiffReviewer,
  parseReviewVerdict,
  runBuilderReviewer,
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

const LOCAL_PROVIDERS = { dsh: DSH_PROVIDER, 'claude-code': CLAUDE_PROVIDER, muse: MUSE_PROVIDER };

export function selectProvidersForTarget(targetAgent = 'auto', providers = PROVIDERS) {
  return selectCoreProvidersForTarget(targetAgent, providers, LOCAL_PROVIDERS);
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
