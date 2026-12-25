import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { processOne } from '../scripts/local-daemon.mjs';

test('daemon claims, executes, and acknowledges a successful job', async () => {
  const calls = [];
  const request = async (route, _secret, body) => {
    calls.push({ route, body });
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'success-flow', lease_token: 9, payload: { task: 'complete task' }, decision: { mode: 'router' }, attempts: 1 } };
    if (route === '/jobs/complete') return { updated: true, status: 'succeeded' };
    assert.fail(`unexpected daemon request ${route}`);
  };
  const logged = [];
  const processed = await processOne('fixture', {
    request,
    routeTask: async task => ({ provider: 'codex', output: `finished: ${task}` }),
    log: async message => logged.push(message),
    outputDir: 'E:\\AI-Workspace\\connect\\test-output',
    mkdir: async () => {},
    writeFile: async () => {},
  });
  assert.equal(processed, true);
  assert.deepEqual(calls.map(call => call.route), ['/jobs/claim-next', '/jobs/complete']);
  assert.deepEqual(calls[0].body, {});
  assert.equal(calls[1].body.ok, true);
  assert.equal(calls[1].body.status, undefined);
  assert.equal(calls[1].body.idempotency_key, 'success-flow');
  assert.equal(calls[1].body.lease_token, 9);
  assert.equal(calls[1].body.provider, 'codex');
  assert.equal(calls[1].body.output, 'finished: complete task');
  assert.match(logged[0], /job=success-flow result=succeeded/);
});

test('runtime environment accepts portable C:\\Users workspace and rejects OS system bases on Windows', async () => {
  const { prepareRuntimeEnvironment } = await import('../local/daemon.mjs');
  const portableEnv = prepareRuntimeEnvironment({}, 'win32', 'C:\\Users\\test\\workspace');
  for (const name of ['CODEX_HOME', 'TEMP', 'TMP', 'NPM_CONFIG_CACHE', 'BRIDGE_STATE_DIR', 'BRIDGE_TEMP_DIR']) {
    assert.match(portableEnv[name], /^C:\\Users\\test\\workspace\\/i);
  }
  const systemFallbackEnv = prepareRuntimeEnvironment({}, 'win32', 'C:\\Windows\\System32');
  for (const name of ['CODEX_HOME', 'TEMP', 'TMP', 'NPM_CONFIG_CACHE', 'BRIDGE_STATE_DIR', 'BRIDGE_TEMP_DIR']) {
    assert.doesNotMatch(systemFallbackEnv[name], /^C:\\Windows/i);
  }
});

test('daemon stops after heartbeat returns an explicit stale-lease rejection', async () => {
  const calls = [];
  const processed = await processOne('fixture', {
    request: async route => {
      calls.push(route);
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'heartbeat-rejected', lease_token: 10, payload: { task: 'slow' }, attempts: 1 } };
      if (route === '/jobs/heartbeat') return { ok: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      assert.fail(`unexpected daemon request ${route}`);
    },
    routeTask: async () => { await new Promise(resolve => setTimeout(resolve, 10)); return { provider: 'codex', output: 'late output' }; },
    setInterval: callback => { queueMicrotask(callback); return 1; },
    clearInterval: () => {},
    log: async () => {}, writeFile: async () => {}, mkdir: async () => {},
  });
  assert.equal(processed, false);
  assert.deepEqual(calls, ['/jobs/claim-next', '/jobs/heartbeat']);
});

test('daemon reports failure if durable output cannot be written', async () => {
  const calls = [];
  const request = async (route, _secret, body) => {
    calls.push({ route, body });
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'write-failure', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    return { updated: true, status: 'retry_wait' };
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => 'valid result',
    log: async () => {},
    outputDir: 'Z:\\missing-parent\\result',
    writeFile: async () => { throw new Error('simulated disk failure'); },
    mkdir: async () => {},
  });
  assert.equal(calls[1].route, '/jobs/complete');
  assert.equal(calls[1].body.ok, false);
  assert.match(calls[1].body.error, /disk failure/);
});

test('daemon preserves the selected provider in the completion record', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'provider-proof', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true, status: 'succeeded' }; // real Worker ack always carries status
  };
  await processOne('unused-test-secret', {
    request,
    routeTask: async () => ({ provider: 'codex', output: 'proof' }),
    log: async () => {},
    outputDir: 'E:\\AI-Workspace\\connect\\test-output',
    mkdir: async () => {},
    writeFile: async () => {},
  });
  assert.equal(completion.ok, true);
  assert.equal(completion.provider, 'codex');
  assert.equal(completion.output, 'proof');
});

