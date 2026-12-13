import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { TEST_TEMP_DIR } from '../test-support/temp-dir.mjs';
import { COOLDOWN_MS, MAX_FIX_ITERATIONS, codexArgs, failoverOrder, parseArgs, recordCooldown, routeTask, runAutonomousPipeline, runBuilderReviewer, runParallelResearch, runProvider, runGeminiApi, runLocalLlm, PROVIDERS } from '../scripts/bridge-router.mjs';
import { CODEX_CAP_ARGS } from '../local/lib/codex-launch-policy.mjs';

test('Codex router pins GPT-6 Luna and Light effort in each launch argument list', () => {
  for (const mode of ['ask', 'builder-reviewer']) {
    const args = codexArgs('mock task', mode);
    assert.deepEqual(args.slice(0, CODEX_CAP_ARGS.length), [...CODEX_CAP_ARGS]);
    assert.ok(args.includes('model="gpt-6-luna"'));
    assert.ok(args.includes('model_reasoning_effort="low"'));
  }
});

test('quota failover cools only the exhausted provider for exactly 16 minutes', async () => {
  const root = await mkdtemp(path.join(TEST_TEMP_DIR, 'bridge-router-'));
  try {
    const file = path.join(root, 'cooldowns.json');
    const now = 1_800_000_000_000;
    assert.equal(await recordCooldown(file, 'codex', now), now + COOLDOWN_MS);
    const state = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(state.codex - now, 16 * 60 * 1000);
    assert.deepEqual((await failoverOrder(file, now)).map(provider => provider.name), ['agy', 'gemini', 'gemini-api', 'goose', 'local-llm', 'ollama', 'workers-ai']);
    assert.deepEqual((await failoverOrder(file, now + COOLDOWN_MS)).map(provider => provider.name), ['codex', 'agy', 'gemini', 'gemini-api', 'goose', 'local-llm', 'ollama', 'workers-ai']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('builder-reviewer has a deterministic maximum of two fix iterations', async () => {
  assert.equal(MAX_FIX_ITERATIONS, 2);
  const calls = [];
  let reviewCount = 0;
  const result = await runBuilderReviewer('change safely', {
    root: 'repo', worktree: 'isolated-worktree', patchPath: `${TEST_TEMP_DIR}/builder-review-test.patch`,
    exec: async (...args) => calls.push(args),
    getDiff: async () => 'diff only',
    review: async diff => { assert.equal(diff, 'diff only'); reviewCount += 1; return { approved: false, feedback: `finding ${reviewCount}` }; },
  });
  assert.equal(result.iterations, 2);
  assert.equal(reviewCount, 3);
  assert.equal(calls.filter(call => call[0] === 'codex').length, 3); // Phase0: one codex exec per iteration (task, then fix prompts), no duplicate
  assert.equal(calls.at(-1)[1][1], 'remove');
});

test('builder-reviewer refuses to approve without a real reviewer and non-empty diff', async () => {
  await assert.rejects(
    runBuilderReviewer('change safely', { root: 'repo', worktree: 'isolated-worktree', exec: async () => {} }),
    /requires an explicit diff collector and reviewer/,
  );
  const result = await runBuilderReviewer('change safely', {
    root: 'repo', worktree: 'isolated-worktree', exec: async () => {},
    getDiff: async () => '', review: async () => ({ approved: true }),
  });
  assert.equal(result.approved, false);
  assert.match(result.feedback, /No diff/);
});

test('Windows unwraps npm shims into node and preserves hostile prompts on stdin', async () => {
  const hostile = 'اختبار " \' ` $() %PATH% && || ; \\n {} []';
  let captured;
  const fakeSpawn = (command, args, options) => {
    captured = { command, args, options, stdin: null };
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = { end: value => { captured.stdin = value; } };
    queueMicrotask(() => child.emit('close', 0));
    return child;
  };
  await runProvider({ name: 'codex', command: 'codex', args: () => ['exec', '-'] }, hostile, {
    platform: 'win32', pathValue: 'C:\\npm',
    exists: file => /codex\.cmd$|codex\.js$/i.test(file),
    readShim: () => '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    spawn: fakeSpawn,
  });
  assert.equal(captured.command, process.execPath);
  assert.equal(captured.options.shell, false);
  assert.deepEqual(captured.args.slice(-2), ['exec', '-']);
  assert.equal(captured.stdin, hostile);
});

test('Windows refuses shell-only shims without executing them', async () => {
  await assert.rejects(runProvider({ name: 'gemini', command: 'gemini', args: () => ['-p', ''] }, 'test', {
    platform: 'win32', pathValue: 'C:\\tools', exists: file => file.endsWith('gemini.ps1'),
    readShim: () => 'Invoke-Expression $args',
    spawn: () => assert.fail('shell shim must never be spawned'),
  }), /only a shell shim/);
});

test('gemini-api posts with the API key header and returns generated text', async () => {
  let request;
  const result = await runGeminiApi('test prompt', {
    apiKey: 'unit-test-key',
    fetch: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Gemini result' }] } }] }) };
    },
  });
  assert.equal(request.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
  assert.equal(request.options.headers['x-goog-api-key'], 'unit-test-key');
  assert.deepEqual(JSON.parse(request.options.body), { contents: [{ parts: [{ text: 'test prompt' }] }] });
  assert.equal(result, 'Gemini result');
  assert(PROVIDERS.some(provider => provider.name === 'gemini-api'));
});

test('local-llm calls OpenAI compatible LM Studio endpoint and parses response', async () => {
  let request;
  const result = await runLocalLlm('local prompt', {
    fetch: async (url, options) => {
      request = { url, options };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'Local result' } }] }) };
    },
  });
  assert.equal(request.url, 'http://127.0.0.1:1234/v1/chat/completions');
  assert.deepEqual(JSON.parse(request.options.body), { model: 'local-model', messages: [{ role: 'user', content: 'local prompt' }], stream: false });
  assert.equal(result, 'Local result');
  assert(PROVIDERS.some(provider => provider.name === 'local-llm'));
});

