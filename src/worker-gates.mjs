// Expand-2051 A monolith extraction: pre-commit gates + OAuth schema
// helpers moved verbatim out of src/worker.mjs (3944 lines). worker.mjs
// re-exports verifyPreCommitJobOutcome; behaviour unchanged.
import { redactSensitiveText } from './security.mjs';
import { classifyDeterministicFailure, detectFalseSuccessOutput } from './cloud-executor.mjs';

export const OAUTH_REG_WINDOW_MS = 10 * 60 * 1000;
export const OAUTH_PIN_WINDOW_MS = 15 * 60 * 1000;

export function sanitizeConversationContent(value, sensitiveValues = [], maxLength = 4000) {
  let text = String(value ?? '')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g, '')
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '');
  text = redactSensitiveText(text, sensitiveValues, Number.POSITIVE_INFINITY).trim();
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }
  return text;
}

export function classifyJobFailure({ error = '', error_details = null, output = '', terminal = false, reason = '', expectedAgent = null } = {}) {
  const base = classifyDeterministicFailure({ error, error_details, output, terminal, expectedAgent }); // expand-1417 parity
  if (base?.deterministic) return base;

  const combined = [
    error,
    typeof error_details === 'string' ? error_details : JSON.stringify(error_details ?? ''),
    output,
    reason,
  ].filter(Boolean).join('\n');

  if (/\b(?:Error:\s*)?spawn\s+\S+\s+ENOENT\b/i.test(combined)) {
    return { deterministic: true, code: 'MISSING_BINARY' };
  }
  if (reason === 'rejected_or_not_ok' || reason === 'review_rejected' || reason === 'verdict_rejected' || /\b(?:verdict_rejected|review_rejected|rejected_or_not_ok)\b/i.test(combined)) {
    return { deterministic: true, code: 'VERDICT_REJECTED' };
  }
  if (reason === 'missing_test_file' || /\bMISSING_TEST_FILE\b|^\s*(?:error|fail(?:ed|ure)?|fatal|blocked|rejected|sentinel)\s*:\s*[^\n]*\bmissing test file\b|\bno test files? found\b|\btest file not found\b/im.test(combined)) {
    return { deterministic: true, code: 'MISSING_TEST_FILE' };
  }
  if (/\bPI_AI_ERROR\s*[:=]\s*\S|invalid[_ ]?(?:api[_ ]?key|client|grant|token|credentials)|unauthorized|authentication[_ ]?(?:failed|required)|not authenticated|no BYOK provider configured/i.test(combined)) {
    return { deterministic: true, code: 'PROVIDER_FATAL' };
  }
  if (terminal === true || (error_details && typeof error_details === 'object' && error_details.terminal === true)) {
    return { deterministic: true, code: 'TERMINAL_FAILURE' };
  }
  return { deterministic: false, code: null };
}

// Pre-commit false-success gate. The shared structured classifier
// (src/output-classifier.mjs, N131/N132) is the single authority for every
// layer; no worker-only shape list to drift from cloud/daemon/router.
export function verifyPreCommitJobOutcome(output, { mode = null, expectedAgent = null, expectedJobId = null, requireStructured = false, env = null } = {}) {
  // Unified verdict gate lives in src/verdict.mjs via the classifier:
  // verdict_version:1 marker gate + privileged unmarked-shape gate.
  // The SQL trigger stays a backstop for the classifier table; it
  // cannot parse verdict envelopes, so this JS gate is the authority
  // for that class (no SQL parity surface for envelopes).
  return detectFalseSuccessOutput(output, { mode, expectedAgent, expectedJobId, requireStructured: requireStructured === true || env?.REQUIRE_STRUCTURED_VERDICT === '1' });
}

// Audit detail bound: redact like the OAuth path (the bridge path
// previously stored extra verbatim, unbounded) while keeping the
// stored string valid JSON for audit_events' json_valid CHECK.
// Oversized details collapse to the core fields + truncated marker
// instead of a mid-string slice that would fail the CHECK.
function safeAuditJsonStringify(value) {
  const seen = new WeakSet();
  return JSON.stringify(value, (_key, v) => {
    if (typeof v === 'bigint') return v.toString();
    if (v && typeof v === 'object') {
      if (seen.has(v)) return '[Circular]';
      seen.add(v);
    }
    return v;
  });
}

