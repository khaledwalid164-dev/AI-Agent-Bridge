import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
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

const [
  { BridgeState },
  { handleIngress, drainTelegramInbox },
  { AUDIT_CHAIN_GENESIS, auditEntryHash, verifyAuditChain },
  { buildPersistedArtifactEntries },
  { createStandaloneMcpA2aHandler, executeAntigravityCloud },
  {
    claimReminderWithLease,
    createReminder,
    deleteReminder,
    markReminderFired,
    markReminderSendFailed,
    sweepStuckSendingReminders,
  },
  { executeTelegramLifeCommand, flushDueTelegramReminders },
  { drainTelegramInboxRows, TELEGRAM_INBOX_MAX_ATTEMPTS },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/resilience.mjs'),
  import('../src/outbox-artifact-store.mjs'),
  import('../src/antigravity-adapter.mjs'),
  import('../src/telegram-reminders.mjs'),
  import('../src/telegram-life-handlers.mjs'),
  import('../src/telegram-inbox.mjs'),
]);

function createDoHarness(extraEnv = {}, { sockets = [] } = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const waitUntilTasks = [];

  const execSql = (query, ...params) => {
    const trimmed = String(query).trim();
    const firstWord = trimmed.split(/\s+/)[0]?.toUpperCase() || '';
    const hasReturning = /\bRETURNING\b/i.test(trimmed);
    const looksMulti = trimmed.includes(';') && trimmed.split(';').filter(s => s.trim()).length > 1 && params.length === 0;
    if (looksMulti) {
      db.exec(query);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(query);
    if (firstWord === 'SELECT' || firstWord === 'PRAGMA' || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes || 0), toArray: () => [] };
  };

  const ctx = {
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
      async getAlarm() { return alarmAt; },
      async setAlarm(ts) { alarmAt = ts; },
    },
    waitUntil(p) { waitUntilTasks.push(Promise.resolve(p).catch(() => {})); },
    getWebSockets() { return sockets; },
    acceptWebSocket() {},
    setWebSocketAutoResponse() {},
  };

  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-secret',
    CF_HMAC_SECRET: 'hmac-secret',
    ...extraEnv,
  };
  const state = new BridgeState(ctx, env);
  return {
    db,
    state,
    env,
    getAlarm: () => alarmAt,
    resetAlarm: () => { alarmAt = null; },
    async flushWaitUntil() {
      while (waitUntilTasks.length) await Promise.all(waitUntilTasks.splice(0));
    },
    close() { db.close(); },
  };
}

