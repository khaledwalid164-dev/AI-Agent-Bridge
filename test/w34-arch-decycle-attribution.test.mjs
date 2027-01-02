import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planSmartTaskRoute, formatAttributionBadge } from '../src/smart-task-router.mjs';
import { selectProvidersForTarget, PROVIDERS, buildSanitizedChildEnv, runProvider } from '../scripts/bridge-router.mjs';

test('W34: smart-task-router emits honest planned attribution and hides unexecuted local boost', () => {
  const plan = planSmartTaskRoute({
    text: 'Refactor this TypeScript module',
    env: { GROQ_API_KEY: 'test-only', LOCAL_AGENT_EXEC_ENABLED: '1' },
    laptopOnline: true,
    daemonsConnected: 1,
    userContext: { is_owner: true },
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.attribution.execution_stage, 'planned');
  assert.equal(plan.attribution.local_boost_executed, false);
  assert.equal(plan.attribution.local_boost_eligible, true);
  const badge = formatAttributionBadge(plan.attribution);
  assert.doesNotMatch(badge, /local-boost/);

  const executedBadge = formatAttributionBadge({
    ...plan.attribution,
    execution_stage: 'executed',
    local_boost_executed: true,
  });
  assert.match(executedBadge, /\+ local-boost/);
});

test('W34: bridge-router facade keeps exports and local provider dispatch without static cycle', () => {
  assert.equal(typeof buildSanitizedChildEnv, 'function');
  assert.equal(typeof runProvider, 'function');
  assert.ok(Array.isArray(PROVIDERS) && PROVIDERS.length > 0);
  assert.deepEqual(selectProvidersForTarget('dsh').map((p) => p.name), ['dsh']);
  assert.deepEqual(selectProvidersForTarget('claude-code').map((p) => p.name), ['claude-code']);
  assert.deepEqual(selectProvidersForTarget('muse').map((p) => p.name), ['muse']);

  const coreSrc = readFileSync(new URL('../scripts/bridge-router-core.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(coreSrc, /import\(['"]\.\.\/local\//);
});

test('W34: README links BloomDay v12.6.1 without Arabic chars', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /BloomDay \(`v12\.6\.1`\)/);
  assert.doesNotMatch(readme, /BloomDay \(`v5\.1\.0`\)/);
  assert.doesNotMatch(readme, /[\u0600-\u06FF]/);
});
