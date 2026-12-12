import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createStandaloneMcpA2aHandler } from '../src/antigravity-adapter.mjs';
import { sanitizeDiagnosticError, CLOUD_ONLY_TARGET_AGENTS, HELPER_FAILURE_RE, isTerminalFailure } from '../src/cloud-executor.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { runCloudExecutionForJob } from '../src/mcp.mjs';

const BRIDGE_SECRET = 'omega-test-secret';
const HMAC_SECRET = 'omega-independent-hmac-secret';
const MASTER_SECRET = 'omega-hardening-master-secret'; // N134 admin surface

function createMemoryBridgeEnv(initialControlMode = 'RUNNING', daemonsConnected = 0, extraEnv = {}) {
  const jobs = new Map();
  const audits = [];
  let seq = 0;

  const stateObj = {
    controlMode: async () => initialControlMode,
    setControlMode: async next => { initialControlMode = next; return { mode: next }; },
    status: async () => ({
      control_mode: initialControlMode,
      daemons_connected: daemonsConnected,
      jobs: [...jobs.values()].reduce((acc, j) => { acc[j.status] = (acc[j.status] || 0) + 1; return acc; }, {}),
      dead_letter: [...jobs.values()].filter(j => j.status === 'dead_letter').length,
      email: [],
      circuit_breakers: [],
      recent_audits: audits.slice(-5).reverse(),
    }),
    dispatchEvent: async (id, _src, payload, decision, opts = {}) => {
      const existing = jobs.get(id);
      if (existing) {
        if (JSON.stringify(existing.payload) !== JSON.stringify(payload) || JSON.stringify(existing.decision) !== JSON.stringify(decision)) {
          return { conflict: true, idempotency_key: id, status: existing.status };
        }
        return { deduplicated: true, idempotency_key: id, status: existing.status };
      }
      if (initialControlMode === 'STOPPED') return { blocked: true, status: 'stopped', idempotency_key: id };
      const maxQueued = Number(opts.maxQueued ?? extraEnv.MAX_QUEUED_JOBS ?? 50);
      const queuedCount = [...jobs.values()].filter(j => j.status === 'queued').length;
      if (queuedCount >= maxQueued) {
        return { queue_full: true, queue_depth: queuedCount, max_queued: maxQueued, retry_after_sec: 30 };
      }
      jobs.set(id, {
        idempotency_key: id,
        status: 'queued',
        attempts: 0,
        lease_token: 0,
        payload,
        decision,
        target_agent: decision?.target_agent ?? null,
        reply_target: decision?.reply_target ?? null,
        execution_plane: 'local-daemon',
        output: null,
        provider: null,
        error: null,
        error_details: null,
        updated_at: Date.now() + jobs.size,
      });
      seq += 1;
      audits.push({ id: String(seq), event_type: 'enqueued', actor: _src, details: { job_id: id, status: 'queued' }, created_at: new Date().toISOString() });
      return {
        deduplicated: false,
        idempotency_key: id,
        status: 'queued',
        control_mode: initialControlMode,
        daemons_connected: daemonsConnected,
      };
    },
    claimJobForCloud: async (key, plane = 'cloudflare-edge') => {
      if (initialControlMode !== 'RUNNING') return null;
      const job = jobs.get(key);
      if (!job || job.status !== 'queued') return null;
      job.status = 'running';
      job.attempts += 1;
      job.lease_token = 2 ** 47 + Math.floor(Math.random() * 2 ** 47); // F2 mirror: random fencing token
      job.execution_plane = plane;
      return { ...job };
    },
    claimNextJob: async ({ targetAgent = null } = {}) => {
      if (initialControlMode !== 'RUNNING') return null;
      const normalized = targetAgent && targetAgent !== 'auto' ? targetAgent : null;
      if (normalized && CLOUD_ONLY_TARGET_AGENTS.includes(normalized)) return null;
      const job = [...jobs.values()].find(j => {
        if (j.status !== 'queued') return false;
        if (normalized) return j.target_agent == null || j.target_agent === 'auto' || j.target_agent === 'chatgpt' || j.target_agent === normalized;
        return j.target_agent == null || !CLOUD_ONLY_TARGET_AGENTS.includes(j.target_agent);
      });
      if (!job) return null;
      job.status = 'running';
      job.attempts += 1;
      job.lease_token = 2 ** 47 + Math.floor(Math.random() * 2 ** 47); // F2 mirror: random fencing token
      return { ...job };
    },
    heartbeatJob: async (key, { lease_token, extend_seconds = 180 }) => {
      const job = jobs.get(key);
      if (!job || job.status !== 'running' || job.lease_token !== Number(lease_token)) {
        return { ok: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      }
      const ext = Math.min(300, Math.max(30, Number(extend_seconds) || 180));
      job.lease_until = Date.now() + ext * 1000;
      job.heartbeat_at = Date.now();
      return { ok: true, job_id: key, lease_token: job.lease_token, extended_by: ext, lease_until: job.lease_until };
    },
    completeJob: async (key, { ok, blocked = false, terminal = false, output = '', error = '', error_details = null, provider = null, lease_token = null, execution_plane = null }) => {
      const job = jobs.get(key);
      if (!job || job.status !== 'running') return { updated: false };
      if (lease_token != null && Number(lease_token) !== job.lease_token) return { updated: false, stale_lease: true };
      const approvedFalse = (() => { try { const parsed = JSON.parse(String(output)); return parsed?.approved === false || parsed?.ok === false; } catch { return false; } })();
      if (ok && (!String(output).trim() || error || !provider || approvedFalse || HELPER_FAILURE_RE.test(String(output)))) {
        return { updated: false, invalid_success: true };
      }
      if (ok) {
        job.status = 'succeeded';
        job.output = output;
        job.provider = provider;
        job.execution_plane = execution_plane || job.execution_plane;
        job.error = null;
        return { updated: true, status: 'succeeded', attempts: job.attempts };
      }
      const san = sanitizeDiagnosticError(error, error_details);
      const terminalFailure = isTerminalFailure({ error, error_details, output, terminal });
      job.status = blocked ? 'blocked' : (job.attempts >= 3 || terminalFailure) ? 'dead_letter' : 'retry_wait';
      job.provider = provider;
      job.error = san.error;
      job.error_details = san.error_details ? JSON.parse(san.error_details) : null;
      job.execution_plane = execution_plane || job.execution_plane;
      return { updated: true, status: job.status, is_terminal_failure: terminalFailure, attempts: job.attempts };
    },
    jobStatus: async id => jobs.get(id) ?? null,
    listJobs: async ({ status = null, limit = 50, offset = 0 } = {}) => {
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
      const safeOffset = Math.max(0, Number(offset) || 0);
      const filtered = [...jobs.values()].filter(j => !status || j.status === status);
      const slice = filtered.slice(safeOffset, safeOffset + safeLimit);
      return { jobs: slice, total: filtered.length, limit: safeLimit, offset: safeOffset, has_more: safeOffset + slice.length < filtered.length };
    },
    listAudits: async ({ limit = 50, offset = 0, eventType = null } = {}) => {
      const safeLimit = Math.min(100, Math.max(1, Number(limit) || 50));
      const safeOffset = Math.max(0, Number(offset) || 0);
      const allDesc = [...audits].reverse().filter(a => !eventType || a.event_type === eventType);
      const slice = allDesc.slice(safeOffset, safeOffset + safeLimit);
      return { audits: slice, total: allDesc.length, limit: safeLimit, offset: safeOffset, has_more: safeOffset + slice.length < allDesc.length };
    },
    purgeJobs: async ({ statuses = ['dead_letter', 'retry_wait', 'running', 'queued'], prefixes = [], olderThanMs = null } = {}) => {
      const validStatuses = Array.isArray(statuses) ? statuses : [];
      const safePrefixes = Array.isArray(prefixes) ? prefixes : [];
      const cutoff = olderThanMs != null ? Date.now() - Number(olderThanMs) : null;
      let purged = 0;
      for (const [k, j] of jobs.entries()) {
        const sOk = validStatuses.length === 0 || validStatuses.includes(j.status);
        const pOk = safePrefixes.length === 0 || safePrefixes.some(p => k.startsWith(p));
        const aOk = cutoff === null || j.updated_at <= cutoff;
        if (sOk && pOk && aOk) {
          jobs.delete(k);
          purged += 1;
        }
      }
      seq += 1;
      const auditId = `audit-${seq}`;
      audits.push({ id: auditId, event_type: 'admin_purge', actor: 'admin-api', details: { deleted_count: purged, filter: { statuses: validStatuses, prefixes: safePrefixes, older_than_cutoff: cutoff } }, created_at: new Date().toISOString() });
      return { purged, audit_id: auditId, archived: [] };
    },
  };

  return {
    CF_WEBHOOK_SHARED_SECRET: BRIDGE_SECRET,
    BRIDGE_MASTER_TOKEN: MASTER_SECRET,
    CF_HMAC_SECRET: HMAC_SECRET,
    MAX_QUEUED_JOBS: '50',
    ...extraEnv,
    BRIDGE_STATE: { getByName: () => stateObj },
    _state: stateObj,
  };
}

async function callMcp(env, name, args = {}) {
  const res = await handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), env);
  return { res, data: JSON.parse((await res.json()).result.content[0].text) };
}

