import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { processClaimedJob } from '../local/daemon.mjs';

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'bridge-daemon-output-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const job = id => ({ idempotency_key: id, lease_token: 1, payload: { task: 'Read a fixture' } });
const route = output => async () => ({ status: 'succeeded', provider: 'codex', output });
const accepted = async () => ({ updated: true, status: 'succeeded' });

test('output disk failure is reported to the bridge as an unsuccessful completion', async t => {
  const dir = await fixture(t);
  const outputDir = path.join(dir, 'file-not-directory');
  await writeFile(outputDir, 'fixture');
  let completion;
  const result = await processClaimedJob({
    secret: 'fixture', job: job('output-io-failure'), route: route('valid result'), outputDir,
    request: async (endpoint, _secret, body) => {
      assert.equal(endpoint, '/jobs/complete');
      completion = body;
      return { updated: true, status: 'retry_wait' };
    },
  });
  assert.equal(result.status, 'retry_wait');
  assert.equal(completion.ok, false);
  assert.equal(completion.output, '');
  assert.equal(completion.error_details.stage, 'output-write');
});

test('a missing or negative acknowledgement never promotes pending output', async t => {
  const outputDir = await fixture(t);
  for (const [i, response] of [{}, { updated: false }, { updated: true, status: 'retry_wait' }].entries()) {
    const result = await processClaimedJob({
      secret: 'fixture', job: job('unacknowledged-' + i), route: route('valid result'), outputDir,
      request: async () => response,
    });
    assert.equal(result.status, 'completion_rejected');
    assert.deepEqual(await readdir(outputDir), []);
  }
});

test('uncertain completion retains pending output without promoting it', async t => {
  for (const [label, failure] of [
    ['transport', Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })],
    ['timeout', Object.assign(new Error('request timed out'), { name: 'TimeoutError' })],
    ['http-5xx', Object.assign(new Error('Bridge request failed: HTTP 503'), { status: 503 })],
  ]) {
    const outputDir = await fixture(t);
    const result = await processClaimedJob({
      secret: 'fixture', job: job('uncertain-' + label), route: route('valid result'), outputDir,
      request: async () => { throw failure; },
    });
    assert.equal(result.status, 'completion_unconfirmed');
    const names = await readdir(outputDir);
    assert.equal(names.length, 1);
    assert.match(names[0], /\.pending$/);
  }
});

test('explicit heartbeat rejection aborts provider work and prevents completion', async () => {
  const calls = [];
  let providerAborted = false;
  const result = await processClaimedJob({
    secret: 'fixture', job: job('heartbeat-rejected'), heartbeatMs: 1,
    request: async endpoint => {
      calls.push(endpoint);
      if (endpoint === '/jobs/heartbeat') return { ok: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      if (endpoint === '/jobs/complete') return accepted();
      return {};
    },
    route: async (_task, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { providerAborted = true; resolve({ status: 'succeeded', provider: 'codex', output: 'late result' }); }, { once: true });
    }),
  });
  assert.equal(providerAborted, true);
  assert.equal(result.status, 'stale_lease');
  assert.ok(calls.includes('/jobs/heartbeat'));
  assert.ok(!calls.includes('/jobs/complete'));
});

test('authoritative HTTP completion rejections delete pending output', async t => {
  for (const status of [400, 409]) {
    const outputDir = await fixture(t);
    const result = await processClaimedJob({
      secret: 'fixture', job: job('rejected-' + status), route: route('valid result'), outputDir,
      request: async () => { throw Object.assign(new Error(`Bridge request failed: HTTP ${status}`), { status }); },
    });
    assert.equal(result.status, 'completion_rejected');
    assert.deepEqual(await readdir(outputDir), []);
  }
});

test('simultaneous outputs with equivalent sanitized names keep separate backups', async t => {
  const outputDir = await fixture(t);
  const results = await Promise.all(['key:one', 'key/one'].map((id, i) => processClaimedJob({
    secret: 'fixture', job: job(id), route: route('result ' + i), request: accepted, outputDir,
  })));
  assert.deepEqual(results.map(result => result.status), ['succeeded', 'succeeded']);
  const names = await readdir(outputDir);
  assert.equal(names.length, 2);
  assert.ok(names.every(name => name.endsWith('.md')));
  const contents = await Promise.all(names.map(name => readFile(path.join(outputDir, name), 'utf8')));
  assert.ok(contents.some(content => content.includes('result 0')));
  assert.ok(contents.some(content => content.includes('result 1')));
});

test('explicit CRITICAL_FAILURE or ERROR_CODE line markers never complete as succeeded', async t => {
  const outputDir = await fixture(t);
  for (const marker of ['CRITICAL_FAILURE: provider aborted', 'ERROR_CODE: E_FAIL']) {
    let bodySeen;
    const result = await processClaimedJob({
      secret: 'fixture',
      job: job('marker-' + marker.slice(0, 6)),
      route: route(marker),
      outputDir,
      request: async (_endpoint, _secret, body) => {
        bodySeen = body;
        return { updated: true, status: 'retry_wait' };
      },
    });
    assert.equal(result.status, 'retry_wait');
    assert.equal(bodySeen.ok, false);
    assert.equal(bodySeen.output, '');
  }
});

