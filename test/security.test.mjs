import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublicUrl, hmacSha256Hex, verifyBridgeHmac } from '../src/security.mjs';

test('SSRF guard blocks local, private, metadata, and mapped addresses', () => {
  for (const url of [
    'http://127.0.0.1/', 'https://127.0.0.1/admin',
    'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/',
    'https://[::1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://localhost/secret',
  ]) assert.throws(() => assertPublicUrl(url), /SSRF_BLOCKED/);
  assert.equal(assertPublicUrl('https://api.github.com/repos/example/project'),
    'https://api.github.com/repos/example/project');
});

test('bridge HMAC accepts a fresh payload and rejects tampering', async () => {
  const secret = 'bridge-secret';
  const now = 1795960000;
  const body = JSON.stringify({ message_id: 'm1' });
  const signature = `sha256=${await hmacSha256Hex(secret, `${now}.${body}`)}`;
  assert.equal(await verifyBridgeHmac({ rawBody: body, timestamp: String(now), signature, secret, nowSeconds: now }), true);
  assert.equal(await verifyBridgeHmac({ rawBody: `${body}x`, timestamp: String(now), signature, secret, nowSeconds: now }), false);
  assert.equal(await verifyBridgeHmac({ rawBody: body, timestamp: String(now - 600), signature, secret, nowSeconds: now }), false);
});