test('1. offline-PC 24/7 cloud execution routes workers-ai, gemini, auto, and antigravity-cloud cleanly', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'AGY-CLOUD-OK' }] } }] }), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const env = createMemoryBridgeEnv('RUNNING', 0, {
      GEMINI_API_KEY: 'fake-test-gemini-key-12345',
      AI: { run: async () => ({ response: 'WA-EDGE-OK' }) },
    });

    await callMcp(env, 'bridge_dispatch', { idempotency_key: 'off-wa', task: 'ping', target_agent: 'workers-ai' });
    await callMcp(env, 'bridge_dispatch', { idempotency_key: 'off-gem', task: 'ping', target_agent: 'gemini' });
    await callMcp(env, 'bridge_dispatch', { idempotency_key: 'off-agy', task: 'ping', target_agent: 'antigravity-cloud' });
    await callMcp(env, 'bridge_dispatch', { idempotency_key: 'off-auto', task: 'ping', target_agent: 'auto' });

    for (const [key, expectedOut, expectedProv] of [
      ['off-wa', 'WA-EDGE-OK', 'workers-ai'],
      ['off-gem', 'AGY-CLOUD-OK', 'gemini'],
      ['off-agy', 'AGY-CLOUD-OK', 'antigravity-cloud'],
      ['off-auto', 'AGY-CLOUD-OK', 'antigravity-cloud'],
    ]) {
      const st = await env._state.jobStatus(key);
      assert.equal(st.status, 'succeeded');
      assert.ok(st.output.endsWith(expectedOut));
      if (key === 'off-auto') assert.match(st.output, /no local daemon was connected/);
      assert.equal(st.provider, expectedProv);
      assert.equal(st.execution_plane, 'cloudflare-edge');
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Workers AI inline completion delivers once to the authorized reply target and ignores a later callback', async () => {
  const originalFetch = globalThis.fetch;
  const deliveries = [];
  globalThis.fetch = async (url, init) => {
    deliveries.push({ url: String(url), body: JSON.parse(init.body) });
    return Response.json({ ok: true, result: { message_id: deliveries.length } });
  };
  const job = { status: 'running', attempts: 1, payload: { task: 'run report' }, decision: { mode: 'solo', task: 'run report' }, reply_target: 'telegram:1234567', target_agent: 'workers-ai', lease_token: 1 };
  let completionCount = 0;
  const stateObj = {
    status: async () => ({ control_mode: 'RUNNING', daemons_connected: 0 }),
    claimJobForCloud: async () => ({ lease_token: 1, payload: { task: 'run report' } }),
    completeJob: async (_key, completion) => {
      completionCount += 1;
      if (completionCount > 1) return { updated: false };
      job.status = 'succeeded';
      job.output = completion.output;
      return { updated: true, status: 'succeeded', task: 'run report', reply_target: job.reply_target };
    },
    jobStatus: async () => job,
    recordHopTelemetry: async () => {},
  };
  const env = { AI: { run: async () => ({ response: 'inline report complete' }) }, BRIDGE_STATE: { getByName: () => stateObj }, TELEGRAM_BOT_TOKEN: 'fixture-token' };
  try {
    await runCloudExecutionForJob({ env, state: () => stateObj, key: 'inline-worker-fixture', decision: { mode: 'solo', task: 'run report', target_agent: 'workers-ai' }, daemonsConnected: 0 });
    assert.equal(job.status, 'succeeded');
    const completionResponse = await handleIngress(new Request('https://bridge.test/jobs/cloud-callback', {
      method: 'POST',
      headers: { authorization: 'Bearer fixture-callback', 'content-type': 'application/json' },
      body: JSON.stringify({ idempotency_key: 'inline-worker-fixture', ok: true, output: 'inline report complete', provider: 'workers-ai', lease_token: 1 }),
    }), { CLOUD_CALLBACK_SECRET: 'fixture-callback', BRIDGE_STATE: { getByName: () => stateObj } });
    assert.equal(completionResponse.status, 409);
    assert.equal(deliveries.length, 1);
    assert.match(deliveries[0].url, /api\.telegram\.org\/botfixture-token\/sendMessage$/);
    assert.equal(deliveries[0].body.chat_id, '1234567');
    assert.match(deliveries[0].body.text, /inline report complete/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('2. PAUSED and STOPPED strictly block 24/7 cloud execution', async () => {
  let aiCalls = 0;
  const pausedEnv = createMemoryBridgeEnv('PAUSED', 0, { AI: { run: async () => { aiCalls += 1; return { response: 'SHOULD_NOT_RUN' }; } } });
  const pRes = await callMcp(pausedEnv, 'bridge_dispatch', { idempotency_key: 'paused-job-1', task: 'hi', target_agent: 'workers-ai' });
  assert.equal(pRes.data.status, 'queued');
  assert.equal(aiCalls, 0);
  assert.equal((await pausedEnv._state.jobStatus('paused-job-1')).status, 'queued');

  const stoppedEnv = createMemoryBridgeEnv('STOPPED', 0, { AI: { run: async () => { aiCalls += 1; return { response: 'SHOULD_NOT_RUN' }; } } });
  const sRes = await callMcp(stoppedEnv, 'bridge_dispatch', { idempotency_key: 'stopped-job-1', task: 'hi', target_agent: 'workers-ai' });
  assert.match(sRes.data.error, /STOPPED/);
  assert.equal(aiCalls, 0);
});

test('3. atomic admission cap blocks 51st queued job with 429 + Retry-After + X-Queue-Depth while permitting replays', async () => {
  const env = createMemoryBridgeEnv('PAUSED', 1);
  for (let i = 1; i <= 50; i += 1) {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ idempotency_key: `cap-${i}`, task: `job ${i}` });
    const mac = createHmac('sha256', HMAC_SECRET).update(`${ts}.${body}`).digest('hex');
    const r = await handleIngress(new Request('https://bridge.test/inbox', {
      method: 'POST', headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': `sha256=${mac}` }, body,
    }), env);
    assert.equal(r.status, 200);
  }

  // Idempotent replay of cap-1 MUST succeed (never 429)
  const tsReplay = String(Math.floor(Date.now() / 1000));
  const replayBody = JSON.stringify({ idempotency_key: 'cap-1', task: 'job 1' });
  const replayMac = createHmac('sha256', HMAC_SECRET).update(`${tsReplay}.${replayBody}`).digest('hex');
  const replayRes = await handleIngress(new Request('https://bridge.test/inbox', {
    method: 'POST', headers: { 'x-bridge-timestamp': tsReplay, 'x-bridge-signature': `sha256=${replayMac}` }, body: replayBody,
  }), env);
  assert.equal(replayRes.status, 200);
  assert.equal((await replayRes.json()).deduplicated, true);

  // 51st new job MUST fail with 429 + Retry-After: 30 + X-Queue-Depth: 50
  const body51 = JSON.stringify({ idempotency_key: 'cap-51', task: 'overflow' });
  const mac51 = createHmac('sha256', HMAC_SECRET).update(`${tsReplay}.${body51}`).digest('hex');
  const res51 = await handleIngress(new Request('https://bridge.test/inbox', {
    method: 'POST', headers: { 'x-bridge-timestamp': tsReplay, 'x-bridge-signature': `sha256=${mac51}` }, body: body51,
  }), env);
  assert.equal(res51.status, 429);
  assert.equal(res51.headers.get('retry-after'), '30');
  assert.equal(res51.headers.get('x-queue-depth'), '50');
  assert.equal((await res51.json()).error, 'QUEUE_FULL');
});

test('4. error retention strips CLIXML/ANSI/secrets while preserving >400 chars up to 2048 chars', () => {
  const longDetail = `#< CLIXML\r\n<Objs Version="1.1.0.1"><Obj S="progress"><AV>Preparing</AV></Obj></Objs>\x1B[31mFatal stderr:\x1B[0m Bearer my-secret-token-value AIza1234567890123456789012345 ${'traceback-line-detail '.repeat(35)}`;
  const res = sanitizeDiagnosticError(longDetail, { provider: 'codex', exit_code: 2, stage: 'exec', stderr_tail: longDetail });
  assert.ok(res.error.length > 400 && res.error.length <= 2048);
  assert.doesNotMatch(res.error, /CLIXML|<Objs|\x1B\[|my-secret-token-value|AIza123456/);
  assert.match(res.error, /\[REDACTED\]/);
  assert.ok(res.error_details.includes('"exit_code":2'));
});

test('5. bridge_jobs_list honors limit up to 100 and offset pagination', async () => {
  const env = createMemoryBridgeEnv('PAUSED', 1, { MAX_QUEUED_JOBS: '100' });
  for (let i = 1; i <= 65; i += 1) {
    await callMcp(env, 'bridge_dispatch', { idempotency_key: `page-${i}`, task: `task ${i}` });
  }
  const page1 = await callMcp(env, 'bridge_jobs_list', { limit: 60, offset: 0 });
  assert.equal(page1.data.jobs.length, 60);
  assert.equal(page1.data.total, 65);
  assert.equal(page1.data.has_more, true);

  const page2 = await callMcp(env, 'bridge_jobs_list', { limit: 60, offset: 60 });
  assert.equal(page2.data.jobs.length, 5);
  assert.equal(page2.data.has_more, false);
});

test('6. POST /admin/purge-jobs records immutable audit_events entry visible in bridge_status', async () => {
  const env = createMemoryBridgeEnv('PAUSED', 1);
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'purge-me-1', task: 'temp' });
  const purgeRes = await handleIngress(new Request('https://bridge.test/admin/purge-jobs', {
    method: 'POST',
    headers: { authorization: `Bearer ${MASTER_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ statuses: ['queued'] }),
  }), env);
  assert.equal(purgeRes.status, 200);
  const purgeJson = await purgeRes.json();
  assert.equal(purgeJson.purged, 1);
  assert.ok(purgeJson.audit_id);

  const status = await callMcp(env, 'bridge_status');
  assert.equal(status.data.recent_audits[0].event_type, 'admin_purge');
  assert.equal(status.data.recent_audits[0].details.deleted_count, 1);
});

test('7. POST /jobs/heartbeat enforces random lease_token fencing (F2)', async () => {
  const env = createMemoryBridgeEnv('RUNNING', 1);
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'hb-1', task: 'long run', target_agent: 'codex' });
  const claimed = await env._state.claimNextJob();
  // F2: high-entropy token, not the predictable attempts-derived 1.
  assert.ok(Number.isSafeInteger(claimed.lease_token) && claimed.lease_token > 2 ** 40, String(claimed.lease_token));

  const staleHb = await handleIngress(new Request('https://bridge.test/jobs/heartbeat', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ job_id: 'hb-1', lease_token: 1, extend_seconds: 120 }), // guessed attempts-derived token
  }), env);
  assert.equal(staleHb.status, 409);

  const validHb = await handleIngress(new Request('https://bridge.test/jobs/heartbeat', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ job_id: 'hb-1', lease_token: claimed.lease_token, extend_seconds: 240 }),
  }), env);
  assert.equal(validHb.status, 200);
  assert.equal((await validHb.json()).extended_by, 240);
});

test('8. SQLite trigger trg_no_false_success_update blocks empty or approved:false success rows', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE jobs (idempotency_key TEXT PRIMARY KEY, status TEXT NOT NULL, result_json TEXT, last_error TEXT, provider TEXT);
      CREATE TRIGGER trg_no_false_success_update
      BEFORE UPDATE OF status, result_json, last_error, provider ON jobs
      WHEN NEW.status = 'succeeded' AND (
        NEW.result_json IS NULL OR TRIM(NEW.result_json) IN ('', '""', 'null') OR
        NEW.last_error IS NOT NULL OR NEW.provider IS NULL OR TRIM(NEW.provider) = '' OR
        NEW.result_json LIKE '%"approved":false%'
      )
      BEGIN SELECT RAISE(ABORT, 'FALSE_SUCCESS_REJECTED'); END;
      INSERT INTO jobs VALUES ('j1', 'running', NULL, NULL, NULL);
    `);
    assert.throws(() => db.exec("UPDATE jobs SET status='succeeded', result_json='\"\"', provider='codex' WHERE idempotency_key='j1'"), /FALSE_SUCCESS_REJECTED/);
    assert.throws(() => db.exec("UPDATE jobs SET status='succeeded', result_json='{\"approved\":false}', provider='codex' WHERE idempotency_key='j1'"), /FALSE_SUCCESS_REJECTED/);
    assert.doesNotThrow(() => db.exec("UPDATE jobs SET status='succeeded', result_json='\"OK\"', provider='codex' WHERE idempotency_key='j1'"));
  } finally {
    db.close();
  }
});

test('9. standalone antigravity-adapter serves A2A card and MCP tools with zero bridge dependency', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'STANDALONE-OK' }] } }] }), { status: 200 });
  try {
    const handler = createStandaloneMcpA2aHandler({ GEMINI_API_KEY: 'test-key', ANTIGRAVITY_STANDALONE_TOKEN: 'standalone-test-token' });
    const cardRes = await handler(new Request('https://agy.local/.well-known/agent-card.json'));
    assert.equal(cardRes.status, 200);
    const mcpRes = await handler(new Request('https://agy.local/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer standalone-test-token' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'antigravity_execute', arguments: { prompt: 'hi' } } }),
    }));
    assert.equal(mcpRes.status, 200);
    assert.equal((await mcpRes.json()).result.content[0].text, 'STANDALONE-OK');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('10. bridge_dispatch accepts provider/prompt aliases and status/result accept job_id/id', async () => {
  const env = createMemoryBridgeEnv('RUNNING', 0, {
    AI: { run: async (_m, input) => ({ response: `ECHO:${input.messages[1].content}` }) },
  });
  const res = await callMcp(env, 'bridge_dispatch', {
    idempotency_key: 'alias-job-1',
    prompt: 'hello via alias',
    provider: 'workers-ai',
    mode: 'solo',
  });
  assert.equal(res.data.status, 'queued');

  const statusByJobId = await callMcp(env, 'bridge_job_status', { job_id: 'alias-job-1' });
  assert.equal(statusByJobId.data.status, 'succeeded');
  assert.equal(statusByJobId.data.provider, 'workers-ai');
  assert.equal(statusByJobId.data.target_agent, 'workers-ai');
  assert.equal(statusByJobId.data.output, 'ECHO:hello via alias');

  const resultById = await callMcp(env, 'bridge_job_result', { id: 'alias-job-1' });
  assert.equal(resultById.data.idempotency_key, 'alias-job-1');
  assert.equal(resultById.data.output, 'ECHO:hello via alias');

  const replayCanonical = await callMcp(env, 'bridge_dispatch', {
    idempotency_key: 'alias-job-1',
    task: 'hello via alias',
    target_agent: 'workers-ai',
    mode: 'solo',
  });
  assert.equal(replayCanonical.data.deduplicated, true);
});

