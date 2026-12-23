import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { resolveWorkspaceDoName, checkWorkspaceBinding, normalizeWorkspaceId } from '../src/sync-catchup.mjs';
import { handleMcpRequest } from '../src/mcp.mjs';
import { handleOAuthRequest, sha256Hex, verifyBearerOrOAuthToken } from '../src/oauth-mcp.mjs';
import {
  MESH_ENVELOPE_TTL_MS,
  buildMeshEnvelope,
  evaluateMeshConsensus,
  mergeMeshEnvelopes,
  relayMeshEnvelope,
  verifyMeshEnvelope,
} from '../src/mesh-consensus.mjs';
import { evaluateMultiConsensus } from '../src/dual-consensus.mjs';
import { resolveTelegramCommandPlane } from '../src/telegram-command-plane.mjs';
import {
  exportClientPrivacyData as exportPrivacyStore,
  pruneExpiredReminders,
} from '../src/client-privacy-store.mjs';
import {
  exportClientPrivacyData as exportPrivacyMaint,
} from '../src/worker-quota-maintenance.mjs';

const MESH_ENV = {
  MESH_CONSENSUS_ENABLED: '1',
  MESH_MUSE_SIGNING_SECRET: 'muse-test-secret-alpha-01',
  MESH_INSTINCT_SIGNING_SECRET: 'instinct-test-secret-beta-02',
  MESH_DOT_SIGNING_SECRET: 'dot-test-secret-gamma-03',
  MESH_CHATGPT_SIGNING_SECRET: 'chatgpt-test-secret-delta-04',
};

function makeSqlShim(db) {
  return {
    exec(query, ...params) {
      const stmt = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) {
        const rows = stmt.all(...params);
        return { toArray: () => rows, rowsWritten: 0 };
      }
      const res = stmt.run(...params);
      return { toArray: () => [], rowsWritten: Number(res.changes || 0), changes: Number(res.changes || 0) };
    },
  };
}

function makeMcpArgs(req, env, doState) {
  return {
    request: req,
    env,
    state: () => doState,
    readJsonBounded: async r => {
      try {
        return { ok: true, data: await r.json() };
      } catch {
        return { ok: false, status: 400, error: 'Invalid JSON' };
      }
    },
    validateTaskSize: t => { if (typeof t !== 'string' || !t.trim()) throw new Error('task required'); },
    resolveValidMode: m => m || 'router',
    extractCommandPrefix: () => '',
    validateReplyTarget: v => v,
    validateTargetAgent: v => v,
  };
}

function makeFakeDo(overrides = {}) {
  return {
    status: async () => ({ control_mode: 'RUNNING', jobs: {}, dead_letter: 0, daemons_connected: 0 }),
    controlMode: async () => 'RUNNING',
    setControlMode: async m => ({ mode: m }),
    dispatchEvent: async () => ({ ok: true, queued: true }),
    routeEmail: async () => ({ leased: true }),
    releaseEmail: async () => ({ released: true }),
    listJobs: async () => ({ jobs: [], total: 0, limit: 50, offset: 0, has_more: false }),
    listAudits: async () => ({ audits: [], total: 0, limit: 50, offset: 0, has_more: false }),
    fetch: async () => Response.json({ messages: [], next_since_seq: 0, has_more: false }),
    verifyOAuthToken: () => ({ valid: false }),
    recordSecurityEvent: async () => {},
    ...overrides,
  };
}

