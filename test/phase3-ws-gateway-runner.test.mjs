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

const { handleIngress } = await import('../src/ingress.mjs');
const { doProxyHeader } = await import('../src/ingress-helpers.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { executeGatewayTool, readBridgeSecret } = await import('../scripts/mcp-dynamic-gateway.mjs');
const {
  validateRunnerEnvironment,
  resolveHeartbeatCallbackSecret,
  resolveCloudCallbackSecret,
  resolveCloudCallbackHmacSecret,
  postBridgeHeartbeat,
  postBridgeResult,
  postBridgeCloudCallback,
} = await import('../deploy/cloud-runner-contract.mjs');
const { resolveBridgeMcpSecret, probeBridgeDaemonStatus } = await import('../scripts/self-heal.mjs');

function createWorkerState(env) {
  const db = new DatabaseSync(':memory:');
  const acceptedWebSockets = [];
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsRead: rows.length, rowsWritten: 0, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsRead: 0, rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    acceptWebSocket(ws, tags = []) { acceptedWebSockets.push({ ws, tags }); },
    setWebSocketAutoResponse() {},
    storage: {
      sql: { exec },
      transactionSync(fn) { return fn(); },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  const state = new BridgeState(ctx, env);
  return { state, acceptedWebSockets };
}

test('/ws/daemon forwards BRIDGE_INTERNAL_DO_TOKEN via doProxyHeader and reaches DO 101 WebSocket upgrade', async () => {
  const forwarded = [];
  const env = {
    SCOPED_TOKENS_STRICT: '1',
    BRIDGE_DAEMON_TOKEN: 'daemon-purpose-tok',
    BRIDGE_INTERNAL_DO_TOKEN: 'internal-do-tok',
    BRIDGE_STATE: {
      getByName: () => ({
        fetch: async (req) => {
          forwarded.push(req);
          return new Response('do-ws-reached', { status: 200 });
        },
      }),
    },
  };

  // Direct doProxyHeader contract: header-map form vs cloned Request form.
  assert.deepEqual(doProxyHeader(env), { authorization: 'Bearer internal-do-tok' });
  const wsKey = 'ws-fixture-key';
  const proto = `bridge-daemon-v1, bridge-daemon-auth.${Buffer.from('daemon-purpose-tok').toString('base64url')}`;
  const rawWsReq = new Request('https://bridge.test/ws/daemon', {
    method: 'GET',
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      authorization: 'Bearer daemon-purpose-tok',
      'sec-websocket-key': wsKey,
      'sec-websocket-version': '13',
      'sec-websocket-protocol': proto,
    },
  });
  const proxiedReq = doProxyHeader(env, rawWsReq);
  assert.equal(proxiedReq.headers.get('authorization'), 'Bearer internal-do-tok');
  assert.equal(proxiedReq.headers.get('upgrade'), 'websocket');
  assert.equal(proxiedReq.headers.get('sec-websocket-key'), wsKey);
  assert.equal(proxiedReq.headers.get('sec-websocket-version'), '13');
  assert.equal(proxiedReq.headers.get('sec-websocket-protocol'), proto);

  const res = await handleIngress(new Request('https://bridge.test/ws/daemon', {
    method: 'GET',
    headers: {
      upgrade: 'websocket',
      connection: 'Upgrade',
      'sec-websocket-key': wsKey,
      'sec-websocket-version': '13',
      'sec-websocket-protocol': proto,
    },
  }), env);
  assert.equal(res.status, 200);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].headers.get('authorization'), 'Bearer internal-do-tok');
  assert.equal(forwarded[0].headers.get('upgrade'), 'websocket');
  assert.equal(forwarded[0].headers.get('sec-websocket-key'), wsKey);
  assert.equal(forwarded[0].headers.get('sec-websocket-version'), '13');
  assert.equal(forwarded[0].headers.get('sec-websocket-protocol'), proto);

  // Also test bearer Authorization header on /ws/daemon: client daemon token must be overwritten by internal-do token.
  const resBearer = await handleIngress(new Request('https://bridge.test/ws/daemon', {
    method: 'GET',
    headers: {
      upgrade: 'websocket',
      authorization: 'Bearer daemon-purpose-tok',
      'sec-websocket-protocol': 'bridge-daemon-v1',
    },
  }), env);
  assert.equal(resBearer.status, 200);
  assert.equal(forwarded[1].headers.get('authorization'), 'Bearer internal-do-tok');

  // Verify BridgeState.fetch rejects unauth and raw daemon token with 401,
  // and upgrades forwarded[0] to exact HTTP 101 with WebSocketPair + ['daemon'] tag.
  const { state: realState, acceptedWebSockets } = createWorkerState(env);
  const directUnauthRes = await realState.fetch(new Request('https://do.test/ws/daemon', {
    headers: { upgrade: 'websocket' },
  }));
  assert.equal(directUnauthRes.status, 401);
  const directDaemonRes = await realState.fetch(new Request('https://do.test/ws/daemon', {
    headers: { upgrade: 'websocket', authorization: 'Bearer daemon-purpose-tok' },
  }));
  assert.equal(directDaemonRes.status, 401);
  assert.equal(acceptedWebSockets.length, 0);

  const clientSocket = { role: 'client-socket' };
  const serverAttachments = [];
  const serverSocket = { serializeAttachment(att) { serverAttachments.push(att); } };
  const prevPair = globalThis.WebSocketPair;
  const OrigResponse = globalThis.Response;
  globalThis.WebSocketPair = function FakeWebSocketPair() {
    return { 0: clientSocket, 1: serverSocket };
  };
  globalThis.Response = class WorkersResponseStub extends OrigResponse {
    constructor(body, init) {
      if (init?.status === 101) {
        return {
          status: 101,
          webSocket: init.webSocket,
          headers: new Headers(init.headers),
          body,
        };
      }
      return new OrigResponse(body, init);
    }
  };
  try {
    const upgradeRes = await realState.fetch(forwarded[0]);
    assert.equal(upgradeRes.status, 101);
    assert.equal(upgradeRes.webSocket, clientSocket);
    assert.equal(upgradeRes.headers.get('sec-websocket-protocol'), 'bridge-daemon-v1');
    assert.equal(acceptedWebSockets.length, 1);
    assert.equal(acceptedWebSockets[0].ws, serverSocket);
    assert.deepEqual(acceptedWebSockets[0].tags, ['daemon']);
    assert.equal(serverAttachments.length, 1);
    assert.equal(serverAttachments[0].role, 'daemon');
  } finally {
    globalThis.WebSocketPair = prevPair;
    globalThis.Response = OrigResponse;
  }
});