export function boundedAuditDetail(detailObj, sensitiveValues = []) {
  let serialized;
  try {
    serialized = safeAuditJsonStringify(detailObj);
  } catch {
    serialized = JSON.stringify({ truncated: true, serialization_error: true });
  }
  if (typeof serialized !== 'string') {
    serialized = JSON.stringify(null);
  }
  const redacted = redactSensitiveText(serialized, sensitiveValues, Number.POSITIVE_INFINITY);
  if (redacted.length <= 4000) return redacted;
  const src = detailObj && typeof detailObj === 'object' ? detailObj : {};
  const { job_id, event, agent, status, latency_ms, created_at } = src;
  let fallback;
  try {
    fallback = safeAuditJsonStringify({ job_id, event, agent, status, latency_ms, created_at, truncated: true });
  } catch {
    fallback = JSON.stringify({ truncated: true, serialization_error: true });
  }
  const redactedFallback = redactSensitiveText(fallback, sensitiveValues, Number.POSITIVE_INFINITY);
  if (redactedFallback.length <= 4000) return redactedFallback;
  const boundField = (v) => (typeof v === 'string'
    ? redactSensitiveText(v, sensitiveValues, 128)
    : (typeof v === 'bigint' ? v.toString() : v));
  return JSON.stringify({
    job_id: boundField(job_id),
    event: boundField(event),
    agent: boundField(agent),
    status: boundField(status),
    latency_ms: boundField(latency_ms),
    created_at: boundField(created_at),
    truncated: true,
  });
}

