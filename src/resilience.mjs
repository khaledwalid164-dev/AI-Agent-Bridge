// Resilience primitives (world-class fallback wave, Executor B).
//
// Patterns borrowed (architecture only, no source copied):
// - Circuit breaker with half-open single probe + escalating cooldown
//   (Resilience4j / Polly / Envoy outlier-ejection shape): a provider
//   that keeps failing is ejected for exponentially longer, and when
//   every candidate is ejected exactly ONE probe (the earliest-expiring
//   ejection) is admitted instead of a stampede or a dead cascade.
// - Tamper-evident audit hash-chain (Sigstore Rekor / Certificate
//   Transparency log shape, minus the Merkle tree): each audit row
//   commits to the previous row's hash, so edits/deletions/reordering
//   inside the retained window are detectable offline.
// - Degraded-mode health derivation (Kubernetes readiness / Envoy
//   degraded-state shape): one honest state + machine-readable reasons
//   derived from data status() already reads (zero extra SQL).
// Structured-verdict gating lives solely in src/verdict.mjs (union
// dedup: marker gate + privileged unmarked-shape gate, one module).
//
// Everything here is pure/synchronous: recordHopTelemetry runs inside
// transactionSync, so the audit hash cannot await crypto.subtle.
// sha256HexSync is a from-spec FIPS 180-4 implementation, verified
// against WebCrypto vectors in test/worldclass-resilience-execb.test.mjs.

// ---- Synchronous SHA-256 (FIPS 180-4) --------------------------------

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

export function sha256HexSync(input) {
  const bytes = new TextEncoder().encode(String(input ?? ''));
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const msg = new Uint8Array(paddedLen);
  msg.set(bytes);
  msg[bytes.length] = 0x80;
  const view = new DataView(msg.buffer);
  view.setUint32(paddedLen - 4, bitLen >>> 0);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 2 ** 32));

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let block = 0; block < paddedLen; block += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(x => x.toString(16).padStart(8, '0')).join('');
}

// ---- Audit hash-chain -------------------------------------------------

export const AUDIT_CHAIN_GENESIS = '0'.repeat(64);

export function auditEntryHash({ prevHash, eventType, source, detail, recordedAt }) {
  return sha256HexSync(JSON.stringify([
    String(prevHash || AUDIT_CHAIN_GENESIS),
    String(eventType ?? ''),
    String(source ?? ''),
    String(detail ?? ''),
    String(recordedAt ?? ''),
  ]));
}

// Verify rows in ascending seq order. Legacy rows (entry_hash NULL,
// written before the chain existed) are only valid as a prefix. The
// first hashed row after a window trim anchors on its stored prev_hash
// (its predecessor was pruned): its own entry_hash is still recomputed,
// and every later row must link exactly, so edits, deletions, and
// reordering inside the retained window are detected.
export function auditCheckpointHash({ prevCheckpointHash, lastPrunedSeq, lastPrunedEntryHash, prunedCount, recordedAt }) {
  return sha256HexSync(JSON.stringify([
    String(prevCheckpointHash || AUDIT_CHAIN_GENESIS),
    String(lastPrunedSeq ?? ''),
    String(lastPrunedEntryHash || ''),
    String(prunedCount ?? ''),
    String(recordedAt ?? ''),
  ]));
}

export function verifyAuditCheckpoints(checkpoints) {
  const list = Array.isArray(checkpoints) ? checkpoints : [];
  let prev = null;
  for (const cp of list) {
    if (prev && cp.prev_checkpoint_hash !== prev.checkpoint_hash) {
      return { ok: false, checked: list.indexOf(cp), reason: 'checkpoint_chain_mismatch', first_bad_seq: cp.last_pruned_seq ?? null };
    }
    const recomputed = auditCheckpointHash({
      prevCheckpointHash: cp.prev_checkpoint_hash,
      lastPrunedSeq: cp.last_pruned_seq,
      lastPrunedEntryHash: cp.last_pruned_entry_hash,
      prunedCount: cp.pruned_count,
      recordedAt: cp.recorded_at,
    });
    if (recomputed !== cp.checkpoint_hash) {
      return { ok: false, checked: list.indexOf(cp), reason: 'checkpoint_hash_mismatch', first_bad_seq: cp.last_pruned_seq ?? null };
    }
    prev = cp;
  }
  return { ok: true, checked: list.length, reason: null, latest: prev };
}