test('SEC-01: OAuth and token workspace binding rejects mismatched X-Bridge-Workspace with 403', async () => {
  const oauthToken = 'ab_oauth_ws_bound_token_12345';
  const tokenHash = await sha256Hex(oauthToken);
  const seenNames = [];
  const fakeDo = makeFakeDo({
    verifyOAuthToken: h => (h === tokenHash
      ? { valid: true, client_id: 'cli-a', scope: 'mcp:read mcp:private mcp:write', audience: 'https://bridge.test/mcp', workspace: 'alpha' }
      : { valid: false }),
  });
  const env = {
    OAUTH_ISSUER: 'https://bridge.test',
    BRIDGE_MULTI_WORKSPACE: '1',
    BRIDGE_STATE: {
      getByName(name) { seenNames.push(name); return fakeDo; },
    },
  };

  // Mismatched header -> 403 workspace_mismatch
  const mismatchReq = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${oauthToken}`, 'x-bridge-workspace': 'beta', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_chat_read', arguments: {} } }),
  });
  const authVerdict = await verifyBearerOrOAuthToken(mismatchReq, env, fakeDo, 'https://bridge.test/mcp');
  assert.equal(authVerdict.authorized, false);
  assert.equal(authVerdict.status, 403);
  assert.equal(authVerdict.error, 'workspace_mismatch');

  const res403 = await handleMcpRequest(makeMcpArgs(mismatchReq, env, fakeDo));
  assert.equal(res403.status, 403);
  assert.deepEqual(await res403.json(), { error: 'workspace_mismatch' });

  // Omitted header routes to bound workspace alpha
  const okReq = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${oauthToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bridge_chat_read', arguments: {} } }),
  });
  const res200 = await handleMcpRequest(makeMcpArgs(okReq, env, fakeDo));
  assert.equal(res200.status, 200);
  assert.deepEqual(seenNames, ['ws:alpha']);

  // Daemon workspace binding via env
  const daemonEnv = { ...env, BRIDGE_DAEMON_TOKEN: 'd-tok', BRIDGE_DAEMON_WORKSPACE: 'team-x' };
  const daemonBadReq = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer d-tok', 'x-bridge-workspace': 'team-y', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  });
  assert.equal((await handleMcpRequest(makeMcpArgs(daemonBadReq, daemonEnv, fakeDo))).status, 403);

  // Legacy single-workspace backward compatibility when BRIDGE_MULTI_WORKSPACE !== '1'
  const legacyEnv = { BRIDGE_MASTER_TOKEN: 'legacy-master', BRIDGE_STATE: { getByName: () => fakeDo } };
  const legacyReq = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer legacy-master', 'x-bridge-workspace': 'ignored', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
  });
  assert.equal((await handleMcpRequest(makeMcpArgs(legacyReq, legacyEnv, fakeDo))).status, 200);
  assert.equal(resolveWorkspaceDoName(legacyEnv, legacyReq), 'project');
  assert.equal(normalizeWorkspaceId('ws:team_1'), 'team_1');
  assert.equal(checkWorkspaceBinding(env, mismatchReq, 'alpha').ok, false);
  assert.equal(checkWorkspaceBinding(env, okReq, 'alpha').workspace, 'alpha');
});

test('SEC-02: evaluateMultiConsensus and evaluateMeshConsensus deduplicate participants and sort by ascending lamport', async () => {
  const sameAnswer = JSON.stringify({ answer: 'Pressure is 10 bar', confidence: 0.9, claims: ['10 bar'], uncertainties: [] });
  const museVote = { ok: true, structured: true, answer: 'Pressure is 10 bar', confidence: 0.9, claims: ['10 bar'], uncertainties: [] };
  const instinctVote = { ok: true, structured: true, answer: 'Pressure is 20 bar', confidence: 0.9, claims: ['20 bar'], uncertainties: [] };

  // Fake majority attempt via duplicate 'muse' must be deduplicated to ['muse', 'instinct']
  const multi = evaluateMultiConsensus({ muse: museVote, instinct: instinctVote }, ['muse', 'muse', 'instinct']);
  assert.equal(multi.agreed, false);
  assert.equal(multi.majority_needed, 2);

  // Mesh consensus: out-of-order lamport envelopes, first (lowest lamport) wins per agent
  const envLate = await buildMeshEnvelope({
    id: 'm-late', correlationId: 'sec02', kind: 'vote', from: 'muse', round: 1, lamport: 10,
    payload: { output: JSON.stringify({ answer: 'Late 99 bar', confidence: 0.95, claims: ['99 bar'], uncertainties: [] }) },
    env: MESH_ENV,
  });
  const envEarly = await buildMeshEnvelope({
    id: 'm-early', correlationId: 'sec02', kind: 'vote', from: 'muse', round: 1, lamport: 1,
    payload: { output: sameAnswer },
    env: MESH_ENV,
  });
  const envInstinct = await buildMeshEnvelope({
    id: 'i-early', correlationId: 'sec02', kind: 'vote', from: 'instinct', round: 1, lamport: 2,
    payload: { output: sameAnswer },
    env: MESH_ENV,
  });

  const res = evaluateMeshConsensus({
    envelopes: [envLate, envInstinct, envEarly],
    participants: ['muse', 'muse', 'instinct'],
    correlationId: 'sec02',
    round: 1,
  });
  assert.equal(res.decided, true);
  assert.equal(res.votes.muse.answer, 'Pressure is 10 bar');
  assert.deepEqual(res.duplicates, ['m-late']);
});

test('SEC-03 & SEC-11: verifyMeshEnvelope bounds TTL, rejects self-messages, and rejects non-integer or negative hops', async () => {
  const now = Date.now();
  const base = await buildMeshEnvelope({
    correlationId: 'sec03', kind: 'question', from: 'muse', to: 'instinct', lamport: 1, nowMs: now, env: MESH_ENV,
  });
  assert.equal((await verifyMeshEnvelope(base, MESH_ENV, { nowMs: now })).ok, true);

  // Excess TTL (> MESH_ENVELOPE_TTL_MS)
  const overTtl = { ...base, expires_at: base.created_at + MESH_ENVELOPE_TTL_MS + 1000 };
  assert.equal((await verifyMeshEnvelope(overTtl, MESH_ENV, { nowMs: now })).reason, 'invalid_ttl');

  // Inverted TTL (expires_at <= created_at)
  const invertedTtl = { ...base, expires_at: base.created_at };
  assert.equal((await verifyMeshEnvelope(invertedTtl, MESH_ENV, { nowMs: now })).reason, 'expired');
  const invertedFuture = { ...base, created_at: now + 5000, expires_at: now + 4000 };
  assert.equal((await verifyMeshEnvelope(invertedFuture, MESH_ENV, { nowMs: now })).reason, 'invalid_ttl');

  // Self-addressed envelope
  const selfEnv = { ...base, to: 'muse' };
  assert.equal((await verifyMeshEnvelope(selfEnv, MESH_ENV, { nowMs: now })).reason, 'self_addressed');

  // Non-integer and negative hop / max_hops
  for (const badHop of [1.5, '0', null, NaN, Infinity]) {
    const v = await verifyMeshEnvelope({ ...base, hop: badHop }, MESH_ENV, { nowMs: now });
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'invalid_hop_type');
    assert.equal(relayMeshEnvelope({ ...base, hop: badHop }, 'dot'), null);
  }
  for (const badMax of [1.5, '3', null, NaN]) {
    const v = await verifyMeshEnvelope({ ...base, max_hops: badMax }, MESH_ENV, { nowMs: now });
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'invalid_hop_type');
    assert.equal(relayMeshEnvelope({ ...base, max_hops: badMax }, 'dot'), null);
  }
  assert.equal((await verifyMeshEnvelope({ ...base, hop: -1 }, MESH_ENV, { nowMs: now })).reason, 'hop_budget');
  assert.equal(relayMeshEnvelope({ ...base, hop: -1 }, 'dot'), null);
});

test('SEC-04: /route is gated to owner only (EN and AR)', () => {
  const guestEn = resolveTelegramCommandPlane('/route summarize this doc', { isOwner: false, arabic: false, env: {} });
  assert.equal(guestEn.handled, true);
  assert.equal(guestEn.command, 'route');
  assert.match(guestEn.text, /owner-only/i);
  assert.equal(guestEn.plan, undefined);

  const guestAr = resolveTelegramCommandPlane('/route لخص هذا النص', { isOwner: false, arabic: true, env: {} });
  assert.equal(guestAr.handled, true);
  assert.equal(guestAr.command, 'route');
  assert.match(guestAr.text, /لمالك البوت فقط/);
  assert.equal(guestAr.plan, undefined);

  const ownerRes = resolveTelegramCommandPlane('/route summarize this doc', { isOwner: true, arabic: false, env: {} });
  assert.equal(ownerRes.handled, true);
  assert.equal(ownerRes.command, 'route');
  assert.ok(ownerRes.plan);
});

test('SEC-05 & SEC-06: CIMD cache isolates redirect URIs and /oauth/token rejects non-object JSON with 400', async () => {
  let fetches = 0;
  const cimdClientId = 'https://client.example/oauth/meta.json';
  const env = {
    OAUTH_ISSUER: 'https://bridge.test',
    CIMD_FETCH: async () => {
      fetches += 1;
      return new Response(JSON.stringify({
        client_id: cimdClientId,
        client_name: 'Demo',
        redirect_uris: ['https://client.example/cb-good'],
        token_endpoint_auth_method: 'none',
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  const fakeOAuthState = {
    getOAuthClient: async () => null,
    recordOAuthConsent: async () => {},
  };

  // Allowed redirect URI succeeds
  const reqGood = new Request(`https://bridge.test/oauth/authorize?client_id=${encodeURIComponent(cimdClientId)}&redirect_uri=${encodeURIComponent('https://client.example/cb-good')}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`);
  const resGood = await handleOAuthRequest(reqGood, env, () => fakeOAuthState);
  assert.equal(resGood.status, 200);

  // Different redirect URI must NOT be poisoned by cached good entry
  const reqBad = new Request(`https://bridge.test/oauth/authorize?client_id=${encodeURIComponent(cimdClientId)}&redirect_uri=${encodeURIComponent('https://evil.example/cb-bad')}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`);
  const resBad = await handleOAuthRequest(reqBad, env, () => fakeOAuthState);
  assert.equal(resBad.status, 400);
  const badJson = await resBad.json();
  assert.equal(badJson.error_code, 'cimd_redirect_uri_mismatch');
  assert.equal(fetches, 2);

  // SEC-06: non-object JSON bodies on /oauth/token and /oauth/revoke return 400 invalid_request
  for (const endpoint of ['/oauth/token', '/oauth/revoke']) {
    for (const rawBody of ['null', '[]', '123', '"str"', 'true']) {
      const req = new Request(`https://bridge.test${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: rawBody,
      });
      const res = await handleOAuthRequest(req, env, () => fakeOAuthState);
      assert.equal(res.status, 400, `${endpoint} body=${rawBody}`);
      const json = await res.json();
      assert.equal(json.error, 'invalid_request');
    }
  }
});

test('SEC-07: MCP callBridgeState redacts envSecrets(env) in DO responses', async () => {
  const secretVal = 'super-secret-value-xyz-987654';
  const fakeDo = makeFakeDo({
    fetch: async () => Response.json({ messages: [{ seq: 1, text: `leaked ${secretVal} here` }] }),
  });
  const env = {
    BRIDGE_MASTER_TOKEN: 'master-tok',
    SOME_API_KEY: secretVal,
    BRIDGE_STATE: { getByName: () => fakeDo },
  };
  const req = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer master-tok', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_chat_read', arguments: {} } }),
  });
  const res = await handleMcpRequest(makeMcpArgs(req, env, fakeDo));
  assert.equal(res.status, 200);
  const body = await res.json();
  const payloadText = body.result.content[0].text;
  assert.equal(payloadText.includes(secretVal), false);
});

test('SEC-08: MCP rejects side-effecting tool notifications and validates runtime inputs', async () => {
  let dispatched = 0;
  let posted = 0;
  let routed = 0;
  const fakeDo = makeFakeDo({
    dispatchEvent: async () => { dispatched += 1; return { ok: true }; },
    routeEmail: async () => { routed += 1; return { leased: true }; },
    fetch: async () => { posted += 1; return Response.json({ ok: true }); },
  });
  const env = { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_STATE: { getByName: () => fakeDo } };

  for (const [name, args] of [
    ['bridge_dispatch', { idempotency_key: 'k1', task: 'run' }],
    ['bridge_chat_post', { message: 'hi' }],
    ['bridge_email_route', {}],
    ['bridge_control', { mode: 'PAUSED' }],
    ['bridge_record_feedback', { feedback: { score: 1 } }],
  ]) {
    const req = new Request('https://bridge.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer master-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
    });
    const res = await handleMcpRequest(makeMcpArgs(req, env, fakeDo));
    assert.equal(res.status, 400, `${name} notification must be rejected`);
    const json = await res.json();
    assert.equal(json.error.code, -32600);
  }
  assert.equal(dispatched, 0);
  assert.equal(posted, 0);
  assert.equal(routed, 0);

  // Invalid runtime input types
  const invalidCases = [
    ['bridge_record_feedback', { feedback: 'not-an-object' }],
    ['bridge_control', { mode: 'DESTROY' }],
    ['bridge_jobs_list', { status: 'unknown' }],
    ['bridge_dispatch', { idempotency_key: 'k2', task: 'x', fallback: 'yes' }],
    ['search', { query: 123 }],
  ];
  for (const [name, args] of invalidCases) {
    const req = new Request('https://bridge.test/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer master-tok', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name, arguments: args } }),
    });
    const res = await handleMcpRequest(makeMcpArgs(req, env, fakeDo));
    const json = await res.json();
    assert.equal(json.result.isError, true, `${name} invalid args should error`);
  }

  // Invalid JSON-RPC id type rejected
  const badIdReq = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer master-tok', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: { bad: true }, method: 'tools/list' }),
  });
  assert.equal((await handleMcpRequest(makeMcpArgs(badIdReq, env, fakeDo))).status, 400);
});

test('SEC-09: mergeMeshEnvelopes verifies signatures before quarantine mutation when env is supplied', async () => {
  const now = Date.now();
  const valid = await buildMeshEnvelope({
    id: 'legit-1', correlationId: 'sec09', kind: 'vote', from: 'muse', round: 1, lamport: 1,
    payload: { output: 'ok' }, nowMs: now, env: MESH_ENV,
  });
  const forgedSameId = { ...valid, payload: { output: 'tampered' } };
  const forgedNewId = { ...valid, id: 'spam-1', signature: 'sha256=' + '0'.repeat(64) };

  const res = await mergeMeshEnvelopes([valid], [forgedSameId, forgedNewId], { env: MESH_ENV, nowMs: now });
  assert.deepEqual(res.quarantine, []);
  assert.deepEqual(res.conflicts, []);
  assert.equal(res.merged.length, 1);
  assert.equal(res.merged[0].id, 'legit-1');
  assert.equal(res.rejected.length, 2);
});

test('SEC-10 + A16 + I07 + A17: privacy export covers 4 extra tables, active reminders, read errors, and pruning', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE telegram_reminders (
      id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, text TEXT,
      due_at INTEGER, created_at INTEGER, is_guest INTEGER, status TEXT, fired_at INTEGER
    );
    CREATE TABLE telegram_user_events (
      id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, media_type TEXT, topics_json TEXT, created_at INTEGER
    );
    CREATE TABLE telegram_user_interests (
      user_id TEXT, chat_id TEXT, topic TEXT, category TEXT, score REAL, hit_count INTEGER, last_seen_at INTEGER
    );
    CREATE TABLE client_plans (
      id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, title TEXT, task_prompt TEXT,
      cadence_minutes INTEGER, next_run_at INTEGER, status TEXT, last_run_at INTEGER,
      last_summary TEXT, created_at INTEGER, updated_at INTEGER
    );
    CREATE TABLE sent_digests (
      id TEXT PRIMARY KEY, user_id TEXT, chat_id TEXT, topic TEXT, summary TEXT, sent_at INTEGER
    );
  `);
  const sql = makeSqlShim(db);
  const now = Date.now();

  // Seed 120 older fired reminders + 1 active pending reminder (A16)
  for (let i = 0; i < 120; i += 1) {
    db.prepare('INSERT INTO telegram_reminders VALUES(?,?,?,?,?,?,?,?,?)')
      .run(`old-${i}`, 'u1', 'c1', `fired-${i}`, now - 120_000 + i * 500, now - 121_000 + i * 500, 1, 'fired', now - 119_000 + i * 500);
  }
  db.prepare('INSERT INTO telegram_reminders VALUES(?,?,?,?,?,?,?,?,?)')
    .run('active-1', 'u1', 'c1', 'ACTIVE_LAST', now + 3_600_000, now, 1, 'pending', null);

  // Seed the 4 missing tables (SEC-10)
  db.prepare('INSERT INTO telegram_user_events VALUES(?,?,?,?,?,?)').run('ev1', 'u1', 'c1', 'text', '["chem"]', now);
  db.prepare('INSERT INTO telegram_user_interests VALUES(?,?,?,?,?,?,?)').run('u1', 'c1', 'distillation', 'tech', 0.8, 3, now);
  db.prepare('INSERT INTO client_plans VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('pl1', 'u1', 'c1', 'Plan', 'Prompt', 60, now + 60_000, 'active', null, null, now, now);
  db.prepare('INSERT INTO sent_digests VALUES(?,?,?,?,?,?)').run('dg1', 'u1', 'c1', 'chem', 'Summary', now);

  for (const [label, fn] of [['store', exportPrivacyStore], ['maint', exportPrivacyMaint]]) {
    const ex = fn(sql, 'u1', 'c1');
    assert.equal(ex.reminders.length, 121, `${label}: all 121 reminders exported`);
    assert.equal(ex.reminders[0].text, 'ACTIVE_LAST', `${label}: pending reminder sorted first`);
    assert.equal(ex.telegram_user_events.length, 1, label);
    assert.equal(ex.telegram_user_interests.length, 1, label);
    assert.equal(ex.client_plans.length, 1, label);
    assert.equal(ex.sent_digests.length, 1, label);

    // I07: read error returns explicit export_read_failed, never {}
    const brokenSql = {
      exec(q, ...p) {
        if (/FROM telegram_reminders/i.test(q) && /ORDER BY/i.test(q)) throw new Error('temporarily unavailable');
        return sql.exec(q, ...p);
      },
    };
    const errEx = fn(brokenSql, 'u1', 'c1');
    assert.equal(errEx.ok, false, label);
    assert.equal(errEx.error, 'export_read_failed', label);
    assert.ok(errEx.failed_tables.includes('telegram_reminders'), label);
  }

  // A17 helper: prune fired/cancelled/failed reminders > 30 days while keeping pending
  db.prepare('INSERT INTO telegram_reminders VALUES(?,?,?,?,?,?,?,?,?)')
    .run('cancelled-old', 'u1', 'c1', 'old cancel', now - 40 * 86_400_000, now - 40 * 86_400_000, 1, 'cancelled', now - 40 * 86_400_000);
  db.prepare('INSERT INTO telegram_reminders VALUES(?,?,?,?,?,?,?,?,?)')
    .run('failed-old', 'u1', 'c1', 'old fail', now - 40 * 86_400_000, now - 40 * 86_400_000, 1, 'failed', now - 40 * 86_400_000);
  const pruned = pruneExpiredReminders(sql, { now: now + 40 * 86_400_000, retentionDays: 30 });
  assert.equal(pruned, 122);
  const remaining = db.prepare('SELECT id, status FROM telegram_reminders').all();
  assert.deepEqual(remaining.map(r => r.id), ['active-1']);
});
