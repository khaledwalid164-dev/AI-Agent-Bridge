import assert from 'node:assert/strict';
import test from 'node:test';
import { readBoundedTextBody } from '../src/security.mjs';
import { handleOAuthRequest } from '../src/oauth-mcp.mjs';
import { handleOpenClawChatCompletions, handleOpenClawHookAgent } from '../src/openclaw-adapter.mjs';
import { createStandaloneMcpA2aHandler, executeAntigravityCloud } from '../src/antigravity-adapter.mjs';
import { handleIngress } from '../src/ingress.mjs';

// A body stream of `chunks` 8KiB chunks that records how many were pulled.
// A full-buffer reader (request.text()) pulls every chunk before any
// length check; a streaming-capped reader must cancel near the cap.
function countingRequest(url, { headers = {}, chunks = 64 } = {}) {
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      if (pulls > chunks) { controller.close(); return; }
      controller.enqueue(new TextEncoder().encode('x'.repeat(8192)));
    },
  });
  const request = new Request(url, { method: 'POST', headers, body: stream, duplex: 'half' });
  return { request, pulls: () => pulls };
}

test('round5/6 readBoundedTextBody cancels oversized stream early and passes small bodies', async () => {
  const big = countingRequest('https://edge/x');
  await assert.rejects(readBoundedTextBody(big.request, 32768), err => err.code === 'PAYLOAD_TOO_LARGE' && err.status === 413);
  assert.ok(big.pulls() <= 8, `pulled ${big.pulls()} of 64 chunks before rejecting`);
  const small = new Request('https://edge/x', { method: 'POST', body: 'héllo' });
  assert.equal(await readBoundedTextBody(small, 32768), 'héllo');
  // Byte cap, not char cap: 20000 two-byte chars = 40000 bytes > 32768.
  const wide = new Request('https://edge/x', { method: 'POST', body: 'é'.repeat(20000) });
  await assert.rejects(readBoundedTextBody(wide, 32768), err => err.code === 'PAYLOAD_TOO_LARGE');
});

test('round5/6 unauthenticated OAuth register body is stream-capped before DO', async () => {
  const big = countingRequest('https://edge/oauth/register', { headers: { 'content-type': 'application/json' } });
  let doTouched = false;
  const res = await handleOAuthRequest(big.request, {}, () => ({
    registerOAuthClient: async () => { doTouched = true; },
    checkOAuthRegisterRate: async () => ({ allowed: true }),
  }));
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Payload too large/);
  assert.equal(doTouched, false);
  assert.ok(big.pulls() <= 8, `pulled ${big.pulls()} of 64 chunks`);
});

test('round5/6 OpenClaw chat + hook bodies are stream-capped (413 early)', async () => {
  const chat = countingRequest('https://edge/v1/chat/completions', { headers: { authorization: 'Bearer tok' } });
  const chatRes = await handleOpenClawChatCompletions(chat.request, { OPENCLAW_API_TOKEN: 'tok' });
  assert.equal(chatRes.status, 413);
  assert.ok(chat.pulls() <= 12, `chat pulled ${chat.pulls()} of 64 chunks`);
  const hook = countingRequest('https://edge/hooks/agent', { headers: { authorization: 'Bearer hook', 'idempotency-key': 'k1' } });
  const hookRes = await handleOpenClawHookAgent(hook.request, { OPENCLAW_HOOKS_TOKEN: 'hook' }, null, () => ({ dispatchEvent: async () => { throw new Error('must not dispatch'); } }));
  assert.equal(hookRes.status, 413);
  assert.ok(hook.pulls() <= 12, `hook pulled ${hook.pulls()} of 64 chunks`);
});

test('round5/6 Antigravity standalone body capped; upstream Gemini body capped', async () => {
  const handler = createStandaloneMcpA2aHandler({ ANTIGRAVITY_STANDALONE_TOKEN: 'tok' });
  const big = countingRequest('https://edge/mcp', { headers: { authorization: 'Bearer tok' } });
  const res = await handler(big.request);
  assert.equal(res.status, 413);
  assert.ok(big.pulls() <= 12, `standalone pulled ${big.pulls()} of 64 chunks`);
  await assert.rejects(
    executeAntigravityCloud({
      prompt: 'hi',
      env: { GEMINI_API_KEY: 'k' },
      fetchImpl: async () => new Response('x'.repeat(300000), { status: 200, headers: { 'content-type': 'application/json' } }),
    }),
    /Payload too large/,
  );
});

test('round5/6 analytics POST body is stream-capped before DO proxy', async () => {
  const big = countingRequest('https://edge/analytics/preferences', { headers: { authorization: 'Bearer master', 'content-type': 'application/json' } });
  let doTouched = false;
  const env = {
    BRIDGE_MASTER_TOKEN: 'master',
    CF_WEBHOOK_SHARED_SECRET: 'shared',
    BRIDGE_STATE: { getByName: () => ({ fetch: async () => { doTouched = true; return Response.json({}); } }) },
  };
  const res = await handleIngress(big.request, env, null);
  assert.equal(res.status, 413);
  assert.equal(doTouched, false);
  assert.ok(big.pulls() <= 8, `analytics pulled ${big.pulls()} of 64 chunks`);
});
