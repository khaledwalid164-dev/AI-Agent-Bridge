// Decentralized mesh consensus proof: direct routing, gossip /
// anti-entropy, claim/dedup, signed attribution, fail-closed gates.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const mesh = await import('../src/mesh-consensus.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');

const SECRETS = {
  MESH_MUSE_SIGNING_SECRET: 'fixture-muse-signing',
  MESH_INSTINCT_SIGNING_SECRET: 'fixture-instinct-signing',
  MESH_DOT_SIGNING_SECRET: 'fixture-dot-signing',
  MESH_CHATGPT_SIGNING_SECRET: 'fixture-chatgpt-signing',
};
const GATES = {
  MESH_CONSENSUS_ENABLED: '1', DUAL_CONSENSUS_ENABLED: '1',
  MUSE_ENABLED: '1', INSTINCT_ENABLED: '1',
  DOT_CONSENSUS_ENABLED: '1', DOT_ENABLED: '1',
};
const ENV = { ...GATES, ...SECRETS };
const votePayload = answer => ({ output: JSON.stringify({ answer, confidence: 0.9, claims: [], uncertainties: [] }) });

function fixture(envExtra = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null; let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(v) { alarmAt = v; },
    },
  };
  const env = { CF_WEBHOOK_SHARED_SECRET: 'fixture-shared', BRIDGE_MASTER_TOKEN: 'fixture-master', ...envExtra };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

test('gates: exact 1, default-off, participants from consensus gates', () => {
  assert.equal(mesh.isMeshConsensusEnabled({}), false);
  assert.equal(mesh.isMeshConsensusEnabled({ ...ENV, MESH_CONSENSUS_ENABLED: 'true' }), false);
  assert.equal(mesh.isMeshConsensusEnabled({ ...ENV, INSTINCT_ENABLED: '0' }), false);
  assert.equal(mesh.isMeshConsensusEnabled(ENV), true);
  assert.deepEqual(mesh.meshParticipants(ENV), ['muse', 'instinct', 'dot']);
  assert.deepEqual(mesh.meshParticipants({}), []);
  const status = mesh.meshConsensusStatus(ENV);
  assert.equal(status.enabled, true);
  assert.equal(JSON.stringify(status).includes('fixture-'), false, 'status never leaks secret values');
  assert.equal(status.peers.find(p => p.agent === 'muse').signing_configured, true);
});

test('signed attribution: verify ok, tamper/wrong-agent/missing-secret/expired reject', async () => {
  const env1 = await mesh.buildMeshEnvelope({
    correlationId: 'corr-1', kind: 'vote', from: 'muse', round: 1,
    payload: votePayload('Cairo is the capital of Egypt.'), env: ENV,
  });
  assert.deepEqual(await mesh.verifyMeshEnvelope(env1, ENV), { ok: true, reason: 'verified' });
  assert.match(mesh.meshAttributionLabel(env1), /^\[Muse → all peers\] mesh:vote corr-1 sig=[0-9a-f]{8}$/);
  const tampered = { ...env1, payload: votePayload('forged answer') };
  assert.equal((await mesh.verifyMeshEnvelope(tampered, ENV)).reason, 'bad_signature');
  const impersonated = { ...env1, from: 'instinct' };
  assert.equal((await mesh.verifyMeshEnvelope(impersonated, ENV)).ok, false);
  assert.equal((await mesh.verifyMeshEnvelope(env1, { ...ENV, MESH_MUSE_SIGNING_SECRET: '' })).reason, 'signing_secret_not_configured');
  assert.equal((await mesh.verifyMeshEnvelope(env1, ENV, { nowMs: env1.expires_at + 1 })).reason, 'expired');
  await assert.rejects(mesh.buildMeshEnvelope({ correlationId: 'c', kind: 'vote', from: 'muse', env: {} }), /MESH_MUSE_SIGNING_SECRET is not configured/);
  // Relay hop must be attested by the relayer; unsigned copy rejected.
  const unsigned = mesh.relayMeshEnvelope(env1, 'dot');
  assert.equal(unsigned.hop, 1);
  assert.equal((await mesh.verifyMeshEnvelope(unsigned, ENV)).reason, 'unsigned_hops');
  const relayed = await mesh.attestMeshRelay(env1, 'dot', ENV);
  assert.equal(relayed.hop, 1);
  assert.equal((await mesh.verifyMeshEnvelope(relayed, ENV)).ok, true);
  assert.equal(mesh.relayMeshEnvelope({ ...env1, hop: 3 }, 'dot'), null);
  assert.equal(mesh.relayMeshEnvelope(env1, 'muse'), null, 'origin cannot relay own envelope');
});

