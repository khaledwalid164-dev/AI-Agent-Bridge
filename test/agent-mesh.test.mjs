import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  isMeshEnabled, meshSecretEnvName, hlcTick, hlcReceive, hlcCompare,
  channelTier, planRoute, meshReachability, createEnvelope, verifyEnvelope,
  relayEnvelope, DedupStore, ClaimTable, versionVector, meshDigest,
  planAntiEntropy, gossipPeers, mergeEnvelopeLogs, tallyMeshVotes,
  appendMeshAuditEntry, verifyMeshAuditChain, MESH_MAX_TTL_HOPS,
} from '../src/agent-mesh.mjs';

const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
const ON = { MESH_ENABLED: '1', MUSE_ENABLED: '1', INSTINCT_ENABLED: '1', DOT_ENABLED: '1' };
const SECRET = 'mesh-test-secret-value';

test('mesh gate is exact-1 and default-off', () => {
  assert.equal(isMeshEnabled({}), false);
  assert.equal(isMeshEnabled({ MESH_ENABLED: 'true' }), false);
  assert.equal(isMeshEnabled({ MESH_ENABLED: ' 1' }), false);
  assert.equal(isMeshEnabled({ MESH_ENABLED: '1' }), true);
  assert.equal(isMeshEnabled(null), false);
});

test('secret env names only, derived per agent', () => {
  assert.equal(meshSecretEnvName('claude-code'), 'MESH_SECRET_CLAUDE_CODE');
  assert.equal(meshSecretEnvName('Bad Name!'), null);
});

test('HLC ticks, receives and totally orders', () => {
  const a = hlcTick(null, 100, 'muse');
  const b = hlcTick(a, 90, 'muse'); // wall clock went backwards
  assert.deepEqual(b, { ms: 100, counter: 1, node: 'muse' });
  const c = hlcReceive(b, { ms: 120, counter: 3, node: 'dot' }, 110, 'muse');
  assert.deepEqual(c, { ms: 120, counter: 4, node: 'muse' });
  assert.ok(hlcCompare(a, b) < 0 && hlcCompare(b, a) > 0 && hlcCompare(a, a) === 0);
});

test('direct channels first, intermediaries only as fallback', () => {
  assert.equal(channelTier('worker'), 0);
  assert.ok(channelTier('daemon') > 0 && channelTier('slack') > channelTier('daemon'));
  const gemini = planRoute({ registry, from: 'muse', to: 'gemini', env: ON });
  assert.equal(gemini.ok, true);
  assert.equal(gemini.direct_first, true);
  assert.equal(gemini.attempts[0].channel, 'worker');
  assert.ok(gemini.attempts.slice(1).every(a => !a.direct));
  const codex = planRoute({ registry, from: 'muse', to: 'codex', env: ON });
  assert.equal(codex.direct_first, false);
  assert.ok(codex.attempts.every(a => !a.direct), 'codex has no direct channel in registry');
});

test('trio agents are never substituted; fallback agents may be, labeled', () => {
  const instinct = planRoute({ registry, from: 'muse', to: 'instinct', env: ON });
  assert.deepEqual(instinct.substitutes, []);
  assert.equal(instinct.no_substitute_reason, 'trio_never_substituted');
  const gemini = planRoute({ registry, from: 'muse', to: 'gemini', env: ON });
  assert.ok(gemini.substitutes.length > 0);
  assert.ok(gemini.substitutes.every(s => s.substitute && s.direct && s.agent !== 'gemini'));
});

test('route planning fails closed: mesh off, gate closed, unknown, self', () => {
  assert.equal(planRoute({ registry, from: 'muse', to: 'gemini', env: {} }).reason, 'mesh_disabled');
  assert.equal(planRoute({ registry, from: 'muse', to: 'instinct', env: { MESH_ENABLED: '1' } }).reason, 'target_gate_closed:instinct');
  assert.equal(planRoute({ registry, from: 'muse', to: 'nope', env: ON }).reason, 'unknown_target:nope');
  assert.equal(planRoute({ registry, from: 'muse', to: 'muse', env: ON }).reason, 'self_route');
});

test('reachability matrix matches registry truth (27 direct / 15 intermediary)', () => {
  const reach = meshReachability(registry);
  assert.equal(reach.total, 42);
  assert.equal(reach.direct, 27);
  assert.equal(reach.intermediary_only, 15);
});