test('mcp-dynamic-gateway enforces N133 BRIDGE_INTERNAL_MCP_TOKEN priority without BRIDGE_MASTER_TOKEN unless opted in', async () => {
  assert.equal(await readBridgeSecret({
    env: { BRIDGE_INTERNAL_MCP_TOKEN: 'mcp-tok', BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'mcp-tok');

  // N133: without explicit opt-in, BRIDGE_MASTER_TOKEN must never be used; BRIDGE_DAEMON_TOKEN wins.
  assert.equal(await readBridgeSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'daemon-tok');

  assert.equal(await readBridgeSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  }), 'legacy-daemon-secret');

  // Explicit opt-in allows BRIDGE_MASTER_TOKEN only when scoped MCP/daemon tokens are absent.
  assert.equal(await readBridgeSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_GATEWAY_ALLOW_CONTROL: '1', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'master-tok');

  const dpapiOrder = [];
  const fromDpapi = await readBridgeSecret({
    env: { BRIDGE_AUTO_DPAPI: '1' },
    platform: 'linux',
    readVaultSecretImpl: (name) => {
      dpapiOrder.push(name);
      if (name === 'BRIDGE_INTERNAL_MCP_TOKEN') return 'dpapi-mcp-tok';
      throw new Error('missing');
    },
    readDaemonSecretImpl: () => { throw new Error('must not fall back when DPAPI resolved'); },
  });
  assert.equal(fromDpapi, 'dpapi-mcp-tok');
  assert.deepEqual(dpapiOrder, ['BRIDGE_INTERNAL_MCP_TOKEN']);

  const dpapiNoMasterOrder = [];
  const fromDpapiFallback = await readBridgeSecret({
    env: { BRIDGE_AUTO_DPAPI: '1' },
    platform: 'linux',
    readVaultSecretImpl: (name) => {
      dpapiNoMasterOrder.push(name);
      if (name === 'BRIDGE_MASTER_TOKEN') return 'dpapi-master-should-be-skipped';
      throw new Error('missing');
    },
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  });
  assert.equal(fromDpapiFallback, 'legacy-daemon-secret');
  assert.deepEqual(dpapiNoMasterOrder, ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_DAEMON_TOKEN']);

  let seenAuth = '';
  const statusResult = await executeGatewayTool('bridge_status', {}, {
    env: { BRIDGE_INTERNAL_MCP_TOKEN: 'mcp-strict-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    endpoint: 'https://localhost',
    fetch: async (_url, init) => {
      seenAuth = init.headers.authorization;
      return Response.json({
        result: { content: [{ type: 'text', text: JSON.stringify({ control_mode: 'RUNNING', daemons_connected: 1 }) }], isError: false },
      });
    },
  });
  assert.equal(seenAuth, 'Bearer mcp-strict-tok');
  assert.equal(statusResult.control_mode, 'RUNNING');
});

test('cloud-runner-contract separates heartbeat/complete (BRIDGE_JOB_CALLBACK_TOKEN) from /jobs/cloud-callback (CLOUD_CALLBACK_SECRET + HMAC)', async () => {
  const distinctEnv = {
    BRIDGE_JOB_CALLBACK_TOKEN: 'job-cb-tok-distinct',
    CLOUD_CALLBACK_SECRET: 'cloud-cb-tok-distinct',
    CF_HMAC_SECRET: 'hmac-fallback-tok',
    CF_WEBHOOK_SHARED_SECRET: 'legacy-tok',
  };
  assert.equal(resolveHeartbeatCallbackSecret(distinctEnv), 'job-cb-tok-distinct');
  assert.equal(resolveCloudCallbackSecret(distinctEnv), 'cloud-cb-tok-distinct');
  assert.equal(resolveCloudCallbackHmacSecret(distinctEnv), 'cloud-cb-tok-distinct');

  // Never cross-fallback between BRIDGE_JOB_CALLBACK_TOKEN and CLOUD_CALLBACK_SECRET.
  assert.equal(resolveHeartbeatCallbackSecret({ CLOUD_CALLBACK_SECRET: 'cloud-only' }), '');
  assert.equal(resolveCloudCallbackSecret({ BRIDGE_JOB_CALLBACK_TOKEN: 'job-only' }), '');

  // Legacy CF_WEBHOOK_SHARED_SECRET fallback applies only when the dedicated secret is unset.
  assert.equal(resolveHeartbeatCallbackSecret({ CLOUD_CALLBACK_SECRET: 'cloud-only', CF_WEBHOOK_SHARED_SECRET: 'legacy-tok' }), 'legacy-tok');
  assert.equal(resolveCloudCallbackSecret({ BRIDGE_JOB_CALLBACK_TOKEN: 'job-only', CF_WEBHOOK_SHARED_SECRET: 'legacy-tok' }), 'legacy-tok');
  assert.equal(resolveCloudCallbackHmacSecret({ CF_HMAC_SECRET: 'hmac-fallback-tok' }), 'hmac-fallback-tok');

  const base = {
    TARGET_AGENT: 'chemeng-cloud',
    TASK_TEXT: 'fixture',
    GITHUB_EVENT_NAME: 'repository_dispatch',
    JOB_KEY: 'job-1',
    LEASE_TOKEN: '1',
  };
  assert.deepEqual(
    validateRunnerEnvironment({ ...base, BRIDGE_JOB_CALLBACK_TOKEN: 'job-cb-tok', CLOUD_CALLBACK_SECRET: 'cloud-cb-tok' }),
    { target: 'chemeng-cloud', bridgeJob: true },
  );
  assert.throws(
    () => validateRunnerEnvironment({ ...base, BRIDGE_JOB_CALLBACK_TOKEN: 'bad-م-tok' }),
    (err) => /ASCII bearer/.test(err.message) && !err.message.includes('bad-م-tok'),
  );

  const workflow = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  assert.match(workflow, /BRIDGE_JOB_CALLBACK_TOKEN:\s*\$\{\{\s*secrets\.BRIDGE_JOB_CALLBACK_TOKEN\s*\}\}/);
  assert.match(workflow, /CLOUD_CALLBACK_SECRET:\s*\$\{\{\s*secrets\.CLOUD_CALLBACK_SECRET\s*\}\}/);
  assert.match(workflow, /CF_HMAC_SECRET:\s*\$\{\{\s*secrets\.CF_HMAC_SECRET\s*\}\}/);
  assert.match(workflow, /resolveHeartbeatCallbackSecret/);
  assert.match(workflow, /resolveCloudCallbackSecret/);
  assert.match(workflow, /postBridgeCloudCallback/);

  // Integration check against real handleIngress with distinct tokens + SCOPED_TOKENS_STRICT=1.
  const ingressEnv = {
    SCOPED_TOKENS_STRICT: '1',
    BRIDGE_DAEMON_TOKEN: 'daemon-tok-distinct',
    BRIDGE_JOB_CALLBACK_TOKEN: 'job-cb-tok-distinct',
    BRIDGE_INTERNAL_DO_TOKEN: 'internal-do-tok',
    BRIDGE_INTERNAL_MCP_TOKEN: 'internal-mcp-tok',
    BRIDGE_MESH_RELAY_TOKEN: 'mesh-relay-tok',
    BRIDGE_MASTER_TOKEN: 'master-tok-distinct',
    OPENCLAW_API_TOKEN: 'openclaw-tok-distinct',
    CLOUD_CALLBACK_SECRET: 'cloud-cb-tok-distinct',
    CF_HMAC_SECRET: 'hmac-fallback-tok',
  };
  const { state: realState } = createWorkerState(ingressEnv);
  realState.setControlMode('RUNNING');
  await realState.dispatchEvent('runner-sep-job-1', 'test', { task: 'ping' }, { mode: 'router', task: 'ping' });
  const claimed = realState.claimNextJob();
  assert.ok(claimed?.lease_token >= 1);
  ingressEnv.BRIDGE_STATE = { getByName: () => realState };

  const request = (url, init) => handleIngress(new Request(url, init), ingressEnv);

  // Wrong token on /jobs/heartbeat fails 401; heartbeat secret succeeds.
  await assert.rejects(
    postBridgeHeartbeat(
      { job_id: 'runner-sep-job-1', lease_token: claimed.lease_token, extend_seconds: 180 },
      { secret: resolveCloudCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
    ),
    /heartbeat HTTP 401/,
  );
  const hbOk = await postBridgeHeartbeat(
    { job_id: 'runner-sep-job-1', lease_token: claimed.lease_token, extend_seconds: 180 },
    { secret: resolveHeartbeatCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
  );
  assert.equal(hbOk.ok, true);

  // Wrong token on /jobs/complete fails 401; BRIDGE_JOB_CALLBACK_TOKEN succeeds.
  await assert.rejects(
    postBridgeResult(
      { idempotency_key: 'runner-sep-job-1', lease_token: claimed.lease_token, ok: true, output: 'done', provider: 'gemini' },
      { secret: resolveCloudCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
    ),
    /completion HTTP 401/,
  );
  const completeOk = await postBridgeResult(
    { idempotency_key: 'runner-sep-job-1', lease_token: claimed.lease_token, ok: true, output: 'done', provider: 'gemini' },
    { secret: resolveHeartbeatCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
  );
  assert.equal(completeOk.updated, true);

  // Now test /jobs/cloud-callback: BRIDGE_JOB_CALLBACK_TOKEN fails 401, CLOUD_CALLBACK_SECRET succeeds, and HMAC fallback succeeds.
  await realState.dispatchEvent('runner-sep-job-2', 'test', { task: 'ping2' }, { mode: 'router', task: 'ping2' });
  const claimed2 = realState.claimNextJob();
  await assert.rejects(
    postBridgeCloudCallback(
      { idempotency_key: 'runner-sep-job-2', lease_token: claimed2.lease_token, ok: true, output: 'cb-done', provider: 'gemini' },
      { secret: resolveHeartbeatCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
    ),
    /cloud-callback HTTP 401/,
  );
  const cbOk = await postBridgeCloudCallback(
    { idempotency_key: 'runner-sep-job-2', lease_token: claimed2.lease_token, ok: true, output: 'cb-done', provider: 'gemini' },
    { secret: resolveCloudCallbackSecret(ingressEnv), endpoint: 'https://bridge.test', request, attempts: 1 },
  );
  assert.equal(cbOk.updated, true);

  // HMAC-only fallback on /jobs/cloud-callback (no Bearer, signed with CF_HMAC_SECRET when CLOUD_CALLBACK_SECRET is unset on server).
  const hmacOnlyEnv = { ...ingressEnv, CLOUD_CALLBACK_SECRET: undefined };
  const { state: hmacState } = createWorkerState(hmacOnlyEnv);
  hmacState.setControlMode('RUNNING');
  await hmacState.dispatchEvent('runner-sep-job-3', 'test', { task: 'ping3' }, { mode: 'router', task: 'ping3' });
  const claimed3 = hmacState.claimNextJob();
  hmacOnlyEnv.BRIDGE_STATE = { getByName: () => hmacState };
  const cbHmacOk = await postBridgeCloudCallback(
    { idempotency_key: 'runner-sep-job-3', lease_token: claimed3.lease_token, ok: true, output: 'hmac-done', provider: 'gemini' },
    {
      secret: '',
      hmacSecret: resolveCloudCallbackHmacSecret({ CF_HMAC_SECRET: 'hmac-fallback-tok' }),
      endpoint: 'https://bridge.test',
      request: (url, init) => handleIngress(new Request(url, init), hmacOnlyEnv),
      attempts: 1,
    },
  );
  assert.equal(cbHmacOk.updated, true);
});

test('self-heal enforces N133 BRIDGE_INTERNAL_MCP_TOKEN priority without BRIDGE_MASTER_TOKEN unless opted in', async () => {
  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_INTERNAL_MCP_TOKEN: 'mcp-tok', BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => { throw new Error('must not fall back when env scoped token set'); },
  }), 'mcp-tok');

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'daemon-tok');

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  }), 'legacy-daemon-secret');

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_ALLOW_MASTER_MCP: '1', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'master-tok');

  const vaultOrder = [];
  assert.equal(resolveBridgeMcpSecret({
    env: {},
    platform: 'win32',
    readVaultSecretImpl: (name) => {
      vaultOrder.push(name);
      if (name === 'BRIDGE_MASTER_TOKEN') return 'dpapi-master-should-be-skipped';
      throw new Error('missing');
    },
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  }), 'legacy-daemon-secret');
  assert.deepEqual(vaultOrder, ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_DAEMON_TOKEN']);

  let seenAuth = '';
  const probe = await probeBridgeDaemonStatus({
    platform: 'win32',
    env: { BRIDGE_WORKER_URL: 'https://bridge.example.test' },
    readVaultSecretImpl: (name) => {
      if (name === 'BRIDGE_INTERNAL_MCP_TOKEN') return 'dpapi-mcp-tok';
      throw new Error('missing');
    },
    readDaemonSecretImpl: () => { throw new Error('BRIDGE_DAEMON_SECRET unavailable'); },
    fetchImpl: async (_url, init) => {
      seenAuth = init.headers.authorization;
      return Response.json({
        result: { content: [{ type: 'text', text: JSON.stringify({ control_mode: 'RUNNING', daemons_connected: 1 }) }] },
      });
    },
  });
  assert.equal(seenAuth, 'Bearer dpapi-mcp-tok');
  assert.deepEqual(probe, { ok: true, status: { daemons_connected: 1, control_mode: 'RUNNING' } });
});