test('Windows agy discovery fails closed when only a shell shim exists', async () => {
  const shimPath = 'C:\\Apps\\antigravity\\resources\\app\\bin\\agy.cmd';
  await assert.rejects(runProvider({ name: 'agy', command: 'agy', args: task => ['-p', task] }, 'test', {
    platform: 'win32', pathValue: '', antigravityRoot: 'C:\\Apps\\antigravity',
    exists: file => file.toLowerCase() === shimPath.toLowerCase(),
    readShim: () => 'agy.exe %*',
    spawn: () => assert.fail('missing agy executable must not run'),
  }), /only a shell shim/);
});

test('parseArgs normalizes ops/linear aliases and parallel-research/autonomous-pipeline execute multi-step flows', async () => {
  assert.equal(parseArgs(['--mode', 'ops', '--task', 'check']).mode, 'router');
  assert.equal(parseArgs(['--mode', 'linear', '--task', 'triage']).mode, 'router');
  const cooldownFile = path.join(TEST_TEMP_DIR, `cooldown-test-${Date.now()}.json`);
  const parallel = await runParallelResearch('compare catalysts', {
    providers: [{ name: 'p1' }, { name: 'p2' }],
    cooldownFile,
    runProvider: async provider => `output from ${provider.name}`,
  });
  await rm(cooldownFile, { force: true });
  assert.equal(parallel.provider, 'p1+p2');
  assert.match(parallel.output, /output from p1[\s\S]*output from p2/);
  const calls = [];
  const pipeline = await runAutonomousPipeline('design column', {
    route: async prompt => {
      calls.push(prompt);
      return { provider: 'codex', output: `ok:${calls.length}` };
    },
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0], /design column/);
  assert.match(calls[1], /ok:1/);
  assert.match(calls[2], /ok:2/);
  assert.match(pipeline.output, /### Plan[\s\S]*### Execution[\s\S]*### Verification/);
  assert.match(pipeline.output, /### Plan[\s\S]*ok:1[\s\S]*### Execution[\s\S]*ok:2[\s\S]*### Verification[\s\S]*ok:3/);

  const failoverCooldown = path.join(TEST_TEMP_DIR, `cooldown-failover-${Date.now()}.json`);
  try {
    const routed = await routeTask('diagnose', {
      cooldownFile: failoverCooldown,
      providers: [{ name: 'agy' }, { name: 'codex' }],
      runProvider: async provider => provider.name === 'agy' ? 'app runtime provisioning service is unavailable' : 'real codex output',
    });
    assert.equal(routed.provider, 'codex');
    assert.equal(routed.output, 'real codex output');
  } finally {
    await rm(failoverCooldown, { force: true });
  }
});
