const MAX_REPAIR_ATTEMPTS = 3;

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
    data: snapshot.data ?? null,
    actions,
  };
}