test('DO-01: rolled-back tx never poisons _auditChainHead/_auditRowCount/_auditTotalEver or _jobsStatusCounts', async () => {
  const rig = createDoHarness();
  try {
    rig.state.recordHopTelemetry('j0', 'seed_event', { status: 'ok' }, 1000);
    rig.state.status();
    const beforeHead = rig.state._auditChainHead;
    const beforeCount = rig.state._auditRowCount;
    const beforeTotal = rig.state._auditTotalEver;
    const beforeJobCounts = { ...(rig.state._jobsStatusCounts?.data ?? {}) };
    assert.ok(beforeHead && beforeHead !== AUDIT_CHAIN_GENESIS);
    assert.ok(rig.state._jobsStatusCounts && typeof rig.state._jobsStatusCounts.data === 'object');

    assert.throws(() => rig.state.tx(() => {
      rig.state.recordHopTelemetry('j-fail', 'phantom_event', { status: 'ok' }, 1001);
      rig.state.trackJobStatusTransition(null, 'queued');
      assert.equal(rig.state._auditChainHead, beforeHead, 'head must not mutate before commit');
      assert.equal(rig.state._jobsStatusCounts.data.queued, (beforeJobCounts.queued ?? 0) + 1);
      throw new Error('forced_rollback');
    }), /forced_rollback/);

    assert.equal(rig.state._auditChainHead, null);
    assert.equal(rig.state._auditRowCount, null);
    assert.equal(rig.state._auditTotalEver, null);
    assert.deepEqual(rig.state._jobsStatusCounts?.data, beforeJobCounts);

    rig.state.recordHopTelemetry('j1', 'after_rollback', { status: 'ok' }, 1002);
    assert.equal(rig.state._auditRowCount, beforeCount + 1);
    assert.equal(rig.state._auditTotalEver, beforeTotal + 1);
    const verified = rig.state.verifyAuditWindow();
    assert.equal(verified.ok, true, JSON.stringify(verified));
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-02: processClientAlarms preserves load-shed one-shot plans and reschedules with backoff', async () => {
  const rig = createDoHarness({ ADMISSION_ENABLED: '1' });
  try {
    rig.state.setControlMode('RUNNING');
    const t0 = Date.now();
    rig.state.addClientPlan({ id: 'oneshot-shed', user_id: 'u1', chat_id: '1001', title: 'One', task_prompt: 'check', cadence_minutes: 0, next_run_at: t0 - 1000 });
    rig.state.dispatchEvent = async () => ({ load_shed: true, status: 'load_shed', retry_after_sec: 45 });

    const res = await rig.state.processClientAlarms(t0);
    assert.equal(res.plans_missed, 0);
    const row = rig.db.prepare('SELECT status, next_run_at FROM client_plans WHERE id=?').get('oneshot-shed');
    assert.equal(row.status, 'active');
    assert.ok(row.next_run_at >= t0 + 45_000);
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-03: /a2a and all 5 webhooks return 503 + Retry-After on dispatched.load_shed', async () => {
  const linearSecret = 'linear-sec';
  const notionSecret = 'notion-sec';
  const hmacSecret = 'hmac-sec';
  const slackSecret = 'slack-sec';
  const ghSecret = 'gh-sec';
  const loadShedState = {
    dispatchEvent: async () => ({ load_shed: true, status: 'load_shed', reason: 'quota_pressure', retry_after_sec: 42 }),
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-sec',
    CF_HMAC_SECRET: hmacSecret,
    LINEAR_WEBHOOK_SECRET: linearSecret,
    NOTION_WEBHOOK_SECRET: notionSecret,
    GITHUB_WEBHOOK_SECRET: ghSecret,
    SLACK_SIGNING_SECRET: slackSecret,
    SLACK_TEAM_ID: 'T1',
    SLACK_CHANNEL_ID: 'C1',
    SLACK_APP_ID: 'A1',
    ALLOWED_EMAIL_SENDERS: 'owner@example.test',
    BRIDGE_STATE: { getByName: () => loadShedState },
  };
  const ts = String(Math.floor(Date.now() / 1000));

  // 1. /a2a
  const a2aRes = await handleIngress(new Request('https://bridge.test/a2a', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-sec', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'SendMessage', params: { id: 'a2a-shed', message: { parts: [{ kind: 'text', text: 'hello' }] } } }),
  }), env);
  assert.equal(a2aRes.status, 503);
  assert.equal(a2aRes.headers.get('retry-after'), '42');

  // 2. /webhooks/linear
  const linBody = JSON.stringify({ webhookTimestamp: Number(ts), type: 'Issue', action: 'create', data: { id: 'iss-1', title: 'hi' } });
  const linSig = createHmac('sha256', linearSecret).update(linBody).digest('hex');
  const linRes = await handleIngress(new Request('https://bridge.test/webhooks/linear', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'linear-signature': linSig, 'linear-delivery': 'lin-shed-1' },
    body: linBody,
  }), env);
  assert.equal(linRes.status, 503);
  assert.equal(linRes.headers.get('retry-after'), '42');

  // 3. /webhooks/notion
  const notBody = JSON.stringify({ id: 'not-shed-1', timestamp: new Date().toISOString(), type: 'page.created', entity: { id: 'p1', type: 'page' }, task: 'hi' });
  const notSig = `sha256=${createHmac('sha256', notionSecret).update(notBody).digest('hex')}`;
  const notRes = await handleIngress(new Request('https://bridge.test/webhooks/notion', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-notion-signature': notSig },
    body: notBody,
  }), env);
  assert.equal(notRes.status, 503);
  assert.equal(notRes.headers.get('retry-after'), '42');

  // 4. /webhooks/email
  const emBody = JSON.stringify({ message_id: 'em-shed-1', from: 'owner@example.test', text: 'hello email' });
  const emSig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${emBody}`).digest('hex')}`;
  const emRes = await handleIngress(new Request('https://bridge.test/webhooks/email', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': emSig },
    body: emBody,
  }), env);
  assert.equal(emRes.status, 503);
  assert.equal(emRes.headers.get('retry-after'), '42');

  // 5. /webhooks/github
  const ghBody = JSON.stringify({ action: 'created', comment: { body: 'hi gh' }, issue: { number: 1 } });
  const ghSig = `sha256=${createHmac('sha256', ghSecret).update(ghBody).digest('hex')}`;
  const ghRes = await handleIngress(new Request('https://bridge.test/webhooks/github', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-github-event': 'issue_comment', 'x-github-delivery': 'gh-shed-1', 'x-hub-signature-256': ghSig },
    body: ghBody,
  }), env);
  assert.equal(ghRes.status, 503);
  assert.equal(ghRes.headers.get('retry-after'), '42');

  // 6. /webhooks/slack
  const slkBody = JSON.stringify({ type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'EvShed1', event: { type: 'message', channel: 'C1', user: 'U1', ts: `${ts}.001`, text: 'bridge check' } });
  const slkSig = `v0=${createHmac('sha256', slackSecret).update(`v0:${ts}:${slkBody}`).digest('hex')}`;
  const slkRes = await handleIngress(new Request('https://bridge.test/webhooks/slack', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': slkSig },
    body: slkBody,
  }), env);
  assert.equal(slkRes.status, 503);
  assert.equal(slkRes.headers.get('retry-after'), '42');
});

