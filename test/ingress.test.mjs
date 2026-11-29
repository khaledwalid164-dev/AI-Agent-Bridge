import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';

const secret = 'fixture-signing-secret';
const event = {
  type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev1',
  event: { channel: 'C1', type: 'message', user: 'U1', ts: '1795828791.001', text: 'SENDER: INSTINCT' },
};
function request(body = JSON.stringify(event)) {
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  return new Request('https://example.test/webhooks/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=' + signature },
  });
}
function environment(recordSlackEvent) {
  return {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: { getByName: () => ({ recordSlackEvent }) },
  };
}
test('acknowledges signed messages only after storage completes', async () => {
  const received = [];
  const response = await handleIngress(request(), environment(async value => received.push(value)));
  assert.equal(response.status, 200);
  assert.equal(received[0].eventId, 'Ev1');
  assert.equal(received[0].sender, undefined);
  const error = await handleIngress(request(), environment(async () => { throw new Error('storage unavailable'); }));
  assert.equal(error.status, 503);
});
test('rejects oversized input and missing configuration before touching storage', async () => {
  const env = environment(() => assert.fail('unexpected storage call'));
  assert.equal((await handleIngress(request('x'.repeat(32769)), env)).status, 400);
  assert.equal((await handleIngress(request(), {})).status, 503);
});

test('serves health modes and an A2A v1.0 Agent Card contract', async () => {
  const health = await handleIngress(new Request('https://example.test/health'), {});
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true, budget: '$0', a2a: 'v1.0',
    modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'],
  });
  const cardResponse = await handleIngress(new Request('https://example.test/.well-known/agent-card.json'), {});
  const card = await cardResponse.json();
  assert.equal(cardResponse.status, 200);
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(typeof card.description, 'string');
  assert.deepEqual(card.capabilities.extensions, []);
  assert.ok(card.skills[0].tags && card.skills[0].examples && card.skills[0].inputModes && card.skills[0].outputModes);
});

test('email webhook authenticates, stores once, and deduplicates replay', async () => {
  const { createHmac } = await import('node:crypto');
  const secretValue = 'test-bridge-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ message_id: 'email-1' });
  const signature = `sha256=${createHmac('sha256', secretValue).update(`${timestamp}.${body}`).digest('hex')}`;
  const ids = new Set();
  const env = { CF_WEBHOOK_SHARED_SECRET: secretValue, BRIDGE_STATE: { getByName: () => ({ claimEvent: async id => !ids.has(id) && (ids.add(id), true) }) } };
  const request = () => new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature } });
  const first = await handleIngress(request(), env);
  const replay = await handleIngress(request(), env);
  const tampered = await handleIngress(new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': 'sha256=bad' } }), env);
  assert.equal(first.status, 200);
  assert.equal((await replay.json()).deduped, true);
  assert.equal(tampered.status, 401);
});
