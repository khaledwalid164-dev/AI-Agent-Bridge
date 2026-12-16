// Skill patterns: pure, offline, default-off ports of the local skill
// patterns (agent-eval-harness, agent-context-memory,
// agent-tool-multiagent, agent-quality-ops,
// competitive-programming-eval, public-api-adapters).
//
// Safety contract (team GO 3/3, P0/P1 NONE, 2026-12-16; deploy NO-GO):
// - Zero imports. No network, filesystem, subprocess, clock, or
//   environment access: callers pass plain data (and an env-like
//   object for the gate) in, and get plain data back.
// - NOT wired into the worker, MCP surface, or Telegram. Importing
//   this module changes no production behaviour; wiring it anywhere
//   needs a separate team-reviewed change plus owner approval.
// - The only gate-guarded entry point is planPublicApiRequest, which
//   requires SKILL_PATTERNS_ENABLED === '1' (exact, default off) AND
//   the provider named in SKILL_PATTERNS_PUBLIC_API_ALLOWLIST, and
//   even then returns a request PLAN only: it performs no request.
// - Honesty labels are part of the API: insufficient evidence returns
//   UNPROVEN, silence is never consensus, a judge PASS never
//   overrides a code FAIL, and live contest problems are refused.
// Claim label: CODE-ONLY. Nothing here is live or deployed.

export const SKILL_PATTERNS_GATE_ENV = 'SKILL_PATTERNS_ENABLED';
export const SKILL_PATTERNS_ALLOWLIST_ENV = 'SKILL_PATTERNS_PUBLIC_API_ALLOWLIST';