test('11. purge-jobs supports singular status/prefix filters and ctx.waitUntil drains auto/workers-ai when daemons_connected=0', async () => {
  const waitPromises = [];
  const ctx = { waitUntil: p => waitPromises.push(p) };
  const env = createMemoryBridgeEnv('RUNNING', 0, {
    AI: { run: async (_m, input) => ({ response: `DRAIN:${input.messages[1].content}` }) },
  });

  // Drain auto and workers-ai via /inbox when daemons_connected === 0
  for (const [key, agent] of [['drain-auto-1', 'auto'], ['drain-wai-1', 'workers-ai']]) {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ idempotency_key: key, task: `run ${key}`, target_agent: agent });
    const mac = createHmac('sha256', HMAC_SECRET).update(`${ts}.${body}`).digest('hex');
    const r = await handleIngress(new Request('https://bridge.test/inbox', {
      method: 'POST', headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': `sha256=${mac}` }, body,
    }), env, ctx);
    assert.equal(r.status, 200);
  }
  await Promise.all(waitPromises);
  assert.equal((await env._state.jobStatus('drain-auto-1')).status, 'succeeded');
  assert.equal((await env._state.jobStatus('drain-wai-1')).status, 'succeeded');

  // Enqueue two codex jobs in PAUSED mode and verify singular status + prefix filter purges only matching prefix
  await env._state.setControlMode('PAUSED');
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'temp-1', task: 'a', target_agent: 'codex' });
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'keep-1', task: 'b', target_agent: 'codex' });
  const purgeRes = await handleIngress(new Request('https://bridge.test/admin/purge-jobs', {
    method: 'POST',
    headers: { authorization: `Bearer ${MASTER_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'queued', prefix: 'temp-' }),
  }), env);
  assert.equal(purgeRes.status, 200);
  assert.equal((await purgeRes.json()).purged, 1);
  assert.equal(await env._state.jobStatus('temp-1'), null);
  assert.equal((await env._state.jobStatus('keep-1')).status, 'queued');
});

test('12. F1 server validation and SQLite trigger block helper exit-1 outputs from becoming succeeded', async () => {
  const env = createMemoryBridgeEnv('RUNNING', 1);
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'f1-srv-1', task: 'run', target_agent: 'codex' });
  const claimed = await env._state.claimNextJob();
  const helperMsg = `The local execution helper exited with status 1 before Node started. No command stderr was captured. ${'extra-diag '.repeat(40)}`;

  const rej = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'f1-srv-1', lease_token: claimed.lease_token, ok: true, output: helperMsg, provider: 'codex' }),
  }), env);
  assert.equal(rej.status, 409);
  assert.equal((await rej.json()).invalid_success, true);
  assert.equal((await env._state.jobStatus('f1-srv-1')).status, 'running');

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      CREATE TABLE jobs (idempotency_key TEXT PRIMARY KEY, status TEXT NOT NULL, result_json TEXT, last_error TEXT, provider TEXT);
      CREATE TRIGGER trg_no_false_success_update
      BEFORE UPDATE OF status, result_json, last_error, provider ON jobs
      WHEN NEW.status = 'succeeded' AND (
        NEW.result_json IS NULL OR TRIM(NEW.result_json) IN ('', '""', 'null') OR
        NEW.last_error IS NOT NULL OR NEW.provider IS NULL OR TRIM(NEW.provider) = '' OR
        NEW.result_json LIKE '%"approved":false%' OR
        LOWER(NEW.result_json) LIKE '%local execution helper exited%' OR
        LOWER(NEW.result_json) LIKE '%before node started%' OR
        LOWER(NEW.result_json) LIKE '%no command stderr was captured%' OR
        LOWER(NEW.result_json) LIKE '%createprocesswithlogonw failed%' OR
        LOWER(NEW.result_json) LIKE '%provisioning service is unavailable%'
      )
      BEGIN SELECT RAISE(ABORT, 'FALSE_SUCCESS_REJECTED'); END;
      INSERT INTO jobs VALUES ('j1', 'running', NULL, NULL, NULL);
    `);
    assert.throws(() => db.exec(`UPDATE jobs SET status='succeeded', result_json='${JSON.stringify(helperMsg)}', provider='codex' WHERE idempotency_key='j1'`), /FALSE_SUCCESS_REJECTED/);
  } finally {
    db.close();
  }
});

