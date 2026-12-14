import test from 'node:test';
import assert from 'node:assert/strict';
import { invokeOpenAiMeshProvider } from '../src/llm-mesh.mjs';
import { verifyPurposeToken } from '../src/scoped-tokens.mjs';
import { parseStructuredVerdict } from '../src/verdict.mjs';
import { assertPublicUrl } from '../src/security.mjs';
import { generateTailoredRecommendations } from '../src/personalization.mjs';
import { createQuotaMeter } from '../src/metering.mjs';

test('mesh HTTP 200 error/truncation/refusal envelope is failure, not success', async () => {
  for (const payload of [
    { success: false, error: { message: 'x' }, choices: [{ finish_reason: 'stop', message: { content: 'partial' } }] },
    { choices: [{ finish_reason: 'length', message: { content: 'partial' } }] },
    { choices: [{ finish_reason: 'stop', message: { content: 'no', refusal: 'no' } }] },
  ]) {
    await assert.rejects(invokeOpenAiMeshProvider('kilo', {
      task: 'hi', env: { ENABLE_KILO_KEYLESS: '1' },
      fetchImpl: async () => Response.json(payload),
    }), /envelope/);
  }
  const ok = await invokeOpenAiMeshProvider('kilo', {
    task: 'hi', env: { ENABLE_KILO_KEYLESS: '1' },
    fetchImpl: async () => Response.json({ model: 'actual-model', choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] }),
  });
  assert.equal(ok.model, 'actual-model');
});

test('scoped distinctness fails closed on master-fallback and legacy-shared equal values', () => {
  const same = 'same-value-fixture';
  assert.equal(verifyPurposeToken({ BRIDGE_MASTER_TOKEN: same, CF_WEBHOOK_SHARED_SECRET: same }, 'openclaw', same).authorized, false);
  assert.equal(verifyPurposeToken({ CF_WEBHOOK_SHARED_SECRET: same, BRIDGE_MASTER_TOKEN: same }, 'daemon', same).authorized, false);
  assert.equal(verifyPurposeToken({ BRIDGE_MASTER_TOKEN: 'master-fixture', CF_WEBHOOK_SHARED_SECRET: 'shared-fixture' }, 'openclaw', 'master-fixture').authorized, true);
});

test('verdict authority: multiple distinct verdicts malformed, single ok', () => {
  const v = (job) => JSON.stringify({ verdict_version: 1, job_id: job, agent: 'codex', status: 'succeeded', evidence: [{ kind: 'commit', ref: 'abc123' }] });
  assert.equal(parseStructuredVerdict(v('j1')).kind, 'structured');
  assert.equal(parseStructuredVerdict(`${v('j1')}\n${v('j2')}`).kind, 'malformed');
});

test('assertPublicUrl blocks single-label and .svc hosts', () => {
  for (const u of ['https://metadata/x', 'https://intranet/x', 'https://foo.svc/x']) {
    assert.throws(() => assertPublicUrl(u), /SSRF_BLOCKED/);
  }
  assert.equal(assertPublicUrl('https://example.com/x'), 'https://example.com/x');
});

test('recommendation ids are per-user (no cross-user PK collision)', () => {
  const mk = (user_id) => generateTailoredRecommendations({
    user: { user_id, channel: 'telegram' },
    preferences: { proactive_opt_in: 1, channel: 'telegram', user_id },
    interests: [{ topic: 'chess', score: 9 }], existingRecs: [], nowIso: '2026-12-14T00:00:00.000Z',
  })[0].id;
  assert.notEqual(mk('u1'), mk('u2'));
});

test('metering records throwing exec as a query', () => {
  const meter = createQuotaMeter();
  const wrapped = meter.wrapExec(() => { throw new Error('constraint'); });
  assert.throws(() => wrapped('INSERT INTO t VALUES (1)'), /constraint/);
  assert.equal(meter.snapshot().totals_since_boot.queries, 1);
});
