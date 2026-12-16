// Proof tests: scoped per-purpose tokens, author-labelled replies
// (incl. ChatGPT), decentralized mesh protocol + /mesh/relay route.
// All token values below are test fixtures, never real secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PURPOSE_TOKENS, isScopedTokensStrict, purposeTokenStatus,
  resolvePurposeToken, verifyBearerPurpose, verifyPurposeToken,
} from '../src/scoped-tokens.mjs';
import {
  MESH_MAX_HOPS, createMeshSeenSet, decideMeshRelay, meshDedupKey,
  meshDigest, meshDigestDiff, nextLamport, resolveMeshDisplay,
  selectRelayPeers, signMeshEnvelope, sortMeshEnvelopes,
  validateMeshEnvelope, verifyMeshEnvelope,
} from '../src/mesh-protocol.mjs';
import { AUTHOR_AGENTS, labelAgentReply } from '../src/telegram-agents.mjs';
import { consensusDisagreementText, consensusFinalText, consensusSingleAgentText } from '../src/dual-consensus.mjs';
import { verifyBearerOrOAuthToken } from '../src/oauth-mcp.mjs';
import { handleIngress } from '../src/ingress.mjs';

const FULL_ENV = {
  CF_WEBHOOK_SHARED_SECRET: 'legacy-shared-fixture',
  BRIDGE_DAEMON_TOKEN: 'daemon-fixture',
  BRIDGE_INTERNAL_DO_TOKEN: 'internal-do-fixture',
  BRIDGE_INTERNAL_MCP_TOKEN: 'internal-mcp-fixture',
  BRIDGE_JOB_CALLBACK_TOKEN: 'job-callback-fixture',
  CLOUD_CALLBACK_SECRET: 'runner-callback-fixture',
  BRIDGE_MESH_RELAY_TOKEN: 'mesh-relay-fixture',
  OPENCLAW_API_TOKEN: 'openclaw-fixture',
  BRIDGE_MASTER_TOKEN: 'operator-fixture',
};
const TOKEN_BY_PURPOSE = {
  daemon: 'daemon-fixture', 'internal-do': 'internal-do-fixture',
  'internal-mcp': 'internal-mcp-fixture', 'job-callback': 'job-callback-fixture',
  'runner-callback': 'runner-callback-fixture',
  'mesh-relay': 'mesh-relay-fixture', openclaw: 'openclaw-fixture',
  operator: 'operator-fixture',
};

test('scoped tokens: each purpose token works only on its own surface', () => {
  for (const [purpose, token] of Object.entries(TOKEN_BY_PURPOSE)) {
    const own = verifyPurposeToken(FULL_ENV, purpose, token);
    assert.equal(own.authorized, true, purpose);
    assert.equal(own.source, 'purpose', purpose);
    for (const [otherPurpose, otherToken] of Object.entries(TOKEN_BY_PURPOSE)) {
      if (otherPurpose === purpose) continue;
      assert.equal(verifyPurposeToken(FULL_ENV, purpose, otherToken).authorized, false,
        `${otherPurpose} token must not unlock ${purpose}`);
    }
    // Legacy shared secret is retired on every surface once issued.
    assert.equal(verifyPurposeToken(FULL_ENV, purpose, 'legacy-shared-fixture').authorized, false, purpose);
  }
  assert.equal(verifyPurposeToken(FULL_ENV, 'daemon', 'daemon-fixture').scope, 'mcp:read mcp:private mcp:write');
  assert.match(verifyPurposeToken(FULL_ENV, 'operator', 'operator-fixture').scope, /bridge:control/);
  assert.equal(verifyPurposeToken(FULL_ENV, 'nope', 'daemon-fixture').reason, 'unknown_purpose');
  assert.equal(verifyBearerPurpose(FULL_ENV, 'daemon', 'Bearer daemon-fixture').authorized, true);
  assert.equal(verifyBearerPurpose(FULL_ENV, 'daemon', 'daemon-fixture').authorized, false);
});

