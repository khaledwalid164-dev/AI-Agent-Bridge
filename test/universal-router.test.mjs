// Universal capability registry + router proof tests (2026-12-13).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VALID_TARGET_AGENTS } from '../src/cloud-executor.mjs';
import {
  CAPABILITY_REGISTRY, CAPABILITY_TAXONOMY, capabilitySummary,
  classifyUniversalRequest, planUniversalRoute, validateCapabilityRegistry,
} from '../src/universal-router.mjs';
import { TELEGRAM_REFERENCE_MAX_BYTES, TELEGRAM_SAFE_DOWNLOAD_BYTES } from '../src/telegram-media.mjs';

const agentsJson = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));
const capsJson = JSON.parse(readFileSync(new URL('../registry/capabilities.json', import.meta.url), 'utf8'));

test('universal: capability registry covers every valid agent exactly, JSON mirror pinned', () => {
  const v = validateCapabilityRegistry(CAPABILITY_REGISTRY, [...VALID_TARGET_AGENTS]);
  assert.deepEqual(v, { ok: true, issues: [] });
  assert.deepEqual(capsJson, JSON.parse(JSON.stringify(CAPABILITY_REGISTRY)));
  assert.deepEqual(Object.keys(CAPABILITY_REGISTRY.agents).sort(), agentsJson.agents.map(a => a.name).sort());
  for (const entry of Object.values(CAPABILITY_REGISTRY.agents)) {
    assert.deepEqual(Object.keys(entry.capabilities).sort(), [...CAPABILITY_TAXONOMY].sort());
  }
});

test('universal: validator rejects missing agent and bogus level (fail-closed)', () => {
  const broken = JSON.parse(JSON.stringify(CAPABILITY_REGISTRY));
  delete broken.agents.groq;
  broken.agents.zai.capabilities.vision = 'maybe';
  const v = validateCapabilityRegistry(broken, [...VALID_TARGET_AGENTS]);
  assert.equal(v.ok, false);
  assert.ok(v.issues.includes('agent_missing:groq'));
  assert.ok(v.issues.includes('capability_level_invalid:zai:vision'));
});

test('universal: classify media tiers + link honesty', () => {
  const c = classifyUniversalRequest({
    text: 'research this code bug with consensus',
    media: [
      { type: 'photo', bytes: TELEGRAM_SAFE_DOWNLOAD_BYTES },
      { type: 'video', bytes: TELEGRAM_SAFE_DOWNLOAD_BYTES + 1 },
      { type: 'document', bytes: TELEGRAM_REFERENCE_MAX_BYTES + 1 },
    ],
    links: ['https://example.com/a', 'http://example.com/b', 'https://127.0.0.1/x', 'https://example.com:8443/y'],
    tools: ['mcp'],
  });
  assert.deepEqual(c.media.map(m => m.tier), ['direct', 'queued_reference', 'over_reference_limit']);
  assert.deepEqual(c.links.map(l => l.verdict), ['readable_https_443', 'rejected_not_https', 'rejected_private_host', 'rejected_not_443']);
  for (const cap of ['vision', 'video', 'document', 'link', 'code', 'research', 'consensus', 'tool_use']) {
    assert.ok(c.required.includes(cap), cap);
  }
  assert.equal(c.consensus, true);
});

test('universal: auto route $0 — unknown-cost providers excluded, fallback chain present', () => {
  const plan = planUniversalRoute({ request: { text: 'hello' }, env: {} });
  assert.equal(plan.ok, true);
  assert.equal(plan.legs[0].agent, 'llm-mesh');
  assert.ok(plan.fallback_chain.length > 1);
  const routed = [plan.legs[0].agent, ...plan.fallback_chain.map(l => l.agent)];
  // mistral/huggingface are unknown-cost in mesh configs: never auto-routed at $0.
  assert.ok(!routed.includes('mistral'));
  assert.ok(plan.excluded.some(e => e.agent === 'mistral' && e.reason === 'cost_not_free_or_not_opted_in'));
  // Trio gates off by default: excluded, not silently used.
  assert.ok(plan.excluded.some(e => e.agent === 'muse' && e.reason === 'gate_off:MUSE_ENABLED'));
});