test('signed envelope verifies; tamper, expiry, wrong secret rejected', async () => {
  await assert.rejects(createEnvelope({ from: 'muse', to: 'dot', kind: 'mesh.task', payload: { task: 'hi' }, secret: SECRET, nowMs: 1_000_000 }), /per-agent signing secret/);
  const env1 = await createEnvelope({ from: 'muse', to: 'dot', kind: 'mesh.task', payload: { task: 'hi' }, secret: SECRET, allowSharedSecret: true, nowMs: 1_000_000 });
  assert.equal((await verifyEnvelope(env1, { secret: SECRET, nowMs: 1_001_000 })).reason, 'no_secret_configured');
  assert.equal((await verifyEnvelope(env1, { secret: SECRET, allowSharedSecret: true, nowMs: 1_001_000 })).ok, true);
  assert.equal((await verifyEnvelope({ ...env1, payload: { task: 'evil' } }, { secret: SECRET, allowSharedSecret: true, nowMs: 1_001_000 })).reason, 'payload_hash_mismatch');
  assert.equal((await verifyEnvelope({ ...env1, to: 'instinct' }, { secret: SECRET, allowSharedSecret: true, nowMs: 1_001_000 })).reason, 'bad_signature');
  assert.equal((await verifyEnvelope(env1, { secret: 'other', allowSharedSecret: true, nowMs: 1_001_000 })).reason, 'bad_signature');
  assert.equal((await verifyEnvelope(env1, { secret: SECRET, allowSharedSecret: true, nowMs: 1_000_000 + 901_000 })).reason, 'expired');
  assert.equal((await verifyEnvelope(env1, { secret: '', allowSharedSecret: true, nowMs: 1_001_000 })).reason, 'no_secret_configured');
  assert.equal((await verifyEnvelope(env1, { secret: SECRET, allowSharedSecret: true, nowMs: 1_001_000, knownAgents: new Set(['muse']) })).reason, 'unknown_agent');
  await assert.rejects(createEnvelope({ from: 'muse', to: 'dot', kind: 'x', payload: 'y'.repeat(70_000), secret: SECRET, allowSharedSecret: true }), /payload_too_large/);
});

test('relay wraps untouched original, decrements TTL, never impersonates', async () => {
  const original = await createEnvelope({ from: 'muse', to: 'codex', kind: 'mesh.task', payload: { n: 1 }, secret: SECRET, allowSharedSecret: true, nowMs: 2_000_000, ttlHops: 2 });
  const relayed = await relayEnvelope(original, { relay: 'instinct', secret: SECRET, allowSharedSecret: true, nowMs: 2_001_000 });
  assert.equal(relayed.ok, true);
  assert.equal(relayed.envelope.from, 'instinct');
  assert.equal(relayed.envelope.ttl_hops, 1);
  assert.deepEqual(relayed.envelope.payload.original, original);
  assert.equal((await verifyEnvelope(relayed.envelope, { secret: SECRET, allowSharedSecret: true, nowMs: 2_002_000 })).ok, true);
  const dead = await createEnvelope({ from: 'muse', to: 'codex', kind: 'x', payload: null, secret: SECRET, allowSharedSecret: true, ttlHops: 0 });
  assert.equal((await relayEnvelope(dead, { relay: 'dot', secret: SECRET, allowSharedSecret: true })).reason, 'ttl_exhausted');
  assert.ok(MESH_MAX_TTL_HOPS <= 8);
});

test('dedup processes each (from,id) exactly once, bounded', () => {
  const store = new DedupStore({ maxEntries: 2, ttlMs: 1000 });
  const e = { from: 'muse', id: 'a' };
  assert.equal(store.checkAndMark(e, 0).duplicate, false);
  assert.equal(store.checkAndMark(e, 10).duplicate, true);
  assert.equal(store.checkAndMark({ from: 'dot', id: 'a' }, 10).duplicate, false);
  store.checkAndMark({ from: 'dot', id: 'b' }, 10);
  assert.ok(store.size <= 2);
  assert.equal(store.checkAndMark(e, 5000).duplicate, false, 'expired entries pruned');
});