test('scoped tokens: legacy fallback only pre-issuance, strict mode kills it', () => {
  const legacyOnly = { CF_WEBHOOK_SHARED_SECRET: 'legacy-shared-fixture', BRIDGE_MASTER_TOKEN: 'operator-fixture' };
  for (const purpose of ['daemon', 'internal-do', 'internal-mcp', 'job-callback']) {
    const verdict = verifyPurposeToken(legacyOnly, purpose, 'legacy-shared-fixture');
    assert.equal(verdict.authorized, true, purpose);
    assert.equal(verdict.source, 'legacy-shared', purpose);
  }
  for (const purpose of ['runner-callback', 'mesh-relay', 'openclaw']) {
    assert.equal(verifyPurposeToken(legacyOnly, purpose, 'legacy-shared-fixture').authorized, false, purpose);
  }
  // OpenClaw master fallback is the landed rule, preserved.
  assert.equal(verifyPurposeToken(legacyOnly, 'openclaw', 'operator-fixture').source, 'master-fallback');
  const strict = { ...legacyOnly, SCOPED_TOKENS_STRICT: '1' };
  assert.equal(isScopedTokensStrict(strict), true);
  assert.equal(isScopedTokensStrict({ SCOPED_TOKENS_STRICT: 'true' }), false, 'exact-1 only');
  for (const purpose of ['daemon', 'internal-do', 'internal-mcp', 'job-callback']) {
    assert.equal(verifyPurposeToken(strict, purpose, 'legacy-shared-fixture').authorized, false, purpose);
    assert.equal(resolvePurposeToken(strict, purpose).token, '', purpose);
  }
});

test('scoped tokens: copy-pasted identical values fail closed, status leaks no values', () => {
  const cloned = { ...FULL_ENV, BRIDGE_INTERNAL_DO_TOKEN: 'daemon-fixture' };
  assert.equal(verifyPurposeToken(cloned, 'daemon', 'daemon-fixture').reason, 'purpose_token_not_distinct');
  assert.equal(verifyPurposeToken(cloned, 'internal-do', 'daemon-fixture').reason, 'purpose_token_not_distinct');
  const equalsShared = { ...FULL_ENV, BRIDGE_DAEMON_TOKEN: 'legacy-shared-fixture' };
  assert.equal(verifyPurposeToken(equalsShared, 'daemon', 'legacy-shared-fixture').reason, 'purpose_token_not_distinct');
  const status = purposeTokenStatus(FULL_ENV);
  assert.equal(status.length, Object.keys(PURPOSE_TOKENS).length);
  assert.ok(status.every(row => row.configured && row.distinct && row.effective_source === 'purpose'));
  const serialized = JSON.stringify(status);
  for (const token of Object.values(TOKEN_BY_PURPOSE)) assert.ok(!serialized.includes(token), 'no values in status');
});

test('scoped tokens: static MCP accepts daemon/internal-mcp only, never control or shared-after-issuance', async () => {
  const req = token => new Request('https://bridge.test/mcp', { headers: { authorization: `Bearer ${token}` } });
  const daemon = await verifyBearerOrOAuthToken(req('daemon-fixture'), FULL_ENV, null);
  assert.deepEqual([daemon.authorized, daemon.actor, daemon.scope], [true, 'daemon', 'mcp:read mcp:private mcp:write']);
  const internal = await verifyBearerOrOAuthToken(req('internal-mcp-fixture'), FULL_ENV, null);
  assert.deepEqual([internal.authorized, internal.actor], [true, 'internal-mcp']);
  for (const token of ['legacy-shared-fixture', 'internal-do-fixture', 'mesh-relay-fixture', 'runner-callback-fixture']) {
    assert.equal((await verifyBearerOrOAuthToken(req(token), FULL_ENV, null)).authorized, false, token);
  }
  const master = await verifyBearerOrOAuthToken(req('operator-fixture'), FULL_ENV, null);
  assert.match(master.scope, /bridge:control/);
  // Daemon issued but internal-mcp not: shared must not sneak via fallback.
  const partial = { CF_WEBHOOK_SHARED_SECRET: 'legacy-shared-fixture', BRIDGE_DAEMON_TOKEN: 'daemon-fixture' };
  assert.equal((await verifyBearerOrOAuthToken(req('legacy-shared-fixture'), partial, null)).authorized, false);
  assert.equal((await verifyBearerOrOAuthToken(req('daemon-fixture'), partial, null)).authorized, true);
});

