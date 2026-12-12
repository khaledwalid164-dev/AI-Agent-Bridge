import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPublicUrl, canonicalJcs, canonicalJsonStringify, hmacSha256Hex, redactSensitiveText, signAgentCard, verifyBridgeHmac, verifyNotionSignature } from '../src/security.mjs';

test('A2A JCS signature verifies as detached ES256 with the published public key', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = { ...await crypto.subtle.exportKey('jwk', pair.privateKey), kid: 'test-key' };
  const publicJwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid: 'test-key' };
  const card = { name: 'Bridge', capabilities: { streaming: false }, version: '1.0' };
  const detached = await signAgentCard(card, JSON.stringify(privateJwk), JSON.stringify(publicJwk));
  const toBase64url = value => Buffer.from(value).toString('base64url');
  const signedInput = `${detached.protected}.${toBase64url(canonicalJcs(card))}`;
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, Buffer.from(detached.signature, 'base64url'), new TextEncoder().encode(signedInput)), true);
});

test('SSRF guard blocks local, private, metadata, and mapped addresses', () => {
  for (const url of [
    'http://127.0.0.1/', 'https://127.0.0.1/admin',
    'https://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/',
    'https://[::1]/', 'https://[::ffff:a9fe:a9fe]/', 'https://[::127.0.0.1]/',
    'https://[64:ff9b::a9fe:a9fe]/', 'https://[2002:a9fe:a9fe::]/',
    'https://[::ffff:0:a9fe:a9fe]/', 'https://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/',
    'https://192.0.2.1/', 'https://192.88.99.1/', 'https://198.18.0.1/',
    'https://198.51.100.2/', 'https://203.0.113.5/', 'https://localhost/secret',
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
test('redacts configured and common credential patterns from diagnostics', () => {
  const message = 'provider error Bearer abcdefghijklmnop xoxb-1234567890 AIza123456789012345678901234567890 deadbeefdeadbeefdeadbeefdeadbeef';
  const redacted = redactSensitiveText(message, ['abcdefghijklmnop']);
  assert.doesNotMatch(redacted, /abcdefghijklmnop|xoxb-123|AIza123/); // N149 32-hex kept (SHA-like)
  assert.match(redacted, /REDACTED/);
});

test('canonicalJsonStringify normalizes object key ordering and Notion verifies timestamp freshness', async () => {
  assert.equal(canonicalJsonStringify({ b: 2, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":2}');
  const secret = 'notion-secret';
  const now = 1795960000;
  const freshBody = JSON.stringify({ id: 'n1', timestamp: now });
  const freshSig = `sha256=${await hmacSha256Hex(secret, freshBody)}`;
  assert.equal(await verifyNotionSignature({ rawBody: freshBody, signature: freshSig, secret, timestamp: now, nowSeconds: now }), true);
  assert.equal(await verifyNotionSignature({ rawBody: freshBody, signature: freshSig, secret, timestamp: now - 600, nowSeconds: now }), false);
});

