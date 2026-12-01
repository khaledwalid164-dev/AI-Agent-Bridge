import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { sha256Base64Url, sha256Hex } from '../src/oauth-mcp.mjs';

const origin = 'https://bridge.test';
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ownerPin = 'test-owner-pin';

function fixture() {
  const clients = new Map();
  const codes = new Map();
  const tokens = new Map();
  const jobs = new Map();
  const state = {
    registerOAuthClient: async ({ clientId, clientName, redirectUris }) => clients.set(clientId, { client_name: clientName, redirect_uris: redirectUris }),
    getOAuthClient: async id => clients.get(id) ?? null,
    createOAuthCode: async data => codes.set(data.code, { ...data, used: false }),
    consumeOAuthCode: async ({ code, clientId, redirectUri: uri, computedChallenge }) => {
      const entry = codes.get(code);
      if (!entry || entry.used || entry.clientId !== clientId || entry.redirectUri !== uri || entry.expiresAt <= new Date().toISOString() || entry.codeChallenge !== computedChallenge) return { ok: false };
      entry.used = true;
      return { ok: true, scope: entry.scope };
    },
    storeOAuthToken: async data => tokens.set(data.tokenHash, { ...data, revoked: false }),
    verifyOAuthToken: async hash => {
      const entry = tokens.get(hash);
      return entry && !entry.revoked && entry.expiresAt > new Date().toISOString() ? { valid: true, client_id: entry.clientId, scope: entry.scope } : { valid: false };
    },
    status: async () => ({ control_mode: 'RUNNING', jobs: { queued: jobs.size } }),
    listJobs: async () => [...jobs.values()],
    jobStatus: async key => jobs.get(key) ?? null,
    dispatchEvent: async (key, source, payload, decision) => {
      if (jobs.has(key)) return { status: 'queued', deduplicated: true, idempotency_key: key };
      jobs.set(key, { idempotency_key: key, status: 'queued', source, payload, decision });
      return { status: 'queued', deduplicated: false, idempotency_key: key };
    },
  };
  const env = { CF_OAUTH_OWNER_PIN: ownerPin, BRIDGE_STATE: { getByName: () => state } };
  const call = (path, init = {}) => handleIngress(new Request(origin + path, init), env);
  const postJson = (path, body) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { call, postJson, tokens };
}

async function registerAndAuthorize(f, verifier = 'correct-verifier-with-enough-entropy-for-test-123456789') {
  const registered = await f.postJson('/oauth/register', { client_name: 'ChatGPT', redirect_uris: [redirectUri] });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();
  const challenge = await sha256Base64Url(verifier);
  const consent = await f.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'csrf-test' })}`);
  assert.equal(consent.status, 200);
  const authorize = await f.call('/oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read mcp:write', state: 'csrf-test', pin: ownerPin }) });
  assert.equal(authorize.status, 302);
  const redirected = new URL(authorize.headers.get('location'));
  assert.equal(redirected.origin, 'https://chatgpt.com');
  assert.equal(redirected.searchParams.get('state'), 'csrf-test');
  return { clientId, verifier, code: redirected.searchParams.get('code') };
}

function tokenBody({ clientId, verifier, code }) {
  return { grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier };
}

test('OAuth resource and authorization server discovery expose RFC metadata', async () => {
  const f = fixture();
  const resource = await f.call('/.well-known/oauth-protected-resource');
  const server = await f.call('/.well-known/oauth-authorization-server');
  assert.equal(resource.status, 200);
  assert.equal(server.status, 200);
  assert.deepEqual(await resource.json(), { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'], scopes_supported: ['mcp:read', 'mcp:write', 'bridge:control'] });
  const metadata = await server.json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.authorization_endpoint, `${origin}/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${origin}/oauth/token`);
  assert.equal(metadata.registration_endpoint, `${origin}/oauth/register`);
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  assert.ok(metadata.response_types_supported.includes('code'));
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code']);
});

test('dynamic registration accepts ChatGPT redirect and rejects unsafe redirect', async () => {
  const f = fixture();
  const good = await f.postJson('/oauth/register', { redirect_uris: [redirectUri] });
  assert.equal(good.status, 201);
  assert.deepEqual((await good.json()).redirect_uris, [redirectUri]);
  for (const uri of ['http://evil.example/callback', 'javascript:alert(1)']) {
    const bad = await f.postJson('/oauth/register', { redirect_uris: [uri] });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error, 'invalid_redirect_uri');
  }
});

test('PKCE S256 rejects wrong verifier and code replay while issuing valid bearer token', async () => {
  const f = fixture();
  const auth = await registerAndAuthorize(f);
  const wrong = await f.postJson('/oauth/token', tokenBody({ ...auth, verifier: 'wrong-verifier' }));
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, 'invalid_grant');
  const valid = await f.postJson('/oauth/token', tokenBody(auth));
  assert.equal(valid.status, 200);
  const issued = await valid.json();
  assert.match(issued.access_token, /^ab_oauth_[a-f0-9]{64}$/);
  assert.equal(issued.token_type, 'Bearer');
  assert.equal(f.tokens.size, 1);
  const replay = await f.postJson('/oauth/token', tokenBody(auth));
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
});

test('issued OAuth token invokes MCP tools and revoked token receives metadata challenge', async () => {
  const f = fixture();
  const auth = await registerAndAuthorize(f);
  const issued = await (await f.postJson('/oauth/token', tokenBody(auth))).json();
  const mcp = async (name, args = {}) => {
    const body = name === 'tools/list' ? { jsonrpc: '2.0', id: 1, method: name } : { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const response = await f.call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${issued.access_token}`, accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const json = await response.json();
    assert.equal(json.error, undefined);
    if (name === 'tools/list') return json.result.tools;
    assert.equal(json.result.isError, false);
    return JSON.parse(json.result.content[0].text);
  };
  const tools = await mcp('tools/list');
  for (const name of ['search', 'fetch', 'bridge_status', 'bridge_dispatch']) assert.ok(tools.some(tool => tool.name === name));
  assert.equal((await mcp('bridge_status')).control_mode, 'RUNNING');
  const key = 'oauth-e2e-job';
  assert.equal((await mcp('bridge_dispatch', { idempotency_key: key, task: 'test task' })).status, 'queued');
  assert.ok((await mcp('search', { query: key })).results.some(result => result.id === key));
  assert.equal((await mcp('fetch', { id: key })).id, key);
  f.tokens.get(await sha256Hex(issued.access_token)).revoked = true;
  const revoked = await f.call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${issued.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  assert.equal(revoked.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After, X-Queue-Depth');
});

test('unauthenticated POST /mcp ({}), GET /mcp, and OPTIONS /mcp expose RFC 9728 WWW-Authenticate and CORS headers', async () => {
  const f = fixture();
  const emptyPost = await f.call('/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(emptyPost.status, 401);
  assert.equal(emptyPost.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  assert.equal(emptyPost.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After, X-Queue-Depth');

  const unauthGet = await f.call('/mcp', { method: 'GET' });
  assert.equal(unauthGet.status, 401);
  assert.equal(unauthGet.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);

  const preflight = await f.call('/mcp', { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After, X-Queue-Depth');
});
