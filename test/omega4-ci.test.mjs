import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRunnerEnvironment, postBridgeHeartbeat, postBridgeResult, boundRunnerResultBody } from '../deploy/cloud-runner-contract.mjs';
import { createStandaloneMcpA2aHandler, dispatchGitHubCloudRunner, executeAntigravityCloud } from '../src/antigravity-adapter.mjs';
import { deliverReplyTarget } from '../src/ingress.mjs';

const fixture = { TARGET_AGENT: 'chemeng-cloud', TASK_TEXT: 'fixture', GITHUB_EVENT_NAME: 'repository_dispatch', CF_WEBHOOK_SHARED_SECRET: 'fixture-bearer', JOB_KEY: 'job-1', LEASE_TOKEN: '1' };

test('GitHub dispatch produces an accepted runner contract and requires HTTP 204', async () => {
  const env = { GITHUB_DISPATCH_TOKEN: 'fixture', GITHUB_REPO: 'owner/repo' };
  const job = { task: 'calculate', target_agent: 'chemeng-cloud', idempotency_key: 'job-1' };
  const fetchImpl = async (url, opts) => {
    assert.equal(url, 'https://api.github.com/repos/owner/repo/dispatches');
    assert.equal(opts.redirect, 'manual');
    const { event_type, client_payload: payload } = JSON.parse(opts.body);
    assert.equal(event_type, 'bridge_cloud_job');
    assert.deepEqual(validateRunnerEnvironment({
      ...fixture, TASK_TEXT: payload.task, JOB_KEY: payload.idempotency_key,
      TARGET_AGENT: payload.target_agent, LEASE_TOKEN: String(payload.lease_token),
    }), { target: 'chemeng-cloud', bridgeJob: true });
    return new Response(null, { status: 204 });
  };
  assert.equal((await dispatchGitHubCloudRunner({ job, env, leaseToken: 1, fetchImpl })).asyncDispatched, true);
  await assert.rejects(dispatchGitHubCloudRunner({ job, env, fetchImpl }), /positive lease/);
  await assert.rejects(dispatchGitHubCloudRunner({ job: { ...job, task: '\n'.repeat(32768) + 'a' }, env, leaseToken: 1, fetchImpl }), /task text/);
  await assert.rejects(dispatchGitHubCloudRunner({ job, env, leaseToken: 1, fetchImpl: async () => new Response('unexpected') }), /HTTP 200/);
});

test('runner heartbeat honors the configured HTTPS callback and rejects HTTP failures', async () => {
  const body = { job_id: 'job-1', lease_token: 1 };
  const request = async (url, opts) => {
    assert.equal(url, 'https://bridge.example/jobs/heartbeat');
    assert.deepEqual(JSON.parse(opts.body), body);
    return new Response(null, { status: 409 });
  };
  await assert.rejects(postBridgeHeartbeat(body, { endpoint: 'https://bridge.example', request }), /heartbeat HTTP 409/);
  await assert.rejects(postBridgeHeartbeat(body, { endpoint: 'http://bridge.example', request }), /HTTPS origin/);
});

test('Antigravity provider errors omit upstream response bodies', async () => {
  await assert.rejects(executeAntigravityCloud({
    prompt: 'fixture', env: { GEMINI_API_KEY: 'private-fixture' }, models: ['gemini-3-flash-preview'],
    fetchImpl: async (_url, options) => {
      assert.equal(options.redirect, 'manual');
      return new Response('private-fixture', { status: 403 });
    },
  }), err => err.message.includes('HTTP 403') && !err.message.includes('private-fixture'));
  await assert.rejects(executeAntigravityCloud({
    prompt: 'fixture', env: { GEMINI_API_KEY: 'private-fixture' }, models: ['gemini-3-flash-preview'],
    fetchImpl: async () => { throw new Error('Transport error: private-fixture'); },
  }), err => err.message.includes('Transport error') && !err.message.includes('private-fixture'));
});

test('standalone Antigravity rejects malformed or oversized prompts before calling the model', async () => {
  const handler = createStandaloneMcpA2aHandler({ ANTIGRAVITY_STANDALONE_TOKEN: 'standalone-test-token' });
  for (const params of [{ task: 123 }, { message: { parts: {} } }, { task: 'é'.repeat(16385) }]) {
    const response = await handler(new Request('https://bridge.example/a2a', {
      method: 'POST', headers: { authorization: 'Bearer standalone-test-token' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'message/send', params }),
    }));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32602);
  }
});

