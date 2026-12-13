// Admission control / load-shedding (Envoy + Netflix
// concurrency-limits pattern, architecture only). Per-agent and
// per-channel token buckets + a concurrency cap, priority classes
// control/approval > task > gossip/metadata: shed lowest first with a
// typed retry_after. Control/approval (parked approvals included) are
// NEVER shed. Quota-aware: when the SLO burn signal is high, gossip /
// metadata shed at a stricter threshold before tasks are touched.
// Deterministic clock injection for tests. In-memory per DO instance;
// wired behind ADMISSION_CONTROL_ENABLED exact-'1' (default off).

export const PRIORITY_CLASSES = Object.freeze(['control', 'task', 'metadata']);
const PRIORITY_RANK = { control: 0, task: 1, metadata: 2 };

// SECURITY (P0, audit 2026-12-13): a caller-supplied priority_class is
// NEVER trusted upward. Claiming 'control' (or mode 'control'/'approval',
// which are plain caller strings) must not escape load-shedding; the
// caller may only downgrade itself to 'metadata'. 'control' is derived
// solely from the privileged modes, and in the worker dispatch path
// those modes reach admission only after a valid HITL approval has been
// consumed (approval_required/invalid returns earlier), so control here
// means approval-backed work, never a self-declared claim.
export function normalizePriorityClass(value, { mode = null, source = null } = {}) {
  if (mode === 'builder-reviewer' || mode === 'autonomous-pipeline') return 'control';
  if (mode === 'gossip' || mode === 'metadata' || source === 'gossip' || source === 'mesh-gossip') return 'metadata';
  if (value === 'metadata') return 'metadata';
  return 'task';
}