test('claim is first-wins, leased, renewable, releasable only by holder', () => {
  const claims = new ClaimTable();
  assert.equal(claims.claim('t1', 'muse', { nowMs: 0, leaseMs: 100 }).ok, true);
  const denied = claims.claim('t1', 'dot', { nowMs: 10 });
  assert.equal(denied.ok, false); assert.equal(denied.holder, 'muse');
  assert.equal(claims.claim('t1', 'muse', { nowMs: 50, leaseMs: 100 }).renewed, true);
  assert.equal(claims.release('t1', 'dot').ok, false);
  assert.equal(claims.holder('t1', 200), null, 'lease expired');
  assert.equal(claims.claim('t1', 'dot', { nowMs: 200 }).ok, true);
});

test('simultaneous claims merge to one deterministic winner on every node', () => {
  const a = new ClaimTable(); const b = new ClaimTable();
  a.claim('t', 'muse', { nowMs: 100, leaseMs: 10_000, hlc: { ms: 100, counter: 0, node: 'muse' } });
  b.claim('t', 'dot', { nowMs: 100, leaseMs: 10_000, hlc: { ms: 100, counter: 0, node: 'dot' } });
  const snapA = a.snapshot(100); const snapB = b.snapshot(100);
  const ra = a.merge(snapB, 100); const rb = b.merge(snapA, 100);
  assert.equal(a.holder('t', 100), b.holder('t', 100));
  assert.equal(ra.conflicts[0].winner, rb.conflicts[0].winner);
});

test('anti-entropy plan: want/offer by version vector, in-sync detection', async () => {
  // Contiguous, not max: {1,3} is 1 with a gap at 2 (external review).
  assert.deepEqual(versionVector([{ from: 'muse', seq: 1 }, { from: 'muse', seq: 3 }, { from: 'dot', seq: 1 }, { from: 'dot', seq: 2 }]), { muse: 1, dot: 2 });
  const plan = planAntiEntropy({ muse: 5, dot: 2 }, { muse: 3, instinct: 7 });
  assert.deepEqual(plan.want, [{ origin: 'instinct', after_seq: 0, up_to_seq: 7 }]);
  assert.deepEqual(plan.offer, [
    { origin: 'dot', after_seq: 0, up_to_seq: 2 },
    { origin: 'muse', after_seq: 3, up_to_seq: 5 },
  ]);
  assert.equal(planAntiEntropy({ muse: 1 }, { muse: 1 }).in_sync, true);
  const d1 = await meshDigest([{ from: 'muse', id: 'a', seq: 1 }]);
  const d2 = await meshDigest([{ from: 'muse', id: 'a', seq: 1 }]);
  const d3 = await meshDigest([{ from: 'muse', id: 'b', seq: 1 }]);
  assert.equal(d1.root, d2.root); assert.notEqual(d1.root, d3.root);
});

test('gossip fanout is deterministic, bounded, excludes sender', async () => {
  const peers = ['muse', 'instinct', 'dot', 'chatgpt', 'codex', 'claude'];
  const first = await gossipPeers({ envelopeId: 'e1', peers, fanout: 2, exclude: ['muse'] });
  const again = await gossipPeers({ envelopeId: 'e1', peers: [...peers].reverse(), fanout: 2, exclude: ['muse'] });
  assert.deepEqual(first, again);
  assert.equal(first.length, 2);
  assert.ok(!first.includes('muse'));
});

test('log merge unions, orders by HLC, honors tombstones', () => {
  const e1 = { from: 'muse', id: '1', kind: 'mesh.task', hlc: { ms: 10, counter: 0, node: 'muse' } };
  const e2 = { from: 'dot', id: '2', kind: 'mesh.task', hlc: { ms: 5, counter: 0, node: 'dot' } };
  const tomb = { from: 'muse', id: '3', kind: 'mesh.tombstone', payload: { target_id: '1' }, hlc: { ms: 20, counter: 0, node: 'muse' } };
  const merged = mergeEnvelopeLogs([e1, e2], [e2, tomb]);
  assert.deepEqual(merged.map(e => e.id), ['2', '3']);
});

