#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { handleIngress } from '../src/ingress.mjs';
import { hmacSha256Hex } from '../src/security.mjs';
import { RUNTIME_FAILURE_RE } from '../scripts/bridge-router.mjs';
import { handleGatewayRpc, loadCatalog } from '../scripts/mcp-dynamic-gateway.mjs';

const traces = JSON.parse(await readFile(new URL('./cassettes/golden_traces.json', import.meta.url), 'utf8'));
assert.equal(traces.version, '1.0', 'golden trace version');
assert.ok(Array.isArray(traces.cases) && traces.cases.length > 0, 'golden traces must contain cases');
const traceIds = new Set();
for (const c of traces.cases) {
  assert.equal(typeof c.id, 'string', 'each golden trace needs an id');
  assert.ok(!traceIds.has(c.id), `duplicate golden trace id: ${c.id}`);
  traceIds.add(c.id);
  assert.equal(typeof c.expected, 'object', `${c.id} expected result`);
  assert.ok(c.provider_output !== undefined || c.input !== undefined, `${c.id} needs provider_output or input`);
  if (c.provider_output !== undefined) assert.equal(typeof c.provider_output, 'string', `${c.id} provider_output`);
  if (c.input !== undefined) assert.equal(typeof c.input, 'object', `${c.id} input`);
}
const secret = 'eval-zero-cost-secret';
const hmacSecret = 'eval-independent-hmac-secret';
const dispatched = new Map();
const env = {
  CF_WEBHOOK_SHARED_SECRET: secret,
  CF_HMAC_SECRET: hmacSecret,
  BRIDGE_STATE: {
    getByName: () => ({
      dispatchEvent: async (id, _src, payload, decision) => {
        dispatched.set(id, { payload, decision });
        return { deduplicated: false, idempotency_key: id, status: 'queued' };
      },
    }),
  },
};

let passed = 0;
for (const c of traces.cases) {
  if (c.provider_output) {
    const runtimeFailure = new RegExp(RUNTIME_FAILURE_RE.source, RUNTIME_FAILURE_RE.flags.replace(/[gy]/g, ''));
    assert.equal(runtimeFailure.test(c.provider_output), c.expected.rejected_false_success, c.id);
    passed += 1;
    continue;
  }
  const ts = String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify(c.input);
  const sig = `sha256=${await hmacSha256Hex(hmacSecret, `${ts}.${rawBody}`)}`;
  const res = await handleIngress(new Request('https://eval.test/inbox', {
    method: 'POST',
    headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig, 'content-type': 'application/json' },
    body: rawBody,
  }), env);
  assert.equal(res.status, c.expected.status, `${c.id} status`);
  if (c.expected.mode) {
    const json = await res.json();
    assert.equal(json.decision.mode, c.expected.mode, `${c.id} mode`);
  }
  passed += 1;
}

// Verify Dynamic MCP Gateway schema compression ratio vs full catalog
const catalog = await loadCatalog();
const fullCatalogBytes = Buffer.byteLength(JSON.stringify(catalog));
const gatewayTools = await handleGatewayRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const gatewayBytes = Buffer.byteLength(JSON.stringify(gatewayTools));
assert.ok(gatewayBytes < fullCatalogBytes, 'Dynamic gateway schema should be smaller than full catalog');
assert.ok(catalog.some(t => t.name === 'bridge_muse_handoff'), 'Catalog should include bridge_muse_handoff');

const telegramSearchRes = await handleGatewayRpc({
  jsonrpc: '2.0',
  id: 99,
  method: 'tools/call',
  params: { name: 'search_tools', arguments: { query: 'telegram' } },
});
assert.equal(telegramSearchRes.result?.isError, false, 'search_tools telegram should succeed');
const telegramSearchData = JSON.parse(telegramSearchRes.result.content[0].text);
assert.ok(
  telegramSearchData.matches.some(t => t.name === 'bridge_telegram_user_analytics'),
  'search_tools telegram should return bridge_telegram_user_analytics',
);

// Verify Slack signature/replay rejection without external credentials
const slackRes = await handleIngress(new Request('https://eval.test/webhooks/slack', {
  method: 'POST',
  headers: { 'x-slack-request-timestamp': '1000000000', 'x-slack-signature': `v0=${createHmac('sha256', 'x').update('y').digest('hex')}` },
  body: '{}',
}), { SLACK_SIGNING_SECRET: 'x', SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1', BRIDGE_STATE: { getByName: () => ({}) } });
assert.equal(slackRes.status, 400);
assert.equal(await slackRes.text(), '', 'rejected Slack replay/authentication response has no body');

console.log(JSON.stringify({ ok: true, eval_cases_passed: passed, fullCatalogBytes, gatewayBytes }));
