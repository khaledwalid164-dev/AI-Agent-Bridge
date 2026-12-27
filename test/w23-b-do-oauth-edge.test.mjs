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
  { BridgeState, MIGRATION_ORDER },
  { OAuthState },
  { handleIngress },
  { handleOAuthRequest, sha256Base64Url },
  { assertPublicUrl, redactSensitiveText },
  { handleTelegramDbCommand },
  {
    WORKERS_AI_DAILY_SOFT_CAP,
    getWorkersAiBudgetStatus,
    reserveWorkersAiNeurons,
    runWorkersAiGuarded,
  },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/oauth-state-do.mjs'),
  import('../src/ingress.mjs'),
  import('../src/oauth-mcp.mjs'),
  import('../src/security.mjs'),
  import('../src/telegram-db-commands.mjs'),
  import('../src/workers-ai-budget.mjs'),
]);

function createSqlCtx(extraAlarm = {}) {
  const db = new DatabaseSync(':memory:');
  const pending = [];
  let alarmAt = null;
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    const hasReturning = /\bRETURNING\b/i.test(sql);
    if (sql.includes(';') && sql.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || hasReturning) {
      const rows = stmt.all(...params);
      return { rowsWritten: hasReturning ? rows.length : 0, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil(p) { if (p && typeof p.then === 'function') pending.push(p); },
    getWebSockets: () => [],
    storage: {
      sql: { exec },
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
      ...extraAlarm,
    },
  };
  return {
    db,
    ctx,
    getAlarmAt: () => alarmAt,
    flush: async () => { await Promise.allSettled(pending); },
    close: () => db.close(),
  };
}

function createBridgeRig(extraEnv = {}) {
  const base = createSqlCtx();
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'fixture-shared-secret',
    TELEGRAM_WEBHOOK_SECRET: 'fixture-tg-secret',
    TELEGRAM_BOT_TOKEN: 'fixture-tg-token',
    TELEGRAM_ALLOWED_CHAT_IDS: '123',
    BRIDGE_JOB_CALLBACK_TOKEN: 'fixture-cb-token',
    BRIDGE_DAEMON_TOKEN: 'fixture-daemon-token',
    ...extraEnv,
  };
  const state = new BridgeState(base.ctx, env);
  state.setControlMode('RUNNING');
  return { ...base, env, state };
}

function createOAuthRig(extraEnv = {}) {
  const base = createSqlCtx();
  const env = {
    CF_OAUTH_OWNER_PIN: '12345678',
    OAUTH_ISSUER: 'https://bridge.test',
    ...extraEnv,
  };
  const oauth = new OAuthState(base.ctx, env);
  return { ...base, env, oauth };
}

