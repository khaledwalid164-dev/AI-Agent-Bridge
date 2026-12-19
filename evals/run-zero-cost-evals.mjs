#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { handleIngress } from '../src/ingress.mjs';
import { hmacSha256Hex } from '../src/security.mjs';
import { RUNTIME_FAILURE_RE } from '../scripts/bridge-router.mjs';
import { handleGatewayRpc, loadCatalog } from '../scripts/mcp-dynamic-gateway.mjs';
import { evaluateCalibrationDataset } from '../src/agent-video-resilience.mjs';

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

// Verify Slack signature/replay rejection without external credentials
const slackRes = await handleIngress(new Request('https://eval.test/webhooks/slack', {
  method: 'POST',
  headers: { 'x-slack-request-timestamp': '1000000000', 'x-slack-signature': `v0=${createHmac('sha256', 'x').update('y').digest('hex')}` },
  body: '{}',
}), { SLACK_SIGNING_SECRET: 'x', SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1', BRIDGE_STATE: { getByName: () => ({}) } });
assert.equal(slackRes.status, 400);
assert.equal(await slackRes.text(), '', 'rejected Slack replay/authentication response has no body');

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

const calibrationDataset = JSON.parse(await readFile(new URL('./calibration-dataset.json', import.meta.url), 'utf8'));
const calibration = evaluateCalibrationDataset(calibrationDataset);
assert.equal(calibration.ok, true, `Calibration dataset failures: ${JSON.stringify(calibration.failures)}`);
assert.ok(calibration.precision >= 0.95, `Calibration precision ${calibration.precision} < 0.95`);
assert.ok(calibration.recall >= 0.95, `Calibration recall ${calibration.recall} < 0.95`);

console.log(JSON.stringify({
  ok: true,
  eval_cases_passed: passed,
  calibration_cases_passed: calibration.passed,
  calibration_precision: calibration.precision,
  calibration_recall: calibration.recall,
  fullCatalogBytes,
  gatewayBytes,
}));
