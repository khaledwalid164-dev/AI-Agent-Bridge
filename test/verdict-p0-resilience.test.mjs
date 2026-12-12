import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const [
  { BridgeState },
  { runCloudExecutionForJob },
  { detectFalseSuccessOutput, classifyDeterministicFailure, executeOnCloud, isTerminalFailure },
  { handleIngress },
  { scrubSensitiveUserContext, buildProactiveDigestMessage },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/mcp.mjs'),
  import('../src/cloud-executor.mjs'),
  import('../src/ingress.mjs'),
  import('../src/client-intelligence.mjs'),
]);

function createBridgeRig(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(promise) { pending.push(promise); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT bridge_test');
        try {
          const result = fn();
          db.exec('RELEASE bridge_test');
          return result;
        } catch (error) {
          db.exec('ROLLBACK TO bridge_test');
          db.exec('RELEASE bridge_test');
          throw error;
        }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const state = new BridgeState(ctx, { TELEGRAM_BOT_TOKEN: 'fixture-bot-token', ...extraEnv });
  state.setControlMode('RUNNING');
  return { db, state, pending, get alarmAt() { return alarmAt; } };
}

test('1. Bare {"success": false} without fences is rejected by detectFalseSuccessOutput, SQLite trigger, and completeJob', async () => {
  const bareVariants = [
    '{"success": false}',
    '{"success":false}',
    '{"success":"false"}',
    '{"success": "false"}',
    '{"result":"failed","success":false}',
  ];
  for (const output of bareVariants) {
    assert.equal(detectFalseSuccessOutput(output).invalid, true, `detectFalseSuccessOutput should reject ${output}`);
  }

  const { db, state } = createBridgeRig();
  try {
    await state.dispatchEvent('bare-trigger-1', 'test', { task: 'check' }, { mode: 'router', task: 'check', target_agent: 'codex' });
    for (const variant of bareVariants) {
      assert.throws(
        () => db.prepare("UPDATE jobs SET status='succeeded', result_json=?, provider='codex', last_error=NULL WHERE idempotency_key='bare-trigger-1'").run(JSON.stringify(variant)),
        /FALSE_SUCCESS_REJECTED/,
      );
    }

    const claimed = state.claimNextJob({ targetAgent: 'codex' });
    assert.ok(claimed?.lease_token);
    const completed = state.completeJob('bare-trigger-1', {
      ok: true,
      output: '{"success": false}',
      provider: 'codex',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(completed.updated, false);
    assert.equal(completed.invalid_success, true);
    assert.equal(completed.reason, 'rejected_or_not_ok');

    const status = state.jobStatus('bare-trigger-1');
    assert.notEqual(status.status, 'succeeded');
    assert.equal(status.status, 'dead_letter');
    assert.equal(status.last_error_code, 'SCHEMA_REJECTION');
  } finally {
    db.close();
  }
});

test('2. Prose-wrapped PI_AI_ERROR: / fatal provider failure marker is rejected', async () => {
  const { db, state } = createBridgeRig();
  try {
    const proseError = 'Here is the provider summary:\nPI_AI_ERROR: error upstream provider returned HTTP 402';
    assert.equal(isTerminalFailure({ output: proseError }), true);

    await state.dispatchEvent('pi-ai-err-1', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
    const claimed = state.claimNextJob({ targetAgent: 'codex' });
    const res = state.completeJob('pi-ai-err-1', {
      ok: true,
      output: proseError,
      provider: 'gemini',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(res.updated, false);
    assert.equal(res.invalid_success, true);

    const status = state.jobStatus('pi-ai-err-1');
    assert.equal(status.status, 'dead_letter');
    assert.equal(status.last_error_code, 'TERMINAL_FAILURE');
  } finally {
    db.close();
  }
});

test('3. Missing-test-file sentinel (MISSING_TEST_FILE / ENOENT on test file) is rejected', async () => {
  const { db, state } = createBridgeRig();
  try {
    const sentinels = [
      'MISSING_TEST_FILE',
      'Missing test file: test/missing-suite.test.mjs',
      "Error: ENOENT: no such file or directory, open 'test/missing-suite.test.mjs'",
    ];
    for (const [idx, output] of sentinels.entries()) {
      const key = `missing-test-${idx}`;
      await state.dispatchEvent(key, 'test', { task: 'run tests' }, { mode: 'ops', task: 'run tests', target_agent: 'codex' });
      const claimed = state.claimNextJob({ targetAgent: 'codex' });
      const res = state.completeJob(key, {
        ok: true,
        output,
        provider: 'codex',
        lease_token: claimed.lease_token,
        lease_generation: claimed.lease_generation,
      });
      assert.equal(res.updated, false, output);
      assert.equal(res.invalid_success, true, output);
      const status = state.jobStatus(key);
      assert.notEqual(status.status, 'succeeded', output);
      assert.equal(status.status, 'dead_letter', output);
    }
  } finally {
    db.close();
  }
});

test('4. Valid discussion prose mentioning error strings is NOT false-blocked and promotes to succeeded', async () => {
  const validProse = 'I added the missing test file and documented how PI_AI_ERROR or ENOENT is handled; all tests pass.';
  assert.equal(detectFalseSuccessOutput(validProse).invalid, false);

  const { db, state } = createBridgeRig();
  try {
    await state.dispatchEvent('valid-prose-1', 'test', { task: 'summarize fix' }, { mode: 'router', task: 'summarize fix', target_agent: 'codex' });
    const claimed = state.claimNextJob({ targetAgent: 'codex' });
    const res = state.completeJob('valid-prose-1', {
      ok: true,
      output: validProse,
      provider: 'codex',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(res.updated, true);
    assert.equal(res.status, 'succeeded');

    const status = state.jobStatus('valid-prose-1');
    assert.equal(status.status, 'succeeded');
    assert.equal(status.output, validProse);
    assert.equal(status.last_error_code, null);
    assert.equal(status.attempts_summary, null);
  } finally {
    db.close();
  }
});

test('5. Deterministic non-retryable classification transitions immediately to dead_letter on attempt 1', async () => {
  assert.deepEqual(
    classifyDeterministicFailure({ error: 'ENOENT: no such file or directory, spawn codex' }),
    { deterministic: true, code: 'MISSING_BINARY' },
  );
  assert.deepEqual(
    classifyDeterministicFailure({ error: 'no credits remaining for this workspace' }),
    { deterministic: true, code: 'EXHAUSTED_QUOTA' },
  );
  assert.deepEqual(
    classifyDeterministicFailure({ error: 'schema validation failed: missing required verdict' }),
    { deterministic: true, code: 'SCHEMA_REJECTION' },
  );

  const { db, state } = createBridgeRig();
  try {
    const cases = [
      ['det-bin', 'Error: spawn codex ENOENT', 'MISSING_BINARY'],
      ['det-quota', 'no credits remaining on account', 'EXHAUSTED_QUOTA'],
      ['det-schema', 'schema validation failed for verdict payload', 'SCHEMA_REJECTION'],
    ];

    for (const [prefix, errorMsg, expectedCode] of cases) {
      const completeKey = `${prefix}-complete`;
      await state.dispatchEvent(completeKey, 'test', { task: 'run' }, { mode: 'router', task: 'run' });
      const claimed = state.claimNextJob();
      assert.equal(claimed.idempotency_key, completeKey);
      const completeRes = state.completeJob(completeKey, {
        ok: false,
        error: errorMsg,
        provider: 'codex',
        lease_token: claimed.lease_token,
        lease_generation: claimed.lease_generation,
      });
      assert.equal(completeRes.status, 'dead_letter');
      assert.equal(completeRes.attempts, 1);
      assert.equal(completeRes.is_terminal_failure, true);
      assert.equal(completeRes.last_error_code, expectedCode);

      const stComplete = state.jobStatus(completeKey);
      assert.equal(stComplete.status, 'dead_letter');
      assert.equal(stComplete.attempts, 1);
      assert.equal(stComplete.last_error_code, expectedCode);
      assert.ok(Array.isArray(stComplete.attempts_summary) && stComplete.attempts_summary.length === 1);
      assert.equal(stComplete.attempts_summary[0].code, expectedCode);

      const failKey = `${prefix}-fail`;
      await state.dispatchEvent(failKey, 'test', { task: 'run' }, { mode: 'router', task: 'run' });
      const failRes = state.failJob(failKey, errorMsg);
      assert.equal(failRes.status, 'dead_letter');
      assert.equal(failRes.attempts, 1);
      assert.equal(failRes.is_terminal_failure, true);
      assert.equal(failRes.last_error_code, expectedCode);

      const stFail = state.jobStatus(failKey);
      assert.equal(stFail.status, 'dead_letter');
      assert.equal(stFail.last_error_code, expectedCode);
      assert.ok(Array.isArray(stFail.attempts_summary) && stFail.attempts_summary.length === 1);
      assert.equal(stFail.attempts_summary[0].code, expectedCode);
    }
  } finally {
    db.close();
  }
});

test('6. Stale lease_generation fencing rejects stale completions without overwriting reclaimed jobs', async () => {
  const { db, state } = createBridgeRig();
  try {
    await state.dispatchEvent('fence-job-1', 'test', { task: 'run' }, { mode: 'router', task: 'run', target_agent: 'codex' });
    const firstClaim = state.claimNextJob({ targetAgent: 'codex' });
    assert.equal(firstClaim.lease_generation, 1);

    db.exec("UPDATE jobs SET lease_until=1 WHERE idempotency_key='fence-job-1'");
    const swept = state.sweepExpiredLeases(Date.now());
    assert.equal(swept.swept, 1);
    assert.equal(state.jobStatus('fence-job-1').lease_generation, 2);

    const secondClaim = state.claimJobForCloud('fence-job-1', 'cloudflare-edge', { allowEarlyRetry: true });
    assert.equal(secondClaim.lease_generation, 3);
    assert.equal(secondClaim.status, 'running');

    // Attempt stale completion using firstClaim.lease_generation (and even if someone reused old generation)
    const staleResult = state.completeJob('fence-job-1', {
      ok: true,
      output: 'stale worker result that must be fenced',
      provider: 'codex',
      lease_token: firstClaim.lease_token,
      lease_generation: firstClaim.lease_generation,
    });
    assert.equal(staleResult.updated, false);
    assert.equal(staleResult.fenced, true);
    assert.equal(staleResult.stale_lease, true);
    assert.equal(staleResult.reason, 'stale_lease_generation');
    assert.equal(staleResult.expected_lease_generation, undefined); // N135 never echo expected generation/token
    assert.equal(staleResult.expected_lease_token, undefined);

    // Job must still be running under secondClaim
    const stillRunning = state.jobStatus('fence-job-1');
    assert.equal(stillRunning.status, 'running');
    assert.equal(stillRunning.output, null);
    assert.equal(stillRunning.lease_generation, 3);

    // Valid completion from secondClaim succeeds and clears error metadata
    const freshResult = state.completeJob('fence-job-1', {
      ok: true,
      output: 'fresh cloud completion',
      provider: 'workers-ai',
      lease_token: secondClaim.lease_token,
      lease_generation: secondClaim.lease_generation,
    });
    assert.equal(freshResult.updated, true);
    assert.equal(freshResult.status, 'succeeded');

    // runCloudExecutionForJob fences cleanly without replying when completeJob reports fenced: true
    let mockCompletePayload = null;
    const mcpResult = await runCloudExecutionForJob({
      env: { AI: {} },
      state: () => ({
        status: async () => ({ control_mode: 'RUNNING', daemons_connected: 0 }),
        claimJobForCloud: async () => ({ lease_token: 2, lease_generation: 5, payload: { task: 'test' } }),
        completeJob: async (_k, opts) => {
          mockCompletePayload = opts;
          return { updated: false, fenced: true, stale_lease: true, reason: 'stale_lease_generation' };
        },
        recordProviderHealth: async () => ({}),
      }),
      key: 'mcp-fenced-1',
      decision: { mode: 'solo', task: 'test', target_agent: 'workers-ai', control_mode: 'RUNNING', reply_target: 'telegram:99' },
      options: { executeOnCloud: async () => ({ ok: true, output: 'hello', provider: 'workers-ai', latencyMs: 12 }) },
    });
    assert.equal(mockCompletePayload.lease_generation, 5);
    assert.equal(mcpResult, null);
  } finally {
    db.close();
  }
});

test('7. Groq Whisper fallthrough runs when env.AI.run throws OR returns empty transcript', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [idx, aiImpl] of [
      [0, { run: async () => { throw new Error('Workers AI Whisper error'); } }],
      [1, { run: async () => ({ text: '' }) }],
    ]) {
      const dispatched = [];
      let groqCalls = 0;
      globalThis.fetch = async url => {
        const href = String(url);
        if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'voice/msg.ogg', file_size: 4 } });
        if (href.includes('/file/bot')) return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
        if (href.includes('api.groq.com/openai/v1/audio/transcriptions')) {
          groqCalls += 1;
          return Response.json({ text: `groq whisper fallback ${idx}` });
        }
        return new Response('unexpected', { status: 500 });
      };

      const background = [];
      const state = {
        recordTelegramUserActivity: async () => {},
        dispatchEvent: async (id, _source, payload) => {
          dispatched.push({ id, payload });
          return { status: 'queued' };
        },
      };

      const response = await handleIngress(
        new Request('https://example.test/webhooks/telegram', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-telegram-bot-api-secret-token': 'tg-secret',
          },
          body: JSON.stringify({
            update_id: 900 + idx,
            message: {
              message_id: 50 + idx,
              chat: { id: 101 },
              from: { id: 101, first_name: 'Nadia' },
              voice: { file_id: `voice-file-${idx}`, file_size: 4, mime_type: 'audio/ogg' },
            },
          }),
        }),
        {
          TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
          TELEGRAM_ALLOWED_CHAT_ID: '101',
          TELEGRAM_BOT_TOKEN: 'fixture-bot',
          GROQ_API_KEY: 'fixture-groq',
          AI: aiImpl,
          BRIDGE_STATE: { getByName: () => state },
        },
        { waitUntil: promise => background.push(promise) },
      );

      assert.equal(response.status, 200);
      await Promise.allSettled(background);
      assert.equal(groqCalls, 1, `Expected Groq Whisper call for case ${idx}`);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].payload.media.transcript, `groq whisper fallback ${idx}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('8. PII scrub round-trip masks multiple emails and phones across scrubSensitiveUserContext, buildProactiveDigestMessage, and BridgeState', async () => {
  const raw = 'Primary alice@example.com or backup bob.smith@corp.co.uk; call +1 (555) 234-5678 or +44 7700 900077';
  const scrubbed = scrubSensitiveUserContext(raw);
  assert.doesNotMatch(scrubbed, /alice@example\.com|bob\.smith@corp\.co\.uk|234-5678|900077/);
  assert.match(scrubbed, /\[EMAIL_1\]/);
  assert.match(scrubbed, /\[EMAIL_2\]/);
  assert.match(scrubbed, /\[PHONE_1\]/);
  assert.match(scrubbed, /\[PHONE_2\]/);

  const digest = buildProactiveDigestMessage({
    profile: { preferred_name: 'Alice alice@example.com' },
    topTopics: [{ topic: 'Reach bob@corp.org at +1 (555) 234-5678', score: 3 }],
    preferredLang: 'en',
    suggestion: 'Follow up with carol@test.io on +44 7700 900077',
  });
  const digestBlob = JSON.stringify(digest);
  assert.doesNotMatch(digestBlob, /alice@example\.com|bob@corp\.org|carol@test\.io|234-5678|900077/);
  assert.match(digestBlob, /\[EMAIL_1\]/);
  assert.match(digestBlob, /\[PHONE_1\]/);

  const { db, state } = createBridgeRig();
  try {
    state.recordTelegramUserActivity({
      user_id: 'pii-u1',
      chat_id: 'pii-c1',
      display_name: 'Nadia nadia@example.com',
      text: 'I prefer emailing team@company.io and calling +1 (555) 234-5678 or +20 101 234 5679',
    });
    const ctx = state.getCloudExecutionContext({ user_id: 'pii-u1', chat_id: 'pii-c1', task: 'summary' });
    const ctxBlob = JSON.stringify(ctx);
    assert.doesNotMatch(ctxBlob, /nadia@example\.com|team@company\.io|234-5678|234 5679/);
    assert.match(ctxBlob, /\[EMAIL_1\]/);
    assert.match(ctxBlob, /\[PHONE_1\]/);
    assert.match(ctxBlob, /\[PHONE_2\]/);
  } finally {
    db.close();
  }
});

test('9. Cloud Council scales timeout to 12000ms for heavy research vs 7000ms for fast council path', async () => {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;

  const runWithCapturedTimers = async job => {
    const timers = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      const handle = originalSetTimeout(fn, ms, ...args);
      timers.push(ms);
      return handle;
    };
    globalThis.clearTimeout = handle => originalClearTimeout(handle);
    try {
      const result = await executeOnCloud({
        env: { GEMINI_API_KEY: 'test-gemini-key', ZAI_API_KEY: 'test-zai-key' },
        job,
        fetchImpl: async (url, init) => {
          const hostname = new URL(url).hostname;
          if (hostname === 'api.z.ai') {
            return Response.json({ choices: [{ message: { content: 'Mesh draft' } }] });
          }
          const prompt = JSON.parse(init.body).contents[0].parts[0].text;
          return Response.json({
            candidates: [{ content: { parts: [{ text: prompt.includes('Draft 1') ? 'Synthesized council answer' : 'Gemini draft' }] } }],
          });
        },
      });
      return { result, timers };
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
    }
  };

  const fastRun = await runWithCapturedTimers({
    target_agent: 'chat',
    mode: 'council',
    task: 'Compare option A and option B',
  });
  assert.equal(fastRun.result.provider, 'cloud-council');
  assert.equal(fastRun.timers.filter(ms => ms === 7000).length, 3);
  assert.equal(fastRun.timers.filter(ms => ms === 12000).length, 0);

  const heavyRun = await runWithCapturedTimers({
    target_agent: 'research',
    mode: 'research',
    task: 'Investigate and compare reaction kinetics models with citations',
  });
  assert.equal(heavyRun.result.provider, 'cloud-council');
  assert.equal(heavyRun.timers.filter(ms => ms === 12000).length, 3);
  assert.equal(heavyRun.timers.filter(ms => ms === 7000).length, 0);
});
