import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { handleMcpRequest } from '../src/mcp.mjs';
import { sha256Hex } from '../src/oauth-mcp.mjs';

// OMEGA-14 N125 [P2]: the six former daemonOrMasterAuthorized ingress
// routes are the external operator surface. Consistent with N110 /
// OpenClaw tightening (e548730), the daemon/internal shared secret is
// never an external API credential: BRIDGE_MASTER_TOKEN alone is
// accepted there, and the shared secret alone remains the credential
// for the daemon surface (/status trimmed view, F16).
// OMEGA-14 N127 [P3]: bridge_chat_post harness identity is derived
// from the authenticated credential where it carries one (OAuth
// client_id); args.harness is ignored for OAuth writers. Static
// shared-secret writers share one credential with no per-harness
// identity, so their claimed name stays self-asserted but is
// restricted to the known-harness allowlist (documented residual).

const SHARED = 'n125-shared-fixture';
const MASTER = 'n125-master-fixture';

function ingressEnv(overrides = {}) {
  const doStub = {
    fetch: async request => Response.json({ ok: true, path: new URL(request.url).pathname }),
    status: async () => ({ ok: true, telegram_users: [{ user_id: 'u1' }] }),
  };
  return {
    CF_WEBHOOK_SHARED_SECRET: SHARED,
    BRIDGE_MASTER_TOKEN: MASTER,
    BRIDGE_STATE: { getByName: () => doStub },
    ...overrides,
  };
}

const OPERATOR_ROUTES = [
  ['GET', '/chat/sync'],
  ['POST', '/chat/sync'],
  ['GET', '/analytics/report'],
  ['GET', '/clients/profile?user_id=u1'],
  ['POST', '/clients/profile'],
  ['GET', '/clients/plans'],
  ['POST', '/clients/plans'],
  ['GET', '/provider-health'],
  ['POST', '/provider-health'],
  ['GET', '/analytics/users'],
  ['GET', '/analytics/users/u1'],
  ['GET', '/analytics/preferences?user_id=u1'],
  ['POST', '/analytics/preferences'],
  ['GET', '/analytics/recommendations?user_id=u1'],
  ['POST', '/analytics/cross-channel'],
];

function routeRequest(method, path, token) {
  return new Request(`https://bridge.test${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { body: JSON.stringify({ user_id: 'u1', message: 'hi', harness: 'codex' }) } : {}),
  });
}

test('N125: shared secret is rejected and master token accepted on all six operator routes', async () => {
  const env = ingressEnv();
  for (const [method, path] of OPERATOR_ROUTES) {
    assert.equal((await handleIngress(routeRequest(method, path, SHARED), env)).status, 401, `${method} ${path} must reject the shared secret`);
    assert.equal((await handleIngress(routeRequest(method, path, null), env)).status, 401, `${method} ${path} must reject no credential`);
    assert.equal((await handleIngress(routeRequest(method, path, 'wrong-fixture'), env)).status, 401, `${method} ${path} must reject a wrong credential`);
    const masterRes = await handleIngress(routeRequest(method, path, MASTER), env);
    assert.notEqual(masterRes.status, 401, `${method} ${path} must accept the master token`);
  }
});

test('N125: no fallback to the shared secret when the master token is unconfigured', async () => {
  const env = ingressEnv({ BRIDGE_MASTER_TOKEN: undefined });
  for (const [method, path] of OPERATOR_ROUTES) {
    assert.equal((await handleIngress(routeRequest(method, path, SHARED), env)).status, 401, `${method} ${path} must fail closed without a master token`);
  }
});

test('N125+F16: daemon /status is a trimmed operational subset (master does not unlock it)', async () => {
  const env = ingressEnv();
  const sharedStatus = await (await handleIngress(routeRequest('GET', '/status', SHARED), env)).json();
  assert.equal(sharedStatus.telegram_users, undefined, 'F16: daemon /status must not carry full dashboard fields');
  assert.equal(sharedStatus.recent_audits, undefined);
  assert.equal(sharedStatus.email, undefined);
  const masterStatus = await (await handleIngress(routeRequest('GET', '/status', MASTER), env)).json();
  assert.equal(masterStatus.telegram_users, undefined, 'master token must not unlock the daemon /status view (N121 trim applies)');
});

function mcpFixture() {
  const calls = [];
  const oauthTokens = new Map();
  const state = {
    status: async () => ({ control_mode: 'RUNNING' }),
    verifyOAuthToken: async hash => oauthTokens.has(hash)
      ? { valid: true, scope: 'mcp:read mcp:write', audience: 'https://bridge.test/mcp', client_id: oauthTokens.get(hash) }
      : { valid: false },
    fetch: async request => {
      const body = request.method === 'POST' ? await request.json() : undefined;
      calls.push({ path: new URL(request.url).pathname, body });
      return Response.json({ ok: true, path: new URL(request.url).pathname, body });
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: SHARED, BRIDGE_STATE: { getByName: () => state } };
  return { calls, env, oauthTokens };
}

async function chatPost(env, args, token = SHARED) {
  const request = new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_chat_post', arguments: args } }),
  });
  const response = await handleMcpRequest({
    request, env,
    state: () => env.BRIDGE_STATE.getByName('project'),
    readJsonBounded: async req => ({ ok: true, data: await req.json() }),
    validateTaskSize: () => {}, resolveValidMode: () => 'router',
    extractCommandPrefix: () => null, validateReplyTarget: () => null, validateTargetAgent: () => null,
  });
  const json = await response.json();
  return json.result?.content ? JSON.parse(json.result.content[0].text) : json;
}

test('N127: OAuth chat writer cannot spoof harness; identity derives from client_id', async () => {
  const f = mcpFixture();
  const token = 'ab_oauth_n127_fixture';
  f.oauthTokens.set(await sha256Hex(token), 'cgpt_fixture-client');
  const res = await chatPost(f.env, { message: 'hello', harness: 'antigravity' }, token);
  assert.equal(res.body.harness, 'oauth:cgpt_fixture-client');
  assert.equal(f.calls.at(-1).body.harness, 'oauth:cgpt_fixture-client');
});

test('N127: static writer claimed harness is allowlist-restricted (residual: self-asserted within allowlist)', async () => {
  const f = mcpFixture();
  assert.equal((await chatPost(f.env, { message: 'hi', harness: 'antigravity' })).body.harness, 'antigravity');
  assert.equal((await chatPost(f.env, { message: 'hi', harness: 'Khaled' })).body.harness, 'mcp-client');
  assert.equal((await chatPost(f.env, { message: 'hi', harness: 'oauth:cgpt_fixture-client' })).body.harness, 'mcp-client');
  assert.equal((await chatPost(f.env, { message: 'hi' })).body.harness, 'mcp-client');
});