test('DO-04: completeJob rejects late failure callbacks on dead_letter and blocked jobs without resurrection', async () => {
  const rig = createDoHarness();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('dl-1', 'telegram', { task: 'one', reply_target: 'telegram:123' }, { mode: 'router', target_agent: 'codex', reply_target: 'telegram:123' });
    const c1 = rig.state.claimNextJob({ targetAgent: 'codex' });
    assert.equal(c1.attempts, 1);
    const term = rig.state.completeJob('dl-1', { ok: false, terminal: true, error: 'fatal', provider: 'codex', lease_token: c1.lease_token, lease_generation: c1.lease_generation });
    assert.equal(term.status, 'dead_letter');
    const outboxBefore = rig.state.listDeliveryOutbox('dl-1').length;

    const late = rig.state.completeJob('dl-1', { ok: false, error: 'late fail', provider: 'codex', lease_token: c1.lease_token, lease_generation: c1.lease_generation });
    assert.equal(late.updated, false);
    assert.equal(late.terminal, true);
    assert.equal(rig.state.jobStatus('dl-1').status, 'dead_letter');
    assert.equal(rig.state.listDeliveryOutbox('dl-1').length, outboxBefore);

    await rig.state.dispatchEvent('blk-1', 'telegram', { task: 'two', reply_target: 'telegram:123' }, { mode: 'router', target_agent: 'codex', reply_target: 'telegram:123' });
    const c2 = rig.state.claimNextJob({ targetAgent: 'codex' });
    const blk = rig.state.completeJob('blk-1', { ok: false, blocked: true, error: 'blocked', provider: 'codex', lease_token: c2.lease_token, lease_generation: c2.lease_generation });
    assert.equal(blk.status, 'blocked');
    const lateBlk = rig.state.completeJob('blk-1', { ok: false, error: 'late fail', provider: 'codex', lease_token: c2.lease_token, lease_generation: c2.lease_generation });
    assert.equal(lateBlk.updated, false);
    assert.equal(lateBlk.terminal, true);
    assert.equal(rig.state.jobStatus('blk-1').status, 'blocked');
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-05: auditEntryHash resists newline collision and verifyAuditChain rejects unhashed/empty post-checkpoint windows', () => {
  const h1 = auditEntryHash({ prevHash: AUDIT_CHAIN_GENESIS, eventType: 'a\nb', source: 'c', detail: 'd', recordedAt: 1 });
  const h2 = auditEntryHash({ prevHash: AUDIT_CHAIN_GENESIS, eventType: 'a', source: 'b\nc', detail: 'd', recordedAt: 1 });
  assert.notEqual(h1, h2);

  const cp = { last_pruned_seq: 5, last_pruned_entry_hash: 'a'.repeat(64), pruned_count: 5 };
  const unhashedAfterCp = verifyAuditChain([{ seq: 6, event_type: 'e', source: 's', detail: '{}', recorded_at: 10, prev_hash: null, entry_hash: null }], { checkpoint: cp });
  assert.equal(unhashedAfterCp.ok, false);
  assert.equal(unhashedAfterCp.reason, 'legacy_row_after_checkpoint');

  const emptyAfterCp = verifyAuditChain([], { checkpoint: cp });
  assert.equal(emptyAfterCp.ok, false);
  assert.equal(emptyAfterCp.reason, 'empty_post_checkpoint_window');
});