test('13. F2 /jobs/claim and SQLite exclude cloud-only targets from local daemon claims', async () => {
  const env = createMemoryBridgeEnv('RUNNING', 1);
  // PAUSE temporarily so workers-ai doesn't run on fake AI, enqueue cloud + local jobs, then resume RUNNING
  await env._state.setControlMode('PAUSED');
  for (const agent of ['workers-ai', 'gemini', 'antigravity-cloud', 'github-runner', 'chemeng-cloud']) {
    await callMcp(env, 'bridge_dispatch', { idempotency_key: `cloud-${agent}`, task: 'cloud work', target_agent: agent });
  }
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'local-codex-1', task: 'local work', target_agent: 'codex' });
  await env._state.setControlMode('RUNNING');

  // Explicitly asking /jobs/claim for workers-ai must return null
  const cloudAsk = await handleIngress(new Request('https://bridge.test/jobs/claim', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ target_agent: 'workers-ai' }),
  }), env);
  assert.equal(cloudAsk.status, 200);
  assert.equal((await cloudAsk.json()).job, null);

  // Generic local daemon /jobs/claim-next skips all 5 cloud targets and claims local-codex-1
  const claim1 = await (await handleIngress(new Request('https://bridge.test/jobs/claim-next', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: '{}',
  }), env)).json();
  assert.equal(claim1.job.idempotency_key, 'local-codex-1');

  // Second claim gets null (all 5 remaining queued jobs are cloud-only)
  const claim2 = await (await handleIngress(new Request('https://bridge.test/jobs/claim', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: '{}',
  }), env)).json();
  assert.equal(claim2.job, null);

  // Also verify exact SQL NOT IN predicate on SQLite
  const db = new DatabaseSync(':memory:');
  try {
    const cloudListSql = CLOUD_ONLY_TARGET_AGENTS.map(a => `'${a}'`).join(',');
    db.exec(`CREATE TABLE jobs (idempotency_key TEXT PRIMARY KEY, status TEXT, attempts INT, next_run_at INT, target_agent TEXT, updated_at INT);`);
    db.exec(`INSERT INTO jobs VALUES ('c1','queued',0,NULL,'workers-ai',1),('c2','queued',0,NULL,'gemini',2),('l1','queued',0,NULL,'auto',3);`);
    const picked = db.prepare(`SELECT idempotency_key FROM jobs WHERE (status='queued' OR (status='retry_wait' AND next_run_at<=10)) AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudListSql})) ORDER BY updated_at,idempotency_key LIMIT 1`).all();
    assert.deepEqual(picked.map(r => r.idempotency_key), ['l1']);
  } finally {
    db.close();
  }
});

