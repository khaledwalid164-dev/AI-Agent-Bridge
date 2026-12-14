// Direct agent-to-agent mesh routing proof (Khaled 2026-12-13):
// direct bridge handoff first; GitHub/Slack/Notion/Linear are fallback
// ONLY when direct is unavailable AND documented-exhausted, behind
// their own exact-'1' gate; fallback:false, no impersonation, honest
// UNPROVEN + default-off. Planner dispatches nothing by itself.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  agentMeshRoutingStatus, INTERMEDIARY_CHANNELS, meshRouteAuditRecord,
  planAgentMeshRoute, validateMeshCompletion,
} from '../src/agent-mesh-routing.mjs';

const ON = { AGENT_MESH_ROUTING_ENABLED: '1' };
const ON_FALLBACK = { ...ON, AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED: '1' };
const DIRECT_OK = { available: true, proven: true };
const EXHAUSTED = { available: false, proven: false, exhausted: true, exhausted_reason: 'direct_attempts_exhausted' };
const SLACK_OK = [{ channel: 'slack', available: true, proven: true }];

test('gates are exact-1 default-off and status is honest UNPROVEN', () => {
  for (const env of [undefined, null, {}, { AGENT_MESH_ROUTING_ENABLED: 'true' }, { AGENT_MESH_ROUTING_ENABLED: 1 }, { AGENT_MESH_ROUTING_ENABLED: ' 1' }]) {
    const s = agentMeshRoutingStatus(env);
    assert.equal(s.enabled, false);
    assert.equal(s.intermediary_fallback_enabled, false);
    assert.equal(s.proof, 'UNPROVEN');
    assert.equal(s.preference, 'direct_first');
    assert.equal(s.fallback, false);
    assert.deepEqual(s.intermediary_channels, ['github', 'slack', 'notion', 'linear']);
  }
  const plan = planAgentMeshRoute({ from: 'muse', to: 'instinct', env: {}, direct: DIRECT_OK, intermediaries: SLACK_OK, fallback: false });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'mesh_routing_gate_disabled_unproven');
  assert.equal(plan.intermediary_considered, false);
});

test('proven direct handoff wins; intermediaries never considered', () => {
  const plan = planAgentMeshRoute({ from: 'muse', to: 'instinct', env: ON_FALLBACK, direct: DIRECT_OK, intermediaries: SLACK_OK, fallback: false });
  assert.equal(plan.ok, true);
  assert.equal(plan.route, 'direct');
  assert.equal(plan.channel, 'bridge-handoff');
  assert.equal(plan.target_agent, 'instinct');
  assert.equal(plan.fallback, false);
  assert.equal(plan.intermediary_considered, false);
  assert.equal(plan.proof, 'UNPROVEN'); // code-only, no live claim
});

test('direct available-but-unproven blocks instead of routing around it', () => {
  const plan = planAgentMeshRoute({ from: 'dot', to: 'chatgpt', env: ON_FALLBACK, direct: { available: true, proven: false }, intermediaries: SLACK_OK, fallback: false });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'direct_available_but_unproven');
  assert.equal(plan.intermediary_considered, false);
});

test('intermediary needs unavailable AND documented-exhausted direct', () => {
  for (const [direct, reason] of [
    [{ available: false }, 'direct_unavailable_not_exhausted'],
    [{ available: false, exhausted: true }, 'direct_exhausted_reason_missing_or_unknown'],
    [{ available: false, exhausted: true, exhausted_reason: 'whatever' }, 'direct_exhausted_reason_missing_or_unknown'],
    [undefined, 'direct_unavailable_not_exhausted'],
  ]) {
    const plan = planAgentMeshRoute({ from: 'muse', to: 'dot', env: ON_FALLBACK, direct, intermediaries: SLACK_OK, fallback: false });
    assert.equal(plan.ok, false, reason);
    assert.equal(plan.reason, reason);
    assert.equal(plan.route, null);
  }
});

test('exhausted direct still needs the intermediary exact-1 gate', () => {
  const plan = planAgentMeshRoute({ from: 'muse', to: 'instinct', env: ON, direct: EXHAUSTED, intermediaries: SLACK_OK, fallback: false });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'intermediary_fallback_gate_disabled');
  assert.equal(plan.direct_exhausted_reason, 'direct_attempts_exhausted');
});

