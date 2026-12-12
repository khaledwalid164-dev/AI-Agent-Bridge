import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    }
    if (specifier.endsWith('.sql')) {
      return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    if (url.endsWith('.sql')) {
      const sqlText = readFileSync(new URL(url), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(sqlText)};`,
      };
    }
    return nextLoad(url, context);
  },
});

const [{ BridgeState }, { deliverReplyTarget, validateReplyTarget, sendTelegramMedia }, { detectFalseSuccessOutput }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/reply-delivery.mjs'),
  import('../src/cloud-executor.mjs'),
]);

function createTestHarness(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  let txDepth = 0;

  const execSql = (query, ...params) => {
    const trimmed = String(query).trim();
    const firstWord = trimmed.split(/\s+/)[0]?.toUpperCase() || '';
    const hasReturning = /\bRETURNING\b/i.test(trimmed);
    const looksMultiStatement = trimmed.includes(';') && trimmed.split(';').filter(s => s.trim()).length > 1 && params.length === 0;
    if (looksMultiStatement) {
      db.exec(query);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(query);
    if (firstWord === 'SELECT' || firstWord === 'PRAGMA' || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };

  const ctx = {
    waitUntil: () => {},
    getWebSockets: () => [],
    storage: {
      sql: { exec: execSql },
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };

  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'omega11-shared-secret',
    ...extraEnv,
  };
  const doInstance = new BridgeState(ctx, env);
  return { db, env, doInstance, close: () => db.close() };
}

test('OMEGA-11: 2-part telegram target sets reply_to_message_id and keeps threadId null', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: 100 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567:88',
      idempotencyKey: 'tg-2part',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '1234567');
    assert.equal(sent[0].reply_to_message_id, 88);
    assert.equal(sent[0].message_thread_id, undefined, '2-part telegram target must NOT set message_thread_id');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-11: 3-part telegram target sets both reply_to_message_id and message_thread_id', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: 101 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:-1001234567:88:999',
      idempotencyKey: 'tg-3part',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '-1001234567');
    assert.equal(sent[0].reply_to_message_id, 88);
    assert.equal(sent[0].message_thread_id, 999);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-11: 1-part telegram target sets neither reply_to_message_id nor message_thread_id', async () => {
  const originalFetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ ok: true, result: { message_id: 102 } });
  };
  try {
    const res = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'fixture-token' },
      replyTarget: 'telegram:1234567',
      idempotencyKey: 'tg-1part',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
    });
    assert.deepEqual(res, { delivered: true, channel: 'telegram' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chat_id, '1234567');
    assert.equal(sent[0].reply_to_message_id, undefined);
    assert.equal(sent[0].message_thread_id, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-11: gmail: reply target routing and validation', async () => {
  assert.equal(validateReplyTarget('gmail:user@example.com'), 'gmail:user@example.com');
  assert.equal(validateReplyTarget('email:user@example.com'), 'email:user@example.com');
  assert.equal(validateReplyTarget('outlook:user@example.com'), 'outlook:user@example.com');

  const originalFetch = globalThis.fetch;
  let sentBody = null;
  let sentUrl = null;
  globalThis.fetch = async (url, init) => {
    sentUrl = String(url);
    sentBody = JSON.parse(init.body);
    return Response.json({ ok: true, status: 'delivered' });
  };
  try {
    // 1. Instinct webhook delivery
    const res = await deliverReplyTarget({
      env: { INSTINCT_EMAIL_WEBHOOK: 'https://instinct.example.com/webhook', CF_HMAC_SECRET: 'omega11-hmac-fixture' },
      replyTarget: 'gmail:testuser@gmail.com',
      idempotencyKey: 'gmail-job-1',
      taskSummary: 'My task',
      resultSummary: 'Result summary',
      ok: true,
    });
    assert.equal(res.delivered, true);
    assert.equal(res.channel, 'email');
    assert.equal(res.provider, 'gmail');
    assert.equal(sentUrl, 'https://instinct.example.com/webhook');
    assert.equal(sentBody.reply_target, 'testuser@gmail.com');
    assert.equal(sentBody.provider, 'gmail');

    // 2. Email outbound webhook url
    sentUrl = null;
    sentBody = null;
    const digestRes = await deliverReplyTarget({
      env: { EMAIL_OUTBOUND_WEBHOOK_URL: 'https://digest.example.com/outbound', CF_HMAC_SECRET: 'digest-test-secret' }, // N143 HMAC required
      replyTarget: 'gmail:digest@gmail.com',
      idempotencyKey: 'gmail-job-2',
      taskSummary: 'Digest task',
      resultSummary: 'Digest result',
      ok: true,
    });
    assert.equal(digestRes.delivered, true);
    assert.equal(digestRes.channel, 'email');
    assert.equal(sentUrl, 'https://digest.example.com/outbound');
    assert.equal(sentBody.reply_target, 'gmail:digest@gmail.com');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OMEGA-11: detectFalseSuccessOutput rejects verbose refusals > 400 chars and simulated execution', () => {
  // Long refusal (> 400 chars) that was previously skipped
  const longRefusal = "I'm sorry, I cannot complete your request to execute this command on your machine. " +
    "As an AI assistant, I don't have access to your local terminal, system environment, or file paths. " +
    "I understand you wanted me to inspect the database files and restart the service, but since I cannot " +
    "interact with operating system processes or run shell commands, I must decline this execution request. " +
    "Please run the commands manually or provide more details on how you would like me to assist conceptually.";
  assert.ok(longRefusal.length > 400, `Expected long refusal length > 400, was ${longRefusal.length}`);
  const r1 = detectFalseSuccessOutput(longRefusal);
  assert.equal(r1.invalid, true);
  assert.equal(r1.reason, 'model_refusal');

  // Simulated execution patterns
  const simulated1 = "I cannot run commands directly. Here is a simulated execution of `git status`:\n# On branch main\nnothing to commit";
  const r2 = detectFalseSuccessOutput(simulated1);
  assert.equal(r2.invalid, true);

  const simulated2 = "Simulated output:\n[OK] Service restarted successfully with PID 4321.";
  const r3 = detectFalseSuccessOutput(simulated2);
  assert.equal(r3.invalid, true);
  assert.equal(r3.reason, 'simulated_execution');

  const simulated3 = "Here is the simulated command output:\nTOTAL 42 files found";
  const r4 = detectFalseSuccessOutput(simulated3);
  assert.equal(r4.invalid, true);
  assert.equal(r4.reason, 'simulated_execution');

  // Mode-aware: In execution modes ('ops', 'code', 'builder-reviewer'), unable to run commands is flagged
  const inabilityInOps = "I am unable to directly execute shell commands in this session. You can run `npm test` yourself.";
  const r5Ops = detectFalseSuccessOutput(inabilityInOps, { mode: 'ops' });
  assert.equal(r5Ops.invalid, true);
  assert.equal(r5Ops.reason, 'simulated_execution');

  // Valid outputs remain valid
  assert.equal(detectFalseSuccessOutput('Review passed cleanly with no errors found.').invalid, false);
  assert.equal(detectFalseSuccessOutput('I recommend using Aspen for reactor simulation in chemical process engineering.').invalid, false);
  assert.equal(detectFalseSuccessOutput('```bash\n# Simulated test run\necho "test"\n```\nAll unit tests passed.').invalid, false);
});

