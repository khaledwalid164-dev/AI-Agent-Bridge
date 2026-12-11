const MAX_REPAIR_ATTEMPTS = 3;
export const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;

function parseTimestampMs(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string' && value.trim()) return Date.parse(value);
  return NaN;
}

/**
 * Return true only when an ACTIVE_LOCKS entry is definitively stale:
 * `expiresAt`/`expires_at` is in the past and (when anchored) older than TTL.
 */
export function isActiveLockStale(lock, { nowMs = Date.now(), ttlMs = DEFAULT_LOCK_TTL_MS } = {}) {
  if (!lock || typeof lock !== 'object') return false;
  const expMs = parseTimestampMs(lock.expiresAt ?? lock.expires_at);
  const baseMs = parseTimestampMs(lock.updatedAt ?? lock.updated_at ?? lock.createdAt ?? lock.created_at);

  if (Number.isFinite(expMs)) {
    if (expMs >= nowMs) return false;
    return Number.isFinite(baseMs) ? (nowMs - baseMs) > ttlMs : true;
  }
  if (Number.isFinite(baseMs)) return (nowMs - baseMs) > ttlMs;
  return false;
}

/**
 * Partition ACTIVE_LOCKS.json into active and stale entries without mutating files.
 */
export function inspectActiveLocks(rawJson, { nowMs = Date.now(), ttlMs = DEFAULT_LOCK_TTL_MS } = {}) {
  if (!String(rawJson ?? '').trim()) {
    return { valid: true, empty: true, isArrayWrapper: false, parsed: null, totalCount: 0, activeCount: 0, staleCount: 0, kept: [], expired: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { valid: false, error: 'corrupt_active_locks_json', totalCount: 0, activeCount: 0, staleCount: 0, kept: [], expired: [] };
  }

  const isArrayWrapper = Array.isArray(parsed);
  const locks = isArrayWrapper ? parsed : (parsed && typeof parsed === 'object' && Array.isArray(parsed.locks) ? parsed.locks : null);
  if (!locks) {
    return { valid: false, error: 'invalid_active_locks_shape', totalCount: 0, activeCount: 0, staleCount: 0, kept: [], expired: [] };
  }

  const kept = [];
  const expired = [];
  for (const lock of locks) {
    if (isActiveLockStale(lock, { nowMs, ttlMs })) expired.push(lock);
    else kept.push(lock);
  }
  return { valid: true, empty: false, isArrayWrapper, parsed, totalCount: locks.length, activeCount: kept.length, staleCount: expired.length, kept, expired };
}

/**
 * Classify local FreeLLMAPI loopback health and whether safe detached restart is allowed.
 */
export function classifyFreeLlmApiHealth({ healthy, status = 'offline', scriptExists = false, canRestart = process.platform === 'win32' } = {}) {
  if (healthy) return null;
  const repairable = Boolean(scriptExists && canRestart);
  return {
    id: 'freellmapi_stopped',
    repairable,
    detail: repairable
      ? `FreeLLMAPI loopback health probe failed (${status}); safe detached restart available`
      : `FreeLLMAPI loopback health probe failed (${status}); restart script unavailable or disabled`,
  };
}

export function buildBridgeStatusRequest(secret) {
  if (typeof secret !== 'string' || !secret) throw new Error('Bridge credential is required');
  return {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${secret}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'self-heal-status', method: 'tools/call', params: { name: 'bridge_status', arguments: {} } }),
  };
}

export function normalizeBridgeDaemonStatus(status) {
  if (!status || typeof status.daemons_connected !== 'number' || !Number.isSafeInteger(status.daemons_connected) || status.daemons_connected < 0) return null;
  return { daemons_connected: status.daemons_connected, control_mode: status.control_mode ?? null };
}

export function classifyDaemonHealth(taskState, bridgeStatus) {
  if (taskState === 'Ready') return { id: 'daemon_stopped', repairable: true, detail: 'local scheduled daemon task is ready but not running' };
  if (Number(bridgeStatus?.daemons_connected) > 0) return null;
  return {
    id: 'daemon_disconnected',
    repairable: false,
    detail: `bridge reports zero connected daemons while the scheduled task is ${String(taskState).toLowerCase()}`,
  };
}

export async function runSelfHeal({ mode = 'check', probe, repairs = {}, maxAttempts = 2 } = {}) {
  if (!['check', 'repair'].includes(mode)) throw new Error('mode must be check or repair');
  if (typeof probe !== 'function') throw new TypeError('probe must be a function');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_REPAIR_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be between 1 and ${MAX_REPAIR_ATTEMPTS}`);
  }

  const actions = [];
  let snapshot = await probe();
  for (let attempt = 1; !snapshot.ok && mode === 'repair' && attempt <= maxAttempts; attempt += 1) {
    const seenThisAttempt = new Set();
    const eligible = (snapshot.failures ?? []).filter(failure =>
      failure.repairable === true && typeof repairs[failure.id] === 'function' &&
      !seenThisAttempt.has(failure.id) && seenThisAttempt.add(failure.id));
    if (!eligible.length) break;

    for (const failure of eligible) {
      let result;
      try { result = await repairs[failure.id](); }
      catch { result = { ok: false, reason: 'repair_action_failed' }; }
      actions.push({ attempt, id: failure.id, ok: result?.ok === true, reason: result?.reason ?? null });
    }
    snapshot = await probe();
  }

  return {
    status: snapshot.ok ? (actions.length ? 'repaired' : 'pass') : 'needs_action',
    attempts: actions.length ? Math.max(...actions.map(action => action.attempt)) : 0,
    failures: snapshot.failures ?? [],
    ...(Array.isArray(snapshot.warnings) ? { warnings: snapshot.warnings } : {}),
    data: snapshot.data ?? null,
    actions,
  };
}
