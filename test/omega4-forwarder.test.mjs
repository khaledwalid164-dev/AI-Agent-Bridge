import test from 'node:test';
import assert from 'node:assert/strict';
import { forwardEmail, dryRunEmail } from '../scripts/instinct-email-forwarder.mjs';
import { verifyBridgeHmac } from '../src/security.mjs';

test('unauthorized email fails before any network request, including missing policy', async () => {
  for (const [from, policy] of [
    ['owner@example.test', undefined],
    ['attacker@example.test', { senders: ['owner@example.test'] }],
    ['owner@evil-example.test', { domains: ['example.test'] }],
    ['owner@sub.example.test', { domains: ['example.test'] }],
    ['Owner <owner@example.test>', { domains: ['example.test'] }],
    ['owner@example.test\r\nBcc: attacker@evil.test', { domains: ['example.test'] }],
  ]) {
    let requested = false;
    await assert.rejects(forwardEmail({ message_id: 'denied', from }, {
      policy, secret: 'fixture', request: async () => { requested = true; return Response.json({}); },
    }));
    assert.equal(requested, false);
    assert.throws(() => dryRunEmail({ message_id: 'denied', from }, 'fixture', Date.now(), policy));
  }
});

test('authorized email keeps honest provenance and strips caller execution controls before signing', async () => {
  let body;
  const result = await forwardEmail({
    message_id: 'accepted', from: 'Owner@Example.Test', text: 'اختبار',
    mode: 'builder-reviewer', target_agent: 'codex', task: '/code do things',
    reply_target: 'https://attacker.example', sender: 'owner',
    source_authorization: { smtp_identity_verified: true },
  }, {
    endpoint: 'https://fixture.example/webhooks/email',
    secret: 'fixture', policy: { senders: ['owner@example.test'] },
    request: async (_url, init) => {
      assert.equal(await verifyBridgeHmac({ rawBody: init.body, timestamp: init.headers['x-bridge-timestamp'], signature: init.headers['x-bridge-signature'], secret: 'fixture' }), true);
      body = JSON.parse(init.body);
      return Response.json({ deduped: false });
    },
  });
  assert.equal(result.http_status, 200);
  assert.equal(body.original_sender, 'owner@example.test');
  assert.equal(body.sender, 'instinct');
  assert.deepEqual(body.source_authorization, { policy: 'local-allowlist-v1', smtp_identity_verified: false });
  for (const field of ['mode', 'target_agent', 'task', 'reply_target']) assert.equal(Object.hasOwn(body, field), false);
  assert.equal(body.text, 'اختبار');
});