test('author-labelled replies: trio + ChatGPT tagged, providers never dressed as agents', () => {
  assert.deepEqual([...AUTHOR_AGENTS], ['muse', 'instinct', 'dot', 'chatgpt']);
  assert.equal(labelAgentReply('chatgpt', 'done'), '[ChatGPT] done');
  assert.equal(labelAgentReply('chatgpt', '[Muse] fake'), '[ChatGPT] fake'); // spoofed tag stripped
  assert.equal(labelAgentReply('dot', '[dot] done'), '[dot] done');
  assert.equal(labelAgentReply('cohere', 'done'), 'done');
  const votes = {
    muse: { ok: true, answer: 'yes', confidence: 0.9, uncertainties: [] },
    instinct: { ok: true, answer: 'yes', confidence: 0.8, uncertainties: [] },
    dot: { ok: true, answer: 'no', confidence: 0.7, uncertainties: [] },
    chatgpt: { ok: true, answer: 'yes', confidence: 0.6, uncertainties: [] },
  };
  const participants = ['muse', 'instinct', 'dot', 'chatgpt'];
  const fin = consensusFinalText({
    votes, participants, round: 1,
    evaluation: { majority: ['muse', 'instinct', 'chatgpt'], dissent: ['dot'], failed: [], pending: [], similarity: 0.9 },
  });
  assert.ok(fin.startsWith('[Muse] yes'), fin);
  assert.match(fin, /\[dot\] no/);
  const dis = consensusDisagreementText({
    votes, participants, evaluation: { reason: 'no_majority' },
  });
  for (const tag of ['[Muse]', '[Instinct]', '[dot]', '[ChatGPT]']) assert.ok(dis.includes(tag), tag);
  const single = consensusSingleAgentText({ agent: 'chatgpt', vote: votes.chatgpt, participants });
  assert.ok(single.startsWith('[ChatGPT] yes'), single);
});

function envelope(overrides = {}) {
  return {
    mesh_version: 1, id: 'msg-1', correlation_id: 'corr-1', author: 'muse',
    type: 'INFO', body: 'verified: suite green', lamport: 1, hops: 0,
    supersedes: null, created_at: '2026-12-13T18:30:00.000Z', ...overrides,
  };
}

test('mesh: envelope validation is strict and refuses credential-shaped bodies', () => {
  assert.equal(validateMeshEnvelope(envelope()).ok, true);
  assert.ok(validateMeshEnvelope(envelope({ author: 'cohere' })).issues.includes('author_not_peer'));
  assert.ok(validateMeshEnvelope(envelope({ hops: MESH_MAX_HOPS + 1 })).issues.includes('hops_out_of_bounds'));
  assert.ok(validateMeshEnvelope(envelope({ extra: 1 })).issues.includes('unknown_key:extra'));
  assert.ok(validateMeshEnvelope(envelope({ body: 'Bearer abcdefghijklmnopqrstuvwxyz012345' })).issues.includes('body_credential_shaped'));
  assert.ok(validateMeshEnvelope(envelope({ type: 'DISSENT', supersedes: 'msg-0' })).issues.includes('dissent_cannot_supersede'));
  assert.equal(validateMeshEnvelope(envelope({ body: 'token name BRIDGE_MESH_RELAY_TOKEN only' })).ok, true);
});