test('documented fallback: each intermediary channel, caller order, deduped', () => {
  for (const channel of INTERMEDIARY_CHANNELS) {
    const plan = planAgentMeshRoute({ from: 'instinct', to: 'muse', env: ON_FALLBACK, direct: EXHAUSTED, intermediaries: [{ channel, available: true, proven: true }], fallback: false });
    assert.equal(plan.ok, true, channel);
    assert.equal(plan.route, 'intermediary_fallback');
    assert.equal(plan.channel, channel);
    assert.equal(plan.target_agent, 'muse'); // never re-targeted
    assert.equal(plan.fallback, false);
  }
  const ordered = planAgentMeshRoute({
    from: 'muse', to: 'codex', env: ON_FALLBACK, direct: EXHAUSTED, fallback: false,
    intermediaries: [
      { channel: 'email', available: true, proven: true },
      { channel: 'notion', available: false, proven: true },
      { channel: 'github', available: true, proven: true },
      { channel: 'github', available: true, proven: true },
    ],
  });
  assert.equal(ordered.channel, 'github');
  const unproven = planAgentMeshRoute({ from: 'muse', to: 'codex', env: ON_FALLBACK, direct: EXHAUSTED, intermediaries: [{ channel: 'linear', available: true, proven: false }], fallback: false });
  assert.equal(unproven.ok, false);
  assert.equal(unproven.reason, 'intermediary_available_but_unproven');
  const none = planAgentMeshRoute({ from: 'muse', to: 'codex', env: ON_FALLBACK, direct: EXHAUSTED, intermediaries: [], fallback: false });
  assert.equal(none.reason, 'no_proven_intermediary_available');
});

test('fallback must be exactly false; unknown/self/provider targets rejected', () => {
  for (const fallback of [true, undefined, null, 'false', 0]) {
    const plan = planAgentMeshRoute({ from: 'muse', to: 'instinct', env: ON_FALLBACK, direct: DIRECT_OK, intermediaries: SLACK_OK, fallback });
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, 'fallback_must_be_false_no_substitute');
  }
  for (const [from, to, reason] of [
    ['muse', 'muse', 'self_route_not_a_mesh_handoff'],
    ['muse', 'llm-mesh', 'unknown_target_agent'],
    ['muse', 'gemini', 'unknown_target_agent'],
    ['auto', 'instinct', 'unknown_source_agent'],
    [null, 'instinct', 'unknown_source_agent'],
    ['muse', undefined, 'unknown_target_agent'],
  ]) {
    const plan = planAgentMeshRoute({ from, to, env: ON_FALLBACK, direct: DIRECT_OK, fallback: false });
    assert.equal(plan.ok, false);
    assert.equal(plan.reason, reason);
  }
});

test('completion only by the target agent itself, audit is names/codes only', () => {
  assert.equal(validateMeshCompletion({ to: 'instinct', provider: 'instinct' }).ok, true);
  for (const provider of ['muse', 'llm-mesh', 'gemini', '', undefined]) {
    const v = validateMeshCompletion({ to: 'instinct', provider });
    assert.equal(v.ok, false);
    assert.equal(v.reason, 'provider_must_equal_target_agent_no_impersonation');
  }
  const plan = planAgentMeshRoute({ from: 'muse', to: 'instinct', env: ON_FALLBACK, direct: EXHAUSTED, intermediaries: SLACK_OK, fallback: false });
  const audit = meshRouteAuditRecord(plan);
  assert.deepEqual(Object.keys(audit).sort(), ['channel', 'direct_exhausted_reason', 'event', 'fallback', 'from', 'intermediary_considered', 'ok', 'proof', 'reason', 'route', 'to']);
  assert.equal(audit.fallback, false);
  assert.equal(meshRouteAuditRecord(null), null);
});

test('bridge_status exposes mesh status; planner sends nothing itself', () => {
  const mcp = readFileSync(new URL('../src/mcp.mjs', import.meta.url), 'utf8');
  assert.match(mcp, /agentMeshRoutingStatus\(env\)/);
  assert.match(mcp, /agent_mesh_routing/);
  const src = readFileSync(new URL('../src/agent-mesh-routing.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bfetch\s*\(/);
  assert.doesNotMatch(src, /chat\.postMessage|api\.notion|api\.github|linear\.app/);
});

test('roster uses registry name antigravity-cloud, alias normalized', async () => {
  const { MESH_AGENTS, normalizeMeshAgent, validateMeshCompletion } = await import('../src/agent-mesh-routing.mjs');
  assert.ok(MESH_AGENTS.includes('antigravity-cloud'));
  assert.ok(!MESH_AGENTS.includes('antigravity'));
  assert.equal(normalizeMeshAgent(' Antigravity '), 'antigravity-cloud');
  assert.equal(validateMeshCompletion({ to: 'antigravity', provider: 'antigravity-cloud' }).ok, true);
  assert.equal(validateMeshCompletion({ to: 'antigravity-cloud', provider: 'gemini' }).ok, false);
});