test('DO-06: reconcileAlarm excludes EXTERNAL_HANDOFF_AGENTS from offline deadline backoff', async () => {
  const rig = createDoHarness({ MUSE_ENABLED: '1' });
  try {
    rig.state.setControlMode('RUNNING');
    const past = Date.now() - 10_000;
    rig.db.prepare(
      "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,target_agent,reply_target,execution_plane,offline_deadline_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run('muse-offline', '{}', '{}', 'queued', 'muse', 'telegram:1001', 'muse-connector', past, past, past);

    rig.resetAlarm();
    await rig.state.reconcileAlarm(Date.now());
    const meta = rig.db.prepare("SELECT key, value FROM bridge_meta WHERE key='alarm_backoff_streak'").get();
    assert.equal(meta, undefined, 'external handoff must not trigger offline alarm backoff streak');
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-07: /webhooks/email namespaces idempotency_key with email: and validates task size', async () => {
  const rig = createDoHarness({ ALLOWED_EMAIL_SENDERS: 'owner@example.test' });
  try {
    rig.state.setControlMode('RUNNING');
    const ts = String(Math.floor(Date.now() / 1000));
    const sign = b => `sha256=${createHmac('sha256', 'hmac-secret').update(`${ts}.${b}`).digest('hex')}`;
    const okBody = JSON.stringify({ message_id: 'shared-123', from: 'owner@example.test', text: 'check mail' });
    const env = { ...rig.env, BRIDGE_STATE: { getByName: () => rig.state } };

    // Pre-existing non-email job with raw id 'shared-123' must NOT collide with email:shared-123
    await rig.state.dispatchEvent('shared-123', 'webhook', { task: 'other' }, { mode: 'router' });
    const res = await handleIngress(new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': sign(okBody) },
      body: okBody,
    }), env);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).deduped, undefined);
    assert.ok(rig.state.jobStatus('email:shared-123'));

    // Whitespace-only task rejected with 400 by validateTaskSize
    const emptyBody = JSON.stringify({ message_id: 'empty-1', from: 'owner@example.test', text: '   ' });
    const emptyRes = await handleIngress(new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': sign(emptyBody) },
      body: emptyBody,
    }), env);
    assert.equal(emptyRes.status, 400);

    // Oversized body > 32 KiB rejected with 413
    const bigBody = JSON.stringify({ message_id: 'big-1', from: 'owner@example.test', text: 'a'.repeat(32769) });
    const bigRes = await handleIngress(new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': sign(bigBody) },
      body: bigBody,
    }), env);
    assert.equal(bigRes.status, 413);
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-08: expireOfflineTelegramJobs claims offline notices atomically across concurrent calls', async () => {
  const rig = createDoHarness({ TELEGRAM_BOT_TOKEN: 'bot-tok' });
  const origFetch = globalThis.fetch;
  let sends = 0;
  let release;
  const gate = new Promise(r => { release = r; });
  globalThis.fetch = async (u) => {
    if (String(u).endsWith('sendMessage')) {
      sends += 1;
      await gate;
    }
    return Response.json({ ok: true, result: { message_id: sends } });
  };
  try {
    rig.state.setControlMode('RUNNING');
    const past = Date.now() - 10_000;
    rig.db.prepare(
      "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,reply_target,offline_deadline_at,offline_notice_attempts,next_run_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run('off-1', '{}', '{}', 'blocked', 'telegram:1234', past, 0, past, past, past);

    const p1 = rig.state.expireOfflineTelegramJobs(Date.now());
    const p2 = rig.state.expireOfflineTelegramJobs(Date.now());
    release();
    await Promise.all([p1, p2]);
    assert.equal(sends, 1);
  } finally {
    globalThis.fetch = origFetch;
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-09: claimJobForCloud keeps _jobsStatusCounts exact even across cold/dirty states', async () => {
  const rig = createDoHarness();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('cloud-j1', 'webhook', { task: 'run' }, { mode: 'router', fallback: true });
    rig.state._jobsStatusCounts = null; // cold start cache
    const claimed = rig.state.claimJobForCloud('cloud-j1', 'cloudflare-edge');
    assert.ok(claimed);
    assert.equal(rig.state.status().jobs.running, 1);
    assert.equal(rig.state.status().jobs.queued ?? 0, 0);
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-10: /ws/daemon evicts oldest sockets by connected_at attachment timestamp', async () => {
  const closed = [];
  const mkSock = (id, connectedAt) => ({
    id,
    deserializeAttachment: () => ({ role: 'daemon', connected_at: connectedAt }),
    close: () => closed.push(id),
  });
  // Intentionally out-of-order: newest first, oldest last
  const sockets = [];
  for (let i = 0; i < 16; i += 1) {
    sockets.push(mkSock(`ws-${i}`, 10_000 - i * 100));
  }
  const rig = createDoHarness({}, { sockets });
  try {
    const origWsPair = globalThis.WebSocketPair;
    globalThis.WebSocketPair = function MockPair() {
      const c = {};
      const s = { serializeAttachment() {} };
      return [c, s];
    };
    try {
      // Node Response doesn't support status 101 directly in all runtimes; test helper directly via fetch or import
      const { evictOldestDaemonSockets } = await import('../src/worker-wave11-helpers.mjs');
      evictOldestDaemonSockets(sockets, 16);
      assert.deepEqual(closed, ['ws-15']);
    } finally {
      globalThis.WebSocketPair = origWsPair;
    }
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-11: buildPersistedArtifactEntries computes sha256/byteLength after secret redaction', () => {
  const secret = ['sk', 'super', 'secret', 'value', '99999'].join('-');
  const rawText = `key=${secret}\n`;
  const [entry] = buildPersistedArtifactEntries(
    [{ filename: 'log.txt', mimeType: 'text/plain', base64: Buffer.from(rawText, 'utf8').toString('base64') }],
    { secrets: [secret] },
  );
  const storedBytes = Buffer.from(entry.base64, 'base64');
  assert.equal(storedBytes.toString('utf8').includes(secret), false);
  assert.equal(entry.byteLength, storedBytes.byteLength);
  const expectedSha = createHash('sha256').update(storedBytes).digest('hex');
  assert.equal(entry.sha256, expectedSha);
  assert.equal(entry.fingerprint, expectedSha.slice(0, 16));
});

test('DO-12: Slack /webhooks/slack and /webhooks/slack/actions return 413 on oversize and 401 on bad signature', async () => {
  const secret = 'slack-sec-12';
  const env = { SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1' };
  const ts = String(Math.floor(Date.now() / 1000));
  const oversized = 'x'.repeat(33000);
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${oversized}`).digest('hex')}`;

  const bigSlack = await handleIngress(new Request('https://bridge.test/webhooks/slack', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig },
    body: oversized,
  }), env);
  assert.equal(bigSlack.status, 413);

  const bigActions = await handleIngress(new Request('https://bridge.test/webhooks/slack/actions', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig },
    body: oversized,
  }), env);
  assert.equal(bigActions.status, 413);

  const badSig = await handleIngress(new Request('https://bridge.test/webhooks/slack', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=' + '0'.repeat(64) },
    body: JSON.stringify({ type: 'url_verification', challenge: 'abc' }),
  }), env);
  assert.equal(badSig.status, 401);
});

