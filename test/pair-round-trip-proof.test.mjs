// Track D (2026-12-16): pair round-trip proof harness. A signed
// question A->B + signed reply B->A is verifiable offline; the proof
// record must never claim live or queue-free transit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { attestMeshRelay, buildMeshEnvelope, verifyPairRoundTrip } from '../src/mesh-consensus.mjs';

const ENV = {
  MESH_MUSE_SIGNING_SECRET: 'pair-muse-fixture',
  MESH_INSTINCT_SIGNING_SECRET: 'pair-instinct-fixture',
  MESH_DOT_SIGNING_SECRET: 'pair-dot-fixture',
  MESH_CHATGPT_SIGNING_SECRET: 'pair-chatgpt-fixture',
};
const NOW = 1_800_000_000_000;

async function pair(env = ENV, overrides = {}) {
  const question = await buildMeshEnvelope({
    correlationId: 'pair-1', kind: 'question', from: 'muse', to: 'dot',
    lamport: 3, round: 1, payload: { text: 'ping?' }, nowMs: NOW, env,
    ...(overrides.question ?? {}),
  });
  const reply = await buildMeshEnvelope({
    correlationId: 'pair-1', kind: 'vote', from: 'dot', to: 'muse',
    lamport: 4, round: 1, payload: { output: 'pong' }, nowMs: NOW + 1000, env,
    ...(overrides.reply ?? {}),
  });
  return { question, reply };
}

test('valid signed pair verifies offline and never overclaims', async () => {
  const { question, reply } = await pair();
  const proof = await verifyPairRoundTrip(question, reply, ENV, { nowMs: NOW + 2000 });
  assert.equal(proof.ok, true);
  assert.deepEqual(proof.pair, ['muse', 'dot']);
  assert.equal(proof.transit, 'direct-envelope-hop0');
  assert.equal(proof.live, false, 'envelope proof is not live proof');
  assert.equal(proof.central_transit, 'unknown-envelope-cannot-prove-no-queue-transit');
  assert.equal(proof.proof_scope, 'signed-envelope-pair-offline');
});

test('forged reply author and wrong target/correlation reject', async () => {
  const { question, reply } = await pair();
  // Body/from relabelled to another peer: signature no longer matches.
  const forged = { ...reply, from: 'instinct' };
  assert.equal((await verifyPairRoundTrip(question, forged, ENV, { nowMs: NOW + 2000 })).ok, false);
  // A genuine signed vote from a third peer is not the target's reply.
  const third = await buildMeshEnvelope({
    correlationId: 'pair-1', kind: 'vote', from: 'instinct', to: 'muse',
    lamport: 4, round: 1, payload: { output: 'me too' }, nowMs: NOW + 1000, env: ENV,
  });
  assert.equal((await verifyPairRoundTrip(question, third, ENV, { nowMs: NOW + 2000 })).reason, 'reply_not_from_target');
  const wrongCorr = await buildMeshEnvelope({
    correlationId: 'pair-2', kind: 'vote', from: 'dot', to: 'muse',
    lamport: 4, round: 1, payload: { output: 'pong' }, nowMs: NOW + 1000, env: ENV,
  });
  assert.equal((await verifyPairRoundTrip(question, wrongCorr, ENV, { nowMs: NOW + 2000 })).reason, 'correlation_mismatch');
  // Broadcast (undirected) question cannot anchor a pair proof.
  const broadcast = await buildMeshEnvelope({
    correlationId: 'pair-1', kind: 'question', from: 'muse',
    lamport: 3, round: 1, payload: { text: 'anyone?' }, nowMs: NOW, env: ENV,
  });
  assert.equal((await verifyPairRoundTrip(broadcast, reply, ENV, { nowMs: NOW + 2000 })).reason, 'question_not_directed');
});

test('replay, expiry, stale lamport and shared-secret impersonation fail closed', async () => {
  const { question, reply } = await pair();
  assert.equal(
    (await verifyPairRoundTrip(question, reply, ENV, { nowMs: NOW + 2000, seenIds: [reply.id] })).reason,
    'replay_seen_id',
  );
  assert.equal(
    (await verifyPairRoundTrip(question, reply, ENV, { nowMs: reply.expires_at + 1 })).ok, false,
    'expired pair never proves',
  );
  const stale = await buildMeshEnvelope({
    correlationId: 'pair-1', kind: 'vote', from: 'dot', to: 'muse',
    lamport: 3, round: 1, payload: { output: 'pong' }, nowMs: NOW + 1000, env: ENV,
  });
  assert.equal((await verifyPairRoundTrip(question, stale, ENV, { nowMs: NOW + 2000 })).reason, 'lamport_not_advancing');
  // Same secret configured for both peers proves membership, not
  // authorship: signing itself already fails closed.
  const shared = { ...ENV, MESH_DOT_SIGNING_SECRET: ENV.MESH_MUSE_SIGNING_SECRET };
  await assert.rejects(pair(shared), /is not configured/);
  assert.equal((await verifyPairRoundTrip(question, reply, shared, { nowMs: NOW + 2000 })).ok, false);
});

test('relayed legs are labelled relayed, unsigned hops reject', async () => {
  const { question, reply } = await pair();
  const relayedReply = await attestMeshRelay(reply, 'instinct', ENV);
  const proof = await verifyPairRoundTrip(question, relayedReply, ENV, { nowMs: NOW + 2000 });
  assert.equal(proof.ok, true);
  assert.equal(proof.transit, 'relayed-envelope');
  assert.deepEqual(proof.hops, { question: 0, reply: 1 });
  const unsignedHop = { ...reply, hop: 1, relayed_by: ['instinct'] };
  assert.equal((await verifyPairRoundTrip(question, unsignedHop, ENV, { nowMs: NOW + 2000 })).ok, false);
});