test('direct routing first, gossip only for unreachable, seen/origin skipped', async () => {
  const q = await mesh.buildMeshEnvelope({ correlationId: 'corr-2', kind: 'question', from: 'muse', payload: { text: 'q?' }, env: ENV });
  const plan = mesh.planMeshRouting(q, {
    participants: ['muse', 'instinct', 'dot'],
    availability: { instinct: { direct: true }, dot: { direct: false } },
  });
  assert.deepEqual(plan.find(p => p.agent === 'instinct'), { agent: 'instinct', action: 'direct', channels: ['telegram', 'slack'] });
  const gossip = plan.find(p => p.agent === 'dot');
  assert.equal(gossip.action, 'gossip');
  assert.equal(gossip.via, 'instinct');
  const seenPlan = mesh.planMeshRouting(q, {
    participants: ['muse', 'instinct', 'dot'],
    availability: { instinct: { seen: [q.id] } },
  });
  assert.equal(seenPlan.find(p => p.agent === 'instinct').reason, 'already_seen');
  const directed = await mesh.buildMeshEnvelope({ correlationId: 'corr-2', kind: 'relay', from: 'muse', to: 'dot', env: ENV });
  assert.deepEqual(mesh.planMeshRouting(directed, { participants: ['muse', 'instinct', 'dot'] }).map(p => p.agent), ['dot']);
});

test('claim/dedup: first wins, duplicate, stand-down, takeover after expiry', () => {
  const now = 1_000_000;
  const first = mesh.decideMeshClaim({ correlationId: 'corr-3', agent: 'muse', claims: [], nowMs: now });
  assert.equal(first.action, 'claim');
  const claims = [{ agent: 'muse', duty: 'relay', claimed_at: now, expires_at: first.expires_at }];
  assert.equal(mesh.decideMeshClaim({ correlationId: 'corr-3', agent: 'muse', claims, nowMs: now + 1 }).action, 'duplicate');
  const peer = mesh.decideMeshClaim({ correlationId: 'corr-3', agent: 'instinct', claims, nowMs: now + 1 });
  assert.equal(peer.action, 'stand_down');
  assert.equal(peer.holder, 'muse');
  const takeover = mesh.decideMeshClaim({ correlationId: 'corr-3', agent: 'instinct', claims, nowMs: first.expires_at + 1 });
  assert.equal(takeover.action, 'claim');
  assert.equal(takeover.reason, 'takeover_after_expiry');
});

test('anti-entropy: digest diff, partition-heal merge, id conflict quarantined', async () => {
  const a = await mesh.buildMeshEnvelope({ correlationId: 'corr-4', kind: 'vote', from: 'muse', round: 1, lamport: 2, payload: votePayload('answer alpha'), env: ENV });
  const b = await mesh.buildMeshEnvelope({ correlationId: 'corr-4', kind: 'vote', from: 'instinct', round: 1, lamport: 1, payload: votePayload('answer alpha'), env: ENV });
  const local = await mesh.meshDigest([a]);
  const remote = await mesh.meshDigest([b]);
  assert.notEqual(local.hash, remote.hash);
  assert.deepEqual(mesh.diffDigests(local.ids, remote.ids), { offer: [a.id], want: [b.id], conflicts: [], in_sync: false });
  assert.equal(mesh.diffDigests(local.ids, local.ids).in_sync, true);
  const { merged, conflicts } = await mesh.mergeMeshEnvelopes([a], [b, a]);
  assert.deepEqual(merged.map(e => e.id), [b.id, a.id], 'lamport order, deduped');
  assert.deepEqual(conflicts, []);
  const forged = { ...a, payload: votePayload('different') };
  const clash = await mesh.mergeMeshEnvelopes([a], [forged]);
  assert.deepEqual(clash.merged, []);
  assert.equal(clash.conflicts[0].id, a.id);
  assert.equal(mesh.lamportTick(5, 9), 10);
  assert.equal(mesh.lamportTick(5, 2), 6);
});

test('mesh consensus: signed votes majority, duplicate ignored, dissent preserved', async () => {
  const mk = (from, answer, lamport) => mesh.buildMeshEnvelope({
    correlationId: 'corr-5', kind: 'vote', from, round: 1, lamport, payload: votePayload(answer), env: ENV,
  });
  const envelopes = [
    await mk('muse', 'Water boils at 100 degrees Celsius at sea level.', 1),
    await mk('instinct', 'At sea level water boils at 100 degrees Celsius.', 2),
    await mk('dot', 'Water boils at 90 degrees Celsius at sea level.', 3),
    await mk('muse', 'changed my mind entirely now', 4),
  ];
  const { evaluation, duplicates, decided } = mesh.evaluateMeshConsensus({
    envelopes, participants: ['muse', 'instinct', 'dot'], correlationId: 'corr-5', round: 1,
  });
  assert.equal(decided, true);
  assert.deepEqual(evaluation.majority, ['muse', 'instinct']);
  assert.deepEqual(evaluation.dissent, ['dot']);
  assert.equal(duplicates.length, 1);
});