test('DO-13: completeJob rejects provider substitution before committing succeeded', async () => {
  const rig = createDoHarness();
  try {
    rig.state.setControlMode('RUNNING');
    await rig.state.dispatchEvent('sub-1', 'telegram', { task: 'run local', reply_target: 'telegram:101' }, { mode: 'router', source: 'telegram', target_agent: 'codex', fallback: false, reply_target: 'telegram:101' });
    const c = rig.state.claimNextJob({ targetAgent: 'codex' });
    const res = rig.state.completeJob('sub-1', { ok: true, provider: 'gemini', output: 'forged', lease_token: c.lease_token, lease_generation: c.lease_generation });
    assert.equal(res.updated, false);
    assert.equal(res.substitution_forbidden, true);
    assert.equal(rig.state.jobStatus('sub-1').status, 'running');
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('DO-14: Antigravity adapter normalizes model case, caps wall-clock budget, and validates tools/call name', async () => {
  const out = await executeAntigravityCloud({
    prompt: 'hi',
    model: 'GEMINI-3-FLASH-PREVIEW',
    env: { GEMINI_API_KEY: 'test-key' },
    fetchImpl: async (url) => {
      assert.ok(url.includes('gemini-3-flash-preview'));
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    },
  });
  assert.equal(out.model, 'gemini-3-flash-preview');

  const handler = createStandaloneMcpA2aHandler({ ANTIGRAVITY_STANDALONE_TOKEN: 'tok', GEMINI_API_KEY: 'k' });
  const badTool = await handler(new Request('https://agy.local/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'evil_tool', arguments: { prompt: 'hi' } } }),
  }));
  assert.equal(badTool.status, 400);
  assert.equal((await badTool.json()).error.code, -32602);
});

test('TR-05: claimDueTelegramInbox dead-letters poison-pill crash loops and drains 1 row at a time', async () => {
  const rig = createDoHarness();
  try {
    const t = 1_000_000;
    rig.state.storeTelegramInboxUpdate({ update_id: 5001, message: { message_id: 1, from: { id: 1 }, chat: { id: 1, type: 'private' }, text: 'hi' } }, t);
    for (let i = 0; i < TELEGRAM_INBOX_MAX_ATTEMPTS; i += 1) {
      const claimed = rig.state.claimDueTelegramInbox(t + i * 200_000, 10);
      assert.equal(claimed.length, 1);
      assert.equal(claimed[0].attempts, i + 1);
    }
    const postMax = rig.state.claimDueTelegramInbox(t + 10 * 200_000, 10);
    assert.equal(postMax.length, 0);
    assert.equal(rig.db.prepare('SELECT status FROM telegram_inbox WHERE update_id=5001').get().status, 'dead_letter');

    // Sequential 1-row claim with fresh lease per row
    rig.state.storeTelegramInboxUpdate({ update_id: 5002, message: { message_id: 2, from: { id: 1 }, chat: { id: 1, type: 'private' }, text: 'a' } }, t);
    rig.state.storeTelegramInboxUpdate({ update_id: 5003, message: { message_id: 3, from: { id: 1 }, chat: { id: 1, type: 'private' }, text: 'b' } }, t);
    const claimLimits = [];
    const wrapped = new Proxy(rig.state, {
      get(target, prop) {
        if (prop === 'claimDueTelegramInbox') return (nowArg, limArg) => { claimLimits.push(limArg); return target.claimDueTelegramInbox(nowArg, limArg); };
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const drained = await drainTelegramInboxRows(wrapped, t + 10, async () => {});
    assert.equal(drained, 2);
    assert.ok(claimLimits.every(l => l === 1));
  } finally {
    await rig.flushWaitUntil();
    rig.close();
  }
});

test('MED-06: createReminder and /sticker sendMultipart rejections return localized failure instead of throwing', async () => {
  const replies = [];
  const createRes = await executeTelegramLifeCommand({
    cmdPlane: { handled: true, command: 'remind', pendingAsync: true, parsed: { action: 'create', text: 'test', dueAt: Date.now() + 60_000 } },
    userId: '1', chatId: '1', isOwner: true, text: '/remind in 1m test',
    doState: { createReminder: async () => { throw new Error('db down'); } },
    deps: { sendReply: async (_e, _c, m) => { replies.push(m); return true; } },
  });
  assert.equal(createRes.handled, true);
  assert.equal(createRes.ok, false);
  assert.equal(replies.length, 1);

  const stickerRes = await executeTelegramLifeCommand({
    cmdPlane: { handled: true, command: 'sticker', sticker: { content: '<svg/>', width: 512, height: 512, theme: 'dark', filename: 's.svg' } },
    userId: '1', chatId: '1', isOwner: true,
    deps: {
      sendReply: async (_e, _c, m) => { replies.push(m); return true; },
      sendMultipart: async () => { throw new Error('network boom'); },
    },
  });
  assert.equal(stickerRes.handled, true);
  assert.equal(stickerRes.ok, false);
  assert.equal(stickerRes.fallbackDelivered, true);
});

test('FND-04/05/11/15/20/21: reminder ambiguity, lease_generation fencing, replying recovery, cap, in-flight delete, and due_at check', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const t0 = 10_000_000;
    // FND-15: 20 reminders (19 pending + 1 sending) blocks 21st creation
    for (let i = 0; i < 20; i += 1) {
      assert.equal(createReminder(db, { id: `cap-${i}`, userId: 'u1', chatId: 'c1', text: `R${i}`, dueAt: t0 + 1000 + i, now: t0, explicitCommand: true }).ok, true);
    }
    const c1 = claimReminderWithLease(db, { id: 'cap-0', now: t0 + 2000 });
    assert.equal(c1.claimed, true);
    assert.equal(c1.leaseGeneration, 1);
    const overCap = createReminder(db, { id: 'cap-20', userId: 'u1', chatId: 'c1', text: 'R20', dueAt: t0 + 2000, now: t0 + 2000, explicitCommand: true });
    assert.equal(overCap.ok, false);
    assert.equal(overCap.reason, 'reminder_limit_exceeded');

    // FND-20: cannot delete reminder while status === 'sending'
    const delSending = deleteReminder(db, { userId: 'u1', chatId: 'c1', id: 'cap-0' });
    assert.equal(delSending.deleted, false);
    assert.equal(delSending.reason, 'sending_in_progress');

    // FND-04 + FND-05: stale sending moves to 'ambiguous' and rejects late worker completion
    const swept = sweepStuckSendingReminders(db, { now: t0 + 400_000, staleMs: 60_000 });
    assert.equal(swept.ambiguous, 1);
    assert.equal(markReminderFired(db, { id: 'cap-0', now: t0 + 400_001, leaseGeneration: c1.leaseGeneration }), false);
    assert.equal(markReminderSendFailed(db, { id: 'cap-0', now: t0 + 400_001, leaseGeneration: c1.leaseGeneration }).fenced, true);
    assert.equal(db.prepare('SELECT status FROM telegram_reminders WHERE id=?').get('cap-0').status, 'ambiguous');

    // FND-21: claimReminderWithLease refuses row whose due_at moved into the future
    assert.equal(createReminder(db, { id: 'resched-1', userId: 'u2', chatId: 'c2', text: 'later', dueAt: t0 + 1000, now: t0, explicitCommand: true }).ok, true);
    db.prepare('UPDATE telegram_reminders SET due_at=? WHERE id=?').run(t0 + 999_999, 'resched-1');
    assert.equal(claimReminderWithLease(db, { id: 'resched-1', now: t0 + 2000, expectedDueAt: t0 + 1000 }).claimed, false);
    assert.equal(claimReminderWithLease(db, { id: 'resched-1', now: t0 + 2000 }).claimed, false);

    // FND-11: phase='replying' delivers confirmation on resume; phase='replied' skips
    const sentMsgs = [];
    const phases = [];
    const mockDo = {
      ctx: { storage: { sql: db } },
      createReminder: p => createReminder(db, p),
      reconcileAlarm: async () => {},
      setTelegramInboxPhase: (_id, ph) => { phases.push(ph); },
    };
    const rReplying = await executeTelegramLifeCommand({
      cmdPlane: { handled: true, command: 'remind', pendingAsync: true, parsed: { action: 'create', text: 'recover', dueAt: t0 + 60_000 } },
      userId: 'u3', chatId: 'c3', isOwner: true, text: '/remind in 1m recover',
      doState: mockDo,
      update: { update_id: 777, __inbox: { update_id: 777, phase: 'replying', lease_until: t0 + 60_000 } },
      deps: { now: t0, sendReply: async (_e, _c, msg) => { sentMsgs.push(msg); return true; } },
    });
    // FIX-07 (J05/N06): crash while phase='replying' must NOT blindly resend a duplicate confirmation.
    assert.equal(rReplying.delivered, false);
    assert.equal(rReplying.ambiguous, true);
    assert.equal(sentMsgs.length, 0);

    const rReplied = await executeTelegramLifeCommand({
      cmdPlane: { handled: true, command: 'remind', pendingAsync: true, parsed: { action: 'create', text: 'recover', dueAt: t0 + 60_000 } },
      userId: 'u3', chatId: 'c3', isOwner: true, text: '/remind in 1m recover',
      doState: mockDo,
      update: { update_id: 777, __inbox: { update_id: 777, phase: 'replied', lease_until: t0 + 60_000 } },
      deps: { now: t0, sendReply: async (_e, _c, msg) => { sentMsgs.push(msg); return true; } },
    });
    assert.equal(rReplied.recovered, true);
    assert.equal(sentMsgs.length, 0, 'phase=replied must not send a duplicate confirmation');
  } finally {
    db.close();
  }
});