test('universal: vision request routes only to vision-eligible agents', () => {
  const plan = planUniversalRoute({ request: { text: 'describe', media: [{ type: 'photo', bytes: 1024 }] }, env: {} });
  assert.equal(plan.ok, true);
  for (const leg of [...plan.legs, ...plan.fallback_chain]) {
    assert.ok(['native', 'handoff', 'queued'].includes(CAPABILITY_REGISTRY.agents[leg.agent].capabilities.vision), leg.agent);
  }
  assert.ok(plan.excluded.some(e => e.agent === 'groq' && e.reason.startsWith('capability_unsupported:vision')));
});

test('universal: named agent never substituted; gate-off is honest failure', () => {
  const off = planUniversalRoute({ request: { text: 'hi' }, env: {}, namedAgent: 'muse' });
  assert.equal(off.ok, false);
  assert.deepEqual(off.legs, []);
  assert.equal(off.fallback, false);
  const on = planUniversalRoute({ request: { text: 'hi' }, env: { MUSE_ENABLED: '1' }, namedAgent: 'muse' });
  assert.equal(on.ok, true);
  assert.deepEqual(on.legs.map(l => l.agent), ['muse']);
  assert.deepEqual(on.fallback_chain, []);
  // exact-'1' gate: 'true' does not enable.
  assert.equal(planUniversalRoute({ request: { text: 'hi' }, env: { MUSE_ENABLED: 'true' }, namedAgent: 'muse' }).ok, false);
});

test('universal: consensus needs >=2 eligible; degraded is explicit, never fabricated', () => {
  const plan = planUniversalRoute({ request: { text: 'consensus please' }, env: {} });
  assert.equal(plan.consensus.requested, true);
  assert.equal(plan.consensus.possible, true);
  assert.ok(plan.consensus.agents.length >= 2);
  assert.equal(new Set(plan.consensus.agents).size, plan.consensus.agents.length);
  // Shell+consensus: only runners/local have shell, none has consensus native
  // except trio (gated off) — plan must say unavailable, not invent agreement.
  const hard = planUniversalRoute({ request: { text: 'consensus: run command in shell', media: [{ type: 'video', bytes: 1024 }] }, env: {} });
  assert.equal(hard.consensus.possible, false);
  assert.ok(hard.limits.some(l => l.startsWith('consensus_unavailable')));
});

test('universal: over-limit media is honest reject; health cooldown excludes', () => {
  const over = planUniversalRoute({ request: { text: 'watch', media: [{ type: 'video', bytes: TELEGRAM_REFERENCE_MAX_BYTES + 1 }] }, env: {} });
  assert.equal(over.ok, false);
  assert.ok(over.limits.some(l => l.includes('over_reference_limit')));
  const cooled = planUniversalRoute({ request: { text: 'hello' }, env: {}, health: { 'llm-mesh': { cooldown_until: Date.now() + 60000 } } });
  assert.notEqual(cooled.legs[0].agent, 'llm-mesh');
  assert.ok(cooled.excluded.some(e => e.agent === 'llm-mesh' && e.reason === 'health_cooldown'));
});

test('universal: summary lists honest limits and eligible agents per capability', () => {
  const s = capabilitySummary();
  assert.equal(s.agents, VALID_TARGET_AGENTS.length);
  assert.ok(s.eligible_by_capability.vision.includes('gemini'));
  assert.ok(!s.eligible_by_capability.shell.includes('groq'));
  assert.ok(s.honest_limits.some(l => l.includes('never substituted')));
  assert.ok(s.honest_limits.some(l => l.includes('$0')));
});
