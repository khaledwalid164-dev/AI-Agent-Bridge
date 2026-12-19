// Quota metering for Durable Object SQLite (DOT-3 reader).
//
// Why: the 2026-12-12 rows-read outage was diagnosed blind — no code
// ever read cursor.rowsRead, so nobody could attribute quota burn to a
// code path. This module wraps sql.exec and aggregates the cursor's
// own rowsRead/rowsWritten counters by named scope (status, claim,
// prune, audit, reconcile, constructor, ...) and by SQL label
// (verb:table). Aggregation is in-memory only: metering itself issues
// ZERO SQL, so it cannot burn the quota it measures. The honest
// tradeoff: counters reset on DO eviction/reconstruction, so DOT-3
// must sample deltas within one instance lifetime (since_boot_at +
// instance_id identify the window). Durable per-event persistence was
// rejected: it would add a rows-written per query to save rows-read
// accounting — the exact failure class being measured.
//
// rowsRead semantics: Cloudflare's SqlStorageCursor exposes rowsRead /
// rowsWritten as running totals; they are final only after the cursor
// is consumed (toArray/one/iteration) or, for writes, after exec
// returns. Finalization therefore happens on consumption, on direct
// rowsRead/rowsWritten access, or on a microtask for ignored cursors.
// Local test rigs (node:sqlite) have no rowsRead: the fallback counts
// returned rows and flags rows_read_source accordingly — never
// presented as Cloudflare's number.

import { AsyncLocalStorage } from 'node:async_hooks';

const MAX_LABELS = 128;

