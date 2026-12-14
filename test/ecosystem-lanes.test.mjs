import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ECOSYSTEM_LANES, MESH_PROVIDER_LANES, INGRESS_LANES, laneFor, activationPlan, claimLane, PROOF, reachabilityMatrix, allToAllSummary, expandingCircle } from '../src/ecosystem-lanes.mjs';
import { VALID_TARGET_AGENTS } from '../src/cloud-executor.mjs';

test('existing entities only: no Manus/Anthropic-future lanes', () => {
  const names = ECOSYSTEM_LANES.map((l) => l.entity);
  for (const future of ['manus', 'cue', 'cowork', 'duet']) assert.ok(!names.includes(future), future);
  for (const existing of ['antigravity-cloud', 'gemini', 'dot', 'chatgpt', 'codex', 'dsh', 'claude-code', 'muse', 'instinct', 'copilot', 'goose', 'openclaw']) {
    assert.ok(names.includes(existing), existing);
  }
});

test('dispatch lanes pin to registry; external lanes are not targets', () => {
  const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url)));
  const regNames = new Set(registry.agents.map((a) => a.name));
  for (const l of ECOSYSTEM_LANES) {
    assert.equal(l.fallback, false, l.entity);
    if (l.dispatch_target) assert.ok(regNames.has(l.entity), `${l.entity} in registry`);
    else assert.ok(!VALID_TARGET_AGENTS.includes(l.entity), `${l.entity} not a dispatch target`);
  }
  assert.equal(MESH_PROVIDER_LANES.length, 24);
});

test('gates default-off; UNPROVEN/CODE never live by env alone', () => {
  for (const row of activationPlan({})) assert.equal(row.live, false, row.entity);
  const allOn = Object.fromEntries(ECOSYSTEM_LANES.map((l) => [l.gate_env, '1']));
  for (const row of activationPlan(allOn)) {
    if (row.proof !== PROOF.PROVEN) assert.equal(row.live, false, row.entity);
  }
  assert.equal(activationPlan({ GEMINI_ENABLED: 'true' }).find((r) => r.entity === 'gemini').live, false);
  assert.equal(activationPlan({ GEMINI_ENABLED: '1' }).find((r) => r.entity === 'gemini').live, true);
});

test('claim conflict: first wins, attribution from lane', () => {
  const claims = new Map();
  assert.equal(claimLane(claims, 't1', 'gemini').ok, true);
  const second = claimLane(claims, 't1', 'antigravity-cloud');
  assert.equal(second.ok, false);
  assert.equal(second.claimed_by, 'gemini');
  assert.equal(claimLane(claims, 't2', 'manus').ok, false);
  assert.equal(laneFor('copilot').dispatch_target, false);
  assert.ok(INGRESS_LANES.some((i) => i.channel === 'notion' && /HOLD/.test(i.gate)));
});

test('all-to-all matrix: complete, honest, no fallback, external never target', () => {
  const rows = reachabilityMatrix({});
  assert.equal(rows.length, ECOSYSTEM_LANES.length * (ECOSYSTEM_LANES.length - 1));
  assert.ok(rows.every((r) => r.fallback === false && r.from !== r.to));
  // gates off: nothing claimed both-lanes-proven
  assert.equal(rows.filter((r) => r.status === 'both-lanes-proven-not-pair-proven').length, 0);
  assert.ok(rows.filter((r) => r.to === 'copilot').every((r) => r.status === 'external-research-only'));
  assert.ok(rows.filter((r) => r.to === 'dsh' && laneFor(r.from).dispatch_target).every((r) => r.status === 'blocked-unproven'));
  const s = allToAllSummary({});
  assert.equal(s.ordered_pairs, rows.length);
  assert.equal(s.fully_live, false);
  // both proven+gate-on => both-lanes-proven-not-pair-proven (never pair-live); CODE side never live by env
  const env = { GEMINI_ENABLED: '1', WORKERS_AI_ENABLED: '1', INSTINCT_ENABLED: '1' };
  const m = reachabilityMatrix(env);
  assert.equal(m.find((r) => r.from === 'gemini' && r.to === 'workers-ai').status, 'both-lanes-proven-not-pair-proven');
  assert.notEqual(m.find((r) => r.from === 'gemini' && r.to === 'instinct').status, 'both-lanes-proven-not-pair-proven');
});

test('expanding circle: proven first, recruiter named, proposals never live-claim', () => {
  const next = expandingCircle(['muse', 'gemini'], {});
  assert.ok(!next.some((n) => n.entity === 'muse' || n.entity === 'gemini'));
  assert.ok(!next.some((n) => n.entity === 'copilot'));
  assert.equal(next[0].proof, PROOF.PROVEN);
  assert.equal(next.at(-1).proof, PROOF.UNPROVEN);
  assert.ok(next.every((n) => n.recruit_via === 'muse' && n.fallback === false && n.live_now === false));
  assert.ok(next.every((n) => typeof n.proof_required === 'string' && n.proof_required.length > 10));
});
