import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { handleOpenClawChatCompletions } from '../src/openclaw-adapter.mjs';
import { resolvePurposeToken, verifyPurposeToken } from '../src/scoped-tokens.mjs';

test('wqXKa: openclaw refuses BRIDGE_MASTER_TOKEN fallback when SCOPED_TOKENS_STRICT=1', async () => {
  const baseEnv = {
    BRIDGE_MASTER_TOKEN: 'master-fixture-token',
    AI: { run: async () => ({ response: 'ok' }) },
  };
  assert.equal(resolvePurposeToken(baseEnv, 'openclaw').source, 'master-fallback');
  assert.equal(verifyPurposeToken(baseEnv, 'openclaw', 'master-fixture-token').authorized, true);

  const strictEnv = { ...baseEnv, SCOPED_TOKENS_STRICT: '1' };
  assert.equal(resolvePurposeToken(strictEnv, 'openclaw').token, '');
  assert.equal(resolvePurposeToken(strictEnv, 'openclaw').source, null);
  const verdict = verifyPurposeToken(strictEnv, 'openclaw', 'master-fixture-token');
  assert.equal(verdict.authorized, false);
  assert.equal(verdict.reason, 'purpose_unconfigured');

  const req = new Request('https://bridge.test/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer master-fixture-token', 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'hello' }] }),
  });
  const denied = await handleOpenClawChatCompletions(req, strictEnv);
  assert.equal(denied.status, 401);

  const dedicatedEnv = { ...strictEnv, OPENCLAW_API_TOKEN: 'openclaw-dedicated-token' };
  assert.equal(verifyPurposeToken(dedicatedEnv, 'openclaw', 'openclaw-dedicated-token').authorized, true);
  assert.equal(verifyPurposeToken(dedicatedEnv, 'openclaw', 'master-fixture-token').authorized, false);
});

test('wqXKa: /webhooks/notion ignores payloads missing payload.type before hydration or dispatch', async () => {
  let dispatched = 0;
  let fetched = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched += 1;
    return Response.json({});
  };
  try {
    const stateObj = {
      dispatchEvent: async () => {
        dispatched += 1;
        return { ok: true, status: 'queued', deduplicated: false };
      },
    };
    const env = {
      NOTION_WEBHOOK_SECRET: 'notion-secret-fixture',
      NOTION_TOKEN: 'notion-token-fixture',
      BRIDGE_STATE: { getByName: () => stateObj },
    };
    const ctx = { waitUntil() {} };

    for (const badPayload of [
      { id: 'evt-missing-type', timestamp: new Date().toISOString(), entity: { id: 'page-1', type: 'page' } },
      { id: 'evt-empty-type', type: '', timestamp: new Date().toISOString(), entity: { id: 'page-1', type: 'page' } },
      { id: 'evt-obj-type', type: { bad: true }, timestamp: new Date().toISOString(), entity: { id: 'page-1', type: 'page' } },
    ]) {
      const raw = JSON.stringify(badPayload);
      const sig = `sha256=${createHmac('sha256', env.NOTION_WEBHOOK_SECRET).update(raw).digest('hex')}`;
      const res = await handleIngress(new Request('https://bridge.test/webhooks/notion', {
        method: 'POST',
        headers: { 'x-notion-signature': sig, 'content-type': 'application/json' },
        body: raw,
      }), env, ctx);
      assert.equal(res.status, 200);
      const json = await res.json();
      assert.deepEqual(json, { ok: true, ignored: true, reason: 'event_not_allowlisted' });
    }
    assert.equal(dispatched, 0);
    assert.equal(fetched, 0);

    const okRaw = JSON.stringify({
      id: 'evt-valid-page',
      type: 'page.created',
      timestamp: new Date().toISOString(),
      entity: { id: 'page-1', type: 'page' },
      task: 'Summarize page',
    });
    const okSig = `sha256=${createHmac('sha256', env.NOTION_WEBHOOK_SECRET).update(okRaw).digest('hex')}`;
    const okRes = await handleIngress(new Request('https://bridge.test/webhooks/notion', {
      method: 'POST',
      headers: { 'x-notion-signature': okSig, 'content-type': 'application/json' },
      body: okRaw,
    }), env, ctx);
    assert.equal(okRes.status, 200);
    assert.equal(dispatched, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('wqXKa: run-dsh-dpapi.ps1 feeds vault secrets to planner and interactive launch cleanly', async () => {
  const src = await readFile(new URL('../scripts/run-dsh-dpapi.ps1', import.meta.url), 'utf8');
  assert.match(src, /\$savedPlanEnv\s*=\s*@\{\}/);
  assert.match(src, /foreach\s*\(\$vaultKey in \$vaultSecrets\.Keys\)/);
  assert.match(src, /Invoke-WithScopedProviderEnv\s+-Provider\s+\(\[string\]\$cand\.provider\)\s+-VaultSecrets\s+\$vaultSecrets/);
});

test('wqXKa: chemeng thermo_flash supports two-phase quality and guards two-phase Cp', async () => {
  const src = await readFile(new URL('../plugins/chemeng-core-mcp/server.py', import.meta.url), 'utf8');
  assert.match(src, /def thermo_flash\([\s\S]*?quality:\s*float \| None = None/);
  assert.match(src, /Vapor quality must be in \[0, 1\]/);
  assert.match(src, /iphase_twophase/);
  assert.match(src, /if not is_two_phase:\s*raise cp_exc/);
});
