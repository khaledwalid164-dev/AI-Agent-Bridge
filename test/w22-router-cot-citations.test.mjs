import assert from 'node:assert/strict';
import test from 'node:test';
import { routeLocalTask } from '../local/bridge-router.mjs';
import { executeLlmMeshCascade } from '../src/llm-mesh.mjs';
import { isCorruptedReasoningOutput, stripReasoningLeak } from '../src/telegram-renderer.mjs';
import { formatAnswerWithVerifiedSources, verifySupportingSources } from '../src/telegram-superpower.mjs';

test('research output removes unvisited Markdown and bare URLs identified by the verifier', () => {
  const answer = 'Read [the paper](https://example.com/invented) and https://example.org/unvisited.';
  const output = formatAnswerWithVerifiedSources(answer, verifySupportingSources(answer, []));
  assert.match(output, /the paper/);
  assert.doesNotMatch(output, /https?:/);
});

test('W22 (a): routeLocalTask per-candidate cap fails over without latching budgetExhausted', async () => {
  const calls = [];
  const res = await routeLocalTask('summarize repo status', {
    provider: 'auto',
    mode: 'ask',
    overallTimeoutMs: 90_000,
    perCandidateTimeoutMs: 60,
    env: { BRIDGE_AUTO_DISABLE_CODEX: '1' },
    executeProvider: async (candidate, _task, opts) => {
      calls.push({ candidate, timeoutMs: opts.timeoutMs });
      if (candidate === 'dsh') {
        return new Promise(() => {}); // stalls beyond local 60ms cap
      }
      return { status: 'succeeded', provider: candidate, output: 'ok-from-goose' };
    },
  });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.provider, 'goose');
  assert.equal(res.output, 'ok-after-failover'.replace('after-failover', 'from-goose'));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].candidate, 'dsh');
  assert.equal(calls[0].timeoutMs, 60);
  assert.equal(calls[1].candidate, 'goose');
  assert.equal(calls[1].timeoutMs, 60);

  // When all candidates hit per-candidate cap, error reports per-candidate timeout and tries HTTP fallback too.
  const allCalls = [];
  await assert.rejects(
    routeLocalTask('slow task across all providers', {
      provider: 'auto',
      mode: 'ask',
      overallTimeoutMs: 90_000,
      perCandidateTimeoutMs: 55,
      env: { BRIDGE_AUTO_DISABLE_CODEX: '1', GEMINI_API_KEY: 'test-gemini-placeholder' },
      executeProvider: async (candidate) => {
        allCalls.push(candidate);
        return new Promise(() => {});
      },
      executeHttpFallback: async (fallback) => {
        allCalls.push(`http:${fallback}`);
        return new Promise(() => {});
      },
    }),
    /per-candidate timeout exceeded/i,
  );
  assert.deepEqual(allCalls, ['dsh', 'goose', 'freellmapi', 'http:gemini']);
});

test('W22 (b): isCorruptedReasoningOutput catches #01 truncated CoT and llm-mesh fails over for en', async () => {
  const truncated = 'We need to answer: sum of first 10 prime numbers: 2+3=5, +5=10, +7=17, +11=28, +13=41, +17=58, +19=77,';
  assert.equal(isCorruptedReasoningOutput(truncated, 'en'), true);
  assert.equal(isCorruptedReasoningOutput('The user wants just the answer without prose', 'en'), true);
  assert.equal(isCorruptedReasoningOutput('So we output 129', 'en'), true);
  assert.equal(isCorruptedReasoningOutput('2+3=5, +19=77,', 'en'), true);
  assert.equal(isCorruptedReasoningOutput('129', 'en'), false);
  // Separated final answer after CoT paragraph still strips cleanly to valid output.
  assert.equal(isCorruptedReasoningOutput('We need to compute the sum.\n\n129', 'en'), false);

  const providersTried = [];
  const res = await executeLlmMeshCascade({
    task: 'Sum of the first 10 prime numbers. Output ONLY the number.',
    mode: 'ask',
    userLang: 'en',
    preferredProviders: ['groq', 'cohere'],
    env: { GROQ_API_KEY: 'test-groq-placeholder', COHERE_API_KEY: 'test-cohere-placeholder' },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes('groq.com')) {
        providersTried.push('groq');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: truncated } }],
        });
      }
      providersTried.push('cohere');
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '129' } }],
      });
    },
  });
  assert.equal(res.provider, 'cohere');
  assert.equal(res.output, '129');
  assert.ok(providersTried.includes('groq'));
  assert.ok(providersTried.includes('cohere'));
});