export function createAdmissionController({
  now = () => Date.now(),
  bucketCapacity = 60,
  refillPerSecond = 1,
  concurrencyCap = 64,
  metadataShedFraction = 0.5,
  maxWaitMs = 30_000,
  maxBuckets = 1024,
} = {}) {
  const buckets = new Map(); // key -> {tokens, updatedAt, waitingSince:{task,metadata}}
  const overflowBuckets = new Map(); // namespace -> shared bucket when full of indebted buckets
  let inflight = 0;
  const stats = { admitted: 0, shed: 0, shed_by_priority: { control: 0, task: 0, metadata: 0 } };

  function effectiveTokens(entry, at) {
    return Math.min(bucketCapacity, entry.tokens + Math.max(0, (at - entry.updatedAt) / 1000) * refillPerSecond);
  }

  function bucket(key, at) {
    let entry = buckets.get(key);
    if (!entry) {
      if (buckets.size >= maxBuckets) {
        // Eviction must never forgive debt: only a bucket refilled to
        // full (no outstanding deficit) may be evicted. FIFO eviction
        // let key churn reset tokens (P1). If every bucket is in
        // debt, new keys share one overflow bucket per namespace, so
        // churn cannot mint fresh tokens and memory stays bounded.
        let evicted = false;
        for (const [candidateKey, candidate] of buckets) {
          if (effectiveTokens(candidate, at) >= bucketCapacity) { buckets.delete(candidateKey); evicted = true; break; }
        }
        if (!evicted) {
          const namespace = key.split(':')[0];
          entry = overflowBuckets.get(namespace);
          if (!entry) {
            entry = { tokens: bucketCapacity, updatedAt: at, waitingSince: { task: null, metadata: null } };
            overflowBuckets.set(namespace, entry);
          }
          const elapsedSec = Math.max(0, (at - entry.updatedAt) / 1000);
          entry.tokens = Math.min(bucketCapacity, entry.tokens + elapsedSec * refillPerSecond);
          entry.updatedAt = at;
          return entry;
        }
      }
      entry = { tokens: bucketCapacity, updatedAt: at, waitingSince: { task: null, metadata: null } };
      buckets.set(key, entry);
    }
    const elapsedSec = Math.max(0, (at - entry.updatedAt) / 1000);
    entry.tokens = Math.min(bucketCapacity, entry.tokens + elapsedSec * refillPerSecond);
    entry.updatedAt = at;
    return entry;
  }

  return {
    // Returns {admitted, priority_class, reason?, retry_after_sec?}.
    // quotaPressure: 0..1 from the SLO budget (G5); >=0.8 sheds
    // metadata unconditionally, >=1 also tightens task admission.
    admit({ agent = 'auto', channel = 'unknown', priorityClass = 'task', quotaPressure = 0, inflight: inflightOverride = null } = {}) {
      const at = now();
      const priority = PRIORITY_CLASSES.includes(priorityClass) ? priorityClass : 'task';
      if (priority === 'control') {
        stats.admitted += 1;
        return { admitted: true, priority_class: priority, reason: 'control_never_shed' };
      }
      const pressure = Math.min(1, Math.max(0, Number(quotaPressure) || 0));
      if (priority === 'metadata' && pressure >= 0.8) {
        stats.shed += 1; stats.shed_by_priority.metadata += 1;
        return { admitted: false, priority_class: priority, reason: 'quota_pressure_shed_metadata', retry_after_sec: 30, error_code: 'LOAD_SHED' };
      }
      // Metadata sheds first at the concurrency cap too (P1): it is
      // admitted only below metadataShedFraction of the cap, tasks up
      // to the full cap. Callers pass the real queued count (which
      // includes queued control jobs, so control is counted in load
      // even though it is never shed itself).
      const effectiveInflight = Number.isFinite(inflightOverride) ? Math.max(0, inflightOverride) : inflight;
      const concurrencyLimit = priority === 'metadata'
        ? Math.max(1, Math.ceil(concurrencyCap * metadataShedFraction))
        : concurrencyCap;
      if (effectiveInflight >= concurrencyLimit) {
        stats.shed += 1; stats.shed_by_priority[priority] += 1;
        return { admitted: false, priority_class: priority, reason: 'concurrency_cap', retry_after_sec: 5, error_code: 'LOAD_SHED', concurrency_limit: concurrencyLimit };
      }
      const agentBucket = bucket(`agent:${agent}`, at);
      const channelBucket = bucket(`channel:${channel}`, at);
      // Metadata may only consume the top fraction of a bucket, so a
      // gossip burst can never starve tasks of tokens; tasks may use
      // the whole bucket. Under full quota pressure tasks also keep a
      // reserve, shedding before the bucket is empty.
      const reserve = priority === 'metadata'
        ? bucketCapacity * (1 - metadataShedFraction)
        : (pressure >= 1 ? bucketCapacity * 0.1 : 0);
      const available = Math.min(agentBucket.tokens, channelBucket.tokens);
      // Fairness / anti-starvation: a bucket that has been waiting
      // longer than maxWaitMs admits one request even at reserve, so
      // low priority is delayed, never starved forever.
      // Anti-starvation clock starts at the first shed for THIS
      // priority (P1: firstSeenAt reset on every admit, including
      // other priorities, so the bound was meaningless). A bypass
      // admit restarts that priority's clock, bounding bypasses to
      // one per maxWaitMs per bucket pair; a normal admit clears
      // only its own priority's clock.
      const waitingSince = Math.min(
        agentBucket.waitingSince[priority] ?? at,
        channelBucket.waitingSince[priority] ?? at,
      );
      const waitedMs = at - waitingSince;
      // A whole token above the reserve is required: fractional refill
      // (>0 but <1 token) previously admitted for free.
      const bypass = available < reserve + 1 && waitedMs >= maxWaitMs
        && (agentBucket.waitingSince[priority] != null || channelBucket.waitingSince[priority] != null);
      if (available < reserve + 1 && !bypass) {
        for (const entry of [agentBucket, channelBucket]) {
          if (entry.waitingSince[priority] == null) entry.waitingSince[priority] = at;
        }
        const deficit = reserve + 1 - available;
        const retry = Math.max(1, Math.ceil(deficit / Math.max(refillPerSecond, 0.001)));
        stats.shed += 1; stats.shed_by_priority[priority] += 1;
        return { admitted: false, priority_class: priority, reason: 'token_bucket', retry_after_sec: retry, error_code: 'LOAD_SHED' };
      }
      agentBucket.tokens = Math.max(0, agentBucket.tokens - 1);
      channelBucket.tokens = Math.max(0, channelBucket.tokens - 1);
      for (const entry of [agentBucket, channelBucket]) {
        entry.waitingSince[priority] = bypass ? at : null;
      }
      stats.admitted += 1;
      return { admitted: true, priority_class: priority };
    },
    acquire() { inflight += 1; return inflight; },
    release() { inflight = Math.max(0, inflight - 1); return inflight; },
    setInflight(value) { inflight = Math.max(0, Math.trunc(Number(value) || 0)); },
    snapshot() {
      return {
        inflight,
        concurrency_cap: concurrencyCap,
        buckets: buckets.size,
        admitted: stats.admitted,
        shed: stats.shed,
        shed_by_priority: { ...stats.shed_by_priority },
        priority_order: [...PRIORITY_CLASSES].sort((a, b) => PRIORITY_RANK[a] - PRIORITY_RANK[b]),
      };
    },
  };
}

export function isAdmissionEnabled(env = {}) {
  return env.ADMISSION_CONTROL_ENABLED === '1';
}
