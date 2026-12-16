// Track B (2026-12-16): skill-patterns module. Pure/offline/default-off
// ports of the six local skills; not wired into worker/MCP/Telegram.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  aggregateCpVotes, checkContextBudget, checkMemoryEntry, classifyFailure,
  codeFirstVerdict, consensusStatus, enabledPublicApiProviders,
  estimateTokens, forecastQuota, isSkillPatternsEnabled,
  judgeCalibrationGate, lintToolContract, planPublicApiRequest,
  skillPatternsStatus, summarizePassK, validateEvalCase, validateProblemSpec,
} from '../src/skill-patterns.mjs';

test('gate is exact-1 default-off and status never overclaims', () => {
  assert.equal(isSkillPatternsEnabled({}), false);
  assert.equal(isSkillPatternsEnabled({ SKILL_PATTERNS_ENABLED: 'true' }), false);
  assert.equal(isSkillPatternsEnabled({ SKILL_PATTERNS_ENABLED: '1' }), true);
  const status = skillPatternsStatus({});
  assert.equal(status.live, false);
  assert.equal(status.wired_into_worker, false);
  assert.equal(status.claim, 'CODE-ONLY');
  assert.deepEqual(status.public_api_providers_enabled, []);
});

test('module source has zero imports and no network/fs/subprocess/env access', () => {
  const source = readFileSync(new URL('../src/skill-patterns.mjs', import.meta.url), 'utf8');
  assert.equal(/^\s*import\s/m.test(source), false);
  for (const banned of ['fetch(', 'node:fs', 'child_process', 'process.env', 'XMLHttpRequest', 'WebSocket']) {
    assert.equal(source.includes(banned), false, `module must not contain ${banned}`);
  }
});

test('eval harness: 4-tuple required, pass^k, failure labels', () => {
  assert.equal(validateEvalCase({
    request: 'r', environment: 'e', stopping_criteria: 's', scorer: 'code',
  }).ok, true);
  assert.deepEqual(
    validateEvalCase({ request: 'r' }).violations,
    ['missing_environment', 'missing_stopping_criteria', 'missing_scorer'],
  );
  assert.deepEqual(summarizePassK([true, true, true]), {
    n: 3, passes: 3, pass_at_1_estimate: 1, pass_pow_k: true, status: 'MEASURED',
  });
  assert.equal(summarizePassK([true, false]).pass_pow_k, false);
  assert.equal(summarizePassK([]).status, 'UNPROVEN');
  assert.deepEqual(classifyFailure('routing'), { category: 'routing', labelled: true });
  assert.deepEqual(classifyFailure('vibes'), { category: 'unknown', labelled: false });
});

test('context budget never silently truncates and protects pinned', () => {
  assert.equal(estimateTokens('12345678'), 2);
  const result = checkContextBudget([
    { id: 'sys', text: 'x'.repeat(40), pinned: true },
    { id: 'old', text: 'y'.repeat(40), priority: 1 },
    { id: 'new', text: 'z'.repeat(40), priority: 9 },
  ], 15);
  assert.equal(result.ok, false);
  assert.equal(result.total_tokens, 30);
  assert.equal(result.over_by, 15);
  assert.equal(result.pinned_tokens, 10);
  assert.deepEqual(result.droppable_ids_lowest_priority_first, ['old', 'new']);
  assert.equal(checkContextBudget([{ id: 'a', text: 'xx', pinned: true }], 0).pinned_over_budget, true);
});

test('memory checker: provenance/consent/TTL/forgetting, private never exports', () => {
  const good = {
    tier: 'semantic', kind: 'fact',
    provenance: { source: 'owner-note', recorder: 'muse' },
    consent: true, ttl_seconds: 3600, forgetting: 'expire',
    retrieval_scope: 'exportable', sensitivity: 'internal',
    created_at_ms: 1000, status: 'active',
  };
  assert.equal(checkMemoryEntry(good, 2000).exportable, true);
  assert.equal(checkMemoryEntry(good, 1000 + 3600_000).active, false, 'expired is inactive');
  const bad = checkMemoryEntry({ ...good, consent: false, sensitivity: 'private' }, 2000);
  assert.ok(bad.violations.includes('missing_consent'));
  assert.ok(bad.violations.includes('private_marked_exportable'));
  assert.equal(bad.exportable, false);
  assert.ok(checkMemoryEntry({ ...good, forgetting: 'never' }, 2000).violations.includes('missing_forgetting_rule'));
  assert.ok(checkMemoryEntry({ ...good, provenance: { source: 'unknown', recorder: 'muse' } }, 2000)
    .violations.includes('missing_provenance'));
});

test('tool contract lint: HITL, secret params, retry rules', () => {
  const read = {
    name: 'lookup', description: 'read only', version: '1.0.0',
    sideEffect: 'read', idempotent: true, inputSchema: { properties: { q: {} } },
  };
  assert.equal(lintToolContract(read).ok, true);
  const dangerous = lintToolContract({
    ...read, sideEffect: 'destructive', idempotent: false,
    retry: { enabled: true }, inputSchema: { properties: { api_key: {} } },
  });
  const codes = dangerous.findings.map((f) => f.code);
  assert.ok(codes.includes('state_changing_without_hitl'));
  assert.ok(codes.includes('destructive_without_confirm'));
  assert.ok(codes.includes('retry_of_non_idempotent'));
  assert.ok(codes.includes('secret_shaped_param:api_key'));
  assert.equal(dangerous.ok, false);
});