// Telegram User Intelligence Functions
export function initOAuthSchema(sql) { // stamp-gated warm path
  sql.exec('CREATE TABLE IF NOT EXISTS bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (sql.exec('SELECT value FROM bridge_meta WHERE key=?', 'oauth_schema_stamp').toArray()[0]?.value === 'oauth-schema-v2-20261225') return;
  sql.exec(`
    CREATE TABLE IF NOT EXISTS oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT, redirect_uris_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_codes (code TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, code_challenge_method TEXT NOT NULL DEFAULT 'S256', scope TEXT NOT NULL, audience TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS oauth_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scope TEXT NOT NULL, audience TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (token_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, scope TEXT NOT NULL, audience TEXT NOT NULL, expires_at TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_consent_challenges (challenge_key TEXT PRIMARY KEY, nonce TEXT NOT NULL, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, scope TEXT NOT NULL, state_param TEXT NOT NULL DEFAULT '', expires_at TEXT NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_pin_attempts (bucket TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0, first_failure_at INTEGER NOT NULL, locked_until INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS oauth_register_attempts (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS oauth_used_jtis (client_id TEXT NOT NULL, jti TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (client_id, jti));
    CREATE TABLE IF NOT EXISTS oauth_audit_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, source TEXT NOT NULL, detail TEXT NOT NULL, recorded_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_oauth_codes_exp ON oauth_codes(expires_at);
    CREATE INDEX IF NOT EXISTS idx_oauth_tokens_exp ON oauth_tokens(expires_at);
  `);
  const jtiSchema = sql.exec("SELECT sql FROM sqlite_master WHERE type='table' AND name='oauth_used_jtis'").toArray()[0]?.sql || '';
  if (jtiSchema && !/PRIMARY KEY\s*\(\s*client_id\s*,\s*jti\s*\)/i.test(jtiSchema)) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS oauth_used_jtis_v2 (client_id TEXT NOT NULL, jti TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (client_id, jti));
      INSERT OR IGNORE INTO oauth_used_jtis_v2 (client_id, jti, expires_at) SELECT client_id, jti, expires_at FROM oauth_used_jtis;
      DROP TABLE oauth_used_jtis;
      ALTER TABLE oauth_used_jtis_v2 RENAME TO oauth_used_jtis;
    `);
  }
  const oauthClientCols = sql.exec('PRAGMA table_info(oauth_clients)').toArray();
  const hasClientCol = name => oauthClientCols.some(c => c.name === name);
  if (!hasClientCol('token_endpoint_auth_method')) sql.exec("ALTER TABLE oauth_clients ADD COLUMN token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none'");
  if (!hasClientCol('jwks_json')) sql.exec('ALTER TABLE oauth_clients ADD COLUMN jwks_json TEXT');
  if (!hasClientCol('jwks_uri')) sql.exec('ALTER TABLE oauth_clients ADD COLUMN jwks_uri TEXT');
  if (!hasClientCol('last_used_at')) sql.exec('ALTER TABLE oauth_clients ADD COLUMN last_used_at TEXT');
  const oauthCodeColumns = sql.exec('PRAGMA table_info(oauth_codes)').toArray();
  if (!oauthCodeColumns.some(column => column.name === 'audience')) sql.exec("ALTER TABLE oauth_codes ADD COLUMN audience TEXT NOT NULL DEFAULT ''");
  const oauthTokenColumns = sql.exec('PRAGMA table_info(oauth_tokens)').toArray();
  if (!oauthTokenColumns.some(column => column.name === 'audience')) sql.exec("ALTER TABLE oauth_tokens ADD COLUMN audience TEXT NOT NULL DEFAULT ''");
  if (!oauthTokenColumns.some(column => column.name === 'family_id')) sql.exec('ALTER TABLE oauth_tokens ADD COLUMN family_id TEXT');
  const oauthRefreshColumns = sql.exec('PRAGMA table_info(oauth_refresh_tokens)').toArray();
  if (!oauthRefreshColumns.some(column => column.name === 'family_id')) sql.exec('ALTER TABLE oauth_refresh_tokens ADD COLUMN family_id TEXT');
  if (!oauthRefreshColumns.some(column => column.name === 'revoked')) sql.exec('ALTER TABLE oauth_refresh_tokens ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0');
    // Audit hash-chain columns (resilience wave): PRAGMA-guarded so
    // existing DBs gain them once; legacy rows keep NULL hashes and
    // verify as a legacy prefix.
    const oauthAuditCols = sql.exec('PRAGMA table_info(oauth_audit_events)').toArray();
    if (!oauthAuditCols.some(c => c.name === 'prev_hash')) sql.exec('ALTER TABLE oauth_audit_events ADD COLUMN prev_hash TEXT');
    if (!oauthAuditCols.some(c => c.name === 'entry_hash')) sql.exec('ALTER TABLE oauth_audit_events ADD COLUMN entry_hash TEXT');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id)');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_refresh_family ON oauth_refresh_tokens(family_id)');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_refresh_exp ON oauth_refresh_tokens(expires_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_consent_exp ON oauth_consent_challenges(expires_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_jtis_exp ON oauth_used_jtis(expires_at)');
  sql.exec('CREATE INDEX IF NOT EXISTS idx_oauth_clients_unused ON oauth_clients(last_used_at, created_at)');
  sql.exec('INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'oauth_schema_stamp', 'oauth-schema-v2-20261225');
}

export function pruneOAuthStorage(sql, now, nowIso, limit = 200) {
  const safeLimit = Math.max(1, Math.min(5000, Math.trunc(Number(limit) || 200)));
  let oauthCodes = 0;
  let oauthTokens = 0;
  try {
    oauthCodes = sql.exec('DELETE FROM oauth_codes WHERE rowid IN (SELECT rowid FROM oauth_codes WHERE expires_at < ? LIMIT ?)', nowIso, safeLimit).rowsWritten ?? 0;
  } catch { /* non-fatal: optional OAuth table absent */ }
  try {
    oauthTokens = sql.exec('DELETE FROM oauth_tokens WHERE rowid IN (SELECT rowid FROM oauth_tokens WHERE expires_at < ? LIMIT ?)', nowIso, safeLimit).rowsWritten ?? 0;
  } catch { /* non-fatal: optional OAuth table absent */ }
  const extraPrunes = [
    ['DELETE FROM oauth_refresh_tokens WHERE rowid IN (SELECT rowid FROM oauth_refresh_tokens WHERE expires_at < ? LIMIT ?)', [nowIso, safeLimit]],
    ['DELETE FROM oauth_consent_challenges WHERE rowid IN (SELECT rowid FROM oauth_consent_challenges WHERE expires_at < ? LIMIT ?)', [nowIso, safeLimit]],
    ['DELETE FROM oauth_used_jtis WHERE rowid IN (SELECT rowid FROM oauth_used_jtis WHERE expires_at <= ? LIMIT ?)', [now, safeLimit]],
    ['DELETE FROM oauth_pin_attempts WHERE rowid IN (SELECT rowid FROM oauth_pin_attempts WHERE locked_until <= ? AND (first_failure_at + ?) < ? LIMIT ?)', [now, OAUTH_PIN_WINDOW_MS, now, safeLimit]],
    ['DELETE FROM oauth_register_attempts WHERE rowid IN (SELECT rowid FROM oauth_register_attempts WHERE (window_start + ?) < ? LIMIT ?)', [OAUTH_REG_WINDOW_MS, now, safeLimit]],
    ['DELETE FROM oauth_clients WHERE rowid IN (SELECT rowid FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ? LIMIT ?)', [new Date(now - 24 * 60 * 60 * 1000).toISOString(), safeLimit]],
  ];
  for (const [stmt, params] of extraPrunes) {
    try { sql.exec(stmt, ...params); } catch { /* non-fatal: optional OAuth table absent */ }
  }
  return { oauthCodes, oauthTokens };
}
