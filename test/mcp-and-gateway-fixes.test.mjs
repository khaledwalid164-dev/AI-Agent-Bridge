import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { handleIngress } from '../src/ingress.mjs';
import { handleMcpRequest } from '../src/mcp.mjs';
import { sha256Hex } from '../src/oauth-mcp.mjs';
import { executeGatewayTool, loadCatalog, GATEWAY_BRIDGE_ALLOWLIST } from '../scripts/mcp-dynamic-gateway.mjs';
import { classifyInstinctAlert, forwardOutlookAlert, resolveOutlookWebhookSecret, selfCheckOutlookForwarder, signOutlookAlert } from '../scripts/outlook-instinct-forwarder.mjs';
import { verifyBridgeHmac } from '../src/security.mjs';

function mcpRequest(body, token = 'bridge-secret') {
  return new Request('https://bridge.test/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
}

function fixture() {
  const calls = [];
  const tokenScopes = new Map();
  const state = {
    status: async () => ({ control_mode: 'RUNNING' }),
    verifyOAuthToken: async hash => tokenScopes.has(hash) ? { valid: true, scope: tokenScopes.get(hash), audience: 'https://bridge.test/mcp' } : { valid: false },
    fetch: async request => {
      calls.push(request);
      if (!request.headers.get('authorization')) return new Response('Unauthorized', { status: 401 });
      return Response.json({ phone_number: '+15551234567', value: new URL(request.url).pathname, method: request.method, body: request.method === 'POST' ? await request.json() : undefined });
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'bridge-secret', BRIDGE_STATE: { getByName: () => state } };
  return { calls, env, tokenScopes };
}

async function callTool(env, name, args = {}, token = 'bridge-secret') {
  const request = mcpRequest({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, token);
  const response = await handleMcpRequest({ request, env, state: () => env.BRIDGE_STATE.getByName('project'), readJsonBounded: async req => ({ ok: true, data: await req.json() }), validateTaskSize: () => {}, resolveValidMode: () => 'router', extractCommandPrefix: () => null, validateReplyTarget: () => null, validateTargetAgent: () => null });
  const json = await response.json();
  return { response, value: json.result?.content ? JSON.parse(json.result.content[0].text) : json };
}

test('MCP analytics delegates with DO authorization and strictly masks phone_number', async () => {
  const f = fixture();
  const { value } = await callTool(f.env, 'bridge_telegram_user_analytics');
  assert.equal(f.calls[0].headers.get('authorization'), 'Bearer bridge-secret');
  assert.equal(value.phone_number, '+*********67');
  assert.equal(value.phone_number.includes('5551234'), false);
});

test('new preference tools are registered, route correctly, and enforce read/write scopes', async () => {
  const f = fixture();
  const listResponse = await handleIngress(mcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' }), f.env);
  const names = (await listResponse.json()).result.tools.map(tool => tool.name);
  for (const name of ['bridge_user_preferences', 'bridge_user_recommendations', 'bridge_record_feedback']) assert.ok(names.includes(name));
  assert.equal((await callTool(f.env, 'bridge_user_preferences', { user_id: '42' })).value.value, '/analytics/preferences');
  assert.equal((await callTool(f.env, 'bridge_user_recommendations', { user_id: '42', limit: 4 })).value.value, '/analytics/recommendations');
  const posted = await callTool(f.env, 'bridge_record_feedback', { user_id: '42', mute: { recommendation_id: 'r1' } });
  assert.equal(posted.value.method, 'POST');
  assert.deepEqual(posted.value.body, { user_id: '42', mute: { recommendation_id: 'r1' } });
  const readToken = 'ab_oauth_read-only-token';
  f.tokenScopes.set(await sha256Hex(readToken), 'mcp:read');
  const denied = await callTool({ ...f.env, CF_WEBHOOK_SHARED_SECRET: undefined }, 'bridge_record_feedback', { feedback: { rating: 1 } }, readToken);
  assert.equal(denied.response.status, 403);
  const writeToken = 'ab_oauth_write-only-token';
  f.tokenScopes.set(await sha256Hex(writeToken), 'mcp:write');
  const readDenied = await callTool({ ...f.env, CF_WEBHOOK_SHARED_SECRET: undefined }, 'bridge_user_preferences', {}, writeToken);
  assert.equal(readDenied.response.status, 403);
});

test('OAuth refresh omission preserves null audience so OAuthState keeps stored resource', async () => {
  let received;
  const state = {
    rotateOAuthRefreshToken: async args => { received = args; return { ok: false }; },
  };
  const env = { BRIDGE_STATE: { getByName: () => state } };
  const response = await handleIngress(new Request('https://bridge.test/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'refresh', client_id: 'client' }) }), env);
  assert.equal(response.status, 400);
  assert.equal(received.audience, null);
});

test('gateway catalog and allowlist include all requested Bridge tools', async () => {
  const expected = ['bridge_telegram_user_analytics', 'bridge_telegram_user_profile', 'bridge_user_preferences', 'bridge_user_recommendations', 'bridge_record_feedback', 'bridge_chat_read', 'bridge_chat_post'];
  const catalog = await loadCatalog('E:\\AI-Workspace\\state\\missing-registry-for-test.json');
  for (const name of expected) {
    assert.ok(catalog.some(tool => tool.name === name), `${name} catalog`);
    let called = false;
    const result = await executeGatewayTool(name, {}, { secret: 'test', endpoint: 'https://localhost', fetch: async (_url, init) => {
      called = true;
      const body = JSON.parse(init.body);
      return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify({ ok: body.params.name }) }], isError: false } });
    } });
    assert.deepEqual(result, { ok: name });
    assert.equal(called, true, `${name} should be allowlisted and callable`);
  }
});

test('Slack manifest is valid and enables the actions endpoint; local agent roster is complete', async () => {
  const manifest = JSON.parse(await readFile(new URL('../local/slack/manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.settings.interactivity, { is_enabled: true, request_url: 'https://<your-worker>.workers.dev/webhooks/slack/actions' });
  const roster = await readFile(new URL('../local/cc-connect/config.example.toml', import.meta.url), 'utf8');
  for (const agent of ['codex', 'antigravity', 'claude_code', 'goose', 'gemini', 'chatgpt', 'muse']) assert.match(roster, new RegExp(`\\[agents\\.${agent}\\]`));
  assert.doesNotMatch(roster, /placeholder|api[_-]?key|secret\s*=/i);
});

test('Outlook forwarder classifies, signs the ingress HMAC, and accepts HTTPS or loopback only', async () => {
  const payload = { id: 'message-1', subject: 'Instinct alert', bodyPreview: 'New alert from Microsoft Graph', from: { emailAddress: { address: 'alerts@example.test' } }, headers: { 'Authentication-Results': 'mx.outlook.com; spf=pass' } };
  const signed = signOutlookAlert(payload, 'fixture-secret', 1_800_000_000_000);
  assert.deepEqual(classifyInstinctAlert(payload).tags, ['instinct']);
  assert.equal(await verifyBridgeHmac({ rawBody: signed.body, timestamp: signed.headers['x-bridge-timestamp'], signature: signed.headers['x-bridge-signature'], secret: 'fixture-secret', nowSeconds: 1_800_000_000 }), true);
  assert.equal(selfCheckOutlookForwarder(), true);
  let forwarded;
  await forwardOutlookAlert(payload, { secret: 'fixture-secret', endpoint: 'http://127.0.0.1:8787/inbox', allowedSenders: ['alerts@example.test'], request: async (url, init) => { forwarded = { url, init }; return Response.json({ deduped: true }); } });
  assert.equal(forwarded.url, 'http://127.0.0.1:8787/inbox');
  await assert.rejects(forwardOutlookAlert(payload, { secret: 'fixture-secret', endpoint: 'http://example.com/inbox', allowedSenders: ['alerts@example.test'] }), /HTTPS or loopback/);
  await assert.rejects(resolveOutlookWebhookSecret({ env: { BRIDGE_SECRET: 'fixture-secret' } }), /CF_HMAC_SECRET/); // N133 no daemon/shared alias
  assert.equal(await resolveOutlookWebhookSecret({ env: { CF_HMAC_SECRET: 'fixture-secret' } }), 'fixture-secret');
  assert.equal((await resolveOutlookWebhookSecret({ env: { CF_HMAC_SECRET_FILE: 'E:\\vault\\cf-hmac', BRIDGE_SECRET: '', CF_HMAC_SECRET: '' }, read: async () => 'vault-secret' })), 'vault-secret');
});

test('new MCP tool scopes are listed independently of their endpoints', async () => {
  const f = fixture();
  const token = 'ab_oauth_read-token';
  f.tokenScopes.set(await sha256Hex(token), 'mcp:read');
  const response = await handleIngress(mcpRequest({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_record_feedback', arguments: { feedback: { rating: 1 } } } }, token), { ...f.env, CF_WEBHOOK_SHARED_SECRET: undefined });
  assert.equal(response.status, 403);
});

test('bridge_chat_read and bridge_chat_post are allowlisted, registered in tools/list, route to /chat/sync, and enforce scope', async () => {
  assert.ok(GATEWAY_BRIDGE_ALLOWLIST.has('bridge_chat_read'));
  assert.ok(GATEWAY_BRIDGE_ALLOWLIST.has('bridge_chat_post'));

  const f = fixture();
  const listResponse = await handleIngress(mcpRequest({ jsonrpc: '2.0', id: 10, method: 'tools/list' }), f.env);
  const names = (await listResponse.json()).result.tools.map(tool => tool.name);
  assert.ok(names.includes('bridge_chat_read'));
  assert.ok(names.includes('bridge_chat_post'));

  const readRes = await callTool(f.env, 'bridge_chat_read', { limit: 20, since_seq: 1, topic: 'wave5' });
  assert.equal(readRes.value.value, '/chat/sync');

  const postRes = await callTool(f.env, 'bridge_chat_post', { message: 'wave5 mcp chat verified', harness: 'antigravity', topic: 'wave5', status: 'agree' });
  assert.equal(postRes.value.value, '/chat/sync');
  assert.equal(postRes.value.method, 'POST');
  assert.deepEqual(postRes.value.body, {
    harness: 'antigravity',
    message: 'wave5 mcp chat verified',
    topic: 'wave5',
    status: 'agree',
  });

  const readOnlyToken = 'ab_oauth_read_only_token_chat';
  f.tokenScopes.set(await sha256Hex(readOnlyToken), 'mcp:read');
  const denied = await callTool({ ...f.env, CF_WEBHOOK_SHARED_SECRET: undefined }, 'bridge_chat_post', { message: 'unauthorized post' }, readOnlyToken);
  assert.equal(denied.response.status, 403);
});
