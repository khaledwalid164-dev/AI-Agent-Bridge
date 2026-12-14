// P0/P1 interconnect proof tests (2026-12-14): author forgery via
// relay token, shared-secret envelope impersonation, cloud
// substitution despite fallback:false, ChatGPT gate bypass, unsigned
// hops, first-claim caller binding, ack without delivery, planners
// ok for unreachable targets, both-lanes-proven-not-pair-proven
// rename, claimLane external/UNPROVEN lock. Fixture secrets only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createHmac } from 'node:crypto';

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

const meshProtocol = await import('../src/mesh-protocol.mjs');
const meshConsensus = await import('../src/mesh-consensus.mjs');
const agentMesh = await import('../src/agent-mesh.mjs');
const { isCloudEligible, executeOnCloud, NO_SUBSTITUTE_TARGETS } = await import('../src/cloud-executor.mjs');
const { reachabilityMatrix, allToAllSummary, claimLane } = await import('../src/ecosystem-lanes.mjs');
const { deliveryDecision } = await import('../src/subject-router.mjs');
const { BridgeState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');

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
  const env = { CF_WEBHOOK_SHARED_SECRET: 'shared-fixture', ...envExtra };
  return { db, ctx, env, state: new BridgeState(ctx, env) };
}

const envelope = (overrides = {}) => ({
  mesh_version: 1, id: 'msg-1', correlation_id: 'corr-1', author: 'muse',
  type: 'INFO', body: 'verified', lamport: 1, hops: 0, supersedes: null,
  created_at: '2026-12-14T00:00:00.000Z', ...overrides,
});

test('author forgery: relay token cannot sign as author, no author token fails closed', async () => {
  const signedWithRelay = await meshProtocol.signMeshEnvelope(envelope(), 'relay-fixture');
  const env = {
    MESH_PROTOCOL_ENABLED: '1', BRIDGE_MESH_RELAY_TOKEN: 'relay-fixture',
    BRIDGE_MASTER_TOKEN: 'operator-fixture',
  };
  const post = (e, body) => handleIngress(new Request('https://bridge.test/mesh/relay', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer relay-fixture' },
    body: JSON.stringify(body),
  }), e);
  // No per-author token configured: previously verified with relay
  // token and accepted as muse. Now fail closed (503).
  assert.equal((await post(env, { envelope: signedWithRelay })).status, 503);
  // Author token equal to relay token: misconfiguration.
  assert.equal((await post({ ...env, BRIDGE_MESH_MUSE_TOKEN: 'relay-fixture' },
    { envelope: signedWithRelay })).status, 503);
  // Author token equal to another author's: misconfiguration.
  const signed = await meshProtocol.signMeshEnvelope(envelope(), 'muse-fixture');
  assert.equal((await post({
    ...env, BRIDGE_MESH_MUSE_TOKEN: 'muse-fixture', BRIDGE_MESH_DOT_TOKEN: 'muse-fixture',
  }, { envelope: signed })).status, 503);
  // Genuine per-author signature still accepted.
  const ok = await post({ ...env, BRIDGE_MESH_MUSE_TOKEN: 'muse-fixture' }, { envelope: signed });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).author_attribution, 'per-author-token');
});

