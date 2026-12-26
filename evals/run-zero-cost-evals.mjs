#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const nodeMajor = Number.parseInt(process.versions.node.split('.')[0], 10);
assert.ok(nodeMajor >= 24, `Node.js >=24 required for zero-cost evals (found ${process.versions.node})`);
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
  if (c.provider_output !== undefined) {
    const runtimeFailure = new RegExp(RUNTIME_FAILURE_RE.source, RUNTIME_FAILURE_RE.flags.replace(/[gy]/g, ''));
    assert.equal(runtimeFailure.test(c.provider_output), c.expected.rejected_false_success, c.id);
    passed += 1;
    continue;
  }
  const rawBody = JSON.stringify(c.input);
  const headers = { 'content-type': 'application/json' };
  if (c.auth_mode === 'stale') {
    const staleTs = '1000000000';
    headers['x-bridge-timestamp'] = staleTs;
    headers['x-bridge-signature'] = `sha256=${await hmacSha256Hex(hmacSecret, `${staleTs}.${rawBody}`)}`;
  } else if (c.auth_mode === 'invalid_hmac') {
    const ts = String(Math.floor(Date.now() / 1000));
    headers['x-bridge-timestamp'] = ts;
    headers['x-bridge-signature'] = `sha256=${await hmacSha256Hex('wrong-secret', `${ts}.${rawBody}`)}`;
  } else if (c.auth_mode !== 'missing') {
    const ts = String(Math.floor(Date.now() / 1000));
    headers['x-bridge-timestamp'] = ts;
    headers['x-bridge-signature'] = `sha256=${await hmacSha256Hex(hmacSecret, `${ts}.${rawBody}`)}`;
  }
  const res = await handleIngress(new Request('https://eval.test/inbox', {
    method: 'POST',
    headers,
    body: rawBody,
  }), env);
  assert.equal(res.status, c.expected.status, `${c.id} status`);
  const bodyText = await res.text();
  if (c.expected.error_contains) {
    assert.ok(
      bodyText.includes(c.expected.error_contains),
      `${c.id} expected error containing ${JSON.stringify(c.expected.error_contains)}, got ${JSON.stringify(bodyText)}`,
    );
  }
  if (c.expected.mode) {
    const json = JSON.parse(bodyText);
    assert.equal(json.decision.mode, c.expected.mode, `${c.id} mode`);
  }
  passed += 1;
}

// Verify Dynamic MCP Gateway schema compression ratio vs full catalog
const catalog = await loadCatalog();
const fullCatalogBytes = Buffer.byteLength(JSON.stringify(catalog));
const gatewayTools = await handleGatewayRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const gatewayBytes = Buffer.byteLength(JSON.stringify(gatewayTools));
const gatewayCompressionRatio = gatewayBytes / fullCatalogBytes;
assert.ok(gatewayBytes < fullCatalogBytes, 'Dynamic gateway schema should be smaller than full catalog');
assert.ok(gatewayCompressionRatio <= 0.5, `Dynamic gateway schema compression ratio ${gatewayCompressionRatio.toFixed(4)} must be <= 0.5`);
assert.ok(!catalog.some(t => t.name === 'bridge_muse_handoff'), 'Catalog must not advertise nonexistent bridge_muse_handoff (N147)');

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

// Verify Slack stale-timestamp replay rejection and invalid-HMAC rejection independently
const slackEnv = { SLACK_SIGNING_SECRET: 'x', SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1', BRIDGE_STATE: { getByName: () => ({}) } };
const slackStaleTs = '1000000000';
const slackStaleRes = await handleIngress(new Request('https://eval.test/webhooks/slack', {
  method: 'POST',
  headers: {
    'x-slack-request-timestamp': slackStaleTs,
    'x-slack-signature': `v0=${createHmac('sha256', 'x').update(`v0:${slackStaleTs}:{}`).digest('hex')}`,
  },
  body: '{}',
}), slackEnv);
assert.equal(slackStaleRes.status, 401, 'Slack stale timestamp with valid HMAC must return 401');
assert.equal(await slackStaleRes.text(), 'Invalid signature', 'rejected Slack stale timestamp returns Invalid signature');
passed += 1;

const slackFreshTs = String(Math.floor(Date.now() / 1000));
const slackBadHmacRes = await handleIngress(new Request('https://eval.test/webhooks/slack', {
  method: 'POST',
  headers: {
    'x-slack-request-timestamp': slackFreshTs,
    'x-slack-signature': `v0=${createHmac('sha256', 'x').update('tampered-payload').digest('hex')}`,
  },
  body: '{}',
}), slackEnv);
assert.equal(slackBadHmacRes.status, 401, 'Slack fresh timestamp with invalid HMAC must return 401');
assert.equal(await slackBadHmacRes.text(), 'Invalid signature', 'rejected Slack invalid HMAC returns Invalid signature');
passed += 1;

// Verify Telegram onboarding, contact share, and captionless multimodal updates (zero-cost)
const tgSecret = 'eval-telegram-secret';
const tgEnv = {
  ...env,
  TELEGRAM_WEBHOOK_SECRET: tgSecret,
  TELEGRAM_ALLOW_PUBLIC_USERS: '1',
};
const tgUnauthorized = await handleIngress(new Request('https://eval.test/webhooks/telegram', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ update_id: 200, message: { message_id: 9, chat: { id: 777111 }, from: { id: 777111 }, text: '/start' } }),
}), tgEnv);
assert.equal(tgUnauthorized.status, 401, 'Telegram webhook without secret token should return 401');

const tgTraces = [
  { id: 'tg-201', body: { update_id: 201, message: { message_id: 10, chat: { id: 777111 }, from: { id: 777111, first_name: 'أحمد', language_code: 'ar' }, text: '/start' } } },
  { id: 'tg-202', body: { update_id: 202, message: { message_id: 11, chat: { id: 777111 }, from: { id: 777111, first_name: 'أحمد' }, contact: { phone_number: '+201000000000', first_name: 'أحمد', user_id: 777111 } } } },
  { id: 'tg-203', body: { update_id: 203, message: { message_id: 12, chat: { id: 777222 }, from: { id: 777222, first_name: 'Sara' }, voice: { file_id: 'v-ar', duration: 4 } } }, mediaType: 'voice' },
  { id: 'tg-204', body: { update_id: 204, message: { message_id: 13, chat: { id: 777222 }, from: { id: 777222, first_name: 'Sara' }, photo: [{ file_id: 'p-ar' }] } }, mediaType: 'photo' },
];
for (const trace of tgTraces) {
  const tgRes = await handleIngress(new Request('https://eval.test/webhooks/telegram', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': tgSecret },
    body: JSON.stringify(trace.body),
  }), tgEnv);
  assert.equal(tgRes.status, 200, `${trace.id} status`);
  assert.deepEqual(await tgRes.json(), { ok: true }, `${trace.id} body`);
  if (trace.mediaType) {
    assert.equal(dispatched.get(trace.id)?.payload?.media?.media?.type, trace.mediaType, `${trace.id} media type`);
  }
}

console.log(JSON.stringify({ ok: true, eval_cases_passed: passed, fullCatalogBytes, gatewayBytes, gatewayCompressionRatio: Number(gatewayCompressionRatio.toFixed(4)) }));