test('quoted fenced ERROR_CODE example passes; whole-answer block fails (N118 refinement parity)', async t => {
  const outputDir = await fixture(t);
  let completion;
  const quoted = await processClaimedJob({
    secret: 'fixture', job: job('documented-error-example'), route: route('Reference example:\n```text\nERROR_CODE: EXAMPLE_ONLY\n```'),
    outputDir,
    request: async (_endpoint, _secret, body) => { completion = body; return { updated: true, status: 'succeeded' }; },
  });
  assert.equal(quoted.status, 'succeeded');
  assert.equal(completion.ok, true);
  const whole = await processClaimedJob({
    secret: 'fixture', job: job('fenced-whole-answer'), route: route('```text\nERROR_CODE: E_WHOLE\n```'),
    outputDir,
    request: async (_endpoint, _secret, body) => { completion = body; return { updated: true, status: 'retry_wait' }; },
  });
  assert.notEqual(whole.status, 'succeeded');
  assert.equal(completion.ok, false);
});

test('quoted approved:false, VERDICT: REJECTED inside JSON, autonomous-pipeline mode, and cloud-only lease release behave reliably', async t => {
  const outputDir = await fixture(t);
  for (const output of [
    'Result payload: "approved":"false" with details',
    JSON.stringify({ ok: true, note: 'VERDICT: REJECTED because checks failed' }),
    JSON.stringify({ verdict: 'approved', note: 'STATUS: REJECTED inside approved JSON' }),
  ]) {
    let bodySeen;
    const expected = output.includes('"approved":"false"') ? 'blocked' : 'retry_wait';
    const result = await processClaimedJob({
      secret: 'fixture',
      job: { idempotency_key: `rej-${Math.random().toString(36).slice(2, 8)}`, lease_token: 3, payload: { task: 'audit' }, decision: { mode: 'ask' } },
      route: route(output),
      outputDir,
      request: async (_endpoint, _secret, body) => { bodySeen = body; return { updated: true, status: body.blocked ? 'blocked' : 'retry_wait' }; },
    });
    assert.equal(result.status, expected);
    assert.equal(bodySeen.ok, false);
    assert.equal(bodySeen.output, '');
  }

  let seenMode;
  await processClaimedJob({
    secret: 'fixture',
    job: { idempotency_key: 'auto-pipe-mode', lease_token: 4, payload: { task: 'ship' }, decision: { mode: 'autonomous-pipeline' } },
    outputDir,
    route: async (_task, opts) => { seenMode = opts.mode; return { status: 'succeeded', provider: 'codex', output: 'done' }; },
    request: accepted,
  });
  assert.equal(seenMode, 'autonomous-pipeline');

  let cloudRelease;
  const skipped = await processClaimedJob({
    secret: 'fixture',
    job: { idempotency_key: 'skip-gemini-api', target_agent: 'gemini-api', lease_token: 9, payload: { task: 'ping' } },
    outputDir,
    request: async (endpoint, _secret, body) => { if (endpoint === '/jobs/complete') cloudRelease = body; return { updated: true }; },
    route: async () => assert.fail('must not route cloud-only target'),
  });
  assert.equal(skipped.status, 'skipped_cloud_only');
  assert.equal(cloudRelease.ok, false);
  assert.equal(cloudRelease.lease_token, 9);
});

test('daemon formats bounded multimodal Telegram context without fetching URLs or opening paths', async t => {
  const outputDir = await fixture(t);
  let seenTask = '';
  const job = {
    idempotency_key: 'tg-media-1', lease_token: 4,
    reply_target: 'telegram:1001',
    payload: { task: 'What is in this clip?', media: [{ type: 'video', transcript: 'a person walks in', image_description: 'street scene', url: 'https://169.254.169.254/latest/meta-data', path: 'C:\\private\\clip.mp4', file_id: 'fixture-media-token', data: 'fixture-encoded-image' }], attachments: [{ type: 'document', document_snippet: 'invoice total 42', api_key: 'fixture-media-token' }] },
  };
  const result = await processClaimedJob({
    secret: 'fixture', job, outputDir,
    route: async task => { seenTask = task; return { status: 'succeeded', output: 'summary', provider: 'codex' }; },
    request: accepted,
  });
  assert.equal(result.status, 'succeeded');
  assert.match(seenTask, /a person walks in/);
  assert.match(seenTask, /street scene/);
  assert.match(seenTask, /invoice total 42/);
  assert.match(seenTask, /telegram:1001/);
  assert.match(seenTask, /not fetched/);
  assert.match(seenTask, /not opened/);
  assert.doesNotMatch(seenTask, /169\.254\.169\.254|C:\\private/);
  assert.doesNotMatch(seenTask, /fixture-media-token|fixture-encoded-image/);
  assert.ok(seenTask.length <= 20_000);
});
