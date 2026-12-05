import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateRunnerEnvironment, postBridgeResult } from '../deploy/cloud-runner-contract.mjs';

const fixture = { TARGET_AGENT: 'chemeng-cloud', TASK_TEXT: 'fixture', GITHUB_EVENT_NAME: 'repository_dispatch', BRIDGE_SECRET: 'fixture-bearer', JOB_KEY: 'job-1', LEASE_TOKEN: '1' };
test('cloud runner rejects non-ASCII credentials without exposing their contents', () => {
  assert.deepEqual(validateRunnerEnvironment(fixture), { target: 'chemeng-cloud', bridgeJob: true });
  const privateValue = 'fixture-م-secret';
  assert.throws(() => validateRunnerEnvironment({ ...fixture, BRIDGE_SECRET: privateValue }), e => /ASCII bearer/.test(e.message) && !e.message.includes(privateValue));
  for (const lease of ['0', '-1', 'NaN', '1.5']) assert.throws(() => validateRunnerEnvironment({ ...fixture, LEASE_TOKEN: lease }), /lease/);
  assert.throws(() => validateRunnerEnvironment({ ...fixture, TARGET_AGENT: 'unknown' }), /Unsupported/);
});
test('cloud runner refuses HTTP-200 completion rejection and preserves lease fencing', async () => {
  const body = { idempotency_key: 'job-1', lease_token: 5, ok: false, error: 'fixture failure' };
  await assert.rejects(postBridgeResult(body, { secret: 'fixture', request: async (_url, opts) => {
    assert.equal(JSON.parse(opts.body).lease_token, 5);
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal);
    return Response.json({ updated: false });
  } }), /rejected job completion/);
  const result = await postBridgeResult(body, { secret: 'fixture', request: async () => Response.json({ updated: true, status: 'retry_wait' }) });
  assert.equal(result.status, 'retry_wait');
});

test('CI workflows isolate secret-scan with gitleaks + betterleaks, validate runner contracts, and set gemini-3.5-flash-lite review model', () => {
  const testYml = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.match(testYml, /^\s{2}secret-scan:/m);
  assert.match(testYml, /gitleaks detect --source \. --log-opts="--all" --no-banner --exit-code 1/);
  assert.match(testYml, /betterleaks dir \. --no-banner --exit-code 1/);

  const runnerYml = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  assert.match(runnerYml, /validateRunnerEnvironment/);
  assert.match(runnerYml, /postBridgeResult/);
  assert.match(runnerYml, /execution_plane:\s*'github-cloud'/);

  const reviewYml = readFileSync(new URL('../.github/workflows/gemini-review.yml', import.meta.url), 'utf8');
  assert.match(reviewYml, /gemini_model:\s*'gemini-3\.5-flash-lite'/);
});
