import assert from 'node:assert/strict';
import test from 'node:test';
import { processClaimedJob } from '../local/daemon.mjs';
import { getHttpFallbackProviders, routeLocalTask } from '../local/bridge-router.mjs';
import { codexArgs, RUNTIME_FAILURE_RE } from '../scripts/bridge-router.mjs';

test('local daemon rejects critical failure markers with space or underscore separators', async () => {
  for (const output of ['CRITICAL FAILURE: refused', '  CRITICAL_FAILURE: refused', 'CRITICAL-FAILURE: refused']) {
    let completion;
    await processClaimedJob({
      secret: 'fixture',
      job: { idempotency_key: `critical-${output.length}`, lease_token: 1, payload: { task: 'x' }, decision: { mode: 'router' } },
      request: async (route, _secret, body) => { if (route === '/jobs/complete') completion = body; return { updated: true, status: 'retry_wait' }; },
      route: async () => ({ status: 'succeeded', provider: 'codex', output }),
      outputDir: 'E:\\AI-Workspace\\tmp\\local-resilience-parity',
    });
    assert.equal(completion.ok, false);
    assert.equal(completion.output, '');
  }
});

test('runtime failure regex detects critical failure markers at line start', () => {
  for (const marker of ['CRITICAL FAILURE: refused', 'CRITICAL_FAILURE: refused', '  CRITICAL-FAILURE: refused']) {
    assert.equal(RUNTIME_FAILURE_RE.test(marker), true, marker);
  }
});

test('Codex read-only modes keep the read-only sandbox even when writes are allowed', () => {
  const previous = process.env.BRIDGE_ALLOW_WRITE;
  process.env.BRIDGE_ALLOW_WRITE = '1';
  try {
    for (const mode of ['ask', 'solo', 'router', 'parallel-research', 'plan', 'review', 'council', 'autonomous-pipeline']) {
      assert.ok(codexArgs('task', mode).includes('--sandbox'), mode);
      assert.ok(codexArgs('task', mode).includes('read-only'), mode);
    }
    for (const mode of ['builder-reviewer', 'code', 'fix', 'ops']) {
      assert.equal(codexArgs('task', mode).includes('--sandbox'), false, mode);
    }
  } finally {
    if (previous === undefined) delete process.env.BRIDGE_ALLOW_WRITE;
    else process.env.BRIDGE_ALLOW_WRITE = previous;
  }
});

test('Z.ai and Groq join the existing credentialed fallback order', () => {
  assert.deepEqual(getHttpFallbackProviders({
    FREELLMAPI_UNIFIED_KEY: 'fixture', GEMINI_API_KEY: 'fixture',
    BRIDGE_ENABLE_OVH_FALLBACK: '1', BRIDGE_ENABLE_LLM7_FALLBACK: '1',
    ZAI_API_KEY: 'fixture', GROQ_API_KEY: 'fixture',
  }), ['freellmapi', 'gemini', 'ovh', 'llm7', 'zai', 'groq']);
});

test('auto routing enforces a shared overall timeout and passes remaining time to providers', async () => {
  const timeouts = [];
  await assert.rejects(routeLocalTask('slow task', {
    provider: 'auto', overallTimeoutMs: 30,
    executeProvider: async (_provider, _task, options) => {
      timeouts.push(options.timeoutMs);
      return new Promise(() => {});
    },
  }), /overall timeout exceeded/);
  assert.equal(timeouts.length, 1);
  assert.ok(timeouts[0] > 0 && timeouts[0] <= 30);
});

test('auto routing passes the checked remaining-time snapshot, never a recomputed 0', async () => {
  // Regression (CI red on dd0f2cb, reproduced locally 1/5 full-suite runs):
  // runWithinBudget checked remaining > 0, but the operation closure
  // recomputed remaining time at invocation; under parallel load the
  // deadline had crossed by then and the provider received timeoutMs: 0.
  // Simulate that crossing deterministically: the clock jumps past the
  // deadline immediately after the budget check.
  const realNow = Date.now;
  let calls = 0;
  const t0 = realNow();
  Date.now = () => (++calls <= 2 ? t0 : t0 + 10_000);
  const timeouts = [];
  try {
    await assert.rejects(routeLocalTask('slow task', {
      provider: 'auto', overallTimeoutMs: 30, env: {},
      executeProvider: async (_provider, _task, options) => {
        timeouts.push(options.timeoutMs);
        return new Promise(() => {});
      },
    }), /overall timeout exceeded/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(timeouts.length, 1);
  assert.ok(timeouts[0] > 0 && timeouts[0] <= 30, `provider must receive the checked snapshot, got ${timeouts[0]}`);
});

test('overall timeout latches exhausted: no second candidate on timer/wall-clock skew', async () => {
  // Regression (Instinct Node 22 repro, 4/30 runs): the budget timer fired
  // while Date.now() was still short of the deadline, so the auto loop
  // invoked a second candidate with the remaining sliver
  // (timeouts.length 2 !== 1). Simulate the skew deterministically with a
  // frozen wall clock and a real timer: after the timeout, remaining time
  // must be latched to 0 and no further candidate may run.
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  const timeouts = [];
  try {
    await assert.rejects(routeLocalTask('slow task', {
      provider: 'auto', overallTimeoutMs: 30, env: {},
      executeProvider: async (_provider, _task, options) => {
        timeouts.push(options.timeoutMs);
        return new Promise(() => {});
      },
    }), /overall timeout exceeded/);
  } finally {
    Date.now = realNow;
  }
  assert.equal(timeouts.length, 1, `only the first candidate may run, got ${timeouts.length} invocations`);
  assert.ok(timeouts[0] > 0 && timeouts[0] <= 30);
});
