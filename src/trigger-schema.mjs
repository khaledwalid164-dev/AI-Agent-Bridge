// False-success trigger schema install/verify (PR #191 rollback P0).
//
// Rollback contract: bridge_meta.ctor_schema_stamp must keep the legacy
// value pre-#191 builds expect ('ctor-schema-v16-tg-gaps', see worker.mjs
// LEGACY_CTOR_SCHEMA_STAMP). Those builds skip their constructor DDL gate
// only on that exact value; any other value makes them enter the gate,
// drop the partitioned triggers, and fail recreating their wide triggers
// under workerd's expression-depth limit, bricking the Durable Object.
// The partitioned-trigger version therefore lives in a separate
// bridge_meta key (trigger_schema_stamp). On rollback the old build
// boots, skips its gate, and keeps the partitioned triggers, so
// false-success protection is retained; on roll-forward the stamps and
// triggers already match and construction is DDL-free.
import { FALSE_SUCCESS_TRIGGER_COUNT, FALSE_SUCCESS_TRIGGER_STATEMENTS } from './false-success-trigger.mjs';

const EXACT_TRIGGER_NAME = /^trg_no_false_success_update(?:_\d+)?$/;

// Atomic trigger swap: a failed CREATE rolls back to the previous
// trigger set instead of leaving a partial set with the primary gone.
export function installFalseSuccessTriggers(storage, existingNames) {
  storage.transactionSync(() => {
    for (const name of existingNames) {
      if (EXACT_TRIGGER_NAME.test(name)) storage.sql.exec(`DROP TRIGGER IF EXISTS ${name}`);
    }
    for (const stmt of FALSE_SUCCESS_TRIGGER_STATEMENTS) storage.sql.exec(stmt);
  });
}

// Stamped warm path: cheap name-only aggregate re-verification (no
// trigger SQL read). Exact-name GLOBs exclude foreign triggers such as
// trg_no_false_success_update_evil so they cannot inflate the count or
// trigger a reinstall loop; the primary (marker) trigger must exist.
// Repairs a missing/extra trigger set atomically. The same single
// sqlite_master scan also reports the legacy jobs_blocked_notice index
// so the warm path needs no second scan (rows-read quota).
export function ensureFalseSuccessTriggers(storage) {
  const row = storage.sql.exec(
    "SELECT COALESCE(SUM(type='trigger' AND (name='trg_no_false_success_update' OR (name GLOB 'trg_no_false_success_update_[0-9]*' AND name NOT GLOB 'trg_no_false_success_update_*[^0-9]*'))),0) AS n, COALESCE(SUM(type='trigger' AND name='trg_no_false_success_update'),0) AS p, COALESCE(SUM(type='index' AND name='jobs_blocked_notice'),0) AS idx FROM sqlite_master",
  ).toArray()[0];
  const legacyIndex = row?.idx > 0;
  if (row?.n === FALSE_SUCCESS_TRIGGER_COUNT && row?.p === 1) return { reinstalled: false, legacyIndex };
  const names = storage.sql.exec(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_no_false_success_update%'",
  ).toArray().map(r => r.name);
  installFalseSuccessTriggers(storage, names);
  return { reinstalled: true, legacyIndex };
}