export function sqlLabel(sql) {
  // Expand-2203: leading comments and CTEs mislabelled every query
  // (verb = 'with' / comment text); semicolons inside string literals
  // falsely flagged multi-statement SQL.
  // Expand-2225: string literals first — '--'/'/*' inside a literal
  // is data, not a comment (it ate the FROM clause and mislabelled).
  const noStringsFirst = String(sql ?? '').replace(/'(?:[^']|'')*'/g, "''");
  const noComments = noStringsFirst
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
  const text = noComments.replace(/\s+/g, ' ').trim();
  let verb = (text.match(/^([A-Za-z]+)/)?.[1] ?? 'other').toLowerCase();
  if (verb === 'with') {
    const main = [...text.matchAll(/\)\s*(SELECT|INSERT|UPDATE|DELETE)\b/gi)].at(-1);
    if (main) verb = main[1].toLowerCase();
  }
  // Expand-2225: schema-qualified (main.jobs), DROP TABLE IF EXISTS,
  // and UPDATE OR IGNORE/REPLACE/... resolve to the real table.
  const table = text.match(/\b(?:FROM|INTO|UPDATE(?:\s+OR\s+(?:IGNORE|REPLACE|ABORT|FAIL|ROLLBACK))?|TABLE(?:\s+IF\s+(?:NOT\s+)?EXISTS)?|INDEX(?:\s+IF\s+NOT\s+EXISTS)?|TRIGGER(?:\s+IF\s+NOT\s+EXISTS)?|JOIN|PRAGMA(?:\s+table_info)?)\s*\(?\s*(?:["'`]?[A-Za-z_][A-Za-z0-9_]*["'`]?\s*\.\s*)?["'`]?([A-Za-z_][A-Za-z0-9_]*)/i)?.[1]?.toLowerCase();
  const noStrings = text;
  const multi = (noStrings.match(/;/g) || []).length > 1;
  const base = table ? `${verb}:${table}` : verb;
  return multi ? `multi:${base}` : base;
}

function emptyBucket() {
  return { queries: 0, rows_read: 0, rows_written: 0 };
}

export function createQuotaMeter({ now = () => Date.now() } = {}) {
  const bootAt = now();
  const instanceId = globalThis.crypto?.randomUUID?.() ?? `meter-${bootAt}`;
  let day = new Date(bootAt).toISOString().slice(0, 10);
  const totals = emptyBucket();
  const today = emptyBucket();
  const byScope = new Map();
  const byLabel = new Map();
  // Async-context isolation (union §7.1): a shared mutable stack
  // misattributes SQL when async scopes interleave across awaits.
  const scopeContext = new AsyncLocalStorage();
  let rowsReadSource = 'cursor';
  let installed = false;

  function bucket(map, key) {
    let entry = map.get(key);
    if (!entry) {
      if (map.size >= MAX_LABELS) key = 'overflow';
      entry = map.get(key) ?? emptyBucket();
      map.set(key, entry);
    }
    return entry;
  }

  // Track A: day rollover is shared by record() and snapshot() — an
  // idle-after-midnight snapshot must not report yesterday's window.
  function rollDay(atMs = now()) {
    const atDay = new Date(atMs).toISOString().slice(0, 10);
    if (atDay !== day) {
      day = atDay;
      Object.assign(today, emptyBucket());
    }
    return day;
  }

  function record(scope, label, rowsRead, rowsWritten, countQuery = true, atDay = null) {
    // Cursor finalize passes its wrap-time day for every record (first + delta, union IBE+AC):
    // a pre-midnight cursor consumed after midnight attributes its
    // rows to the day the query ran, not the consumption day. If
    // that day is already past, rows land in totals/scope/label only
    // (today bucket belongs to the new day and is never rewound).
    const currentDay = rollDay();
    const targets = [totals, bucket(byScope, scope), bucket(byLabel, label)];
    if (!atDay || atDay === currentDay) targets.splice(1, 0, today);
    for (const target of targets) {
      if (countQuery) target.queries += 1;
      target.rows_read += rowsRead;
      target.rows_written += rowsWritten;
    }
  }

  function wrapCursor(cursor, scope, label) {
    const cursorDay = rollDay();
    if (!cursor || typeof cursor !== 'object') {
      record(scope, label, 0, 0, true, cursorDay);
      return cursor;
    }
    let recorded = null;
    let returnedRows = null;
    // Delta-correcting finalize: a cursor consumed after an await
    // (microtask already fired with rowsRead=0) re-records only the
    // difference on later consumption/access — never double-counts.
    const finalize = () => {
      let rowsRead = Number(cursor.rowsRead);
      if (!Number.isFinite(rowsRead)) {
        rowsReadSource = 'returned_rows_fallback';
        rowsRead = returnedRows ?? 0;
      }
      rowsRead = Math.max(0, rowsRead);
      const rawWritten = Number(cursor.rowsWritten);
      const rowsWritten = Number.isFinite(rawWritten) ? Math.max(0, rawWritten) : 0;
      if (!recorded) {
        recorded = { rowsRead, rowsWritten };
        record(scope, label, rowsRead, rowsWritten, true, cursorDay);
      } else if (rowsRead > recorded.rowsRead || rowsWritten > recorded.rowsWritten) {
        // Union (IBE): delta also attributes to wrap/open day, not consumption day.
        record(scope, label, Math.max(0, rowsRead - recorded.rowsRead), Math.max(0, rowsWritten - recorded.rowsWritten), false, cursorDay);
        recorded = { rowsRead: Math.max(recorded.rowsRead, rowsRead), rowsWritten: Math.max(recorded.rowsWritten, rowsWritten) };
      }
    };
    // Ignored cursors (fire-and-forget INSERT/UPDATE/DDL) still count.
    queueMicrotask(finalize);
    return new Proxy(cursor, {
      get(target, prop) {
        if (prop === 'rowsRead' || prop === 'rowsWritten') {
          finalize();
          return target[prop];
        }
        if (prop === 'toArray' && typeof target.toArray === 'function') {
          return (...args) => {
            try {
              const rows = target.toArray(...args);
              returnedRows = Array.isArray(rows) ? rows.length : 0;
              return rows;
            } finally { finalize(); } // expand-2203 throw still finalizes
          };
        }
        if (prop === 'one' && typeof target.one === 'function') {
          return (...args) => {
            try {
              const row = target.one(...args);
              returnedRows = row == null ? 0 : 1;
              return row;
            } finally { finalize(); }
          };
        }
        if (prop === Symbol.iterator && typeof target[Symbol.iterator] === 'function') {
          return function* iterate() {
            let count = 0;
            try {
              for (const row of target) {
                count += 1;
                yield row;
              }
            } finally {
              // Expand-2203: partial iteration (break/throw) previously
              // never finalized, losing the delta after the microtask.
              returnedRows = count;
              finalize();
            }
          };
        }
        // Expand-2225: raw() rows and async iteration are consumption
        // paths too — finalize on exhaustion/break like iteration.
        if (prop === 'raw' && typeof target.raw === 'function') {
          return (...args) => {
            const iterable = target.raw(...args);
            if (!iterable || typeof iterable[Symbol.iterator] !== 'function') { finalize(); return iterable; }
            return (function* rawRows() {
              let count = 0;
              try { for (const row of iterable) { count += 1; yield row; } }
              finally { returnedRows = count; finalize(); }
            })();
          };
        }
        if (prop === Symbol.asyncIterator && typeof target[Symbol.asyncIterator] === 'function') {
          return async function* asyncRows() {
            let count = 0;
            try { for await (const row of target) { count += 1; yield row; } }
            finally { returnedRows = count; finalize(); }
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  const api = {
    get installed() { return installed; },
    markInstalled(value) { installed = Boolean(value); },

    // Wrap a sql.exec function. The returned function carries the meter
    // so a second DO instance over the same storage reuses counters
    // instead of double-wrapping.
    wrapExec(exec) {
      if (typeof exec !== 'function') return exec;
      if (exec.__quotaMeter) return exec;
      const meter = api; // expand-2203 destructured wrapExec must not depend on `this`
      const wrapped = function meteredExec(sql, ...params) {
        const scope = scopeContext.getStore() ?? 'unscoped';
        let cursor;
        try { cursor = exec(sql, ...params); }
        catch (err) { record(scope, sqlLabel(sql), 0, 0, true); throw err; }
        return wrapCursor(cursor, scope, sqlLabel(sql));
      };
      wrapped.__quotaMeter = meter;
      return wrapped;
    },

    // Named scope for DOT-3 attribution. Sync and async safe; nested
    // scopes attribute to the innermost name.
    withScope(name, fn) {
      const clean = String(name || 'unscoped').replace(/[^A-Za-z0-9:_-]/g, '_').slice(0, 64) || 'unscoped';
      return scopeContext.run(clean, fn);
    },

    // Wrap prototype methods so workerd DO RPC still sees class-level
    // methods while each instance routes SQL through this._quotaMeter.
    wrapMethods(instance, names) {
      for (const name of names) {
        let owner = Object.getPrototypeOf(instance);
        while (owner && owner !== Object.prototype && !Object.prototype.hasOwnProperty.call(owner, name)) {
          owner = Object.getPrototypeOf(owner);
        }
        const target = owner && owner !== Object.prototype ? owner : instance;
        const original = target[name];
        if (typeof original !== 'function' || original.__quotaScoped) continue;
        const fallbackMeter = api;
        const scoped = function quotaScoped(...args) {
          const meter = this?._quotaMeter ?? fallbackMeter;
          return meter.withScope(name, () => original.apply(this, args));
        };
        scoped.__quotaScoped = true;
        try { target[name] = scoped; } catch { /* frozen target: labels still apply */ }
      }
    },

    // DOT-3 named reader. Pure memory read: zero SQL, zero quota.
    snapshot() {
      rollDay();
      const dump = map => Object.fromEntries(
        [...map.entries()].sort((a, b) => b[1].rows_read - a[1].rows_read).map(([k, v]) => [k, { ...v }]),
      );
      return {
        metering_installed: installed,
        instance_id: instanceId,
        since_boot_at: new Date(bootAt).toISOString(),
        utc_day: day,
        rows_read_source: rowsReadSource,
        totals_since_boot: { ...totals },
        totals_utc_today: { ...today },
        by_scope: dump(byScope),
        by_label: dump(byLabel),
        // G25 honesty: scope/label buckets are since-boot (never
        // daily-reset); only totals_utc_today is the UTC-day window.
        // Unscoped SQL is named, never silently merged into a scope.
        by_scope_window: 'since_boot',
        by_label_window: 'since_boot',
        totals_utc_today_window: `utc_day:${day}`,
        unscoped: { ...(byScope.get('unscoped') ?? { queries: 0, rows_read: 0, rows_written: 0 }) },
        resets_on_eviction: true,
        persistence: 'in_memory_only_resets_on_eviction',
      };
    },
  };
  return api;
}

// Install metering on a Durable Object ctx. Assignment to
// ctx.storage.sql.exec may be rejected if the platform object is
// frozen; in that case report metering_installed:false honestly
// instead of crashing construction. Returns the meter either way.
export function installQuotaMeter(ctx) {
  const sql = ctx?.storage?.sql;
  if (!sql || typeof sql.exec !== 'function') {
    const meter = createQuotaMeter();
    meter.markInstalled(false);
    return meter;
  }
  if (sql.exec.__quotaMeter) return sql.exec.__quotaMeter;
  const meter = createQuotaMeter();
  try {
    sql.exec = meter.wrapExec(sql.exec.bind(sql));
    meter.markInstalled(sql.exec.__quotaMeter === meter);
  } catch {
    meter.markInstalled(false);
  }
  return meter;
}

// Batched usage ledger: coalesces high-frequency per-call token and
// metering increments in memory and flushes aggregated UPSERTs to DO
// SQLite only on batch threshold, interval, or explicit flush().
export const USAGE_LEDGER_DDL = `CREATE TABLE IF NOT EXISTS usage_ledger (
  utc_day TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  scope TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  rows_read INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (utc_day, provider, model, scope)
)`;

export const USAGE_LEDGER_INDEX_DDL = `CREATE INDEX IF NOT EXISTS idx_usage_ledger_updated ON usage_ledger (updated_at, utc_day)`;

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function nonNegFloat(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function cleanDimension(value, fallback) {
  const s = String(value ?? '').trim().replace(/[^\w.:/@-]/g, '_').slice(0, 64);
  return s || fallback;
}

export function createBatchedUsageLedger({
  sql = null,
  tx = null,
  now = () => Date.now(),
  maxPendingOps = 16,
  maxPendingKeys = 32,
  maxBufferKeys = null,
  flushIntervalMs = 30_000,
  maxRows = 365,
} = {}) {
  const pending = new Map();
  const effectiveMaxBufferKeys = Math.max(1, Math.trunc(Number(maxBufferKeys) || Math.max(maxPendingKeys * 4, 256)));
  const bootAt = now();
  const totals = {
    calls: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    cached_tokens: 0,
    rows_read: 0,
    rows_written: 0,
    estimated_cost_usd: 0,
  };
  let ddlReady = false;
  let pendingOps = 0;
  let totalRecordedOps = 0;
  let totalFlushes = 0;
  let totalWrites = 0;
  let coalescedWritesSaved = 0;
  let droppedOverflowKeys = 0;
  let droppedOverflowOps = 0;
  let lastFlushAt = bootAt;

  function ensureSchema({ commitDdl = true } = {}) {
    if (ddlReady || !sql || typeof sql.exec !== 'function') return false;
    sql.exec(USAGE_LEDGER_DDL);
    sql.exec(USAGE_LEDGER_INDEX_DDL);
    if (commitDdl) ddlReady = true;
    return true;
  }

  function recomputePendingOps() {
    let sum = 0;
    for (const entry of pending.values()) sum += entry.ops;
    pendingOps = sum;
  }

  function restorePending(batchEntries) {
    const newlyArrived = [...pending.entries()];
    pending.clear();
    const mergeEntry = (key, src) => {
      const cur = pending.get(key);
      if (!cur) {
        pending.set(key, { ...src });
        return;
      }
      cur.ops += src.ops;
      cur.calls += src.calls;
      cur.prompt_tokens += src.prompt_tokens;
      cur.completion_tokens += src.completion_tokens;
      cur.total_tokens += src.total_tokens;
      cur.cached_tokens += src.cached_tokens;
      cur.rows_read += src.rows_read;
      cur.rows_written += src.rows_written;
      cur.estimated_cost_usd += src.estimated_cost_usd;
    };
    for (const [key, entry] of batchEntries) mergeEntry(key, entry);
    for (const [key, entry] of newlyArrived) mergeEntry(key, entry);
    while (pending.size > effectiveMaxBufferKeys) {
      const oldestKey = pending.keys().next().value;
      const evicted = pending.get(oldestKey);
      pending.delete(oldestKey);
      droppedOverflowKeys += 1;
      droppedOverflowOps += evicted?.ops ?? 0;
    }
    recomputePendingOps();
  }

  function flush(atMs = now()) {
    if (pending.size === 0) {
      return { flushed: false, reason: 'empty', entries: 0, ops_coalesced: 0, writes: 0, total_flushes: totalFlushes };
    }
    if (!sql || typeof sql.exec !== 'function') {
      return { flushed: false, reason: 'no_sql_adapter', entries: pending.size, ops_coalesced: pendingOps, writes: 0, total_flushes: totalFlushes };
    }
    const batchEntries = [...pending.entries()].map(([k, v]) => [k, { ...v }]);
    const batch = batchEntries.map(([, v]) => v);
    const opsInBatch = pendingOps;
    pending.clear();
    pendingOps = 0;
    let ranSchema = false;
    const runBatch = () => {
      ranSchema = ensureSchema({ commitDdl: false });
      for (const entry of batch) {
        sql.exec(
          `INSERT INTO usage_ledger (
            utc_day, provider, model, scope, calls, prompt_tokens, completion_tokens,
            total_tokens, cached_tokens, rows_read, rows_written, estimated_cost_usd, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(utc_day, provider, model, scope) DO UPDATE SET
            calls = calls + excluded.calls,
            prompt_tokens = prompt_tokens + excluded.prompt_tokens,
            completion_tokens = completion_tokens + excluded.completion_tokens,
            total_tokens = total_tokens + excluded.total_tokens,
            cached_tokens = cached_tokens + excluded.cached_tokens,
            rows_read = rows_read + excluded.rows_read,
            rows_written = rows_written + excluded.rows_written,
            estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd,
            updated_at = MAX(updated_at, excluded.updated_at)`,
          entry.utc_day,
          entry.provider,
          entry.model,
          entry.scope,
          entry.calls,
          entry.prompt_tokens,
          entry.completion_tokens,
          entry.total_tokens,
          entry.cached_tokens,
          entry.rows_read,
          entry.rows_written,
          entry.estimated_cost_usd,
          atMs,
        );
      }
      if (Number.isFinite(maxRows) && maxRows > 0) {
        sql.exec(
          `DELETE FROM usage_ledger WHERE rowid IN (
            SELECT rowid FROM usage_ledger ORDER BY updated_at ASC, utc_day ASC
            LIMIT MAX(0, (SELECT COUNT(*) FROM usage_ledger) - ?)
          )`,
          Math.trunc(maxRows),
        );
      }
    };
    try {
      if (typeof tx === 'function') {
        tx(runBatch);
      } else {
        try {
          sql.exec('BEGIN IMMEDIATE');
        } catch (beginErr) {
          throw new Error(`usage_ledger_transaction_required: ${beginErr?.message || 'provide tx or SQLite BEGIN/COMMIT support'}`);
        }
        try {
          runBatch();
          sql.exec('COMMIT');
        } catch (innerErr) {
          try { sql.exec('ROLLBACK'); } catch { /* rollback best-effort */ }
          throw innerErr;
        }
      }
    } catch (err) {
      restorePending(batchEntries);
      throw err;
    }

    if (ranSchema) ddlReady = true;
    totalFlushes += 1;
    totalWrites += batch.length;
    coalescedWritesSaved += Math.max(0, opsInBatch - batch.length);
    lastFlushAt = atMs;
    return {
      flushed: true,
      reason: 'flushed',
      entries: batch.length,
      ops_coalesced: opsInBatch,
      writes: batch.length,
      total_flushes: totalFlushes,
    };
  }

  function recordUsage({
    provider = 'unknown',
    model = 'unknown',
    scope = 'default',
    calls = 1,
    promptTokens = 0,
    completionTokens = 0,
    totalTokens = null,
    cachedTokens = 0,
    rowsRead = 0,
    rowsWritten = 0,
    estimatedCostUsd = 0,
    atMs = now(),
  } = {}) {
    const utcDay = new Date(atMs).toISOString().slice(0, 10);
    const cleanProvider = cleanDimension(provider, 'unknown');
    const cleanModel = cleanDimension(model, 'unknown');
    const cleanScope = cleanDimension(scope, 'default');
    const pTok = nonNegInt(promptTokens);
    const cTok = nonNegInt(completionTokens);
    const tTok = totalTokens == null ? pTok + cTok : nonNegInt(totalTokens);
    const caTok = nonNegInt(cachedTokens);
    const rRead = nonNegInt(rowsRead);
    const rWrite = nonNegInt(rowsWritten);
    const nCalls = nonNegInt(calls);
    const cost = nonNegFloat(estimatedCostUsd);
    const key = `${utcDay}\u0000${cleanProvider}\u0000${cleanModel}\u0000${cleanScope}`;

    let entry = pending.get(key);
    if (!entry) {
      if (pending.size >= effectiveMaxBufferKeys) {
        return {
          recorded: false,
          reason: 'pending_buffer_full',
          key: `${utcDay}:${cleanProvider}:${cleanModel}:${cleanScope}`,
          pending_ops: pendingOps,
          pending_keys: pending.size,
          flushed: false,
        };
      }
      entry = {
        utc_day: utcDay,
        provider: cleanProvider,
        model: cleanModel,
        scope: cleanScope,
        ops: 0,
        calls: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
        cached_tokens: 0,
        rows_read: 0,
        rows_written: 0,
        estimated_cost_usd: 0,
      };
      pending.set(key, entry);
    }
    entry.ops += 1;
    entry.calls += nCalls;
    entry.prompt_tokens += pTok;
    entry.completion_tokens += cTok;
    entry.total_tokens += tTok;
    entry.cached_tokens += caTok;
    entry.rows_read += rRead;
    entry.rows_written += rWrite;
    entry.estimated_cost_usd += cost;

    totals.calls += nCalls;
    totals.prompt_tokens += pTok;
    totals.completion_tokens += cTok;
    totals.total_tokens += tTok;
    totals.cached_tokens += caTok;
    totals.rows_read += rRead;
    totals.rows_written += rWrite;
    totals.estimated_cost_usd += cost;

    pendingOps += 1;
    totalRecordedOps += 1;

    let flushResult = null;
    const dueByOps = pendingOps >= Math.max(1, maxPendingOps);
    const dueByKeys = pending.size >= Math.max(1, maxPendingKeys);
    const dueByTime = flushIntervalMs > 0 && atMs - lastFlushAt >= flushIntervalMs;
    if (sql && typeof sql.exec === 'function' && (dueByOps || dueByKeys || dueByTime)) {
      flushResult = flush(atMs);
    }

    return {
      recorded: true,
      key: `${utcDay}:${cleanProvider}:${cleanModel}:${cleanScope}`,
      pending_ops: pendingOps,
      pending_keys: pending.size,
      flushed: Boolean(flushResult?.flushed),
      ...(flushResult ? { flush_result: flushResult } : {}),
    };
  }

  function flushIfDue(atMs = now()) {
    if (pendingOps > 0 && flushIntervalMs > 0 && atMs - lastFlushAt >= flushIntervalMs) {
      return flush(atMs);
    }
    return { flushed: false, reason: 'not_due', entries: pending.size, ops_coalesced: pendingOps, writes: 0, total_flushes: totalFlushes };
  }

  function queryPersisted({ utcDay = null, provider = null, limit = 100 } = {}) {
    if (!sql || typeof sql.exec !== 'function') return [];
    ensureSchema();
    const bounded = Math.min(500, Math.max(1, Math.trunc(Number(limit) || 100)));
    if (utcDay && provider) {
      return sql.exec(
        'SELECT * FROM usage_ledger WHERE utc_day = ? AND provider = ? ORDER BY updated_at DESC LIMIT ?',
        String(utcDay),
        cleanDimension(provider, 'unknown'),
        bounded,
      ).toArray();
    }
    if (utcDay) {
      return sql.exec(
        'SELECT * FROM usage_ledger WHERE utc_day = ? ORDER BY updated_at DESC LIMIT ?',
        String(utcDay),
        bounded,
      ).toArray();
    }
    if (provider) {
      return sql.exec(
        'SELECT * FROM usage_ledger WHERE provider = ? ORDER BY updated_at DESC LIMIT ?',
        cleanDimension(provider, 'unknown'),
        bounded,
      ).toArray();
    }
    return sql.exec('SELECT * FROM usage_ledger ORDER BY updated_at DESC LIMIT ?', bounded).toArray();
  }

  // Pure in-memory reader: zero SQL, zero quota burn.
  function snapshot() {
    const pendingByKey = {};
    for (const entry of pending.values()) {
      pendingByKey[`${entry.utc_day}:${entry.provider}:${entry.model}:${entry.scope}`] = { ...entry };
    }
    return {
      persistence: sql && typeof sql.exec === 'function' ? 'batched_sqlite' : 'in_memory_only',
      pending_ops: pendingOps,
      pending_keys: pending.size,
      total_recorded_ops: totalRecordedOps,
      total_flushes: totalFlushes,
      total_writes: totalWrites,
      coalesced_writes_saved: coalescedWritesSaved,
      dropped_overflow_keys: droppedOverflowKeys,
      dropped_overflow_ops: droppedOverflowOps,
      max_buffer_keys: effectiveMaxBufferKeys,
      last_flush_at: lastFlushAt,
      totals_since_boot: { ...totals },
      pending_by_key: pendingByKey,
    };
  }

  return {
    recordUsage,
    flush,
    flushIfDue,
    queryPersisted,
    snapshot,
  };
}