test('consensus: silence is not consensus, signed dissent blocks', () => {
  const required = ['gemini', 'workers-ai'];
  assert.equal(consensusStatus([{ voter: 'gemini', signed: true, vote: 'GO' }], required).status, 'NO_CONSENSUS');
  assert.equal(consensusStatus([
    { voter: 'gemini', signed: true, vote: 'GO' },
    { voter: 'workers-ai', signed: false, vote: 'GO' },
  ], required).status, 'NO_CONSENSUS', 'unsigned never counts');
  assert.equal(consensusStatus([
    { voter: 'gemini', signed: true, vote: 'GO' },
    { voter: 'workers-ai', signed: true, vote: 'NO-GO' },
  ], required).status, 'BLOCKED_DISSENT');
  assert.equal(consensusStatus([
    { voter: 'gemini', signed: true, vote: 'GO' },
    { voter: 'workers-ai', signed: true, vote: 'CONDITIONAL' },
  ], required).status, 'CONDITIONAL');
  assert.equal(consensusStatus([
    { voter: 'gemini', signed: true, vote: 'GO' },
    { voter: 'workers-ai', signed: true, vote: 'GO' },
  ], required).status, 'CONSENSUS');
});

test('quality ops: code-first, calibration UNPROVEN, quota UNPROVEN', () => {
  assert.equal(codeFirstVerdict({ codeVerdict: 'FAIL', judgeVerdict: 'PASS', judgeIdentity: 'j1' }).verdict, 'FAIL');
  assert.equal(codeFirstVerdict({ codeVerdict: 'PASS', judgeVerdict: 'PASS' }).verdict, 'UNPROVEN');
  assert.equal(codeFirstVerdict({ codeVerdict: 'PASS' }).verdict, 'PASS');
  assert.equal(judgeCalibrationGate({ cases: 3, swapInconsistency: 0, kappa: 1 }).status, 'UNPROVEN');
  assert.equal(judgeCalibrationGate({ cases: 10, swapInconsistency: 0.1, kappa: 0.8 }).status, 'PASS');
  assert.equal(judgeCalibrationGate({ cases: 10, swapInconsistency: 0.5, kappa: 0.8 }).status, 'FAIL');
  assert.equal(forecastQuota({ plannedCalls: 10 }).status, 'UNPROVEN');
  assert.deepEqual(forecastQuota({ measuredPerCall: 2, plannedCalls: 10, quotaCap: 15 }), {
    status: 'ESTIMATE', basis: 'measured_per_call_times_planned_calls',
    projected: 20, quota_cap: 15, within_cap: false,
  });
});

test('competitive programming: live contest refused, dissent/silence block', () => {
  assert.equal(validateProblemSpec({
    id: 'synthetic-add-two', statement: 'add', checker: 'exact', source_kind: 'synthetic',
  }).ok, true);
  assert.ok(validateProblemSpec({
    id: 'x', statement: 's', checker: 'exact', source_kind: 'live_contest',
  }).violations.includes('live_contest_refused'));
  const votes = aggregateCpVotes(
    [{ model: 'a', verdict: 'accept' }, { model: 'b', verdict: 'reject' }],
    ['a', 'b', 'c'],
  );
  assert.equal(votes.accepted, false);
  assert.deepEqual(votes.missing_unverified, ['c']);
  assert.equal(votes.dissent.length, 1);
});

test('public-api adapters: default-off, allowlist, plan only, typed params', () => {
  // Negative gate tests: off by default, wrong gate value, no allowlist.
  assert.equal(planPublicApiRequest({ env: {}, provider: 'usgs' }).code, 'disabled_default_off');
  assert.equal(planPublicApiRequest({
    env: { SKILL_PATTERNS_ENABLED: 'yes', SKILL_PATTERNS_PUBLIC_API_ALLOWLIST: 'usgs' }, provider: 'usgs',
  }).code, 'disabled_default_off');
  assert.equal(planPublicApiRequest({
    env: { SKILL_PATTERNS_ENABLED: '1' }, provider: 'usgs',
  }).code, 'provider_not_allowlisted');
  assert.equal(planPublicApiRequest({
    env: { SKILL_PATTERNS_ENABLED: '1', SKILL_PATTERNS_PUBLIC_API_ALLOWLIST: 'usgs' }, provider: 'evil',
  }).code, 'unknown_provider');
  assert.deepEqual(enabledPublicApiProviders({
    SKILL_PATTERNS_ENABLED: '1', SKILL_PATTERNS_PUBLIC_API_ALLOWLIST: 'usgs,evil',
  }), ['usgs']);

  const env = { SKILL_PATTERNS_ENABLED: '1', SKILL_PATTERNS_PUBLIC_API_ALLOWLIST: 'open-meteo' };
  const plan = planPublicApiRequest({
    env, provider: 'open-meteo', params: { latitude: 30.04442, longitude: 31.23571 },
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.plan_only, true);
  assert.equal(plan.fetch_performed, false);
  assert.equal(plan.url, 'https://api.open-meteo.com/v1/forecast?latitude=30.04&longitude=31.24');
  assert.equal(plan.content_trust, 'untrusted');
  assert.ok(plan.attribution.includes('Open-Meteo'));
  // No Telegram IDs/names/chat text or secret-shaped params, ever.
  assert.equal(planPublicApiRequest({ env, provider: 'open-meteo', params: { chat_id: 1 } }).ok, false);
  assert.equal(planPublicApiRequest({ env, provider: 'open-meteo', params: { latitude: 999 } }).ok, false);
  assert.equal(planPublicApiRequest({ env, provider: 'open-meteo', params: { latitude: { x: 1 } } }).ok, false);
});
