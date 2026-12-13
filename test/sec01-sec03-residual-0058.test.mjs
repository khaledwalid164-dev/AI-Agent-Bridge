import test from 'node:test';
import assert from 'node:assert/strict';
import { getClientRateBucket, fetchJwksKeysCached } from '../src/oauth-mcp.mjs';

const req = (headers) => new Request('https://example.com/oauth/token', { headers });

test('SEC01 residual: spoofed x-forwarded-for cannot rotate rate bucket', () => {
  assert.equal(getClientRateBucket(req({ 'x-forwarded-for': '1.2.3.4' })), 'ip:unknown');
  assert.equal(getClientRateBucket(req({ 'x-forwarded-for': '5.6.7.8' })), 'ip:unknown');
  assert.equal(getClientRateBucket(req({})), 'ip:unknown');
});

test('SEC01 residual: cf-connecting-ip wins and is the bucket', () => {
  assert.equal(
    getClientRateBucket(req({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.2.3.4' })),
    'ip:203.0.113.9');
});

test('SEC03 residual: JWKS fetch cached + single-flight per env', async () => {
  let calls = 0;
  const env = { CIMD_FETCH: async () => { calls += 1; return new Response(JSON.stringify({ keys: [{ kty: 'EC', kid: 'a' }] }), { status: 200, headers: { 'content-type': 'application/json' } }); } };
  const url = 'https://keys.example.com/jwks.json';
  const [a, b] = await Promise.all([fetchJwksKeysCached(url, env), fetchJwksKeysCached(url, env)]);
  const c = await fetchJwksKeysCached(url, env);
  assert.equal(calls, 1);
  assert.equal(a[0].kid, 'a'); assert.equal(b[0].kid, 'a'); assert.equal(c[0].kid, 'a');
});

test('SEC03 residual: JWKS failure returns [] and is negative-cached', async () => {
  let calls = 0;
  const env = { CIMD_FETCH: async () => { calls += 1; return new Response('nope', { status: 500 }); } };
  const url = 'https://keys.example.com/bad.json';
  assert.deepEqual(await fetchJwksKeysCached(url, env), []);
  assert.deepEqual(await fetchJwksKeysCached(url, env), []);
  assert.equal(calls, 1);
});

test('SEC03 residual: distinct env objects do not share JWKS cache', async () => {
  let calls = 0;
  const mk = () => ({ CIMD_FETCH: async () => { calls += 1; return new Response(JSON.stringify({ keys: [{ kty: 'RSA' }] }), { status: 200 }); } });
  const url = 'https://keys.example.com/shared.json';
  await fetchJwksKeysCached(url, mk());
  await fetchJwksKeysCached(url, mk());
  assert.equal(calls, 2);
});