test('W22 (c): isCorruptedReasoningOutput & stripReasoningLeak catch/strip #20 CJK-in-Arabic glitch while preserving fenced code', async () => {
  const glitch = 'تسمم باللحم酸 اللاكتية يسبب إجهاد العضلات.';
  assert.equal(isCorruptedReasoningOutput(glitch, 'ar'), true);

  const withCode = 'تسمم باللحم酸 اللاكتية\n```python\n# 酸 stays inside code\nx = "باللحم酸"\n```';
  const stripped = stripReasoningLeak(withCode, { userLang: 'ar' });
  assert.equal(stripped, 'تسمم باللحم اللاكتية\n```python\n# 酸 stays inside code\nx = "باللحم酸"\n```');
  assert.equal(isCorruptedReasoningOutput('```python\n# 酸\n```', 'ar'), false);

  const providersTried = [];
  const res = await executeLlmMeshCascade({
    task: 'اشرح باختصار سبب إجهاد العضلات أثناء التمرين',
    mode: 'ask',
    userLang: 'ar',
    preferredProviders: ['groq', 'cohere'],
    env: { GROQ_API_KEY: 'test-groq-placeholder', COHERE_API_KEY: 'test-cohere-placeholder' },
    fetchImpl: async (url) => {
      const target = String(url);
      if (target.includes('groq.com')) {
        providersTried.push('groq');
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: glitch } }],
        });
      }
      providersTried.push('cohere');
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'تراكم حمض اللاكتيك أثناء الجهد الشديد يسبب إجهاد العضلات.' } }],
      });
    },
  });
  assert.equal(res.provider, 'cohere');
  assert.match(res.output, /حمض اللاكتيك/);
  assert.ok(providersTried.includes('groq'));
  assert.ok(providersTried.includes('cohere'));
});

test('W22 (d): verifySupportingSources recognizes [S1](url), [S1], and bare URLs while flagging hallucinated URLs', () => {
  const cfSource = {
    sourceId: 'S1',
    title: 'Limits · Cloudflare Workers docs',
    url: 'https://developers.cloudflare.com/workers/platform/limits/',
    origin: 'page',
    snippet: '100,000 requests per day on the Free plan\n10 ms CPU time per invocation',
  };

  // Markdown link [S1](https://...) with multi-line snippet terms and thousands-formatted number
  const mdLinkRes = verifySupportingSources(
    'Workers Free plan limits allow 100000 requests daily [S1](https://developers.cloudflare.com/workers/platform/limits/).',
    [cfSource],
  );
  assert.equal(mdLinkRes.citedSources.length, 1);
  assert.equal(mdLinkRes.citedSources[0].explicitlyCited, true);
  assert.equal(mdLinkRes.citedSources[0].verified, true);
  assert.deepEqual(mdLinkRes.hallucinatedUrls, []);

  // Plain [S1]
  const plainIdRes = verifySupportingSources(
    'Workers Free plan limits include 10 ms CPU time [S1].',
    [cfSource],
  );
  assert.equal(plainIdRes.citedSources.length, 1);

  // Bare URL without trailing slash
  const bareUrlRes = verifySupportingSources(
    'Workers Free plan limits: https://developers.cloudflare.com/workers/platform/limits',
    [cfSource],
  );
  assert.equal(bareUrlRes.citedSources.length, 1);

  // Hallucinated URL + mismatched [S1](fake-url) must be flagged and NOT accepted as valid S1 citation
  const hallucinatedRes = verifySupportingSources(
    'Workers limits are documented at [S1](https://fake.example.invalid/workers-limits) and https://invented.example.invalid/docs.',
    [cfSource],
  );
  assert.equal(hallucinatedRes.citedSources.length, 0);
  assert.equal(hallucinatedRes.visitedSources[0].explicitlyCited, false);
  assert.deepEqual(hallucinatedRes.hallucinatedUrls, [
    'https://fake.example.invalid/workers-limits',
    'https://invented.example.invalid/docs',
  ]);
});