test('daemon does not mark empty router output as success', async () => {
  let completion;
  const request = async (route, _secret, body) => {
    if (route === '/jobs/claim-next') return { job: { idempotency_key: 'empty-output', payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
    completion = body;
    return { updated: true, status: 'retry_wait' }; // real Worker ack always carries status
  };
  await processOne('unused-test-secret', {
    request, routeTask: async () => ({ provider: 'codex', output: '  ' }),
    log: async () => {},
    outputDir: 'E:\\AI-Workspace\\connect\\test-output', mkdir: async () => {}, writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /empty output/);
  assert.equal(completion.provider, 'codex');
});

test('daemon redacts passed bridge secret and JWTs from provider diagnostics', async () => {
  let completion;
  await processOne('fixture-secret', {
    request: async (route, _secret, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'redact-diagnostic', payload: { task: 'run' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'retry_wait' };
    },
    routeTask: async () => { throw new Error(`failure fixture-secret ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signaturepayload'].join('.')}`); },
    log: async () => {}, writeFile: async () => {}, mkdir: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.doesNotMatch(completion.error, /fixture-secret|eyJhbGci|signaturepayload/);
});

test('daemon rejects a fenced provider error envelope as failed output', async () => {
  let completion;
  await processOne('fixture', {
    request: async (route, _secret, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'fenced-error', payload: { task: 'run' }, decision: { mode: 'router' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'retry_wait' };
    },
    routeTask: async () => '```json\n{"error":"provider failed"}\n```',
    log: async () => {},
    writeFile: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.match(completion.error, /provider envelope/i);
});

test('daemon surfaces output promotion failure after completion acknowledgement', async () => {
  const calls = [];
  const outputDir = await mkdtemp(path.join(process.cwd(), '.test-local-daemon-'));
  try {
    await assert.rejects(processOne('fixture', {
      request: async (route, _secret, body) => {
        calls.push(route);
        return route === '/jobs/claim-next'
          ? { job: { idempotency_key: 'rename-failure', lease_token: 7, payload: { task: 'run' }, attempts: 1 } }
          : { updated: true, status: 'succeeded' };
      },
      routeTask: async () => 'valid result',
      log: async () => {},
      outputDir,
      rename: async () => { throw new Error('promotion failed'); },
    }), /promotion failed/);
    assert.deepEqual(calls, ['/jobs/claim-next', '/jobs/complete']);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('daemon treats an unacknowledged completion as a failure', async () => {
  const request = async route => route === '/jobs/claim-next'
    ? { job: { idempotency_key: 'stale-job', lease_token: 2, payload: { task: 'test' } } }
    : { updated: false };
  await assert.rejects(processOne('fixture', {
    request,
    routeTask: async () => '',
    log: async () => assert.fail('A rejected completion cannot be logged as accepted'),
  }), /rejected job completion/);
});

test('script daemon retains pending output on uncertain completion outcomes', async t => {
  const outputDir = await mkdtemp(path.join(process.cwd(), '.test-local-daemon-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  for (const [label, failure] of [
    ['transport', Object.assign(new Error('socket reset'), { code: 'ECONNRESET' })],
    ['timeout', Object.assign(new Error('request timed out'), { name: 'TimeoutError' })],
    ['http-5xx', Object.assign(new Error('HTTP 503'), { status: 503 })],
  ]) {
    const result = await processOne('fixture', {
      request: async route => route === '/jobs/claim-next'
        ? { job: { idempotency_key: `uncertain-${label}`, lease_token: 5, payload: { task: 'run' }, attempts: 1 } }
        : Promise.reject(failure),
      routeTask: async () => 'valid result', log: async () => {}, outputDir,
    });
    assert.equal(result.status, 'completion_unconfirmed');
    const names = await readdir(outputDir);
    assert.equal(names.length, 1);
    assert.match(names[0], /\.pending$/);
    await rm(path.join(outputDir, names[0]), { force: true });
  }
});

test('script daemon deletes pending output on HTTP and acknowledgement rejection', async t => {
  const outputDir = await mkdtemp(path.join(process.cwd(), '.test-local-daemon-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));
  for (const [label, rejectCompletion] of [
    ['http-400', async () => { throw Object.assign(new Error('HTTP 400'), { status: 400 }); }],
    ['http-409', async () => { throw Object.assign(new Error('HTTP 409'), { status: 409 }); }],
    ['negative-ack', async () => ({ updated: false })],
  ]) {
    await assert.rejects(processOne('fixture', {
      request: async route => route === '/jobs/claim-next'
        ? { job: { idempotency_key: `rejected-${label}`, lease_token: 6, payload: { task: 'run' }, attempts: 1 } }
        : rejectCompletion(),
      routeTask: async () => 'valid result', log: async () => {}, outputDir,
    }));
    assert.deepEqual(await readdir(outputDir), []);
  }
});

test('script daemon forwards Instinct and Muse context to the local router', async () => {
  const jobs = [
    { idempotency_key: 'instinct-mail', lease_token: 8, source: 'instinct', reply_target: 'mailto:owner@example.test', payload: { sender: 'instinct', original_sender: 'alerts@example.test', subject: 'Build alert', text: 'Compiler failed', task: 'Summarize this email' }, decision: { mode: 'router', correlation_id: 'mail-8' } },
    { idempotency_key: 'muse-handoff', lease_token: 9, target_agent: 'codex', reply_target: 'telegram:222', payload: { task: 'Continue handoff', muse: { handoff_context: 'Review the previous analysis', status: 'waiting_external_connector' } }, decision: { mode: 'ask', source: 'muse', correlation_id: 'muse-9' } },
  ];
  const seen = [];
  for (const job of jobs) {
    await processOne('fixture', {
      request: async route => route === '/jobs/claim-next' ? { job } : { updated: true, status: 'succeeded' },
      routeTask: async (task, context) => { seen.push({ task, context }); return { output: 'done', provider: 'codex' }; },
      log: async () => {}, mkdir: async () => {}, writeFile: async () => {},
    });
  }
  assert.match(seen[0].task, /Compiler failed/);
  assert.equal(seen[0].context.source, 'instinct');
  assert.equal(seen[0].context.replyTarget, 'mailto:owner@example.test');
  assert.equal(seen[0].context.correlationId, 'mail-8');
  assert.match(seen[1].task, /Review the previous analysis/);
  assert.equal(seen[1].context.source, 'muse');
  assert.equal(seen[1].context.replyTarget, 'telegram:222');
  assert.equal(seen[1].context.correlationId, 'muse-9');
});

test('formatBridgeJobTask frames Telegram user context safely without leaking phone numbers or secrets', async () => {
  const { formatBridgeJobTask } = await import('../local/lib/resilience.mjs');
  const task = formatBridgeJobTask({
    source: 'telegram',
    reply_target: 'telegram:9001:42',
    payload: {
      task: 'Summarize my schedule',
      display_name: 'Nora Ali',
      telegram_number: '887766',
      phone_number: '+15550001111',
      from: { id: '887766', language_code: 'ar', phone_number: '+15550002222' },
      user: { phone_number: '+15550003333', api_key: 'sk-secret-value-123456' },
      context: { token: 'bot-secret-token', note: 'Bearer supersecretjwt12345' },
    },
  });
  assert.match(task, /user_name: Nora Ali/);
  assert.match(task, /user_id: 887766/);
  assert.match(task, /language: ar/);
  assert.match(task, /natural, helpful tone/i);
  assert.doesNotMatch(task, /5550001111|5550002222|5550003333|sk-secret-value|bot-secret-token/);

  const contactTask = formatBridgeJobTask({
    source: 'telegram',
    reply_target: 'telegram:9001:43',
    payload: {
      task: 'Save this shared contact',
      from: { first_name: 'Omar', id: '4455', language_code: 'en', phone_number: '+15559990000' },
      contact: { first_name: 'Bob', phone_number: '+15550199' },
      context: { blob: 'x'.repeat(25_000) },
    },
  });
  assert.match(contactTask, /user_name: Omar/);
  assert.match(contactTask, /shared_contact_phone: \+15550199 \(Bob\)/);
  assert.doesNotMatch(contactTask, /5559990000/);
  assert.ok(contactTask.length <= 20_000);
});

test('local daemon strips noisy fallback banners from Telegram replies before completion', async t => {
  const { processClaimedJob, stripCloudFallbackPrefix } = await import('../local/daemon.mjs');
  const outputDir = await mkdtemp(path.join(process.cwd(), '.test-local-daemon-'));
  t.after(() => rm(outputDir, { recursive: true, force: true }));

  assert.equal(stripCloudFallbackPrefix('[Cloud fallback: gemini] [Local fallback: dsh] Hello!'), 'Hello!');

  let completion;
  const result = await processClaimedJob({
    secret: 'fixture',
    outputDir,
    job: {
      idempotency_key: 'tg-clean-reply',
      lease_token: 11,
      source: 'telegram',
      reply_target: 'telegram:777:12',
      payload: { task: 'Say hi', display_name: 'Lina', user_id: '777', language_code: 'en' },
    },
    route: async () => ({
      status: 'succeeded',
      provider: 'dsh',
      output: '[Cloud fallback: local codex runtime was offline; dsh handled this task.]\n# Bridge task result\n\nHi Lina!\n\n\n\nHow can I help today?',
    }),
    request: async (_route, _secret, body) => {
      completion = body;
      return { updated: true, status: 'succeeded' };
    },
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(completion.ok, true);
  assert.equal(completion.output, 'Hi Lina!\n\nHow can I help today?');
});
