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
const { BridgeState } = await import('../src/worker.mjs');
const { executeGatewayTool, readBridgeSecret } = await import('../scripts/mcp-dynamic-gateway.mjs');
const { validateRunnerEnvironment, resolveRunnerCallbackSecret } = await import('../deploy/cloud-runner-contract.mjs');
const { resolveBridgeMcpSecret, probeBridgeDaemonStatus } = await import('../scripts/self-heal.mjs');

function createWorkerState(env) {
  const db = new DatabaseSync(':memory:');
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
    acceptWebSocket() {},
    setWebSocketAutoResponse() {},
    storage: {
      sql: { exec },
      transactionSync(fn) { return fn(); },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
  };
  return new BridgeState(ctx, env);
}

test('/ws/daemon forwards BRIDGE_INTERNAL_DO_TOKEN via proxyHeaders while preserving WebSocket headers', async () => {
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
  const wsKey = 'ws-fixture-key';
  const proto = `bridge-daemon-v1, bridge-daemon-auth.${Buffer.from('daemon-purpose-tok').toString('base64url')}`;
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

  // Verify BridgeState.fetch accepts the forwarded internal-do token (reaches WebSocketPair, not 401)
  // while rejecting the raw daemon token directly with 401.
  const realState = createWorkerState(env);
  const directDaemonRes = await realState.fetch(new Request('https://do.test/ws/daemon', {
    headers: { upgrade: 'websocket', authorization: 'Bearer daemon-purpose-tok' },
  }));
  assert.equal(directDaemonRes.status, 401);

  const prevPair = globalThis.WebSocketPair;
  globalThis.WebSocketPair = function FakeWebSocketPair() {
    return { 0: { client: true }, 1: { serializeAttachment() {} } };
  };
  const origResponse = globalThis.Response;
  // Verify BridgeState.fetch passes internalAuth with forwarded[0] (Node Response rejects status 101,
  // which proves internalAuth succeeded and execution reached line 1190 WebSocket upgrade response).
  try {
    await assert.rejects(
      () => realState.fetch(forwarded[0]),
      (err) => err instanceof RangeError || err?.status === undefined,
    );
  } finally {
    globalThis.WebSocketPair = prevPair;
    globalThis.Response = origResponse;
  }
});

test('mcp-dynamic-gateway resolves scoped MCP/master/daemon tokens before BRIDGE_DAEMON_SECRET', async () => {
  assert.equal(await readBridgeSecret({
    env: { BRIDGE_INTERNAL_MCP_TOKEN: 'mcp-tok', BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'mcp-tok');

  assert.equal(await readBridgeSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'master-tok');

  assert.equal(await readBridgeSecret({
    env: { BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'daemon-tok');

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

  const fallbackResult = await readBridgeSecret({
    env: { BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  });
  assert.equal(fallbackResult, 'legacy-daemon-secret');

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

test('cloud-runner-contract and workflow prefer BRIDGE_JOB_CALLBACK_TOKEN with fallback', () => {
  assert.equal(resolveRunnerCallbackSecret({
    BRIDGE_JOB_CALLBACK_TOKEN: 'job-cb-tok',
    CLOUD_CALLBACK_SECRET: 'cloud-cb-tok',
    CF_WEBHOOK_SHARED_SECRET: 'legacy-tok',
  }), 'job-cb-tok');
  assert.equal(resolveRunnerCallbackSecret({
    CLOUD_CALLBACK_SECRET: 'cloud-cb-tok',
    CF_WEBHOOK_SHARED_SECRET: 'legacy-tok',
  }), 'cloud-cb-tok');
  assert.equal(resolveRunnerCallbackSecret({
    CF_WEBHOOK_SHARED_SECRET: 'legacy-tok',
  }), 'legacy-tok');

  const base = {
    TARGET_AGENT: 'chemeng-cloud',
    TASK_TEXT: 'fixture',
    GITHUB_EVENT_NAME: 'repository_dispatch',
    JOB_KEY: 'job-1',
    LEASE_TOKEN: '1',
  };
  assert.deepEqual(
    validateRunnerEnvironment({ ...base, BRIDGE_JOB_CALLBACK_TOKEN: 'job-cb-tok' }),
    { target: 'chemeng-cloud', bridgeJob: true },
  );
  assert.throws(
    () => validateRunnerEnvironment({ ...base, BRIDGE_JOB_CALLBACK_TOKEN: 'bad-م-tok' }),
    (err) => /ASCII bearer/.test(err.message) && !err.message.includes('bad-م-tok'),
  );

  const workflow = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  assert.match(workflow, /BRIDGE_JOB_CALLBACK_TOKEN:\s*\$\{\{\s*secrets\.BRIDGE_JOB_CALLBACK_TOKEN\s*\}\}/);
  assert.match(workflow, /CLOUD_CALLBACK_SECRET:\s*\$\{\{\s*secrets\.CLOUD_CALLBACK_SECRET\s*\}\}/);
  assert.match(workflow, /resolveRunnerCallbackSecret/);
});

test('self-heal resolves scoped MCP/master/daemon tokens before BRIDGE_DAEMON_SECRET', async () => {
  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_INTERNAL_MCP_TOKEN: 'mcp-tok', BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => { throw new Error('must not fall back when env scoped token set'); },
  }), 'mcp-tok');

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_MASTER_TOKEN: 'master-tok', BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'master-tok');

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_DAEMON_TOKEN: 'daemon-tok', BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
  }), 'daemon-tok');

  const vaultOrder = [];
  assert.equal(resolveBridgeMcpSecret({
    env: {},
    platform: 'win32',
    readVaultSecretImpl: (name) => {
      vaultOrder.push(name);
      if (name === 'BRIDGE_MASTER_TOKEN') return 'dpapi-master-tok';
      throw new Error('missing');
    },
    readDaemonSecretImpl: () => { throw new Error('must not fall back when DPAPI scoped token resolved'); },
  }), 'dpapi-master-tok');
  assert.deepEqual(vaultOrder, ['BRIDGE_INTERNAL_MCP_TOKEN', 'BRIDGE_MASTER_TOKEN']);

  assert.equal(resolveBridgeMcpSecret({
    env: { BRIDGE_AUTO_DPAPI: '0' },
    platform: 'linux',
    readDaemonSecretImpl: () => 'legacy-daemon-secret',
  }), 'legacy-daemon-secret');

  let seenAuth = '';
  const probe = await probeBridgeDaemonStatus({
    platform: 'win32',
    env: {},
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