test('Linear replies require GraphQL mutation success and provider replies disallow redirects', async t => {
  const reply = { idempotencyKey: 'fixture', taskSummary: 'task', resultSummary: 'result', ok: true };
  const mock = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal);
    return Response.json({ errors: [{ message: 'denied' }] });
  });
  assert.equal((await deliverReplyTarget({ ...reply, replyTarget: 'linear:issue', env: { LINEAR_API_KEY: 'fixture' } })).delivered, false);
  mock.mock.mockImplementation(async () => Response.json({ data: { commentCreate: { success: true } } }));
  assert.equal((await deliverReplyTarget({ ...reply, replyTarget: 'linear:issue', env: { LINEAR_API_KEY: 'fixture' } })).delivered, true);
  mock.mock.mockImplementation(async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal);
    return Response.json({ id: 'comment' });
  });
  assert.equal((await deliverReplyTarget({ ...reply, replyTarget: 'notion:page', env: { NOTION_TOKEN: 'fixture' } })).delivered, true);
});
test('cloud runner rejects non-ASCII credentials without exposing their contents', () => {
  assert.deepEqual(validateRunnerEnvironment(fixture), { target: 'chemeng-cloud', bridgeJob: true });
  const privateValue = 'fixture-م-secret';
  assert.throws(() => validateRunnerEnvironment({ ...fixture, CF_WEBHOOK_SHARED_SECRET: privateValue }), e => /ASCII bearer/.test(e.message) && !e.message.includes(privateValue));
  for (const lease of ['0', '-1', 'NaN', '1.5']) assert.throws(() => validateRunnerEnvironment({ ...fixture, LEASE_TOKEN: lease }), /lease/);
  assert.throws(() => validateRunnerEnvironment({ ...fixture, TARGET_AGENT: 'unknown' }), /Unsupported/);
});
test('cloud runner refuses HTTP-200 completion rejection and preserves lease fencing', async () => {
  const body = { idempotency_key: 'job-1', lease_token: 5, ok: false, error: 'fixture failure' };
  await assert.rejects(postBridgeResult(body, { secret: 'fixture', endpoint: 'https://bridge.example.invalid', request: async (_url, opts) => {
    assert.equal(JSON.parse(opts.body).lease_token, 5);
    assert.equal(opts.redirect, 'manual');
    assert.ok(opts.signal);
    return Response.json({ updated: false });
  } }), /rejected job completion/);
  const result = await postBridgeResult(body, { secret: 'fixture', endpoint: 'https://bridge.example.invalid', request: async () => Response.json({ updated: true, status: 'retry_wait' }) });
  assert.equal(result.status, 'retry_wait');
});

test('cloud runner bounds fully encoded result JSON and makes Unicode truncation explicit', () => {
  const maxBytes = 4096;
  const source = `العربية \"quoted\" \\\\ 😀`.repeat(500);
  const bounded = boundRunnerResultBody({ idempotency_key: 'fixture', ok: true, output: source }, maxBytes);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.body.output_truncated, true);
  assert.equal(bounded.body.output_original_bytes, Buffer.byteLength(source, 'utf8'));
  assert.match(bounded.body.output, /\[Result truncated by GitHub runner: original output was \d+ UTF-8 bytes\]/);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded.body), 'utf8') <= maxBytes);
  const prefix = bounded.body.output.split('\n\n[Result truncated by GitHub runner:')[0];
  assert.match(prefix, /😀/);
  assert.doesNotMatch(prefix, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);

  const complete = { output: 'ع'.repeat(10) };
  const unchanged = boundRunnerResultBody(complete, 1024);
  assert.equal(unchanged.truncated, false);
  assert.equal(unchanged.body, complete);
});

test('bridge completion posts the bounded payload instead of silently dropping the tail', async () => {
  const fullOutput = 'نتيجة\n'.repeat(50_000);
  let transmitted;
  await postBridgeResult({ idempotency_key: 'fixture', lease_token: 1, ok: true, output: fullOutput }, {
    secret: 'fixture', endpoint: 'https://bridge.example.invalid', request: async (_url, options) => {
      transmitted = JSON.parse(options.body);
      return Response.json({ updated: true });
    },
  });
  assert.equal(transmitted.output_truncated, true);
  assert.match(transmitted.output, /\[Result truncated by GitHub runner: original output was \d+ UTF-8 bytes\]/);
  assert.ok(Buffer.byteLength(JSON.stringify(transmitted), 'utf8') <= 240 * 1024);
});

