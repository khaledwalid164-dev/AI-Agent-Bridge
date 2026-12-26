import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { sha256Base64Url, sha256Hex } from '../src/oauth-mcp.mjs';

const origin = 'https://bridge.test';
const redirectUri = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ownerPin = 'test-owner-pin';

function fixture(extraEnv = {}) {
  const clients = new Map();
  const codes = new Map();
  const tokens = new Map();
  const jobs = new Map();
  const securityEvents = [];
  const state = {
    registerOAuthClient: async ({ clientId, clientName, redirectUris }) => clients.set(clientId, { client_name: clientName, redirect_uris: redirectUris }),
    getOAuthClient: async id => clients.get(id) ?? null,
    createOAuthCode: async data => codes.set(data.code, { ...data, used: false }),
    consumeOAuthCode: async ({ code, clientId, redirectUri: uri, computedChallenge }) => {
      const entry = codes.get(code);
      if (!entry || entry.used || entry.clientId !== clientId || entry.redirectUri !== uri || entry.expiresAt <= new Date().toISOString() || entry.codeChallenge !== computedChallenge) return { ok: false };
      entry.used = true;
      return { ok: true, scope: entry.scope, audience: entry.audience };
    },
    storeOAuthToken: async data => {
      tokens.set(data.tokenHash, { ...data, revoked: false });
      if (data.refreshTokenHash) refreshTokens.set(data.refreshTokenHash, { clientId: data.clientId, scope: data.scope, audience: data.audience, expiresAt: data.refreshExpiresAt, consumed: false });
    },
    rotateOAuthRefreshToken: async ({ refreshTokenHash, newAccessTokenHash, newRefreshTokenHash, clientId, audience, accessExpiresAt, refreshExpiresAt }) => {
      const entry = refreshTokens.get(refreshTokenHash);
      if (!entry || entry.consumed || entry.clientId !== clientId || (audience && entry.audience !== audience) || entry.expiresAt <= new Date().toISOString()) return { ok: false };
      entry.consumed = true;
      tokens.set(newAccessTokenHash, { tokenHash: newAccessTokenHash, clientId, scope: entry.scope, audience: entry.audience, expiresAt: accessExpiresAt, revoked: false });
      refreshTokens.set(newRefreshTokenHash, { clientId, scope: entry.scope, audience: entry.audience, expiresAt: refreshExpiresAt, consumed: false });
      return { ok: true, scope: entry.scope, audience: entry.audience };
    },
    verifyOAuthToken: async hash => {
      const entry = tokens.get(hash);
      return entry && !entry.revoked && entry.expiresAt > new Date().toISOString() ? { valid: true, client_id: entry.clientId, scope: entry.scope, audience: entry.audience } : { valid: false };
    },
    revokeOAuthToken: async ({ tokenHash }) => {
      const entry = tokens.get(tokenHash);
      if (entry) entry.revoked = true;
      return { ok: true, revoked: Boolean(entry) };
    },
    status: async () => ({ control_mode: 'RUNNING', jobs: { queued: jobs.size } }),
    recordSecurityEvent: async (event, source, details) => { securityEvents.push({ event, source, details }); return { recorded: true }; },
    listJobs: async () => [...jobs.values()],
    jobStatus: async key => jobs.get(key) ?? null,
    dispatchEvent: async (key, source, payload, decision) => {
      if (jobs.has(key)) return { status: 'queued', deduplicated: true, idempotency_key: key };
      jobs.set(key, { idempotency_key: key, status: 'queued', source, payload, decision });
      return { status: 'queued', deduplicated: false, idempotency_key: key };
    },
  };
  const refreshTokens = new Map();
  const env = { CF_OAUTH_OWNER_PIN: ownerPin, BRIDGE_STATE: { getByName: () => state }, ...extraEnv };
  const call = (path, init = {}) => handleIngress(new Request(/^https?:\/\//.test(path) ? path : origin + path, init), env);
  const postJson = (path, body) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { call, postJson, tokens, refreshTokens, securityEvents, state };
}

async function registerAndAuthorize(f, verifier = 'correct-verifier-with-enough-entropy-for-test-123456789', scope = 'mcp:read mcp:write offline_access') {
  const registered = await f.postJson('/oauth/register', { client_name: 'ChatGPT', redirect_uris: [redirectUri] });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();
  const challenge = await sha256Base64Url(verifier);
  const consent = await f.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope, resource: `${origin}/mcp`, state: 'csrf-test' })}`);
  assert.equal(consent.status, 200);
  const authorize = await f.call('/oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', scope, resource: `${origin}/mcp`, state: 'csrf-test', pin: ownerPin }) });
  assert.equal(authorize.status, 302);
  const redirected = new URL(authorize.headers.get('location'));
  assert.equal(redirected.origin, 'https://chatgpt.com');
  assert.equal(redirected.searchParams.get('state'), 'csrf-test');
  assert.equal(redirected.searchParams.get('iss'), origin);
  return { clientId, verifier, code: redirected.searchParams.get('code'), scope };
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
  assert.deepEqual(await resource.json(), { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'], scopes_supported: ['mcp:read', 'mcp:private', 'mcp:write', 'offline_access'] });
  const metadata = await server.json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.authorization_endpoint, `${origin}/oauth/authorize`);
  assert.equal(metadata.token_endpoint, `${origin}/oauth/token`);
  assert.equal(metadata.registration_endpoint, `${origin}/oauth/register`);
  assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
  assert.ok(metadata.response_types_supported.includes('code'));
  assert.deepEqual(metadata.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.scopes_supported, ['mcp:read', 'mcp:private', 'mcp:write', 'offline_access']);
  assert.equal(metadata.scopes_supported.includes('bridge:control'), false);

  const allowControl = fixture({ OAUTH_ALLOW_CONTROL_SCOPE: 'true' });
  const controlResource = await allowControl.call('/.well-known/oauth-protected-resource');
  const controlServer = await allowControl.call('/.well-known/oauth-authorization-server');
  assert.equal(controlResource.status, 200);
  assert.equal(controlServer.status, 200);
  assert.deepEqual((await controlResource.json()).scopes_supported, ['mcp:read', 'mcp:private', 'mcp:write', 'bridge:control', 'offline_access']);
  assert.deepEqual((await controlServer.json()).scopes_supported, ['mcp:read', 'mcp:private', 'mcp:write', 'bridge:control', 'offline_access']);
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
  assert.match(issued.refresh_token, /^ab_oauth_refresh_[a-f0-9]{64}$/);
  assert.equal(issued.resource, `${origin}/mcp`);
  assert.equal(issued.token_type, 'Bearer');
  assert.equal(f.tokens.size, 1);
  const replay = await f.postJson('/oauth/token', tokenBody(auth));
  assert.equal(replay.status, 400);
  assert.equal((await replay.json()).error, 'invalid_grant');
});

test('OAuth refresh tokens are hashed, rotate atomically, bind resource, and reject replay', async () => {
  const f = fixture();
  const auth = await registerAndAuthorize(f);
  const initial = await (await f.postJson('/oauth/token', tokenBody(auth))).json();
  const originalRefreshHash = await sha256Hex(initial.refresh_token);
  assert.ok(f.refreshTokens.has(originalRefreshHash));
  assert.notEqual(originalRefreshHash, initial.refresh_token);

  const wrongResource = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: auth.clientId, refresh_token: initial.refresh_token, resource: 'https://evil.example/mcp' });
  assert.equal(wrongResource.status, 400);
  const rotatedResponse = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: auth.clientId, refresh_token: initial.refresh_token, resource: `${origin}/mcp` });
  assert.equal(rotatedResponse.status, 200);
  const rotated = await rotatedResponse.json();
  assert.ok(rotated.access_token);
  assert.ok(rotated.refresh_token);
  assert.equal(rotated.resource, `${origin}/mcp`);
  const replay = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: auth.clientId, refresh_token: initial.refresh_token });
  assert.equal(replay.status, 400);
});

test('OAuth access token is rejected by a different protected resource audience', async () => {
  const f = fixture();
  const auth = await registerAndAuthorize(f);
  const issued = await (await f.postJson('/oauth/token', tokenBody(auth))).json();
  const response = await f.call('https://other-bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${issued.access_token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(response.status, 401);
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
  const revoke = await f.postJson('/oauth/revoke', { token: issued.access_token, token_type_hint: 'access_token' });
  assert.equal(revoke.status, 200);
  assert.deepEqual(await revoke.json(), { revoked: true });
  assert.equal(f.tokens.get(await sha256Hex(issued.access_token)).revoked, true);
  const revoked = await f.call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${issued.access_token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  assert.equal(revoked.status, 401);
  assert.equal(revoked.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  assert.equal(revoked.headers.get('access-control-expose-headers'), 'WWW-Authenticate, Retry-After, X-Queue-Depth');
});

test('OAuth team chat grants private read and write separately and attributes the actual client', async () => {
  const f = fixture();
  const room = 'chatgpt-dot-fourway-fixture';
  const posted = [];
  f.state.fetch = async request => {
    const url = new URL(request.url);
    assert.equal(url.pathname, '/chat/sync');
    if (request.method === 'POST') {
      const row = await request.json();
      posted.push(row);
      return Response.json({ ok: true, seq: posted.length });
    }
    return Response.json(posted.filter(row => row.topic === url.searchParams.get('topic')));
  };
  const issue = async scope => {
    const auth = await registerAndAuthorize(f, undefined, scope);
    const res = await f.postJson('/oauth/token', tokenBody(auth));
    assert.equal(res.status, 200);
    return { clientId: auth.clientId, token: (await res.json()).access_token };
  };
  const writer = await issue('mcp:read mcp:write');
  const member = await issue('mcp:read mcp:private mcp:write');
  const rpc = (credentials, method, params) => f.call('/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${credentials.token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'room', method, ...(params ? { params } : {}) }),
  });
  const tools = async credentials => (await (await rpc(credentials, 'tools/list')).json()).result.tools.map(tool => tool.name);
  assert.ok((await tools(writer)).includes('bridge_chat_post'));
  assert.ok(!(await tools(writer)).includes('bridge_chat_read'));
  assert.ok((await tools(member)).includes('bridge_chat_read'));
  assert.equal((await rpc(writer, 'tools/call', { name: 'bridge_chat_read', arguments: { topic: room } })).status, 403);
  const post = await rpc(member, 'tools/call', { name: 'bridge_chat_post', arguments: { topic: room, harness: 'dot', message: 'Synthetic room reply' } });
  assert.equal(post.status, 200);
  assert.equal((await post.json()).result.isError, false);
  assert.equal(posted[0].harness, `oauth:${member.clientId}`);
  const result = await rpc(member, 'tools/call', { name: 'bridge_chat_read', arguments: { topic: room } });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse((await result.json()).result.content[0].text), posted);
});

test('legacy ChatGPT reconnect requesting control is refused on a room-only Worker', async () => {
  const f = fixture();
  const registered = await f.postJson('/oauth/register', { client_name: 'ChatGPT', redirect_uris: [redirectUri] });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();
  const codeChallenge = await sha256Base64Url('test-pkce-verifier-long-enough-for-reconnect-12345678');
  const consent = await f.call(`/oauth/authorize?${new URLSearchParams({
    client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: codeChallenge,
    code_challenge_method: 'S256', scope: 'mcp:read mcp:write bridge:control offline_access', resource: `${origin}/mcp`,
  })}`);
  assert.equal(consent.status, 400);
  assert.deepEqual(await consent.json(), { error: 'invalid_scope', error_description: 'bridge:control cannot be requested via OAuth consent' });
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

test('CIMD URL client_id resolves metadata, supports ChatGPT dynamic callback, issues rotating tokens, and preserves DCR', async () => {
  const cimdClientId = 'https://chatgpt.com/connector/oauth/client-metadata.json';
  const cimdRedirect = 'https://chatgpt.com/connector/oauth/cb-987654';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url) === cimdClientId) {
      assert.equal(opts.redirect, 'manual');
      return Response.json({
        client_id: cimdClientId,
        client_name: 'ChatGPT CIMD Client',
        redirect_uris: [redirectUri, cimdRedirect],
        token_endpoint_auth_method: 'none',
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const f = fixture();
    const verifier = 'cimd-pkce-verifier-with-sufficient-entropy-0123456789abcdef';
    const challenge = await sha256Base64Url(verifier);
    const scope = 'mcp:read mcp:write offline_access';

    const consent = await f.call(`/oauth/authorize?${new URLSearchParams({
      client_id: cimdClientId,
      redirect_uri: cimdRedirect,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      resource: `${origin}/mcp`,
      state: 'cimd-state',
    })}`);
    assert.equal(consent.status, 200);
    assert.match(await consent.text(), /ChatGPT CIMD Client/);

    const approve = await f.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cimdClientId,
        redirect_uri: cimdRedirect,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        scope,
        resource: `${origin}/mcp`,
        state: 'cimd-state',
        pin: ownerPin,
      }),
    });
    assert.equal(approve.status, 302);
    const loc = new URL(approve.headers.get('location'));
    assert.equal(loc.searchParams.get('iss'), origin);
    assert.equal(loc.searchParams.get('state'), 'cimd-state');
    const code = loc.searchParams.get('code');

    const tokenRes = await f.postJson('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: cimdClientId,
      redirect_uri: cimdRedirect,
      code,
      code_verifier: verifier,
    });
    assert.equal(tokenRes.status, 200);
    const issued = await tokenRes.json();
    assert.match(issued.access_token, /^ab_oauth_[a-f0-9]{64}$/);
    assert.match(issued.refresh_token, /^ab_oauth_refresh_[a-f0-9]{64}$/);

    const rotRes = await f.postJson('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: cimdClientId,
      refresh_token: issued.refresh_token,
      resource: `${origin}/mcp`,
    });
    assert.equal(rotRes.status, 200);
    const rotated = await rotRes.json();
    assert.notEqual(rotated.refresh_token, issued.refresh_token);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('mcp:read-only token gets 403 on write/control tools and emits scope_denied audits', async () => {
  const f = fixture();
  const auth = await registerAndAuthorize(f, undefined, 'mcp:read');
  const tokenRes = await f.postJson('/oauth/token', tokenBody(auth));
  assert.equal(tokenRes.status, 200);
  const { access_token: token } = await tokenRes.json();
  const call = name => f.call('/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: name, method: 'tools/call', params: { name, arguments: name === 'bridge_dispatch' ? { idempotency_key: 'read-only-denied', task: 'must not enqueue' } : { mode: 'PAUSED' } } }),
  });
  const dispatch = await call('bridge_dispatch');
  const control = await call('bridge_control');
  assert.equal(dispatch.status, 403);
  assert.equal(control.status, 403);
  assert.equal((await dispatch.json()).error.code, -32001);
  assert.equal((await control.json()).error.code, -32001);
  assert.deepEqual(f.securityEvents.map(event => [event.event, event.details.operation]), [
    ['scope_denied', 'bridge_dispatch'], ['scope_denied', 'bridge_control'],
  ]);
});

test('CIMD rejects SSRF URLs, metadata client_id mismatch, unregistered redirect_uri, and oversized metadata', async () => {
  const challenge = await sha256Base64Url('verifier-for-cimd-negative-tests-0123456789');
  const makeQuery = (cid, ruri = redirectUri) => `/oauth/authorize?${new URLSearchParams({
    client_id: cid,
    redirect_uri: ruri,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })}`;

  const f = fixture();
  for (const ssrfUrl of [
    'http://client.example/meta.json',
    'https://127.0.0.1/meta.json',
    'https://169.254.169.254/latest/meta-data',
    'https://localhost/meta.json',
  ]) {
    const res = await f.call(makeQuery(ssrfUrl));
    assert.equal(res.status, 400);
    const j = await res.json();
    assert.equal(j.error, 'invalid_client');
    assert.equal(j.error_code, 'cimd_ssrf_blocked');
  }

  const origFetch = globalThis.fetch;
  try {
    const cidMismatch = 'https://evil-client.example/oauth.json';
    globalThis.fetch = async () => Response.json({ client_id: 'https://other.example/oauth.json', redirect_uris: [redirectUri] });
    const misRes = await f.call(makeQuery(cidMismatch));
    assert.equal(misRes.status, 400);
    assert.equal((await misRes.json()).error_code, 'cimd_client_id_mismatch');

    const cidBadRedirect = 'https://good-client.example/oauth.json';
    globalThis.fetch = async () => Response.json({ client_id: cidBadRedirect, redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'] });
    const badRedRes = await f.call(makeQuery(cidBadRedirect, 'https://attacker.example/cb'));
    assert.equal(badRedRes.status, 400);
    assert.equal((await badRedRes.json()).error_code, 'cimd_redirect_uri_mismatch');

    const cidOversize = 'https://big-client.example/oauth.json';
    globalThis.fetch = async () => new Response('x'.repeat(70_000), { status: 200 });
    const bigRes = await f.call(makeQuery(cidOversize));
    assert.equal(bigRes.status, 400);
    assert.equal((await bigRes.json()).error_code, 'cimd_metadata_too_large');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('E2E ChatGPT CIMD with none auth method, explicit scope, trailing-slash resource, form token exchange, and /mcp tools/list', async () => {
  const cimdClientId = 'https://chatgpt.com/connector/oauth/e2e-client.json';
  const cimdCallback = 'https://chatgpt.com/connector/oauth/cb-e2e-001';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url) === cimdClientId) {
      return Response.json({
        client_id: cimdClientId,
        client_name: 'ChatGPT E2E CIMD',
        redirect_uris: [cimdCallback],
        token_endpoint_auth_method: 'none', // N138 secret methods unverifiable
      });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  try {
    const f = fixture();
    const verifier = 'e2e-cimd-pkce-verifier-with-lots-of-entropy-9876543210';
    const challenge = await sha256Base64Url(verifier);

    const consent = await f.call(`/oauth/authorize?${new URLSearchParams({
      client_id: cimdClientId,
      redirect_uri: cimdCallback,
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: `${origin}/mcp/`,
      scope: 'mcp:read mcp:write offline_access',
      state: 'e2e-state',
    })}`);
    assert.equal(consent.status, 200);

    const approve = await f.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cimdClientId,
        redirect_uri: cimdCallback,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: `${origin}/mcp/`,
        scope: 'mcp:read mcp:write offline_access',
        state: 'e2e-state',
        pin: ownerPin,
      }),
    });
    assert.equal(approve.status, 302);
    const redirected = new URL(approve.headers.get('location'));
    assert.equal(redirected.searchParams.get('iss'), origin);
    const code = redirected.searchParams.get('code');

    const tokenRes = await f.call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cimdClientId,
        redirect_uri: cimdCallback,
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const issued = await tokenRes.json();
    assert.match(issued.access_token, /^ab_oauth_[a-f0-9]{64}$/);
    assert.match(issued.refresh_token, /^ab_oauth_refresh_[a-f0-9]{64}$/);
    assert.match(issued.scope, /\boffline_access\b/);

    const toolsRes = await f.call('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${issued.access_token}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(toolsRes.status, 200);
    const toolsJson = await toolsRes.json();
    assert.ok(toolsJson.result.tools.some(t => t.name === 'bridge_dispatch'));

    const rotRes = await f.call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: cimdClientId,
        refresh_token: issued.refresh_token,
        resource: `${origin}/mcp/`,
      }),
    });
    assert.equal(rotRes.status, 200);
    const rotated = await rotRes.json();
    assert.notEqual(rotated.refresh_token, issued.refresh_token);

    const replayRes = await f.postJson('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: cimdClientId,
      refresh_token: issued.refresh_token,
    });
    assert.equal(replayRes.status, 400);

    f.tokens.get(await sha256Hex(issued.access_token)).revoked = true;
    const revRes = await f.call('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${issued.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(revRes.status, 401);
    assert.equal(revRes.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SPEC-4 A-02: omitted OAuth scope defaults to mcp:read only, no refresh, dispatch hidden', async () => {
  const f = fixture();
  const verifier = 'a02-omitted-scope-verifier-with-entropy-1234567890';
  const challenge = await sha256Base64Url(verifier);
  const registered = await f.postJson('/oauth/register', { client_name: 'A02', redirect_uris: [redirectUri] });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();
  const consent = await f.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', resource: `${origin}/mcp`, state: 'a02' })}`);
  assert.equal(consent.status, 200);
  const approve = await f.call('/oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', resource: `${origin}/mcp`, state: 'a02', pin: ownerPin }) });
  assert.equal(approve.status, 302);
  const code = new URL(approve.headers.get('location')).searchParams.get('code');
  const tokenRes = await f.call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri, code, code_verifier: verifier }) });
  assert.equal(tokenRes.status, 200);
  const issued = await tokenRes.json();
  assert.equal(issued.scope, 'mcp:read');
  assert.equal(issued.refresh_token, undefined);
  const toolsRes = await f.call('/mcp', { method: 'POST', headers: { authorization: `Bearer ${issued.access_token}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  const tools = (await toolsRes.json()).result.tools.map(x => x.name);
  assert.ok(tools.includes('bridge_status'));
  assert.ok(!tools.includes('bridge_dispatch'));
});