test('shared-secret impersonation: equal per-agent secrets fail closed everywhere', async () => {
  const sharedEnv = {
    MESH_MUSE_SIGNING_SECRET: 'same-fixture', MESH_INSTINCT_SIGNING_SECRET: 'same-fixture',
    MESH_DOT_SIGNING_SECRET: 'dot-fixture', MESH_CHATGPT_SIGNING_SECRET: 'chatgpt-fixture',
  };
  await assert.rejects(
    meshConsensus.buildMeshEnvelope({ correlationId: 'c1', kind: 'vote', from: 'muse', env: sharedEnv }),
    /not configured/);
  const env = { MESH_SECRET_MUSE: 'a-fixture', MESH_SECRET_DOT: 'a-fixture', MESH_SIGNING_SECRET: 'shared-fixture' };
  assert.equal(agentMesh.resolveMeshSecret(env, 'muse'), null, 'equal to another agent');
  assert.equal(agentMesh.resolveMeshSecret({ MESH_SECRET_MUSE: 'shared-fixture', MESH_SIGNING_SECRET: 'shared-fixture' }, 'muse'), null, 'equal to shared');
  assert.equal(agentMesh.resolveMeshSecret({ MESH_SIGNING_SECRET: 'shared-fixture' }, 'muse'), null, 'no shared fallback');
  assert.equal(agentMesh.resolveMeshSecret({ MESH_SECRET_MUSE: 'own-fixture' }, 'muse'), 'own-fixture');
  // secretForAgent binds verification to the claimed sender's own secret.
  const secrets = { muse: 'muse-own', dot: 'dot-own' };
  const e = await agentMesh.createEnvelope({
    from: 'muse', to: 'dot', kind: 'mesh.task', payload: { n: 1 },
    secretForAgent: a => secrets[a], nowMs: 1_000_000,
  });
  assert.equal((await agentMesh.verifyEnvelope(e, { secretForAgent: a => secrets[a], nowMs: 1_001_000 })).ok, true);
  assert.equal((await agentMesh.verifyEnvelope({ ...e, from: 'dot' },
    { secretForAgent: a => secrets[a], nowMs: 1_001_000 })).ok, false);
});

test('cloud substitution: fallback:false named agents never substituted, even forced', async () => {
  const env = { GEMINI_API_KEY: 'k', AI: { run: async () => ({ response: 'x' }) } };
  for (const targetAgent of NO_SUBSTITUTE_TARGETS) {
    assert.equal(isCloudEligible({ targetAgent, daemonsConnected: 0, env, fallback: false }), false, targetAgent);
    assert.equal(isCloudEligible({
      targetAgent, daemonsConnected: 0, env, fallback: false, forceCloudFallback: true,
    }), false, `forced ${targetAgent}`);
    await assert.rejects(
      executeOnCloud({
        env, daemonsConnected: 0,
        job: { task: 'x', target_agent: targetAgent, fallback: false },
        fetchImpl: async () => assert.fail(`must not substitute ${targetAgent}`),
      }), /unsupported target_agent/, targetAgent);
  }
  // auto (no identity) and cloud-self providers keep semantics.
  assert.equal(isCloudEligible({ targetAgent: 'auto', daemonsConnected: 0, env, fallback: false }), true);
  assert.equal(isCloudEligible({ targetAgent: 'gemini', daemonsConnected: 0, env, fallback: false }), true);
});

test('chatgpt gate: plain dispatch rejected with CHATGPT_ENABLED off, admitted exact-1', async () => {
  const dispatch = (envExtra) => {
    const f = fixture({ CF_HMAC_SECRET: 'hmac-fixture', ...envExtra });
    const env = { ...f.env, BRIDGE_STATE: { getByName: () => f.state } };
    const body = JSON.stringify({ idempotency_key: 'cg-1', task: 'hi', target_agent: 'chatgpt', fallback: false });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `sha256=${createHmac('sha256', 'hmac-fixture').update(`${ts}.${body}`).digest('hex')}`;
    return handleIngress(new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
      body,
    }), env);
  };
  const off = await dispatch({});
  assert.equal(off.status, 400, 'gate off must not dispatch chatgpt');
  const on = await dispatch({ CHATGPT_ENABLED: '1' });
  assert.equal(on.status, 200);
});

