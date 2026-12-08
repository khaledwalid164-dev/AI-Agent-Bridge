import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { verifySlackEvent } from '../src/slack-ingress.mjs';

const settings = { signingSecret: 'fixture', teamId: 'T1', appId: 'A1', channelId: 'C1' };
const now = 1795828791000;
test('Slack app manifest is valid JSON', async () => {
  const source = await readFile(new URL('../local/slack/manifest.json', import.meta.url), 'utf8');
  assert.doesNotThrow(() => JSON.parse(source));
});

const callback = {
  type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev1',
  event: { channel: 'C1', type: 'message', user: 'U1', ts: '1795828791.001', text: 'SENDER: INSTINCT' },
};
function signed(payload) {
  const raw = JSON.stringify(payload);
  const timestamp = String(now / 1000);
  return {
    raw,
    timestamp,
    signature: 'v0=' + createHmac('sha256', settings.signingSecret).update(`v0:${timestamp}:${raw}`).digest('hex'),
  };
}
test('verifies Slack identity and keeps claimed agent text untrusted', async () => {
  const event = await verifySlackEvent(signed(callback), settings, now);
  assert.equal(event.slackUserId, 'U1');
  assert.equal(event.sender, undefined);
  assert.equal(event.eventId, 'Ev1');
});
test('rejects tampered, stale and cross-channel requests', async () => {
  const request = signed(callback);
  await assert.rejects(verifySlackEvent({ ...request, raw: request.raw + ' ' }, settings, now));
  await assert.rejects(verifySlackEvent(request, settings, now + 301000));
  await assert.rejects(verifySlackEvent(signed({ ...callback, event: { ...callback.event, channel: 'C2' } }), settings, now));
});
test('answers signed verification and ignores bot echoes', async () => {
  assert.deepEqual(await verifySlackEvent(signed({ type: 'url_verification', challenge: 'fixture' }), settings, now),
    { kind: 'challenge', challenge: 'fixture' });
  assert.equal((await verifySlackEvent(signed({ ...callback, event: { ...callback.event, bot_id: 'B1' } }), settings, now)).kind,
    'ignored');
});
