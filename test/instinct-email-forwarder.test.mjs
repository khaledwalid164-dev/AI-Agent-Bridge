import test from 'node:test';
import assert from 'node:assert/strict';
import { signEmail, forwardEmail, dryRunEmail, resolveWebhookSecret, authorizeEmail } from '../scripts/instinct-email-forwarder.mjs';
import { verifyBridgeHmac } from '../src/security.mjs';

test('forwarder signs exact Unicode payload using live ingress contract', async () => {
  const signed = signEmail({ message_id: 'fixture', subject: 'اختبار', sender: 'other' }, 'fixture-secret');
  assert.equal(JSON.parse(signed.body).sender, 'instinct');
  assert.equal(await verifyBridgeHmac({ rawBody: signed.body, timestamp: signed.headers['x-bridge-timestamp'], signature: signed.headers['x-bridge-signature'], secret: 'fixture-secret' }), true);
  assert.throws(() => signEmail({}, 'fixture-secret'), /message_id/);
  assert.throws(() => signEmail({ message_id: 'x', text: 'x'.repeat(32768) }, 'fixture-secret'), /32 KiB/);
});
test('forwarder rejects HTTP failure without disclosing response body', async () => {
  await assert.rejects(forwardEmail({ message_id: 'fixture', from: 'owner@example.test' }, { endpoint: 'https://fixture.example/webhooks/email', policy: { senders: ['owner@example.test'] }, secret: 'fixture-secret', request: async () => new Response('private response', { status: 401 }) }), /^Error: Email webhook HTTP 401$/);
});

test('forwarder formats approved sender, preserves subject/body, and rejects SSRF endpoints', async () => {
  const payload = authorizeEmail({ message_id: 'mail-1', from: 'owner@example.test', subject: 'Question', text: 'Plain body', mode: 'autonomous-pipeline', target_agent: 'codex' }, { senders: ['owner@example.test'] });
  assert.deepEqual(payload, { message_id: 'mail-1', from: 'owner@example.test', original_sender: 'owner@example.test', subject: 'Question', text: 'Plain body', source_authorization: { policy: 'local-allowlist-v1', smtp_identity_verified: false } });
  let called = false;
  await assert.rejects(forwardEmail({ message_id: 'mail-1', from: 'owner@example.test' }, { secret: 'fixture-secret', policy: { senders: ['owner@example.test'] }, endpoint: 'http://127.0.0.1/private', request: async () => { called = true; return new Response('{}'); } }), /public HTTPS URL/);
  assert.equal(called, false);
});

test('Instinct dry-run validates and signs without making a network request', () => {
  assert.deepEqual(dryRunEmail({ message_id: 'dry-run-1', subject: 'Smoke only', from: 'owner@example.test' }, 'fixture-secret', 1_800_000_000_000, { senders: ['owner@example.test'] }), {
    dry_run: true, valid: true, payload_bytes: Buffer.byteLength(JSON.stringify({ message_id: 'dry-run-1', from: 'owner@example.test', original_sender: 'owner@example.test', subject: 'Smoke only', text: '', source_authorization: { policy: 'local-allowlist-v1', smtp_identity_verified: false }, sender: 'instinct' })), signature_ready: true,
  });
});

test('Instinct accepts only the independent HMAC key injected from the DPAPI wrapper', async () => {
  let fileRead = false;
  const secret = await resolveWebhookSecret({ env: { CF_HMAC_SECRET: 'vault-fixture-secret' }, read: async () => { fileRead = true; throw new Error('unexpected file read'); } });
  assert.equal(secret, 'vault-fixture-secret');
  assert.equal(fileRead, false);
  await assert.rejects(resolveWebhookSecret({ env: { BRIDGE_MASTER_TOKEN: 'daemon-only-secret' } }), /CF_HMAC_SECRET/);
});