test('14. bridge_audit_list MCP tool and GET /admin/audits paginate >5 audit_events cleanly', async () => {
  const env = createMemoryBridgeEnv('PAUSED', 1);
  for (let i = 1; i <= 12; i += 1) {
    await callMcp(env, 'bridge_dispatch', { idempotency_key: `aud-job-${i}`, task: `job ${i}`, target_agent: 'codex' });
  }
  await handleIngress(new Request('https://bridge.test/admin/purge-jobs', {
    method: 'POST',
    headers: { authorization: `Bearer ${MASTER_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'queued', prefix: 'aud-job-1' }),
  }), env);

  const unauthRest = await handleIngress(new Request('https://bridge.test/admin/audits?limit=5'), env);
  assert.equal(unauthRest.status, 401);

  const restPage1 = await handleIngress(new Request('https://bridge.test/admin/audits?limit=5&offset=0', {
    headers: { authorization: `Bearer ${MASTER_SECRET}` },
  }), env);
  assert.equal(restPage1.status, 200);
  const rp1 = await restPage1.json();
  assert.equal(rp1.total, 13);
  assert.equal(rp1.audits.length, 5);
  assert.equal(rp1.has_more, true);
  assert.equal(rp1.audits[0].event_type, 'admin_purge');

  const mcpPage2 = await callMcp(env, 'bridge_audit_list', { limit: 5, offset: 5 });
  assert.equal(mcpPage2.data.audits.length, 5);
  assert.equal(mcpPage2.data.total, 13);
  assert.equal(mcpPage2.data.has_more, true);

  const filtered = await callMcp(env, 'bridge_audit_list', { event_type: 'admin_purge', limit: 10, offset: 0 });
  assert.equal(filtered.data.total, 1);
  assert.equal(filtered.data.audits[0].event_type, 'admin_purge');
});

test('15. Proof B: is_terminal_failure classifies permanent failures directly to dead_letter and retains >400 up to 2048 sanitized chars', async () => {
  assert.equal(isTerminalFailure({ error: 'invalid_api_key: check credentials' }), true);
  assert.equal(isTerminalFailure({ error: 'temporary rate limit 429' }), false);
  assert.equal(isTerminalFailure({ error: 'custom fatal', terminal: true }), true);

  const env = createMemoryBridgeEnv('RUNNING', 1);
  await callMcp(env, 'bridge_dispatch', { idempotency_key: 'proof-b-1', task: 'run job', target_agent: 'codex' });
  const claim = await env._state.claimNextJob({ targetAgent: 'codex' });
  assert.equal(claim.attempts, 1);

  const longErr = `#< CLIXML\r\n<Objs Version="1.1.0.1"></Objs>CreateProcessWithLogonW failed: authentication_failed Bearer secret-tok-1234567890 ${'stackframe '.repeat(60)}`;
  const comp = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${BRIDGE_SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      idempotency_key: 'proof-b-1',
      ok: false,
      provider: 'codex',
      lease_token: claim.lease_token,
      error: longErr,
      error_details: { root_cause: 'CreateProcessWithLogonW failed', exit_code: 1, stderr_tail: longErr },
    }),
  }), env);
  assert.equal(comp.status, 200);
  const compJson = await comp.json();
  assert.equal(compJson.status, 'dead_letter');
  assert.equal(compJson.is_terminal_failure, true);

  const st = await env._state.jobStatus('proof-b-1');
  assert.equal(st.status, 'dead_letter');
  assert.ok(st.error.length > 400 && st.error.length <= 2048);
  assert.doesNotMatch(st.error, /CLIXML|secret-tok-1234567890/);
});