test('OMEGA-11: worker completeJob transitions false-success out of running state cleanly', async () => {
  const harness = createTestHarness();
  try {
    harness.doInstance.setControlMode('RUNNING');
    const disp = await harness.doInstance.dispatchEvent('omega11-fs-job', 'test', { task: 'run bash script' }, { mode: 'ops', target_agent: 'codex' });
    assert.equal(disp.status, 'queued');

    const claimed = harness.doInstance.claimNextJob({ targetAgent: 'codex' });
    assert.equal(claimed.idempotency_key, 'omega11-fs-job');

    const statusBefore = await harness.doInstance.jobStatus('omega11-fs-job');
    assert.equal(statusBefore.status, 'running');

    // Attempt to complete with simulated execution output and ok: true
    const completeRes = harness.doInstance.completeJob('omega11-fs-job', {
      ok: true,
      lease_token: claimed.lease_token,
      output: 'I cannot run commands directly. Here is a simulated execution:\n[OK] 0 errors',
      provider: 'workers-ai',
    });

    // completeJob returns invalid_success: true and updated: false (for 409 response)
    assert.equal(completeRes.updated, false);
    assert.equal(completeRes.invalid_success, true);
    assert.equal(completeRes.reason, 'simulated_execution');

    // Crucial OMEGA-11 fix verification: Job is NO LONGER stuck in 'running'!
    const statusAfter = await harness.doInstance.jobStatus('omega11-fs-job');
    assert.notEqual(statusAfter.status, 'running', 'Job must NOT remain stuck in running state!');
    // F10: non-terminal false success on attempt 1 retries with backoff
    // instead of dead-lettering immediately.
    assert.equal(statusAfter.status, 'retry_wait');
    assert.equal(statusAfter.is_terminal_failure, false);
    assert.match(statusAfter.error, /simulated_execution/);
  } finally {
    harness.close();
  }
});