test('mesh: signing binds authored fields; unsigned hop increment rejected', async () => {
  const signed = await signMeshEnvelope(envelope(), 'author-fixture');
  assert.equal((await verifyMeshEnvelope(signed, () => 'author-fixture')).ok, true);
  assert.equal((await verifyMeshEnvelope({ ...signed, body: 'tampered' }, () => 'author-fixture')).ok, false);
  assert.equal((await verifyMeshEnvelope({ ...signed, author: 'instinct' }, () => 'author-fixture')).ok, false);
  assert.equal((await verifyMeshEnvelope({ ...signed, hops: 2 }, () => 'author-fixture')).ok, false, 'unsigned hops rejected');
  assert.equal((await verifyMeshEnvelope(signed, () => '')).issues[0], 'author_secret_unconfigured');
  await assert.rejects(() => signMeshEnvelope(envelope({ author: 'cohere' }), 'x'));
});

test('mesh: dedup, claim stand-down, TTL takeover, max hops', () => {
  const seen = createMeshSeenSet(2);
  const first = decideMeshRelay({ envelope: envelope(), seen, self: 'instinct', nowMs: 1000 });
  assert.equal(first.action, 'deliver_and_relay');
  assert.equal(first.relay_envelope.hops, 1);
  assert.equal(first.claim.agent, 'instinct');
  seen.add(first.dedup_key);
  assert.equal(decideMeshRelay({ envelope: envelope(), seen, self: 'dot', nowMs: 1000 }).action, 'drop_duplicate');
  const claimed = decideMeshRelay({
    envelope: envelope({ id: 'msg-2' }), seen: createMeshSeenSet(), self: 'dot', nowMs: 1000,
    claims: [{ correlation_id: 'corr-1', agent: 'instinct', expires_at: 5000 }],
  });
  assert.deepEqual([claimed.action, claimed.reason, claimed.claimed_by], ['deliver_only', 'relay_claimed', 'instinct']);
  const takeover = decideMeshRelay({
    envelope: envelope({ id: 'msg-3' }), seen: createMeshSeenSet(), self: 'dot', nowMs: 6000,
    claims: [{ correlation_id: 'corr-1', agent: 'instinct', expires_at: 5000 }],
  });
  assert.deepEqual([takeover.action, takeover.reason, takeover.takeover_from],
    ['deliver_and_relay', 'claim_expired_takeover', 'instinct']);
  const maxed = decideMeshRelay({ envelope: envelope({ id: 'msg-4', hops: MESH_MAX_HOPS }), self: 'dot', nowMs: 1000 });
  assert.deepEqual([maxed.action, maxed.reason], ['deliver_only', 'max_hops']);
  const own = decideMeshRelay({ envelope: envelope({ id: 'msg-5' }), self: 'muse', nowMs: 1000 });
  assert.deepEqual([own.action, own.reason], ['deliver_only', 'own_envelope']);
});

