// Track-C deep re-scan proof-of-fix tests (2026-12-12): classifier
// verdict-key gaps, F12/F13/F14/F15/F16, antigravity $0 model allowlist.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { executeAntigravityCloud } from '../src/antigravity-adapter.mjs';
import { cascadeProviderTimeoutMs } from '../src/llm-mesh.mjs';
import { handleOpenClawChatCompletions } from '../src/openclaw-adapter.mjs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { verifyBridgeHmac } from '../src/security.mjs';

test('classifier: completed/failed/outcome/state verdict shapes are false-success', () => {
  for (const bad of ['completed: false', '{"completed":false}', 'failed: true', '{"failed":true}',
    'outcome: failure', 'state: error', 'OUTCOME: FAILED']) {
    assert.equal(detectFalseSuccessOutput(bad).invalid, true, bad);
  }
  for (const good of ['completed: true', 'failed: false', 'outcome: success', 'state: running',
    'all tests passed', 'error: null']) {
    assert.equal(detectFalseSuccessOutput(good).invalid, false, good);
  }
});

test('F14: cascade timeout uses provider config bounded by remaining budget', () => {
  assert.equal(cascadeProviderTimeoutMs({ providerTimeoutMs: 45_000, remainingMs: 21_950 }), 21_950);
  assert.equal(cascadeProviderTimeoutMs({ providerTimeoutMs: 45_000, remainingMs: 60_000 }), 45_000);
  assert.equal(cascadeProviderTimeoutMs({ timeoutMs: 9_000, providerTimeoutMs: 45_000, remainingMs: 60_000 }), 9_000);
  assert.equal(cascadeProviderTimeoutMs({ remainingMs: 60_000 }), 8_000);
  assert.equal(cascadeProviderTimeoutMs({ providerTimeoutMs: 45_000, remainingMs: -5 }), 1);
});

test('antigravity: non-allowlisted env/caller model is never fetched ($0)', async () => {
  const fetched = [];
  const fetchImpl = async url => {
    fetched.push(String(url));
    return Response.json({ candidates: [{ content: { parts: [{ text: 'ok answer' }] } }] });
  };
  const out = await executeAntigravityCloud({
    prompt: 'hi', model: 'paid-fixture-model',
    env: { GEMINI_API_KEY: 'fixture', GEMINI_MODEL: 'another-paid-fixture' }, fetchImpl,
  });
  assert.equal(out.output, 'ok answer');
  assert.ok(fetched.length >= 1);
  assert.ok(!fetched.some(u => u.includes('paid-fixture')), fetched.join(','));
  // Explicit opt-in restores the named model.
  fetched.length = 0;
  await executeAntigravityCloud({
    prompt: 'hi', model: 'paid-fixture-model',
    env: { GEMINI_API_KEY: 'fixture', MESH_ALLOW_UNKNOWN_COST_MODELS: 'paid-fixture-model' }, fetchImpl,
  });
  assert.ok(fetched[0].includes('paid-fixture-model'));
});

test('F12: OpenClaw fallback error text is redacted before returning', async () => {
  const secret = 'fixture-openclaw-secret-value';
  const env = {
    OPENCLAW_API_TOKEN: 'fixture-token',
    SOME_API_KEY: secret,
    AI: { run: async () => { throw new Error(`upstream failed with key ${secret}`); } },
  };
  const res = await handleOpenClawChatCompletions(new Request('https://bridge.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-token', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
  }), env);
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.ok(!JSON.stringify(body).includes(secret), JSON.stringify(body));
  assert.ok(body.error.message.includes('[REDACTED]'));
});

test('F13: outbound webhook signatures use sha256= format verifyBridgeHmac accepts', async () => {
  const src = readFileSync(new URL('../src/reply-delivery.mjs', import.meta.url), 'utf8');
  assert.equal((src.match(/x-bridge-signature'\] = `sha256=/g) || []).length, 3);
  assert.ok(!/x-bridge-signature'\] = (signature|await)/.test(src), 'no bare-hex signature assignment remains');
  // The prefixed format is exactly what the inbound verifier accepts.
  const { hmacSha256Hex } = await import('../src/security.mjs');
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${await hmacSha256Hex('fixture', `${ts}.{"a":1}`)}`;
  assert.equal(await verifyBridgeHmac({ rawBody: '{"a":1}', timestamp: ts, signature: sig, secret: 'fixture' }), true);
});

test('F15: bootstrap installs Node 24 matching engines', () => {
  const script = readFileSync(new URL('../deploy/oracle-ubuntu-24x7-bootstrap.sh', import.meta.url), 'utf8');
  assert.ok(script.includes('setup_24.x'));
  assert.ok(!script.includes('setup_22.x'));
});