test('consensus: majority of participants, dissent kept, never fabricated', () => {
  const win = tallyMeshVotes({ participants: ['muse', 'instinct', 'dot'], votes: [
    { agent: 'muse', choice: 'A' }, { agent: 'instinct', choice: 'A' }, { agent: 'dot', choice: 'B' }] });
  assert.equal(win.decision, 'A'); assert.equal(win.label, 'majority');
  assert.deepEqual(win.dissent, [{ choice: 'B', agents: ['dot'] }]);
  const split = tallyMeshVotes({ participants: ['muse', 'instinct', 'dot', 'chatgpt'], votes: [
    { agent: 'muse', choice: 'A' }, { agent: 'instinct', choice: 'A' }, { agent: 'dot', choice: 'B' }] });
  assert.equal(split.decision, null, '2 of 4 is not a majority');
  assert.deepEqual(split.missing, ['chatgpt']);
  const lone = tallyMeshVotes({ participants: ['muse'], votes: [{ agent: 'muse', choice: 'A' }] });
  assert.equal(lone.label, 'single-agent');
  const outsider = tallyMeshVotes({ participants: ['muse', 'dot'], votes: [{ agent: 'evil', choice: 'A' }] });
  assert.deepEqual(outsider.responded, []);
});

test('audit chain verifies and detects edit or drop', async () => {
  let chain = [];
  chain = await appendMeshAuditEntry(chain, { event: 'envelope_sent', agent: 'muse', envelopeId: 'e1', nowMs: 1 });
  chain = await appendMeshAuditEntry(chain, { event: 'claim_won', agent: 'dot', envelopeId: 'e1', nowMs: 2 });
  assert.deepEqual(await verifyMeshAuditChain(chain), { ok: true, entries: 2 });
  const edited = [{ ...chain[0], event: 'forged' }, chain[1]];
  assert.equal((await verifyMeshAuditChain(edited)).ok, false);
  assert.equal((await verifyMeshAuditChain([chain[1]])).ok, false);
});

test('migration 0010 creates mesh tables with dedup + claim uniqueness', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0010-agent-mesh.sql', import.meta.url), 'utf8'));
  const insert = db.prepare("INSERT INTO agent_mesh_envelopes(from_agent,id,to_agent,kind,hlc_ms,hlc_counter,payload_hash,expires_at_ms,received_at_ms) VALUES ('muse','e1','dot','mesh.task',1,0,'h',999,1)");
  insert.run();
  assert.throws(() => insert.run(), /UNIQUE|constraint/i);
  db.prepare("INSERT INTO agent_mesh_claims(task_id,agent,expires_at_ms,hlc_ms,hlc_counter,updated_at_ms) VALUES ('t','muse',999,1,0,1)").run();
  assert.throws(() => db.prepare("INSERT INTO agent_mesh_claims(task_id,agent,expires_at_ms,hlc_ms,hlc_counter,updated_at_ms) VALUES ('t','dot',999,1,0,1)").run(), /UNIQUE|constraint/i);
  db.prepare("INSERT INTO agent_mesh_audit(seq,at_ms,event,agent,prev_hash,hash) VALUES (1,1,'envelope_sent','muse','genesis','abc')").run();
  db.prepare("INSERT INTO agent_mesh_peers(peer_id,vector_json,digest_root,updated_at_ms) VALUES ('dot','{}','root',1)").run();
  db.close();
});

test('interconnect hardening: cross-author supersede hides nothing; NaN lease rejected', async () => {
  const { resolveMeshDisplay } = await import('../src/mesh-protocol.mjs');
  const { ClaimTable } = await import('../src/agent-mesh.mjs');
  const envs = [
    { id: 'a', author: 'muse', type: 'NOTE', lamport: 1 },
    { id: 'b', author: 'instinct', type: 'NOTE', lamport: 2, supersedes: 'a' },
    { id: 'c', author: 'muse', type: 'NOTE', lamport: 3, supersedes: 'c' },
  ];
  assert.deepEqual(resolveMeshDisplay(envs).map((e) => e.id), ['a', 'b', 'c']);
  const same = [...envs, { id: 'd', author: 'muse', type: 'NOTE', lamport: 4, supersedes: 'a' }];
  assert.ok(!resolveMeshDisplay(same).some((e) => e.id === 'a'));
  const t = new ClaimTable();
  assert.equal(t.claim('t1', 'muse', { leaseMs: NaN }).ok, false);
  assert.equal(t.claim('t1', 'muse', { leaseMs: 10 ** 9 }).ok, false);
  assert.equal(t.claim('t1', 'muse', { leaseMs: 60_000 }).ok, true);
  assert.equal(t.claim('t1', 'instinct', { leaseMs: 60_000 }).ok, false);
});
