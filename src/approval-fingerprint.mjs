// C20: one canonical approval-scope record feeds BOTH the human
// approval card and the task_hash fingerprint, so the card cannot
// describe a narrower scope than the hash authorizes. The record
// binds executor (target_agent), reply destination, fallback policy,
// max cost, write scope, data sources, and duration — approving a
// $0 local review must not authorize a paid/external/wider reroute.
// Invalid scope values canonicalize to a sentinel that no valid
// approval request can produce (request side rejects them with 400),
// so a malformed dispatch fails closed as approval_invalid.

function normCost(value) {
  if (value == null || value === '') return '0';
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 'INVALID_COST';
  return String(n);
}

function normDuration(value) {
  if (value == null || value === '') return '';
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 'INVALID_DURATION';
  return String(Math.trunc(n));
}

function normList(value) {
  if (value == null || value === '') return '';
  const items = Array.isArray(value) ? value : String(value).split(',');
  const normalized = items.map(v => String(v).trim()).filter(Boolean).sort();
  return normalized.length ? JSON.stringify(normalized) : '';
}

export function approvalScopeRecord({ jobKey, action, task = '', targetAgent = null, replyTarget = null,
  fallback = null, maxCostUsd = null, writeScope = null, dataSources = null, durationSeconds = null } = {}) {
  return {
    job_key: String(jobKey ?? ''),
    action: String(action ?? ''),
    task: String(task ?? ''),
    executor: String(targetAgent ?? ''),
    reply_destination: String(replyTarget ?? ''),
    fallback: String(fallback === true),
    max_cost_usd: normCost(maxCostUsd),
    write_scope: normList(writeScope),
    data_sources: normList(dataSources),
    duration_seconds: normDuration(durationSeconds),
  };
}

export function approvalScopeIsValid(record) {
  return record.max_cost_usd !== 'INVALID_COST' && record.duration_seconds !== 'INVALID_DURATION';
}

// Canonical hash input. Field order is fixed; changing any bound
// field changes the fingerprint (material change re-asks approval).
export function approvalFingerprintInput(record) {
  return JSON.stringify([
    record.job_key, record.action, record.task, record.executor,
    record.reply_destination, record.fallback, record.max_cost_usd,
    record.write_scope, record.data_sources, record.duration_seconds,
  ]);
}

// Human card lines generated from the same record (never free text).
export function approvalScopeCardLines(record) {
  return [
    `Executor: ${record.executor || '(router default)'}`,
    `Reply destination: ${record.reply_destination || '(none)'}`,
    `Fallback allowed: ${record.fallback}`,
    `Max cost USD: ${record.max_cost_usd}`,
    ...(record.write_scope ? [`Write scope: ${record.write_scope}`] : []),
    ...(record.data_sources ? [`Data sources: ${record.data_sources}`] : []),
    ...(record.duration_seconds ? [`Duration seconds: ${record.duration_seconds}`] : []),
  ];
}
