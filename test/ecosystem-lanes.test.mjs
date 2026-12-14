import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ECOSYSTEM_LANES, MESH_PROVIDER_LANES, INGRESS_LANES, laneFor, activationPlan, claimLane, PROOF } from '../src/ecosystem-lanes.mjs';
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
