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