test('P7-MIG-02 & P7-DO-08: 0017-missing-indexes.sql registered, v20-b-3 schema, all 10 indexes exist, listJobs bounded', async () => {
  const rig = createBridgeRig();
  try {
    assert.ok(MIGRATION_ORDER.includes('0017-missing-indexes.sql'));
    const schemaVer = rig.db.prepare("SELECT value FROM bridge_meta WHERE key='schema_version'").get();
    assert.equal(schemaVer.value, 'v20-b-3');

    const idxNames = new Set(rig.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(r => r.name));
    for (const expected of [
      'idx_inbound_events_received',
      'idx_slack_inbox_received',
      'idx_live_chat_created',
      'idx_outbox_task_id',
      'idx_audit_events_task_id',
      'idx_delivery_outbox_status_updated',
      'idx_telegram_album_dl_updated',
      'idx_telegram_inbox_dl_updated',
      'idx_proactive_recs_created',
      'idx_mesh_envelopes_corr_order',
    ]) {
      assert.ok(idxNames.has(expected), `missing index ${expected}`);
    }

    await rig.state.dispatchEvent('list-j1', 'test', { task: 't1' }, { mode: 'router', task: 't1' });
    const byStatus = rig.state.listJobs({ status: 'queued' });
    assert.equal(byStatus.total, 1);
    assert.equal(byStatus.jobs.length, 1);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-DO-01: recordConsensusVote rejects mismatched round across round1/round2 phases', async () => {
  const rig = createBridgeRig();
  try {
    rig.state.createConsensusSession({
      sessionId: 'cons-phase-1',
      question: 'Check consensus phase',
      replyTarget: 'telegram:123',
      participants: ['muse', 'instinct'],
    });
    const wrongR2 = rig.state.recordConsensusVote({
      sessionId: 'cons-phase-1',
      agent: 'muse',
      round: 2,
      ok: true,
      output: 'early round 2',
    });
    assert.deepEqual(wrongR2, { action: 'ignore', reason: 'round_mismatch' });

    rig.state.recordConsensusVote({
      sessionId: 'cons-phase-1',
      agent: 'muse',
      round: 1,
      ok: true,
      output: 'alpha answer one',
    });
    const esc = rig.state.recordConsensusVote({
      sessionId: 'cons-phase-1',
      agent: 'instinct',
      round: 1,
      ok: true,
      output: 'completely different beta topic',
    });
    assert.equal(esc.action, 'escalate');

    const staleR1 = rig.state.recordConsensusVote({
      sessionId: 'cons-phase-1',
      agent: 'muse',
      round: 1,
      ok: false,
      output: '',
    });
    assert.deepEqual(staleR1, { action: 'ignore', reason: 'round_mismatch' });
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-DO-02 & P7-DO-06: delivery_outbox guards terminal sent/ambiguous states and redacts error strings', async () => {
  const rig = createBridgeRig();
  try {
    const intent = rig.state.enqueueDeliveryIntent('job-deliv-1', 'telegram:123', 'hello');
    const secretErr = 'Authorization: Bearer fixture-secret-token-value-1234 failed';

    const progFail = rig.state.saveDeliveryProgress(intent.id, { status: 'failed', error: secretErr });
    assert.equal(progFail.status, 'failed');
    const rowAfterFail = rig.state.getDeliveryOutboxRow(intent.id);
    assert.ok(!rowAfterFail.last_error.includes('fixture-secret-token-value-1234'));

    const sent = rig.state.markDeliveryIntent(intent.id, 'sent');
    assert.equal(sent.status, 'sent');

    // Terminal sent must not revert to pending/failed
    assert.equal(rig.state.saveDeliveryProgress(intent.id, { status: 'pending', error: 'retry' }), null);
    assert.equal(rig.state.markDeliveryIntent(intent.id, 'failed', 'late_err'), null);
    assert.equal(rig.state.getDeliveryOutboxRow(intent.id).status, 'sent');

    const intent2 = rig.state.enqueueDeliveryIntent('job-deliv-2', 'telegram:123', 'world');
    rig.state.markDeliveryIntent(intent2.id, 'ambiguous', 'timeout');
    assert.equal(rig.state.saveDeliveryProgress(intent2.id, { status: 'failed' }), null);
    assert.equal(rig.state.markDeliveryIntent(intent2.id, 'pending'), null);
    assert.equal(rig.state.getDeliveryOutboxRow(intent2.id).status, 'ambiguous');

    const hp = rig.state.recordProviderHealth({
      provider: 'groq',
      ok: false,
      last_error: 'https://user:' + 'pass@provider.test/v1 Bearer ' + 'fixture-secret-token-value-9999',
    });
    assert.ok(!hp.last_error.includes('fixture-secret-token-value-9999'));
    assert.ok(!hp.last_error.includes(':pass@'));
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-DO-03: completeJob verifies matching lease_token BEFORE already_succeeded fast-path', async () => {
  const rig = createBridgeRig();
  try {
    await rig.state.dispatchEvent('job-lease-fast', 'telegram', { task: 'run', reply_target: 'telegram:123' }, { mode: 'router', task: 'run', reply_target: 'telegram:123' });
    const claimed = rig.state.claimNextJob();
    const ok1 = rig.state.completeJob('job-lease-fast', {
      ok: true,
      output: 'done-text',
      provider: 'codex',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(ok1.updated, true);

    const noLease = rig.state.completeJob('job-lease-fast', {
      ok: true,
      output: 'tampered',
      provider: 'codex',
    });
    assert.equal(noLease.updated, false);
    assert.equal(noLease.stale_lease, true);
    assert.equal(noLease.output_mismatch, undefined);

    const wrongLease = rig.state.completeJob('job-lease-fast', {
      ok: true,
      output: 'done-text',
      provider: 'codex',
      lease_token: Number(claimed.lease_token) + 1,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(wrongLease.updated, false);
    assert.equal(wrongLease.stale_lease, true);

    const validReplay = rig.state.completeJob('job-lease-fast', {
      ok: true,
      output: 'done-text',
      provider: 'codex',
      lease_token: claimed.lease_token,
      lease_generation: claimed.lease_generation,
    });
    assert.equal(validReplay.already_succeeded, true);
    assert.equal(validReplay.reply_target, 'telegram:123');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-DO-04, P7-DO-05, P7-DO-07, SCHEMA-01 & qBackoff floor in BridgeState', async () => {
  const rig = createBridgeRig();
  try {
    // P7-DO-04: sweepExpiredLeases bounded to 50
    const now = Date.now();
    const ins = rig.db.prepare("INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,attempts,lease_until,updated_at) VALUES (?,'{}','{}','running',3,?,?)");
    for (let i = 0; i < 60; i += 1) {
      ins.run(`exp-${String(i).padStart(2, '0')}`, now - 10_000 + i, now - 10_000);
    }
    const s1 = rig.state.sweepExpiredLeases(now);
    assert.equal(s1.swept, 50);
    const s2 = rig.state.sweepExpiredLeases(now);
    assert.equal(s2.swept, 10);

    // P7-DO-05: deleted client_plans cannot be resurrected
    rig.state.addClientPlan({
      id: 'plan-del-1',
      user_id: 'u1',
      chat_id: '123',
      title: 'Daily',
      task_prompt: 'check',
      cadence_minutes: 60,
      next_run_at: now + 60_000,
    });
    assert.equal(rig.state.updateClientPlanStatus('u1', '123', 'plan-del-1', 'deleted').ok, true);
    assert.equal(rig.state.updateClientPlanStatus('u1', '123', 'plan-del-1', 'active').ok, false);
    assert.throws(() => rig.state.addClientPlan({
      id: 'plan-del-1',
      user_id: 'u1',
      chat_id: '123',
      title: 'Daily',
      task_prompt: 'check',
      cadence_minutes: 60,
      next_run_at: now + 60_000,
    }), /terminal/);

    // P7-DO-07: terminal failJob records consensus failure + outbox intent
    rig.state.createConsensusSession({
      sessionId: 'cons-fail-1',
      question: 'Fail test',
      replyTarget: 'telegram:123',
      participants: ['muse', 'instinct'],
    });
    await rig.state.dispatchEvent('cons:cons-fail-1:r1:muse', 'telegram', { task: 'x', reply_target: 'telegram:123' }, { mode: 'router', task: 'x', reply_target: 'telegram:123' });
    const failRes = rig.state.failJob('cons:cons-fail-1:r1:muse', 'fatal error', null, true);
    assert.equal(failRes.status, 'dead_letter');
    assert.equal(failRes.delivery_outbox.length, 1);

    // SCHEMA-01: getCloudExecutionContext succeeds without client_memory_fts
    rig.state.upsertClientProfile({ user_id: 'u1', chat_id: '123', memory_opt_in: true });
    const cloudCtx = rig.state.getCloudExecutionContext({ user_id: 'u1', chat_id: '123', task: 'chemistry' });
    assert.ok(Array.isArray(cloudCtx.memory_notes));

    // P6-CORE-01: reconcileAlarm floors at qBackoff when quota backoff is active
    const qBackoffUntil = now + 300_000;
    rig.db.prepare("INSERT INTO telegram_inbox (update_id,status,payload_json,next_attempt_at,created_at,updated_at) VALUES (99,'pending','{}',?,?,?)").run(now - 5000, now - 5000, now - 5000);
    await rig.state.reconcileAlarm(now, now + 250, { force: true, floorAt: qBackoffUntil });
    assert.ok(rig.getAlarmAt() >= qBackoffUntil, `alarm ${rig.getAlarmAt()} must be >= ${qBackoffUntil}`);
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-SEC-01..03, P7-SEC-06..08: OAuth rate isolation, no 429 nonce, DCR eviction, JWT guard, code replay revocation, duplicate params', async () => {
  const rig = createOAuthRig();
  try {
    // P7-SEC-01: /oauth/revoke global saturation must not block /oauth/authorize or /oauth/token
    for (let i = 0; i < 305; i += 1) {
      rig.oauth.checkOAuthAuthorizeRate(`ip:10.0.0.${i % 20}`, 'revoke');
    }
    const revokeBlocked = rig.oauth.checkOAuthAuthorizeRate('ip:9.9.9.9', 'revoke');
    assert.equal(revokeBlocked.allowed, false);
    assert.equal(rig.oauth.checkOAuthAuthorizeRate('ip:9.9.9.9', 'authorize').allowed, true);
    assert.equal(rig.oauth.checkOAuthAuthorizeRate('ip:9.9.9.9', 'token').allowed, true);

    // P7-SEC-02: 429 PIN lock response does NOT mint consent_nonce or call recordOAuthConsent
    let consentRecordedOn429 = 0;
    const challenge = await sha256Base64Url('v'.repeat(43));
    const mockDo = {
      getOAuthClient: async () => ({ client_id: 'c1', client_name: 'Client', redirect_uris: ['https://chatgpt.com/cb'] }),
      claimOAuthConsent: async () => ({ ok: true }),
      checkOAuthPinRateLimit: async () => ({ allowed: false, retryAfterSec: 60 }),
      recordOAuthConsent: async () => { consentRecordedOn429 += 1; },
      recordHopTelemetry: () => {},
    };
    const lockRes = await handleOAuthRequest(new Request('https://bridge.test/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '1.2.3.4' },
      body: new URLSearchParams({
        response_type: 'code', client_id: 'c1', redirect_uri: 'https://chatgpt.com/cb',
        code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read',
        pin: '00000000', consent_nonce: 'nonce-1',
      }),
    }), rig.env, () => mockDo);
    assert.equal(lockRes.status, 429);
    assert.equal(consentRecordedOn429, 0);
    const lockHtml = await lockRes.text();
    assert.ok(!lockHtml.includes('name="consent_nonce"'));

    // P7-SEC-03: DCR evicts oldest unused client when at 100 capacity
    const now = Date.now();
    for (let i = 0; i < 100; i += 1) {
      rig.db.prepare(
        "INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, token_endpoint_auth_method, last_used_at, created_at) VALUES (?, ?, '[\"https://chatgpt.com/cb\"]', 'none', NULL, ?)",
      ).run(`c_${i}`, `Client ${i}`, new Date(now - (100 - i) * 1000).toISOString());
    }
    const dcrOk = rig.oauth.registerOAuthClient({
      clientId: 'c_new_101',
      clientName: 'New Client',
      redirectUris: ['https://chatgpt.com/cb'],
      rateLimitBucket: 'ip:5.5.5.5',
    });
    assert.equal(dcrOk.ok, true);
    assert.equal(rig.oauth.getOAuthClient('c_0'), null);
    assert.ok(rig.oauth.getOAuthClient('c_new_101'));

    // P7-SEC-06: malformed JWT header (null / primitive) returns 401 invalid_client, not 500
    const badJwt = `${Buffer.from('null').toString('base64url')}.${Buffer.from('{}').toString('base64url')}.sig`;
    const jwtRes = await handleOAuthRequest(new Request('https://bridge.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '2.2.2.2' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: 'c_new_101',
        redirect_uri: 'https://chatgpt.com/cb',
        code: 'abc',
        code_verifier: 'v'.repeat(43),
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: badJwt,
      }),
    }), rig.env, () => rig.oauth);
    assert.equal(jwtRes.status, 401);

    // P7-SEC-07: auth-code replay revokes token family
    const verifier = 'a'.repeat(43);
    const codeChallenge = await sha256Base64Url(verifier);
    const rawCode = 'fixture_auth_code_replay_0001';
    const { sha256Hex } = await import('../src/oauth-mcp.mjs');
    const codeHash = await sha256Hex(rawCode);
    const created = rig.oauth.createOAuthCode({
      code: codeHash,
      clientId: 'c_new_101',
      redirectUri: 'https://chatgpt.com/cb',
      codeChallenge,
      scope: 'mcp:read offline_access',
      audience: 'https://bridge.test/mcp',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const ex1 = await handleOAuthRequest(new Request('https://bridge.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '3.3.3.3' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'c_new_101',
        redirect_uri: 'https://chatgpt.com/cb',
        code: rawCode,
        code_verifier: verifier,
      }),
    }), rig.env, () => rig.oauth);
    assert.equal(ex1.status, 200);
    const tokJson = await ex1.json();
    const accHash = await sha256Hex(tokJson.access_token);
    assert.equal(rig.oauth.verifyOAuthToken(accHash).valid, true);
    assert.ok(created.family_id);

    const replay = await handleOAuthRequest(new Request('https://bridge.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '3.3.3.3' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'c_new_101',
        redirect_uri: 'https://chatgpt.com/cb',
        code: rawCode,
        code_verifier: verifier,
      }),
    }), rig.env, () => rig.oauth);
    assert.equal(replay.status, 400);
    assert.equal(rig.oauth.verifyOAuthToken(accHash).valid, false);

    // P7-SEC-08: duplicate OAuth parameters rejected with 400 invalid_request
    const dupGet = await handleOAuthRequest(new Request(
      `https://bridge.test/oauth/authorize?response_type=code&client_id=c_new_101&client_id=other&redirect_uri=${encodeURIComponent('https://chatgpt.com/cb')}&code_challenge=${codeChallenge}&code_challenge_method=S256`,
      { method: 'GET' },
    ), rig.env, () => rig.oauth);
    assert.equal(dupGet.status, 400);
    assert.equal((await dupGet.json()).error, 'invalid_request');

    const dupPost = await handleOAuthRequest(new Request('https://bridge.test/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '4.4.4.4' },
      body: 'grant_type=refresh_token&grant_type=authorization_code&client_id=c_new_101',
    }), rig.env, () => rig.oauth);
    assert.equal(dupPost.status, 400);
    assert.equal((await dupPost.json()).error, 'invalid_request');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('P7-SEC-04, P7-SEC-05 & P7-SEC-09: URL credential redaction, blind-spot patterns, IPv6 2001:30::/28 & 2001:1::/48 blocks', () => {
  const urlRedacted = redactSensitiveText('https://alice:p@ssword@example.test/api?code=fixture_oauth_code_0001#frag');
  assert.ok(!urlRedacted.includes('ssword'));
  assert.ok(urlRedacted.includes('https://alice:[REDACTED]@example.test/api'));
  assert.ok(urlRedacted.includes('?code=[REDACTED]'));

  const fakeAuth = ['fixture', 'auth', '123'].join('-');
  const fakeSec = ['fixture', 'SecretVal', '123'].join('');
  const extra = redactSensitiveText(
    `{"authorization":"Token ${fakeAuth}"} clientSecretValue=${fakeSec} password="two word secret"`,
  );
  assert.ok(!extra.includes(fakeAuth));
  assert.ok(!extra.includes(fakeSec));
  assert.ok(!extra.includes('two word secret'));

  assert.throws(() => assertPublicUrl('https://[2001:30::1]/'), /SSRF_BLOCKED/);
  assert.throws(() => assertPublicUrl('https://[2001:3f::1]/'), /SSRF_BLOCKED/);
  assert.throws(() => assertPublicUrl('https://[2001:1::1]/'), /SSRF_BLOCKED/);
  assert.equal(assertPublicUrl('https://[2606:4700:4700::1111]/'), 'https://[2606:4700:4700::1111]/');
});

test('AI-02: Workers AI 8,500-neuron/day $0 shield blocks calls over cap and resets on next UTC day', async () => {
  let aiCalls = 0;
  const env = {
    AI: {
      run: async () => {
        aiCalls += 1;
        return { response: 'ok-ai' };
      },
    },
  };
  const day1 = Date.UTC(2026, 11, 26, 10, 0, 0);
  const r1 = await reserveWorkersAiNeurons({ env, model: '@cf/meta/llama-3.1-8b-instruct-fast', neurons: 8400, now: day1 });
  assert.equal(r1.allowed, true);
  assert.equal(getWorkersAiBudgetStatus({ env, now: day1 }).used, 8400);

  let fallbackCalled = false;
  const blocked = await runWorkersAiGuarded({
    env,
    model: '@cf/meta/llama-3.1-8b-instruct-fast',
    input: { prompt: 'hello' },
    neurons: 200,
    now: day1,
    fallback: () => {
      fallbackCalled = true;
      return { response: 'fallback' };
    },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(fallbackCalled, true);
  assert.equal(aiCalls, 0);
  assert.equal(WORKERS_AI_DAILY_SOFT_CAP, 8500);

  // Next UTC day resets budget
  const day2 = Date.UTC(2026, 11, 27, 0, 1, 0);
  const r2 = await runWorkersAiGuarded({
    env,
    model: '@cf/meta/llama-3.1-8b-instruct-fast',
    input: { prompt: 'hello' },
    neurons: 100,
    now: day2,
  });
  assert.equal(r2.ok, true);
  assert.equal(aiCalls, 1);

  // /ai/complete route fails closed with 429 once soft cap is exhausted
  const rig = createBridgeRig({
    AI: env.AI,
    WORKERS_AI_DAILY_NEURON_CAP: '50',
  });
  try {
    const res1 = await handleIngress(new Request('https://bridge.test/ai/complete', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-daemon-token', 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'ping' }),
    }), rig.env);
    assert.equal(res1.status, 200);

    const res2 = await handleIngress(new Request('https://bridge.test/ai/complete', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-daemon-token', 'content-type': 'application/json' },
      body: JSON.stringify({ task: 'ping again' }),
    }), rig.env);
    assert.equal(res2.status, 429);
    assert.equal((await res2.json()).error, 'workers_ai_daily_budget_exceeded');
  } finally {
    await rig.flush();
    rig.close();
  }
});

test('EDGE-01, P6-MOD-01 & v3.22.0: security headers, dashboard CSP preserved, /memory off for owner, health/version 3.22.0', async () => {
  const rig = createBridgeRig();
  try {
    const healthRes = await handleIngress(new Request('https://bridge.test/health'), rig.env);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(healthRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    const healthJson = await healthRes.json();
    assert.equal(healthJson.version, '3.22.0');

    const versionRes = await handleIngress(new Request('https://bridge.test/version'), rig.env);
    assert.equal(versionRes.status, 200);
    assert.equal(versionRes.headers.get('cache-control'), 'no-store');
    assert.equal((await versionRes.json()).version, '3.22.0');

    const dashRes = await handleIngress(new Request('https://bridge.test/dashboard'), rig.env);
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
    assert.match(dashRes.headers.get('content-security-policy'), /nonce-/);
  } finally {
    await rig.flush();
    rig.close();
  }

  // P6-MOD-01: explicit /memory off respected even when isOwner === true
  let wrote = 0;
  const ownerReplies = [];
  const ownerOffDo = {
    getClientProfile: async () => ({ user_id: 'owner1', chat_id: '123', memory_opt_in: 0 }),
    getClientMemoryOptIn: async () => ({ opted_in: false, memory_opt_in: 0 }),
    setClientMemoryOptIn: async () => { wrote += 1; },
    upsertClientProfile: async () => { wrote += 1; },
    recordTelegramUserActivity: async () => { wrote += 1; },
    listClientPlans: async () => [],
    listReminders: async () => [],
  };
  const remOwner = await handleTelegramDbCommand({
    text: '/remember Do not save while memory off',
    doState: ownerOffDo,
    userId: 'owner1',
    chatId: '123',
    isOwner: true,
    sendReply: async (_e, _c, t) => { ownerReplies.push(t); return true; },
  });
  assert.equal(remOwner.saved, false);
  assert.equal(remOwner.optedOut, true);
  assert.equal(wrote, 0);

  const profOwner = await handleTelegramDbCommand({
    text: '/profile',
    doState: ownerOffDo,
    userId: 'owner1',
    chatId: '123',
    isOwner: true,
    sendReply: async (_e, _c, t) => { ownerReplies.push(t); return true; },
  });
  assert.equal(profOwner.handled, true);
  assert.match(ownerReplies.at(-1), /Cloud DB memory: OFF/);
});