test('DO: ingest verifies+dedups, claim duty, digest/anti-entropy, decision; gate off stores nothing', async () => {
  const off = fixture();
  const vote = await mesh.buildMeshEnvelope({ correlationId: 'corr-6', kind: 'vote', from: 'muse', round: 1, payload: votePayload('The capital of Egypt is Cairo, its largest city.'), env: ENV });
  assert.equal((await off.state.ingestMeshEnvelope(vote)).reason, 'mesh_consensus_disabled');
  assert.equal(off.db.prepare('SELECT COUNT(*) AS c FROM mesh_envelopes').get().c, 0);

  const f = fixture(ENV);
  const first = await f.state.ingestMeshEnvelope(vote);
  assert.equal(first.ok, true);
  assert.match(first.attribution, /^\[Muse →/);
  assert.equal((await f.state.ingestMeshEnvelope(vote)).duplicate, true);
  const forged = { ...vote, id: 'mesh:corr-6:muse:vote:9', payload: votePayload('forged') };
  assert.equal((await f.state.ingestMeshEnvelope(forged)).reason, 'bad_signature');
  const instinctVote = await mesh.buildMeshEnvelope({ correlationId: 'corr-6', kind: 'vote', from: 'instinct', round: 1, lamport: 2, payload: votePayload('Cairo is the capital and largest city of Egypt.'), env: ENV });
  const second = await f.state.ingestMeshEnvelope(instinctVote);
  assert.equal(second.decision.decided, true);
  assert.deepEqual(second.decision.evaluation.majority, ['muse', 'instinct']);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS c FROM mesh_envelopes').get().c, 2);

  const claim = f.state.claimMeshDuty({ correlation_id: 'corr-6', agent: 'dot', duty: 'relay' });
  assert.equal(claim.action, 'claim');
  assert.equal(f.state.claimMeshDuty({ correlation_id: 'corr-6', agent: 'muse', duty: 'relay' }).action, 'stand_down');

  const digest = await f.state.meshDigestState('corr-6');
  assert.equal(digest.count, 2);
  const ae = await f.state.meshAntiEntropy({ ids: [vote.id], correlation_id: 'corr-6' });
  assert.deepEqual(ae.offer, [instinctVote.id]);
  assert.deepEqual(ae.want, []);
  assert.equal(ae.offer_envelopes[0].id, instinctVote.id);
  const audits = f.db.prepare("SELECT event_type FROM audit_events WHERE event_type LIKE 'mesh_%' ORDER BY seq").all().map(r => r.event_type);
  assert.deepEqual(audits, ['mesh_envelope', 'mesh_envelope', 'mesh_claim']);
});

test('ingress /mesh/*: master-only, gate-off 403, enabled ingest+status', async () => {
  const f = fixture(ENV);
  const env = { ...f.env, BRIDGE_STATE: { getByName: () => f.state } };
  const vote = await mesh.buildMeshEnvelope({ correlationId: 'corr-7', kind: 'vote', from: 'muse', round: 1, payload: votePayload('answer'), env: ENV });
  const unauth = await handleIngress(new Request('https://bridge.test/mesh/status'), env);
  assert.equal(unauth.status, 401);
  const sharedOnly = await handleIngress(new Request('https://bridge.test/mesh/status', {
    headers: { authorization: 'Bearer fixture-shared' },
  }), env);
  assert.equal(sharedOnly.status, 401, 'shared secret is not an external credential');
  const status = await handleIngress(new Request('https://bridge.test/mesh/status', {
    headers: { authorization: 'Bearer fixture-master' },
  }), env);
  assert.equal(status.status, 200);
  assert.equal((await status.json()).enabled, true);
  const posted = await handleIngress(new Request('https://bridge.test/mesh/envelope', {
    method: 'POST',
    headers: { authorization: 'Bearer fixture-master', 'content-type': 'application/json' },
    body: JSON.stringify(vote),
  }), env);
  assert.equal(posted.status, 200);
  assert.equal((await posted.json()).ok, true);

  const off = fixture();
  const offEnv = { ...off.env, BRIDGE_STATE: { getByName: () => off.state } };
  const gated = await handleIngress(new Request('https://bridge.test/mesh/status', {
    headers: { authorization: 'Bearer fixture-master' },
  }), offEnv);
  assert.equal(gated.status, 403);
});

test('migration 0009 schema: dedup_key unique, claim PK', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0009-mesh-consensus.sql', import.meta.url), 'utf8'));
  const insert = db.prepare('INSERT INTO mesh_envelopes (id, correlation_id, kind, origin, content_hash, dedup_key, envelope_json, created_at, expires_at, received_at) VALUES (?,?,?,?,?,?,?,?,?,?)');
  insert.run('e1', 'c1', 'vote', 'muse', 'h1', 'c1+muse+vote+r1', '{}', 1, 2, 1);
  assert.throws(() => insert.run('e2', 'c1', 'vote', 'muse', 'h2', 'c1+muse+vote+r1', '{}', 1, 2, 1), /UNIQUE/);
  db.close();
});