test('mesh: Lamport order, supersedes keeps DISSENT visible, digest diff, deterministic fanout', async () => {
  assert.equal(nextLamport(3, 7), 8);
  assert.equal(nextLamport(7, 3), 8);
  const a = envelope({ id: 'a', lamport: 2, author: 'dot' });
  const b = envelope({ id: 'b', lamport: 2, author: 'chatgpt' });
  const c = envelope({ id: 'c', lamport: 1, author: 'muse' });
  assert.deepEqual(sortMeshEnvelopes([a, b, c]).map(e => e.id), ['c', 'b', 'a']);
  const dissent = envelope({ id: 'd', type: 'DISSENT', lamport: 3, author: 'instinct' });
  const superseder = envelope({ id: 'e', lamport: 4, supersedes: 'd' });
  const old = envelope({ id: 'f', lamport: 1 });
  const newer = envelope({ id: 'g', lamport: 5, supersedes: 'f' });
  const display = resolveMeshDisplay([dissent, superseder, old, newer]).map(e => e.id);
  assert.ok(display.includes('d'), 'dissent never superseded away');
  assert.ok(!display.includes('f'), 'superseded info hidden behind successor');
  const mine = await meshDigest(['x', 'y']);
  const theirs = await meshDigest(['y', 'z']);
  assert.deepEqual(meshDigestDiff(mine, theirs), { missing_here: ['z'], missing_there: ['x'], converged: false });
  assert.equal(meshDigestDiff(mine, mine).converged, true);
  const peers1 = selectRelayPeers({ envelope: envelope(), self: 'instinct' });
  const peers2 = selectRelayPeers({ envelope: envelope(), self: 'instinct' });
  assert.deepEqual(peers1, peers2, 'deterministic, no coordinator');
  assert.ok(!peers1.includes('muse') && !peers1.includes('instinct'), 'never author/self');
  assert.equal(meshDedupKey(envelope()), 'corr-1+muse+msg-1');
});

test('mesh route: gate default-off, purpose auth, per-author signature, dedup decision', async () => {
  const signed = await signMeshEnvelope(envelope(), 'muse-author-fixture');
  const post = (env, token, body) => handleIngress(new Request('https://bridge.test/mesh/relay', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  }), env);
  const base = { ...FULL_ENV, BRIDGE_MESH_MUSE_TOKEN: 'muse-author-fixture' };
  assert.equal((await post(base, 'mesh-relay-fixture', { envelope: signed })).status, 403, 'gate off by default');
  const on = { ...base, MESH_PROTOCOL_ENABLED: '1' };
  assert.equal((await post(on, 'daemon-fixture', { envelope: signed })).status, 401, 'daemon token cannot relay mesh');
  assert.equal((await post(on, 'legacy-shared-fixture', { envelope: signed })).status, 401);
  const ok = await post(on, 'mesh-relay-fixture', { envelope: signed });
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.equal(okBody.action, 'deliver_and_relay');
  assert.equal(okBody.author_attribution, 'per-author-token');
  assert.equal(okBody.relay_envelope.hops, 1);
  assert.ok(Array.isArray(okBody.relay_to) && okBody.digest.hash);
  const dup = await post(on, 'mesh-relay-fixture', { envelope: signed, seen_ids: [okBody.dedup_key] });
  assert.equal((await dup.json()).action, 'drop_duplicate');
  const forged = await signMeshEnvelope(envelope({ id: 'msg-9' }), 'mesh-relay-fixture');
  assert.equal((await post(on, 'mesh-relay-fixture', { envelope: forged })).status, 401,
    'relay token cannot sign as muse once per-author token exists');
  const unconfigured = { MESH_PROTOCOL_ENABLED: '1' };
  assert.equal((await post(unconfigured, 'anything', { envelope: signed })).status, 503, 'fail closed unconfigured');
});

test('ingress /status: daemon purpose token only, status shows names not values', async () => {
  const env = {
    ...FULL_ENV,
    BRIDGE_STATE: {
      getByName: () => ({
        status: async () => ({ control_mode: 'RUNNING', daemons_connected: 1, jobs: {}, dead_letter: 0 }),
      }),
    },
  };
  const get = token => handleIngress(new Request('https://bridge.test/status', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  }), env);
  const daemon = await (await get('daemon-fixture')).json();
  assert.equal(daemon.control_mode, 'RUNNING');
  assert.ok(Array.isArray(daemon.purpose_tokens));
  assert.ok(!JSON.stringify(daemon).includes('daemon-fixture'));
  for (const token of ['legacy-shared-fixture', 'internal-do-fixture', 'operator-fixture', null]) {
    const body = await (await get(token)).json();
    assert.equal(body.control_mode, undefined, String(token));
    assert.equal(body.ok, true, String(token));
  }
});