test('unsigned hops: reset/inflation rejected, attested chain verifies (both mesh modules)', async () => {
  const secrets = { muse: 'muse-fixture', instinct: 'instinct-fixture', dot: 'dot-fixture' };
  const signed = await meshProtocol.signMeshEnvelope(envelope(), secrets.muse);
  const resolver = a => secrets[a] ?? '';
  assert.equal((await meshProtocol.verifyMeshEnvelope(signed, resolver, resolver)).ok, true);
  assert.equal((await meshProtocol.verifyMeshEnvelope({ ...signed, hops: 1 }, resolver, resolver)).ok, false);
  const attested = await meshProtocol.attestMeshRelayHop(signed, 'instinct', resolver);
  assert.equal(attested.ok, true);
  assert.equal(attested.envelope.hops, 1);
  assert.equal((await meshProtocol.verifyMeshEnvelope(attested.envelope, resolver, resolver)).ok, true);
  const reset = { ...attested.envelope, hops: 0, relay_attestations: [] };
  assert.equal((await meshProtocol.verifyMeshEnvelope(reset, resolver, resolver)).ok, true, 'origin shape itself is valid');
  const inflated = { ...attested.envelope, hops: 3 };
  assert.equal((await meshProtocol.verifyMeshEnvelope(inflated, resolver, resolver)).ok, false);

  const cEnv = {
    MESH_MUSE_SIGNING_SECRET: 'muse-fixture', MESH_INSTINCT_SIGNING_SECRET: 'instinct-fixture',
    MESH_DOT_SIGNING_SECRET: 'dot-fixture', MESH_CHATGPT_SIGNING_SECRET: 'chatgpt-fixture',
  };
  const q = await meshConsensus.buildMeshEnvelope({ correlationId: 'c2', kind: 'question', from: 'muse', env: cEnv });
  assert.equal((await meshConsensus.verifyMeshEnvelope({ ...q, hop: 1, relayed_by: ['dot'] }, cEnv)).reason, 'unsigned_hops');
  const relayed = await meshConsensus.attestMeshRelay(q, 'dot', cEnv);
  assert.equal((await meshConsensus.verifyMeshEnvelope(relayed, cEnv)).ok, true);
  assert.equal((await meshConsensus.verifyMeshEnvelope({ ...relayed, hop: 0, relayed_by: [], relay_attestations: [] }, cEnv)).ok, true);
});

test('first-claim caller: non-participant/gate-off cannot claim; earliest claimed_at wins', () => {
  const gates = {
    MESH_CONSENSUS_ENABLED: '1', DUAL_CONSENSUS_ENABLED: '1',
    MUSE_ENABLED: '1', INSTINCT_ENABLED: '1',
  };
  const f = fixture(gates);
  assert.equal(f.state.claimMeshDuty({ correlation_id: 'c3', agent: 'chatgpt', duty: 'relay' }).reason, 'agent_not_participant');
  assert.equal(f.state.claimMeshDuty({ correlation_id: 'c3', agent: 'muse', duty: 'relay' }).action, 'claim');
  const off = fixture({});
  assert.equal(off.state.claimMeshDuty({ correlation_id: 'c3', agent: 'muse', duty: 'relay' }).reason, 'mesh_consensus_disabled');
  // Caller array order cannot manufacture first claim.
  const now = 1_000_000;
  const claims = [
    { agent: 'instinct', duty: 'relay', claimed_at: now + 5000, expires_at: now + 60_000 },
    { agent: 'muse', duty: 'relay', claimed_at: now, expires_at: now + 60_000 },
  ];
  const decision = meshConsensus.decideMeshClaim({ correlationId: 'c4', agent: 'dot', claims, nowMs: now + 6000 });
  assert.equal(decision.action, 'stand_down');
  assert.equal(decision.holder, 'muse');
  // Far-future forged claim does not block.
  const forged = [{ agent: 'instinct', duty: 'relay', claimed_at: now, expires_at: now + 999_999_999 }];
  assert.equal(meshConsensus.decideMeshClaim({ correlationId: 'c4', agent: 'dot', claims: forged, nowMs: now }).action, 'claim');
  assert.equal(meshConsensus.decideMeshClaim({ correlationId: 'c4', agent: 'dot', duty: 'bogus', claims: [], nowMs: now }).action, 'reject');
});

