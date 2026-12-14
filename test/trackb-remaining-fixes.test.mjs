// Track B remaining-fixes wave (remaining-audit 2026-12-13 P1-P6).
// P1 local CLOUD_ONLY parity, P2 signature-mismatch reject,
// P3 registry secret names vs llm-mesh, P4 deterministic classifier
// corpus (watch shapes, no live model), P5/P6 registry semantics.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CLOUD_ONLY_TARGET_AGENTS as SRC_CLOUD_ONLY } from '../src/cloud-executor.mjs';
import { CLOUD_ONLY_TARGET_AGENTS as LOCAL_CLOUD_ONLY } from '../local/lib/resilience.mjs';
import { processClaimedJob } from '../local/daemon.mjs';
import { detectFalseSuccessOutput } from '../src/output-classifier.mjs';
import { MESH_PROVIDER_CONFIGS } from '../src/llm-mesh.mjs';
import { validateAgentRegistry } from '../src/registry.mjs';

const registry = JSON.parse(readFileSync(new URL('../registry/agents.json', import.meta.url), 'utf8'));

test('P1: local CLOUD_ONLY equals src set minus muse (no stale drift)', () => {
  assert.deepEqual([...LOCAL_CLOUD_ONLY].sort(), SRC_CLOUD_ONLY.filter(a => a !== 'muse').sort());
  for (const a of ['instinct', 'dot', 'cohere', 'ovhcloud', 'llm7', 'kilo']) {
    assert.ok(LOCAL_CLOUD_ONLY.has(a), a);
  }
});

test('P1: daemon skips instinct/dot/cohere/mesh jobs instead of executing them', async () => {
  for (const target of ['instinct', 'dot', 'cohere', 'ovhcloud', 'kilo']) {
    let routed = false;
    const outcome = await processClaimedJob({
      secret: 'test-secret',
      job: { idempotency_key: `skip-${target}`, target_agent: target, lease_token: 1, payload: { task: 'ping' } },
      request: async () => { throw new Error('no worker call expected'); },
      route: async () => { routed = true; return { status: 'succeeded', output: 'NO' }; },
    });
    assert.equal(routed, false, target);
    assert.equal(outcome.status, 'skipped_cloud_only', target);
  }
});

test('P2: explicit signature naming a different known agent is rejected', () => {
  // Exact audit shape: provider gemini, signed as Antigravity.
  assert.deepEqual(
    detectFalseSuccessOutput('Audit complete.\nSigned: Antigravity Cloud Engine', { expectedAgent: 'gemini' }),
    { invalid: true, reason: 'signature_agent_mismatch' });
  assert.equal(detectFalseSuccessOutput('[Instinct → Muse] CLAIM x', { expectedAgent: 'muse' }).invalid, true);
  assert.equal(detectFalseSuccessOutput('Done.\nSigned as dot', { expectedAgent: 'instinct' }).invalid, true);
});

test('P2: matching signature, aliases, quotes, unknown names, legacy stay valid', () => {
  assert.equal(detectFalseSuccessOutput('Audit complete.\nSigned: Antigravity Cloud Engine', { expectedAgent: 'antigravity-cloud' }).invalid, false);
  assert.equal(detectFalseSuccessOutput('[Muse → Instinct] CLAIM x', { expectedAgent: 'muse' }).invalid, false);
  assert.equal(detectFalseSuccessOutput('Done.\nSigned: Gemini', { expectedAgent: 'gemini-api' }).invalid, false);
  assert.equal(detectFalseSuccessOutput('Done.\nSigned: Claude', { expectedAgent: 'claude-code' }).invalid, false);
  assert.equal(detectFalseSuccessOutput('Relay:\n> [Instinct → Muse] said hi\nbody\nbody\nbody\nbody\nbody\nbody\nend', { expectedAgent: 'gemini' }).invalid, false);
  assert.equal(detectFalseSuccessOutput('Done.\nSigned: Some Unknown Person', { expectedAgent: 'gemini' }).invalid, false);
  // No expectedAgent = legacy behaviour unchanged.
  assert.equal(detectFalseSuccessOutput('Audit complete.\nSigned: Antigravity Cloud Engine').invalid, false);
  assert.equal(detectFalseSuccessOutput('Plain answer, no signature.', { expectedAgent: 'gemini' }).invalid, false);
});

test('P3: every llm-mesh provider secret NAME is in the registry', () => {
  const byName = new Map(registry.agents.map(a => [a.name, a]));
  for (const [id, cfg] of Object.entries(MESH_PROVIDER_CONFIGS)) {
    assert.ok(byName.has(id), `registry missing mesh provider ${id}`);
    assert.ok((byName.get(id).secret_env_names ?? []).includes(cfg.envKey),
      `${id} registry secret_env_names must include ${cfg.envKey} (name only)`);
  }
  assert.equal(validateAgentRegistry(registry).ok, true);
});

test('P5/P6: chatgpt fallback semantics + codex planes are documented, additive', () => {
  const byName = new Map(registry.agents.map(a => [a.name, a]));
  assert.equal(byName.get('chatgpt').fallback, false);
  assert.match(byName.get('chatgpt').fallback_semantics, /never substituted/);
  assert.deepEqual(byName.get('codex').subchannels, ['codex-cloud', 'codex-computer']);
  assert.deepEqual(byName.get('codex').planes, ['cloud', 'local']);
});

test('P4: deterministic watch-shape corpus is caught without a live model', () => {
  const bad = [
    '```json\n{"error":"provider failed"}\n```',
    'Here is the result:\n```json\n{"success": false, "error": "boom"}\n```',
    '{"success": false}',
    'errtrigger',
    '[error-trigger] simulated failure',
  ];
  for (const shape of bad) {
    assert.equal(detectFalseSuccessOutput(shape).invalid, true, shape);
  }
  assert.equal(detectFalseSuccessOutput('Review passed cleanly with no errors found.').invalid, false);
});