export function verifyAuditChain(rows, { checkpoint = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let legacyPrefix = 0;
  let checked = 0;
  let anchored = false;
  let prevEntryHash = null;
  let prevSeq = null;
  for (const row of list) {
    const seq = Number(row?.seq);
    if (prevSeq !== null && !(seq > prevSeq)) {
      return { ok: false, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: Number.isFinite(seq) ? seq : null, reason: 'seq_not_ascending' };
    }
    prevSeq = seq;
    if (!row?.entry_hash) {
      if (checked > 0 || checkpoint) {
        return { ok: false, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: seq, reason: checkpoint ? 'legacy_row_after_checkpoint' : 'legacy_row_after_chain_start' };
      }
      legacyPrefix += 1;
      continue;
    }
    if (prevEntryHash === null) {
      anchored = row.prev_hash !== AUDIT_CHAIN_GENESIS;
      // Archive-before-prune anchor: when a checkpoint exists and the
      // retained window starts after it, the first retained row must
      // link to the last pruned entry. If the window still contains
      // the checkpointed row (crash between checkpoint and delete),
      // the checkpoint is pending, not tamper evidence.
      if (checkpoint?.last_pruned_entry_hash
        && Number(checkpoint.last_pruned_seq) < seq
        && row.prev_hash !== checkpoint.last_pruned_entry_hash) {
        return { ok: false, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: seq, reason: 'checkpoint_anchor_mismatch' };
      }
    } else if (row.prev_hash !== prevEntryHash) {
      return { ok: false, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: seq, reason: 'prev_hash_mismatch' };
    }
    const recomputed = auditEntryHash({
      prevHash: row.prev_hash,
      eventType: row.event_type,
      source: row.source,
      detail: row.detail,
      recordedAt: row.recorded_at,
    });
    if (recomputed !== row.entry_hash) {
      return { ok: false, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: seq, reason: 'entry_hash_mismatch' };
    }
    prevEntryHash = row.entry_hash;
    checked += 1;
  }
  if (checkpoint && checked === 0) {
    return { ok: false, checked: 0, legacy_prefix: legacyPrefix, anchored, first_bad_seq: null, reason: 'empty_post_checkpoint_window' };
  }
  return { ok: true, checked, legacy_prefix: legacyPrefix, anchored, first_bad_seq: null, reason: null, head_hash: prevEntryHash };
}

// ---- Provider circuit breaker ----------------------------------------

// Escalating ejection: 30s, 60s, 120s, ... capped at 15min. A single
// transient failure keeps today's 30s behavior; a provider that keeps
// failing stops burning cascade budget every 30 seconds.
export const PROVIDER_COOLDOWN_BASE_MS = 30_000;
export const PROVIDER_COOLDOWN_MAX_MS = 15 * 60 * 1000;

export function providerCooldownMs(consecutiveFailures) {
  const n = Math.trunc(Number(consecutiveFailures) || 0);
  if (n <= 0) return 0;
  return Math.min(PROVIDER_COOLDOWN_MAX_MS, PROVIDER_COOLDOWN_BASE_MS * 2 ** Math.min(n - 1, 20));
}

// Healthy candidates first (latency EWMA order, stable). When every
// candidate is cooling down, admit exactly one half-open probe: the
// candidate whose ejection expires soonest. Never a stampede of all
// ejected providers, never a silently empty cascade.
export function orderProvidersWithHalfOpen(candidates, healthMap = {}, now = Date.now()) {
  const healthFor = id => (healthMap instanceof Map ? healthMap.get(id) : healthMap?.[id]);
  const entries = (Array.isArray(candidates) ? candidates : [])
    .map((id, index) => ({ id, index, health: healthFor(id) }));
  const healthy = entries
    .filter(({ health }) => Number(health?.cooldown_until || 0) <= now)
    .sort((a, b) => {
      const latencyA = Number(a.health?.avg_latency_ms) > 0 ? Number(a.health.avg_latency_ms) : Number.POSITIVE_INFINITY;
      const latencyB = Number(b.health?.avg_latency_ms) > 0 ? Number(b.health.avg_latency_ms) : Number.POSITIVE_INFINITY;
      return latencyA - latencyB || a.index - b.index;
    })
    .map(({ id }) => id);
  const cooled = entries.filter(({ health }) => Number(health?.cooldown_until || 0) > now);
  let halfOpenProbe = null;
  if (healthy.length === 0 && cooled.length > 0) {
    halfOpenProbe = [...cooled].sort((a, b) =>
      Number(a.health.cooldown_until) - Number(b.health.cooldown_until) || a.index - b.index)[0].id;
  }
  return {
    order: halfOpenProbe ? [halfOpenProbe] : healthy,
    healthy,
    cooled: cooled.map(({ id }) => id),
    half_open_probe: halfOpenProbe,
  };
}

// ---- Degraded-mode health derivation ----------------------------------

// Pure derivation from status() inputs — zero extra SQL, so polling
// the degraded state cannot burn the quota it reports on.
export function deriveBridgeHealth({ controlMode = null, daemonsConnected = 0, jobs = {}, email = [], now = Date.now(), recentDeadLetter = null, quotaState = null } = {}) {
  const reasons = [];
  if (controlMode === 'PAUSED') reasons.push('control_paused');
  if (controlMode === 'STOPPED') reasons.push('control_stopped');
  const waiting = (Number(jobs?.queued) || 0) + (Number(jobs?.retry_wait) || 0);
  if (waiting > 0 && !(Number(daemonsConnected) > 0)) reasons.push('queued_work_without_daemon');
  const effectiveDeadLetter = recentDeadLetter !== null && recentDeadLetter !== undefined
    ? Number(recentDeadLetter) || 0
    : Number(jobs?.dead_letter) || 0;
  if (effectiveDeadLetter > 0) reasons.push('dead_letter_present');
  if (quotaState === 'exhausted') reasons.push('quota_exhausted');
  else if (quotaState === 'pressure') reasons.push('quota_pressure');
  const providers = Array.isArray(email) ? email : [];
  if (providers.length > 0) {
    const unavailable = providers.filter(p =>
      Number(p?.cooldown_until || 0) > now
      || (Number(p?.daily_cap) > 0 && Number(p?.used_24h || 0) >= Number(p.daily_cap))
      || (Number(p?.max_inflight) > 0 && Number(p?.inflight || 0) >= Number(p.max_inflight)));
    if (unavailable.length === providers.length) reasons.push('email_all_providers_unavailable');
    else if (unavailable.length > 0) reasons.push('email_provider_unavailable');
  }
  const state = controlMode === 'STOPPED' ? 'stopped'
    : controlMode === 'PAUSED' ? 'paused'
      : reasons.length > 0 ? 'degraded'
        : 'ok';
  return { state, degraded: reasons.length > 0, reasons };
}

// ---- Audit archive-before-prune checkpoints ---------------------------
// Written synchronously BEFORE each audit DELETE (same execution unit /
// caller's transactionSync; pruneExpired always runs in one).
// UNIQUE(last_pruned_seq) makes a crash between checkpoint and delete
// idempotent; verifyAuditChain treats a checkpoint whose row is still
// retained as pending. Detects pruned-prefix tampering and retained-
// head deletion; pruned rows are NOT recoverable ($0, no archive).
export const AUDIT_CHECKPOINTS_DDL = `CREATE TABLE IF NOT EXISTS audit_checkpoints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  last_pruned_seq INTEGER NOT NULL UNIQUE,
  last_pruned_entry_hash TEXT,
  pruned_count INTEGER NOT NULL,
  prev_checkpoint_hash TEXT,
  checkpoint_hash TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
)`;

export function ensureAuditCheckpoints(sql) {
  sql.exec(AUDIT_CHECKPOINTS_DDL);
}

export function checkpointAuditPrune(sql, prunedRows, now = Date.now(), maxCheckpoints = 100) {
  const rows = (Array.isArray(prunedRows) ? prunedRows : [])
    .filter(r => r && Number.isFinite(Number(r.seq)));
  if (!rows.length) return null;
  ensureAuditCheckpoints(sql);
  const last = rows[rows.length - 1];
  const prev = sql.exec(
    'SELECT checkpoint_hash FROM audit_checkpoints ORDER BY id DESC LIMIT 1',
  ).toArray()[0]?.checkpoint_hash ?? AUDIT_CHAIN_GENESIS;
  const checkpointHash = auditCheckpointHash({
    prevCheckpointHash: prev,
    lastPrunedSeq: Number(last.seq),
    lastPrunedEntryHash: last.entry_hash ?? null,
    prunedCount: rows.length,
    recordedAt: now,
  });
  sql.exec(
    'INSERT OR IGNORE INTO audit_checkpoints (last_pruned_seq, last_pruned_entry_hash, pruned_count, prev_checkpoint_hash, checkpoint_hash, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
    Number(last.seq), last.entry_hash ?? null, rows.length, prev, checkpointHash, now,
  );
  sql.exec(
    'DELETE FROM audit_checkpoints WHERE id IN (SELECT id FROM audit_checkpoints ORDER BY id ASC LIMIT MAX(0, (SELECT COUNT(*) FROM audit_checkpoints) - ?))',
    maxCheckpoints,
  );
  return checkpointHash;
}

export function latestAuditCheckpoint(sql) {
  ensureAuditCheckpoints(sql);
  return sql.exec(
    'SELECT id, last_pruned_seq, last_pruned_entry_hash, pruned_count, prev_checkpoint_hash, checkpoint_hash, recorded_at FROM audit_checkpoints ORDER BY id DESC LIMIT 1',
  ).toArray()[0] ?? null;
}

export function listAuditCheckpoints(sql, limit = 100) {
  ensureAuditCheckpoints(sql);
  return sql.exec(
    'SELECT id, last_pruned_seq, last_pruned_entry_hash, pruned_count, prev_checkpoint_hash, checkpoint_hash, recorded_at FROM audit_checkpoints ORDER BY id ASC LIMIT ?',
    limit,
  ).toArray();
}