export function isSkillPatternsEnabled(env) {
  return env?.[SKILL_PATTERNS_GATE_ENV] === '1';
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0;

// --- 1. agent-eval-harness: 4-tuple cases, pass^k, failure labels ---

export const EVAL_FAILURE_CATEGORIES = Object.freeze([
  'retrieval', 'tool_schema', 'context', 'memory', 'routing',
  'verifier', 'provider', 'transport', 'human_approval',
]);

export function validateEvalCase(evalCase) {
  const violations = [];
  if (!isObject(evalCase)) return { ok: false, violations: ['case_not_object'] };
  for (const field of ['request', 'environment', 'stopping_criteria', 'scorer']) {
    if (evalCase[field] === undefined || evalCase[field] === null || evalCase[field] === '') {
      violations.push(`missing_${field}`);
    }
  }
  // No scorer = no "fixed" claim.
  return { ok: violations.length === 0, violations };
}

export function summarizePassK(results) {
  const runs = Array.isArray(results) ? results.filter((r) => typeof r === 'boolean') : [];
  const passes = runs.filter(Boolean).length;
  return {
    n: runs.length,
    passes,
    // pass@1 estimate from the observed runs; one demo is not reliability.
    pass_at_1_estimate: runs.length ? passes / runs.length : null,
    // pass^k: every one of the k repeats passed.
    pass_pow_k: runs.length > 0 && passes === runs.length,
    status: runs.length === 0 ? 'UNPROVEN' : 'MEASURED',
  };
}

export function classifyFailure(category) {
  const labelled = EVAL_FAILURE_CATEGORIES.includes(category);
  return { category: labelled ? category : 'unknown', labelled };
}

// --- 2. agent-context-memory: budget + memory lifecycle checks ---

// Deterministic estimate, NOT a model tokenizer.
export function estimateTokens(text) {
  return Math.ceil(String(text ?? '').length / 4);
}

export function checkContextBudget(items, totalBudget) {
  const list = Array.isArray(items) ? items.filter(isObject) : [];
  const budget = Number.isFinite(totalBudget) && totalBudget >= 0 ? totalBudget : 0;
  let total = 0;
  let pinned = 0;
  const droppable = [];
  for (const item of list) {
    const tokens = estimateTokens(item.text);
    total += tokens;
    if (item.pinned === true) pinned += tokens;
    else droppable.push({ id: String(item.id ?? ''), priority: Number.isFinite(item.priority) ? item.priority : 0, tokens });
  }
  droppable.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  return {
    // Never silently truncates: over-budget is reported, not hidden.
    ok: total <= budget,
    total_tokens: total,
    budget,
    over_by: Math.max(0, total - budget),
    pinned_tokens: pinned,
    pinned_over_budget: pinned > budget,
    droppable_ids_lowest_priority_first: droppable.map((d) => d.id),
    estimate: 'ceil(chars/4), not a model tokenizer',
  };
}

const MEMORY_TIER_KIND = Object.freeze({
  working: 'scratch', episodic: 'event', semantic: 'fact', procedural: 'procedure',
});
const FORGETTING_RULES = Object.freeze(['expire', 'delete_on_request', 'supersede', 'review']);

export function checkMemoryEntry(entry, nowMs) {
  const violations = [];
  if (!isObject(entry)) return { ok: false, violations: ['entry_not_object'], active: false, exportable: false };
  if (!nonEmptyString(entry.provenance?.source) || entry.provenance.source === 'unknown'
      || !nonEmptyString(entry.provenance?.recorder) || entry.provenance.recorder === 'unknown') {
    violations.push('missing_provenance');
  }
  if (entry.consent !== true) violations.push('missing_consent');
  if (!Number.isFinite(entry.ttl_seconds) || entry.ttl_seconds <= 0) violations.push('missing_ttl');
  if (!FORGETTING_RULES.includes(entry.forgetting)) violations.push('missing_forgetting_rule');
  if (MEMORY_TIER_KIND[entry.tier] !== entry.kind) violations.push('tier_kind_mismatch');
  if (entry.sensitivity === 'private' && entry.retrieval_scope === 'exportable') {
    violations.push('private_marked_exportable');
  }
  if (entry.tier === 'working' && entry.retrieval_scope === 'exportable') {
    violations.push('working_tier_exportable');
  }
  const expired = Number.isFinite(entry.created_at_ms) && Number.isFinite(entry.ttl_seconds)
    && Number.isFinite(nowMs) && nowMs >= entry.created_at_ms + entry.ttl_seconds * 1000;
  const active = violations.length === 0 && !expired && entry.status !== 'deleted' && entry.status !== 'superseded';
  return {
    ok: violations.length === 0,
    violations,
    expired,
    active,
    // Private entries never export, even if invalidly marked exportable.
    exportable: active && entry.retrieval_scope === 'exportable' && entry.sensitivity !== 'private',
  };
}

// --- 3. agent-tool-multiagent: tool contracts + consensus ---

const SECRET_PARAM_NAMES = Object.freeze([
  'api_key', 'apikey', 'password', 'passwd', 'token', 'secret',
  'authorization', 'cookie', 'private_key', 'credential',
]);

export function lintToolContract(contract) {
  const findings = [];
  const add = (severity, code) => findings.push({ severity, code });
  if (!isObject(contract)) return { ok: false, findings: [{ severity: 'P0', code: 'contract_not_object' }] };
  if (!nonEmptyString(contract.name)) add('P1', 'missing_name');
  if (!nonEmptyString(contract.description)) add('P1', 'missing_description');
  if (!/^\d+\.\d+\.\d+$/.test(String(contract.version ?? ''))) add('P1', 'missing_semver_version');
  const stateChanging = ['write', 'state_change', 'destructive'].includes(contract.sideEffect);
  if (stateChanging && contract.hitl?.required !== true) add('P0', 'state_changing_without_hitl');
  if (contract.sideEffect === 'destructive' && contract.hitl?.confirm_destructive !== true) {
    add('P0', 'destructive_without_confirm');
  }
  if (contract.retry?.enabled === true && contract.idempotent !== true) {
    add('P0', 'retry_of_non_idempotent');
  }
  const params = isObject(contract.inputSchema?.properties) ? Object.keys(contract.inputSchema.properties) : [];
  for (const param of params) {
    if (SECRET_PARAM_NAMES.includes(param.toLowerCase())) add('P0', `secret_shaped_param:${param}`);
  }
  return { ok: !findings.some((f) => f.severity === 'P0' || f.severity === 'P1'), findings };
}

export function consensusStatus(votes, requiredVoters) {
  const required = Array.isArray(requiredVoters) ? [...new Set(requiredVoters.map(String))] : [];
  const latest = new Map();
  for (const vote of Array.isArray(votes) ? votes : []) {
    // Only explicit signed votes count; unsigned never counts.
    if (isObject(vote) && vote.signed === true && nonEmptyString(vote.voter)) {
      latest.set(String(vote.voter), String(vote.vote ?? ''));
    }
  }
  const missing = required.filter((voter) => !latest.has(voter) || latest.get(voter) === 'ABSTAIN');
  const dissent = required.filter((voter) => latest.get(voter) === 'NO-GO');
  const conditional = required.filter((voter) => latest.get(voter) === 'CONDITIONAL');
  let status;
  if (dissent.length) status = 'BLOCKED_DISSENT';
  else if (missing.length) status = 'NO_CONSENSUS'; // silence is not consensus
  else if (conditional.length) status = 'CONDITIONAL';
  else if (required.length && required.every((voter) => latest.get(voter) === 'GO')) status = 'CONSENSUS';
  else status = 'NO_CONSENSUS';
  return { status, missing, dissent, conditional };
}

// --- 4. agent-quality-ops: code-first judge, calibration, quota ---

export function codeFirstVerdict({ codeVerdict, judgeVerdict = null, judgeIdentity = null } = {}) {
  if (codeVerdict === 'FAIL') return { verdict: 'FAIL', reason: 'code_gate_failed_judge_cannot_override' };
  if (codeVerdict !== 'PASS') return { verdict: 'UNPROVEN', reason: 'no_code_verdict' };
  if (judgeVerdict !== null && !nonEmptyString(judgeIdentity)) {
    return { verdict: 'UNPROVEN', reason: 'judge_without_identity' };
  }
  if (judgeVerdict === 'FAIL') return { verdict: 'FAIL', reason: 'judge_failed_after_code_pass' };
  return { verdict: 'PASS', reason: judgeVerdict === 'PASS' ? 'code_and_judge_pass' : 'code_pass_judge_not_used' };
}

export function judgeCalibrationGate({ cases, swapInconsistency, kappa } = {}) {
  if (!Number.isFinite(cases) || cases < 5 || !Number.isFinite(kappa) || !Number.isFinite(swapInconsistency)) {
    return { status: 'UNPROVEN', reason: 'needs_at_least_5_cases_kappa_and_swap_rate' };
  }
  const pass = swapInconsistency <= 0.2 && kappa >= 0.6;
  return { status: pass ? 'PASS' : 'FAIL', cases, swap_inconsistency: swapInconsistency, kappa };
}

export function forecastQuota({ measuredPerCall, plannedCalls, quotaCap } = {}) {
  // Unknown quota is not zero and not permission (DOT-3 lesson).
  if (!Number.isFinite(measuredPerCall) || measuredPerCall < 0
      || !Number.isFinite(plannedCalls) || plannedCalls < 0 || !Number.isFinite(quotaCap)) {
    return { status: 'UNPROVEN', reason: 'missing_measured_per_call_planned_calls_or_cap' };
  }
  const projected = measuredPerCall * plannedCalls;
  return {
    status: 'ESTIMATE',
    basis: 'measured_per_call_times_planned_calls',
    projected,
    quota_cap: quotaCap,
    within_cap: projected <= quotaCap,
  };
}

// --- 5. competitive-programming-eval: specs + votes, never live ---

export function validateProblemSpec(spec) {
  const violations = [];
  if (!isObject(spec)) return { ok: false, violations: ['spec_not_object'] };
  if (spec.source_kind === 'live_contest') violations.push('live_contest_refused');
  else if (!['synthetic', 'past_public_style'].includes(spec.source_kind)) violations.push('unknown_source_kind');
  if (!nonEmptyString(spec.id)) violations.push('missing_id');
  if (!nonEmptyString(spec.statement)) violations.push('missing_statement');
  if (!['exact', 'token', 'float'].includes(spec.checker)) violations.push('unknown_checker');
  return { ok: violations.length === 0, violations };
}

export function aggregateCpVotes(votes, expectedModels) {
  const expected = Array.isArray(expectedModels) ? [...new Set(expectedModels.map(String))] : [];
  const seen = new Set();
  const dissent = [];
  let accepts = 0;
  let counted = 0;
  for (const vote of Array.isArray(votes) ? votes : []) {
    if (!isObject(vote) || !nonEmptyString(vote.model) || seen.has(vote.model)) continue;
    seen.add(vote.model);
    counted += 1;
    if (vote.verdict === 'accept') accepts += 1;
    else dissent.push({ model: vote.model, verdict: String(vote.verdict ?? 'unknown') });
  }
  const missing = expected.filter((model) => !seen.has(model));
  return {
    // Dissent blocks acceptance; silence is missing, never agreement.
    accepted: counted > 0 && dissent.length === 0 && missing.length === 0,
    accepts,
    counted,
    dissent,
    missing_unverified: missing,
  };
}

// --- 6. public-api-adapters: frozen registry, plan only, default-off ---

export const PUBLIC_API_PROVIDERS = Object.freeze({
  'open-meteo': Object.freeze({ host: 'api.open-meteo.com', path: '/v1/forecast', attribution: 'Weather data: Open-Meteo (CC BY 4.0), non-commercial free tier' }),
  frankfurter: Object.freeze({ host: 'api.frankfurter.dev', path: '/v2/rates', attribution: 'Reference FX rates: Frankfurter (not live market quotes)' }),
  aladhan: Object.freeze({ host: 'api.aladhan.com', path: '/v1/timings', attribution: 'Prayer times: Aladhan (method shown in output)' }),
  wikipedia: Object.freeze({ host: 'en.wikipedia.org', path: '/w/api.php', attribution: 'Text: Wikipedia (CC BY-SA 4.0)' }),
  'hacker-news': Object.freeze({ host: 'hacker-news.firebaseio.com', path: '/v0/topstories.json', attribution: 'Source: Hacker News (link to original)' }),
  usgs: Object.freeze({ host: 'earthquake.usgs.gov', path: '/fdsnws/event/1/query', attribution: 'Data: USGS (US public domain)' }),
});

export function enabledPublicApiProviders(env) {
  if (!isSkillPatternsEnabled(env)) return [];
  const raw = env?.[SKILL_PATTERNS_ALLOWLIST_ENV];
  if (typeof raw !== 'string') return [];
  return raw.split(/[\s,;]+/).map((s) => s.trim()).filter((name) => name in PUBLIC_API_PROVIDERS);
}

const REFUSED_PARAM_SUBSTRINGS = Object.freeze([
  'telegram', 'chat', 'user', 'name', 'token', 'key', 'secret',
  'password', 'cookie', 'auth', 'credential', 'session',
]);
const COORDINATE_PARAMS = Object.freeze({
  latitude: [-90, 90], longitude: [-180, 180], lat: [-90, 90], lon: [-180, 180],
});

export function planPublicApiRequest({ env = {}, provider, params = {} } = {}) {
  const refuse = (code) => ({ ok: false, code, fetch_performed: false, plan_only: true });
  if (!isSkillPatternsEnabled(env)) return refuse('disabled_default_off');
  if (!(provider in PUBLIC_API_PROVIDERS)) return refuse('unknown_provider');
  if (!enabledPublicApiProviders(env).includes(provider)) return refuse('provider_not_allowlisted');
  if (!isObject(params)) return refuse('params_not_object');
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const lower = key.toLowerCase();
    if (!/^[a-z][a-z0-9_]*$/.test(lower)) return refuse(`invalid_param:${key}`);
    if (REFUSED_PARAM_SUBSTRINGS.some((part) => lower.includes(part))) return refuse(`refused_param:${key}`);
    if (!['string', 'number', 'boolean'].includes(typeof value)) return refuse(`untyped_param:${key}`);
    if (lower in COORDINATE_PARAMS) {
      const num = Number(value);
      const [min, max] = COORDINATE_PARAMS[lower];
      if (!Number.isFinite(num) || num < min || num > max) return refuse(`coordinate_out_of_range:${key}`);
      // Coordinates rounded to 2 decimals: no precise location leaves.
      query.set(lower, String(Math.round(num * 100) / 100));
    } else {
      query.set(lower, String(value).slice(0, 256));
    }
  }
  const entry = PUBLIC_API_PROVIDERS[provider];
  const qs = query.toString();
  return {
    ok: true,
    plan_only: true,
    fetch_performed: false,
    method: 'GET',
    provider,
    url: `https://${entry.host}${entry.path}${qs ? `?${qs}` : ''}`,
    attribution: entry.attribution,
    content_trust: 'untrusted',
    note: 'Plan only. Live enablement needs owner allowlist approval per domain, terms re-verified at enable time, and a separate reviewed wiring change.',
  };
}

export function skillPatternsStatus(env) {
  return {
    enabled: isSkillPatternsEnabled(env),
    gate_env: SKILL_PATTERNS_GATE_ENV,
    wired_into_worker: false,
    live: false,
    claim: 'CODE-ONLY',
    patterns: [
      'agent-eval-harness', 'agent-context-memory', 'agent-tool-multiagent',
      'agent-quality-ops', 'competitive-programming-eval', 'public-api-adapters',
    ],
    public_api_providers_enabled: enabledPublicApiProviders(env),
  };
}