test('CI workflows isolate secret-scan with gitleaks + betterleaks, validate runner contracts, and set gemini-3.5-flash-lite review model', () => {
  const testYml = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.match(testYml, /^\s{2}secret-scan:/m);
  assert.match(testYml, /npm run self-check -- --ci/);
  assert.match(testYml, /gitleaks detect --source \. --log-opts="--all" --no-banner --exit-code 1/);
  assert.match(testYml, /betterleaks dir \. --no-banner --exit-code 1/);

  const runnerYml = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  assert.match(runnerYml, /validateRunnerEnvironment/);
  assert.match(runnerYml, /postBridgeResult/);

  const adapterSrc = readFileSync(new URL('../src/antigravity-adapter.mjs', import.meta.url), 'utf8');
  const ingressSrc = readFileSync(new URL('../src/ingress.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(adapterSrc, /redirect:\s*['"]error['"]/);
  assert.doesNotMatch(ingressSrc, /redirect:\s*['"]error['"]/);
  assert.match(runnerYml, /execution_plane:\s*'github-cloud'/);

  const reviewYml = readFileSync(new URL('../.github/workflows/gemini-review.yml', import.meta.url), 'utf8');
  assert.match(reviewYml, /gemini_model:\s*'gemini-3\.5-flash-lite'/);
  assert.match(reviewYml, /^\s*workflow_dispatch:/m);
  assert.doesNotMatch(reviewYml, /^\s*(pull_request|repository_dispatch):/m);
  assert.match(reviewYml, /confirm_external_diff_review == 'YES'/);

  const mcpSrc = readFileSync(new URL('../src/mcp.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(mcpSrc, /from\s+['"]\.\/ingress\.mjs['"]/);
  assert.match(mcpSrc, /from\s+['"]\.\/reply-delivery\.mjs['"]/);
});

test('F3: bridge result POST retries transient 5xx and network errors, bounded', async () => {
  const body = { idempotency_key: 'job-retry', lease_token: 7, ok: true, output: 'done' };
  const noSleep = async () => {};
  // 5xx twice, then success: same idempotent body re-posted each attempt.
  let calls = 0;
  const bodies = [];
  const result = await postBridgeResult(body, {
    secret: 'fixture', endpoint: 'https://bridge.example.invalid', sleep: noSleep,
    request: async (_url, opts) => {
      calls++;
      bodies.push(JSON.parse(opts.body));
      return calls < 3 ? new Response(null, { status: 503 }) : Response.json({ updated: true });
    },
  });
  assert.equal(result.updated, true);
  assert.equal(calls, 3);
  assert.deepEqual(bodies, [body, body, body]);

  // Network error then success (heartbeat path shares the retry).
  let hbCalls = 0;
  const hb = await postBridgeHeartbeat({ job_id: 'job-retry', lease_token: 7 }, {
    secret: 'fixture', endpoint: 'https://bridge.example.invalid', sleep: noSleep,
    request: async () => {
      hbCalls++;
      if (hbCalls === 1) throw new TypeError('fetch failed');
      return Response.json({ extended: true });
    },
  });
  assert.equal(hb.extended, true);
  assert.equal(hbCalls, 2);

  // Persistent 5xx exhausts exactly the bounded attempts, then throws.
  let failCalls = 0;
  await assert.rejects(postBridgeResult(body, {
    secret: 'fixture', endpoint: 'https://bridge.example.invalid', sleep: noSleep,
    request: async () => { failCalls++; return new Response(null, { status: 500 }); },
  }), /completion HTTP 500/);
  assert.equal(failCalls, 3);
});

test('F3: bridge POST keeps 4xx fail-fast (no retry on fencing/auth errors)', async () => {
  let calls = 0;
  await assert.rejects(postBridgeResult(
    { idempotency_key: 'job-4xx', lease_token: 1, ok: true, output: 'x' },
    {
      secret: 'fixture', endpoint: 'https://bridge.example.invalid', sleep: async () => { throw new Error('sleep must not run on 4xx'); },
      request: async () => { calls++; return new Response(null, { status: 409 }); },
    },
  ), /completion HTTP 409/);
  assert.equal(calls, 1);
});