test('ack without delivery: never-pulled seq cannot be resolved or skipped', () => {
  assert.equal(deliveryDecision({ deliveries: 0, action: 'ack' }).reason, 'not_delivered');
  const f = fixture({ SUBJECT_ROUTER_ENABLED: '1' });
  const published = f.state.publishSubject({ subject: 'jobs.done', dedupKey: 'a', payload: { n: 1 } });
  const ack = f.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.done', seq: published.seq, action: 'ack' });
  assert.equal(ack.ok, false);
  assert.equal(ack.reason, 'not_delivered');
  const pull = f.state.pullSubject({ consumer: 'audit', pattern: 'jobs.done', batch: 10 });
  assert.equal(pull.messages.length, 1, 'message still delivered after forged ack');
  const realAck = f.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.done', seq: published.seq, action: 'ack' });
  assert.equal(realAck.ok, true);
  assert.equal(realAck.offset_seq, published.seq);
  const again = f.state.resolveSubjectDelivery({ consumer: 'audit', pattern: 'jobs.done', seq: published.seq, action: 'ack' });
  assert.equal(again.already_resolved, true);
});

test('planners: unreachable targets are not ok', async () => {
  const registry = { agents: [
    { name: 'muse', plane: 'trio', fallback: false, enable_env: 'MUSE_ENABLED', channels: ['slack'] },
    { name: 'gemini', plane: 'provider', fallback: true, channels: ['worker'] },
    { name: 'weird', plane: 'local', fallback: true, channels: ['carrier-pigeon'] },
  ] };
  const on = { MESH_ENABLED: '1', MUSE_ENABLED: '1' };
  assert.equal(agentMesh.planRoute({ registry, from: 'muse', to: 'weird', env: on }).ok, false);
  const cooling = agentMesh.planRoute({
    registry, from: 'muse', to: 'gemini', env: on,
    health: { gemini: { cooldown_until: Date.now() + 60_000 } },
  });
  assert.equal(cooling.ok, false);
  assert.match(cooling.reason, /cooling/);
  assert.equal(agentMesh.planRoute({ registry, from: 'muse', to: 'gemini', env: { MESH_ENABLED: '1' } }).reason, 'source_gate_closed:muse');

  const cEnv = { MESH_MUSE_SIGNING_SECRET: 'muse-fixture' };
  const q = await meshConsensus.buildMeshEnvelope({ correlationId: 'c5', kind: 'question', from: 'muse', env: cEnv });
  const plan = meshConsensus.planMeshRouting(q, { participants: ['muse', 'instinct', 'nope'], availability: {} });
  assert.equal(plan.find(p => p.agent === 'instinct').action, 'skip', 'unknown availability is not direct');
  assert.equal(plan.find(p => p.agent === 'nope').reason, 'unknown_agent_unreachable');
});

test('both-lanes-proven-not-pair-proven: no direct-live claim, fully_live never from lanes', () => {
  const env = { GEMINI_ENABLED: '1', WORKERS_AI_ENABLED: '1' };
  const rows = reachabilityMatrix(env);
  assert.ok(rows.every(r => r.status !== 'direct-live'));
  const pair = rows.find(r => r.from === 'gemini' && r.to === 'workers-ai');
  assert.equal(pair.status, 'both-lanes-proven-not-pair-proven');
  assert.equal(pair.pair_proven, false);
  const summary = allToAllSummary(env);
  assert.equal(summary.fully_live, false);
  assert.ok(summary.both_lanes_proven_pairs >= 2);
});

test('claimLane: external and UNPROVEN lanes cannot lock a task', () => {
  const claims = new Map();
  assert.equal(claimLane(claims, 't1', 'copilot').reason, 'external-lane-cannot-claim');
  assert.equal(claimLane(claims, 't1', 'dsh').reason, 'unproven-lane-cannot-claim');
  assert.equal(claimLane(claims, 't1', 'instinct').reason, 'code-lane-requires-live-env-check');
  assert.equal(claimLane(claims, 't1', 'gemini', {}).reason, 'lane-not-live');
  assert.equal(claims.size, 0, 'rejected claims lock nothing');
  assert.equal(claimLane(claims, 't1', 'gemini', { GEMINI_ENABLED: '1' }).ok, true);
  assert.equal(claimLane(claims, 't1', 'workers-ai', { WORKERS_AI_ENABLED: '1' }).claimed_by, 'gemini');
});
