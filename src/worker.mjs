import { DurableObject } from 'cloudflare:workers';
import migrations from '../migrations/0001-operational-state.sql';
import slackInbox from '../migrations/0002-slack-inbox.sql';
import telegramUserAnalytics from '../migrations/0003-telegram-user-analytics.sql';
import telegramSeamlessIdentity from '../migrations/0004-telegram-seamless-identity.sql';
import decentralizedMeshSync from '../migrations/0005-decentralized-mesh-sync.sql';
import clientIntelligenceDb from '../migrations/0006-client-intelligence-db.sql';
import userInterests from '../migrations/0007-user-interests-and-recommendations.sql';
import conversationParity from '../migrations/0008-conversation-parity.sql';
import meshConsensus from '../migrations/0009-mesh-consensus.sql';
import agentMesh from '../migrations/0010-agent-mesh.sql';
import subjectRouter from '../migrations/0011-subject-router.sql';
import deliveryOutbox from '../migrations/0012-delivery-outbox.sql';
import dropDeadTables from '../migrations/0013-drop-dead-tables.sql';
import { handleIngress } from './ingress.mjs';
import { runCloudExecutionForJob } from './mcp.mjs';
import { canonicalJsonStringify, readBoundedJsonBody, readBoundedTextBody, redactSensitiveText, timingSafeEqual } from './security.mjs';
import { extractPersonalizationInterests, decayAndBoostScore, classifyCadencePersonalization, classifyTopic, generateTailoredRecommendations, isExplicitMemoryPreference, rankMemoryNotes } from './personalization.mjs';
import { sanitizeDiagnosticError, CLOUD_ONLY_TARGET_AGENTS, HELPER_FAILURE_RE, detectFalseSuccessOutput, isTerminalFailure, classifyDeterministicFailure, isCloudEligible, MUSE_HANDOFF_TTL_MS, TELEGRAM_OFFLINE_DEADLINE_MS, cloudRetryDelayMs, isTransientFreeProviderError } from './cloud-executor.mjs';
import { classifyLifeCategories, recommendModelForUser, createClientMemoryNote, sanitizeExtractedMemory, scrubSensitiveUserContext, renderClientAnalyticsReport, renderPersonalAnalyticsReport, buildProactiveDigestMessage } from './client-intelligence.mjs';
import { updateLatencyEwma } from './llm-mesh.mjs';
import { envSecrets, splitTelegramReply, deliverReplyTarget, deliverViaOutbox, recordTelegramReplyDelivery } from './reply-delivery.mjs';
import { EXTERNAL_HANDOFF_AGENTS, TELEGRAM_AGENTS, isExternalHandoffAgent } from './telegram-agents.mjs';
import { installQuotaMeter } from './metering.mjs';
import { approvalFingerprintInput, approvalScopeRecord } from './approval-fingerprint.mjs';
import { checkExpectedOutput, resolveExpectedOutputSchema } from './expected-output.mjs';
import { resolveDispatchTrace } from './trace-context.mjs';
import { createAdmissionController, isAdmissionEnabled, normalizePriorityClass } from './admission.mjs';
import { computeSloBudget } from './slo-budget.mjs';
import { clampPullBatch, deliveryDecision, isSubjectRouterEnabled, isValidSubject, isValidSubjectPattern, subjectMatches, DEFAULT_MAX_DELIVER } from './subject-router.mjs';
import { AUDIT_CHAIN_GENESIS, AUDIT_CHECKPOINTS_DDL, auditEntryHash, checkpointAuditPrune, deriveBridgeHealth, latestAuditCheckpoint, listAuditCheckpoints, verifyAuditChain, verifyAuditCheckpoints } from './resilience.mjs';
import { CONSENSUS_AGENTS, consensusDisagreementText, consensusFailedText, consensusFinalText, consensusSingleAgentText, evaluateMultiConsensus, parseConsensusVote } from './dual-consensus.mjs';
import { verifyBearerPurpose } from './scoped-tokens.mjs';
import { FALSE_SUCCESS_TRIGGER_MARKER, FALSE_SUCCESS_TRIGGER_SQL } from './false-success-trigger.mjs';
import { decideMeshClaim, diffDigests, evaluateMeshConsensus, isMeshConsensusEnabled, meshAttributionLabel, meshConsensusStatus, meshContentHash, meshDedupKey, meshDigest, meshParticipants, planMeshRouting, verifyMeshEnvelope } from './mesh-consensus.mjs';

// Migration files in strict numeric order. A test asserts this list
// matches migrations/ on disk, so adding a file without listing it
// (or listing out of order) fails CI instead of silently drifting.
// Previously the constructor ran 0005/0006 before 0004 and re-ran
// every file on every cold start with no applied-version record.
export const MIGRATION_ORDER = [
  '0001-operational-state.sql',
  '0002-slack-inbox.sql',
  '0003-telegram-user-analytics.sql',
  '0004-telegram-seamless-identity.sql',
  '0005-decentralized-mesh-sync.sql',
  '0006-client-intelligence-db.sql',
  '0007-user-interests-and-recommendations.sql',
  '0008-conversation-parity.sql',
  '0009-mesh-consensus.sql',
  '0010-agent-mesh.sql',
  '0011-subject-router.sql',
  '0012-delivery-outbox.sql',
  '0013-drop-dead-tables.sql',
];
const MIGRATION_SQL = [migrations, slackInbox, telegramUserAnalytics, telegramSeamlessIdentity, decentralizedMeshSync, clientIntelligenceDb, userInterests, conversationParity, meshConsensus, agentMesh, subjectRouter, deliveryOutbox, dropDeadTables];
const MIGRATION_STAMP = MIGRATION_ORDER.join(',');
// Bump when constructor DDL below changes; warm reconstructions then
// skip ~59 DDL/PRAGMA execs (one indexed stamp read instead).
const CTOR_SCHEMA_STAMP = 'ctor-schema-v2-20261214';
const MAX_AUDIT_CHECKPOINTS = 100;

const DEFAULT_JOB_LEASE_MS = 5 * 60 * 1000;
const UNCLAIMED_LOCAL_FAILOVER_MS = 20_000;
const MAX_CONVERSATION_TURNS_PER_CHAT = 40;
const DEFAULT_EMAIL_LEASE_MS = 2 * 60 * 1000;
const DEFAULT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
// Durable Objects free-tier rows-read guard (2026-12-12 quota outage): a
// candidate already in the past that the alarm handler cannot clear must
// never reschedule the alarm 1s later — that loop burned the whole daily
// 5M rows-read allowance in ~20 minutes. Past candidates back off
// exponentially (60s -> 15min cap); future candidates keep exact timing.
const PAST_CANDIDATE_BACKOFF_BASE_MS = 60_000;
const PAST_CANDIDATE_BACKOFF_MAX_MS = 15 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const RECOMMENDATIONS_INTERVAL_MS = 60 * 60 * 1000;
const CLIENT_ALARMS_INTERVAL_MS = 60_000;
const MAX_AUDIT_ROWS = 1000;
const MAX_OAUTH_AUDIT_ROWS = 500;
const MAX_OAUTH_CLIENTS = 100;
const OAUTH_REG_WINDOW_MS = 10 * 60 * 1000;
const OAUTH_REG_BUCKET_LIMIT = 20;
const OAUTH_REG_GLOBAL_LIMIT = 60;
const OAUTH_PIN_WINDOW_MS = 15 * 60 * 1000;
const WS_STALE_MS = 120_000;
const MAX_DAEMON_WS = 16;
const PRIVILEGED_MODES = new Set(['builder-reviewer', 'autonomous-pipeline']);

// F2: lease fencing token must be unguessable. 47 bits of CSPRNG
// entropy with the top bit set (value in [2^47, 2^48)): fits the
// existing INTEGER column, stays a JS safe integer for runner
// validation, and cannot be derived from attempts/lease_generation.
// Synchronous content fingerprint for outbox dedup keys (not a
// security hash): cyrb53 over the result text.
export function contentFingerprint(text) {
  const s = String(text ?? '');
  let h1 = 0xdeadbeef; let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${s.length}:${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}
function randomLeaseToken() {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return 2 ** 47 + (words[0] & 0x7fff) * 2 ** 32 + words[1];
}

function maskPhone(value) {
  if (!value) return null;
  const phone = String(value);
  return phone.replace(/\d/g, (digit, index) => {
    const laterDigits = phone.slice(index + 1).replace(/\D/g, '').length;
    return laterDigits <= 2 ? digit : '*';
  });
}

const CROSS_CHANNELS = new Set(['slack','notion','linear','github','gmail','outlook','muse','instinct','dot','telegram']);
const PREFERENCE_FIELDS = ['language','preferred_channel','preferred_format','proactive_opt_in','quiet_hours_utc','muted_topics_json'];

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function safeJsonParse(raw, fallback = null) {
  if (raw == null) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

const PROTOTYPE_POISON_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const ONBOARDING_STAGES = new Set(['new', 'awaiting_name', 'named', 'active']);

function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function sanitizeConversationContent(value, sensitiveValues = [], maxLength = 4000) {
  let text = String(value ?? '')
    .replace(/#< CLIXML[\s\S]*?(?:<\/Objs>|$)/gi, '')
    .replace(/<Objs[\s\S]*?<\/Objs>/gi, '')
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\uFEFF]/g, '');
  text = redactSensitiveText(text, sensitiveValues, Number.POSITIVE_INFINITY).trim();
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }
  return text;
}

function appendAttemptSummary(existingRaw, entry) {
  const parsed = safeJsonParse(existingRaw, []);
  const prev = Array.isArray(parsed) ? parsed : [];
  const next = prev.length > 0 && prev[prev.length - 1]?.attempt === entry.attempt
    ? [...prev.slice(0, -1), entry]
    : [...prev, entry];
  return JSON.stringify(next.slice(-6)).slice(0, 2000);
}

function classifyJobFailure({ error = '', error_details = null, output = '', terminal = false, reason = '' } = {}) {
  const base = classifyDeterministicFailure({ error, error_details, output, terminal });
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
function boundedAuditDetail(detailObj, sensitiveValues = []) {
  const redacted = redactSensitiveText(JSON.stringify(detailObj), sensitiveValues, Number.POSITIVE_INFINITY);
  if (redacted.length <= 4000) return redacted;
  const { job_id, event, agent, status, latency_ms, created_at } = detailObj;
  return JSON.stringify({ job_id, event, agent, status, latency_ms, created_at, truncated: true });
}

// Telegram User Intelligence Functions
function initOAuthSchema(sql) { // stamp-gated warm path
  sql.exec('CREATE TABLE IF NOT EXISTS bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (sql.exec('SELECT value FROM bridge_meta WHERE key=?', 'oauth_schema_stamp').toArray()[0]?.value === 'oauth-schema-v1-20261214') return;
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
  sql.exec('INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'oauth_schema_stamp', 'oauth-schema-v1-20261214');
}

function pruneOAuthStorage(sql, now, nowIso) {
  const oauthCodes = sql.exec('DELETE FROM oauth_codes WHERE expires_at < ?', nowIso).rowsWritten;
  const oauthTokens = sql.exec('DELETE FROM oauth_tokens WHERE expires_at < ?', nowIso).rowsWritten;
  sql.exec('DELETE FROM oauth_refresh_tokens WHERE expires_at < ?', nowIso);
  sql.exec('DELETE FROM oauth_consent_challenges WHERE expires_at < ?', nowIso);
  sql.exec('DELETE FROM oauth_used_jtis WHERE expires_at <= ?', now);
  sql.exec('DELETE FROM oauth_pin_attempts WHERE locked_until <= ? AND (first_failure_at + ?) < ?', now, OAUTH_PIN_WINDOW_MS, now);
  sql.exec('DELETE FROM oauth_register_attempts WHERE (window_start + ?) < ?', OAUTH_REG_WINDOW_MS, now);
  const unusedCutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();
  sql.exec('DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ?', unusedCutoff);
  return { oauthCodes, oauthTokens };
}

export class OAuthState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env ?? {};
    this.sensitiveValues = envSecrets(this.env);
    // DOT-3 metering: wrap sql.exec before any schema work so cold
    // start DDL is attributed too. Zero-SQL aggregation (metering.mjs).
    this._quotaMeter = installQuotaMeter(this.ctx);
    this._quotaMeter.withScope('constructor', () => initOAuthSchema(this.ctx.storage.sql));
    this.scheduleOAuthPrune();
  }
  // Audit-cache rollback guard: snapshot/restore chain heads+counts.
  tx(fn) {
    const snap = [this._auditChainHead, this._auditRowCount, this._auditTotalEver, this._oauthAuditChainHead, this._oauthAuditRowCount];
    try { return this.ctx.storage.transactionSync(fn); }
    catch (err) {
      [this._auditChainHead, this._auditRowCount, this._auditTotalEver, this._oauthAuditChainHead, this._oauthAuditRowCount] = snap;
      throw err;
    }
  }
  scheduleOAuthPrune(now = Date.now()) {
    if (typeof this.ctx.storage.getAlarm !== 'function' || typeof this.ctx.storage.setAlarm !== 'function') return;
    this.ctx.waitUntil?.(
      Promise.resolve(this.ctx.storage.getAlarm())
        .then(cur => (!cur ? this.ctx.storage.setAlarm(now + MAINTENANCE_ALARM_MS) : null))
        .catch(() => {}),
    );
  }
  recordHopTelemetry(jobId, event, { agent = 'oauth', status = 'ok', latencyMs = null, source = 'oauth', extra = null } = {}, now = Date.now()) {
    const detail = boundedAuditDetail({ job_id: jobId == null ? null : String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now, ...(extra ?? {}) }, this.sensitiveValues ?? []); // N146
    if (this._oauthAuditRowCount == null) {
      this._oauthAuditRowCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM oauth_audit_events').toArray()[0]?.c ?? 0;
    }
    if (this._oauthAuditChainHead == null) {
      this._oauthAuditChainHead = this.ctx.storage.sql.exec('SELECT entry_hash FROM oauth_audit_events WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0]?.entry_hash ?? AUDIT_CHAIN_GENESIS;
    }
    const prevHash = this._oauthAuditChainHead;
    const entryHash = auditEntryHash({ prevHash, eventType: event, source, detail, recordedAt: now });
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_audit_events (event_type, source, detail, recorded_at, prev_hash, entry_hash) VALUES (?, ?, ?, ?, ?, ?)',
      event, source, detail, now, prevHash, entryHash,
    );
    this._oauthAuditChainHead = entryHash;
    this._oauthAuditRowCount += 1;
    const excess = this._oauthAuditRowCount - MAX_OAUTH_AUDIT_ROWS;
    if (excess > 0) {
      const deleted = this.ctx.storage.sql.exec(
        'DELETE FROM oauth_audit_events WHERE seq IN (SELECT seq FROM oauth_audit_events ORDER BY seq ASC LIMIT ?)',
        excess,
      ).rowsWritten;
      this._oauthAuditRowCount = deleted < excess
        ? (this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM oauth_audit_events').toArray()[0]?.c ?? 0)
        : this._oauthAuditRowCount - deleted;
    }
  }

  registerOAuthClient({ clientId, clientName, redirectUris, tokenEndpointAuthMethod = 'none', jwks = null, jwksUri = null, rateLimitBucket = 'global' }) {
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    return this.tx(() => {
      // N138: peek bucket+global first; bump neither if either denies
      // (bucket-limited attempts must not burn global quota).
      const peek = (bucket, limit) => {
        const rec = this.ctx.storage.sql.exec('SELECT count, window_start FROM oauth_register_attempts WHERE bucket=?', bucket).toArray()[0];
        if (!rec || (now - rec.window_start) >= OAUTH_REG_WINDOW_MS) return { allowed: true, fresh: true };
        if (rec.count >= limit) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.window_start + OAUTH_REG_WINDOW_MS - now) / 1000)) };
        return { allowed: true };
      };
      const bump = (bucket, fresh) => fresh
        ? this.ctx.storage.sql.exec('INSERT OR REPLACE INTO oauth_register_attempts (bucket, count, window_start) VALUES (?, 1, ?)', bucket, now)
        : this.ctx.storage.sql.exec('UPDATE oauth_register_attempts SET count=count+1 WHERE bucket=?', bucket);
      const bucketCheck = peek(rateLimitBucket || 'global', OAUTH_REG_BUCKET_LIMIT);
      if (!bucketCheck.allowed) return { ok: false, error: 'too_many_requests', error_description: 'OAuth client registration rate limit exceeded', retryAfterSec: bucketCheck.retryAfterSec };
      const globalCheck = peek('__global__', OAUTH_REG_GLOBAL_LIMIT);
      if (!globalCheck.allowed) return { ok: false, error: 'too_many_requests', error_description: 'Global OAuth client registration rate limit exceeded', retryAfterSec: globalCheck.retryAfterSec };
      bump(rateLimitBucket || 'global', bucketCheck.fresh);
      bump('__global__', globalCheck.fresh);

      const unusedCutoff = new Date(now - 24 * 60 * 60 * 1000).toISOString();
      this.ctx.storage.sql.exec('DELETE FROM oauth_clients WHERE last_used_at IS NULL AND created_at < ?', unusedCutoff);
      const clientCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM (SELECT 1 FROM oauth_clients LIMIT ?)', MAX_OAUTH_CLIENTS + 1).toArray()[0]?.c ?? 0; // round13w quota: cap count scan
      if (clientCount >= MAX_OAUTH_CLIENTS) {
        return { ok: false, error: 'client_limit_reached', error_description: 'Maximum registered OAuth client capacity reached', retryAfterSec: 300 };
      }
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO oauth_clients (client_id, client_name, redirect_uris_json, token_endpoint_auth_method, jwks_json, jwks_uri, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
        clientId, clientName, JSON.stringify(redirectUris), tokenEndpointAuthMethod, jwks ? JSON.stringify(jwks) : null, jwksUri, createdAt,
      );
      return { ok: true, client_id: clientId, client_name: clientName, redirect_uris: redirectUris, token_endpoint_auth_method: tokenEndpointAuthMethod, created_at: createdAt };
    });
  }

  getOAuthClient(clientId) {
    const row = this.ctx.storage.sql.exec('SELECT client_id, client_name, redirect_uris_json, token_endpoint_auth_method, jwks_json, jwks_uri, created_at FROM oauth_clients WHERE client_id=?', clientId).toArray()[0];
    if (!row) return null;
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: safeJsonParse(row.redirect_uris_json, []),
      token_endpoint_auth_method: row.token_endpoint_auth_method || 'none',
      jwks: safeJsonParse(row.jwks_json, null),
      jwks_uri: row.jwks_uri ?? null,
      created_at: row.created_at,
    };
  }

  recordOAuthConsent({ challengeKey, nonce, clientId, redirectUri, codeChallenge, scope, stateParam = '', expiresAt }) {
    const createdAt = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO oauth_consent_challenges (challenge_key, nonce, client_id, redirect_uri, code_challenge, scope, state_param, expires_at, consumed, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
      challengeKey, nonce, clientId, redirectUri, codeChallenge, scope, stateParam, expiresAt, createdAt,
    );
    return { ok: true };
  }

  verifyOAuthConsent({ challengeKey, consentNonce = null }) {
    const nowIso = new Date().toISOString();
    const row = this.ctx.storage.sql.exec('SELECT nonce, expires_at, consumed FROM oauth_consent_challenges WHERE challenge_key=?', challengeKey).toArray()[0];
    if (!row) return { ok: false, reason: 'consent_not_initiated' };
    if (row.consumed !== 0) return { ok: false, reason: 'consent_already_consumed' };
    if (row.expires_at <= nowIso) return { ok: false, reason: 'consent_expired' };
    if (!consentNonce || !timingSafeEqual(String(consentNonce), row.nonce)) {
      return { ok: false, reason: 'consent_nonce_mismatch' };
    }
    return { ok: true };
  }

  claimOAuthConsent({ challengeKey, consentNonce = null }) {
    // N138: verify+consume atomically in one transaction.
    return this.tx(() => {
      const nowIso = new Date().toISOString();
      const row = this.ctx.storage.sql.exec('SELECT nonce, expires_at, consumed FROM oauth_consent_challenges WHERE challenge_key=?', challengeKey).toArray()[0];
      if (!row) return { ok: false, reason: 'consent_not_initiated' };
      if (row.consumed !== 0) return { ok: false, reason: 'consent_already_consumed' };
      if (row.expires_at <= nowIso) return { ok: false, reason: 'consent_expired' };
      if (!consentNonce || !timingSafeEqual(String(consentNonce), row.nonce)) return { ok: false, reason: 'consent_nonce_mismatch' };
      const upd = this.ctx.storage.sql.exec('UPDATE oauth_consent_challenges SET consumed=1 WHERE challenge_key=? AND consumed=0', challengeKey);
      return upd.rowsWritten === 1 ? { ok: true } : { ok: false, reason: 'consent_already_consumed' };
    });
  }

  checkOAuthAuthorizeRate(bucket, now = Date.now()) {
    // N138: bound unauthenticated authorize GET (CIMD fetch + DO write).
    return this.tx(() => {
      // Peek-then-bump (parity with register): a global-denied request must
      // not burn the per-IP quota.
      const peek = (key, limit) => {
        const rec = this.ctx.storage.sql.exec('SELECT count, window_start FROM oauth_register_attempts WHERE bucket=?', key).toArray()[0];
        if (!rec || (now - rec.window_start) >= OAUTH_REG_WINDOW_MS) return { allowed: true, fresh: true };
        if (rec.count >= limit) return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.window_start + OAUTH_REG_WINDOW_MS - now) / 1000)) };
        return { allowed: true, fresh: false };
      };
      const bump = (key, fresh) => {
        if (fresh) this.ctx.storage.sql.exec('INSERT OR REPLACE INTO oauth_register_attempts (bucket, count, window_start) VALUES (?, 1, ?)', key, now);
        else this.ctx.storage.sql.exec('UPDATE oauth_register_attempts SET count=count+1 WHERE bucket=?', key);
      };
      const ipKey = `authorize:${bucket || 'ip:unknown'}`;
      const perIp = peek(ipKey, 30);
      if (!perIp.allowed) return perIp;
      const global = peek('authorize:__global__', 300);
      if (!global.allowed) return global;
      bump(ipKey, perIp.fresh);
      bump('authorize:__global__', global.fresh);
      return { allowed: true };
    });
  }

  consumeOAuthConsent(challengeKey) {
    this.ctx.storage.sql.exec('UPDATE oauth_consent_challenges SET consumed=1 WHERE challenge_key=?', challengeKey);
    return { ok: true };
  }

  _normalizePinBuckets(buckets) {
    const list = Array.isArray(buckets) ? buckets : [buckets];
    const normalized = [...new Set(list.map(b => String(b || '').trim()).filter(Boolean))];
    return normalized.length ? normalized : ['ip:unknown'];
  }

  checkOAuthPinRateLimit(buckets, now = Date.now()) {
    const keys = this._normalizePinBuckets(buckets);
    return this.tx(() => {
      let maxRetry = 0;
      for (const key of keys) {
        const rec = this.ctx.storage.sql.exec('SELECT locked_until FROM oauth_pin_attempts WHERE bucket=?', key).toArray()[0];
        if (rec && rec.locked_until > now) {
          maxRetry = Math.max(maxRetry, Math.max(1, Math.ceil((rec.locked_until - now) / 1000)));
        }
      }
      return maxRetry > 0 ? { allowed: false, retryAfterSec: maxRetry } : { allowed: true };
    });
  }

  recordOAuthPinFailure(buckets, now = Date.now()) {
    const keys = this._normalizePinBuckets(buckets);
    const bump = (key) => {
      const rec = this.ctx.storage.sql.exec('SELECT failures, first_failure_at, locked_until FROM oauth_pin_attempts WHERE bucket=?', key).toArray()[0];
      const expired = !rec || (now - rec.first_failure_at) >= OAUTH_PIN_WINDOW_MS;
      const failures = expired ? 1 : rec.failures + 1;
      const firstFailureAt = expired ? now : rec.first_failure_at;
      let lockedUntil = (!expired && rec.locked_until > now) ? rec.locked_until : 0;
      const globalScale = key === 'global:owner_pin' ? 3 : 1;
      const t1 = 5 * globalScale;
      const t2 = 8 * globalScale;
      const t3 = 10 * globalScale;
      if (failures >= t3) lockedUntil = Math.max(lockedUntil, now + 900_000);
      else if (failures >= t2) lockedUntil = Math.max(lockedUntil, now + 300_000);
      else if (failures >= t1) lockedUntil = Math.max(lockedUntil, now + 60_000);
      this.ctx.storage.sql.exec('INSERT OR REPLACE INTO oauth_pin_attempts (bucket, failures, first_failure_at, locked_until) VALUES (?, ?, ?, ?)', key, failures, firstFailureAt, lockedUntil);
    };
    this.tx(() => {
      for (const key of keys) bump(key);
    });
  }

  clearOAuthPinFailures(buckets) {
    const keys = this._normalizePinBuckets(buckets);
    this.tx(() => {
      for (const key of keys) {
        this.ctx.storage.sql.exec('DELETE FROM oauth_pin_attempts WHERE bucket=?', key);
      }
    });
  }

  resetOAuthPinFailures(buckets) {
    return this.clearOAuthPinFailures(buckets);
  }

  consumeOAuthJti({ jti, clientId, expiresAt }) {
    const now = Date.now();
    return this.tx(() => {
      this.ctx.storage.sql.exec('DELETE FROM oauth_used_jtis WHERE expires_at <= ?', now);
      const res = this.ctx.storage.sql.exec('INSERT INTO oauth_used_jtis (client_id, jti, expires_at) VALUES (?, ?, ?) ON CONFLICT (client_id, jti) DO NOTHING', clientId, jti, expiresAt);
      return { ok: res.rowsWritten === 1 };
    });
  }

  createOAuthCode({ code, clientId, redirectUri, codeChallenge, codeChallengeMethod = 'S256', scope, audience = '', expiresAt }) {
    const nowIso = new Date().toISOString();
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, code_challenge_method, scope, audience, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      code, clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, audience, expiresAt,
    );
    this.ctx.storage.sql.exec('UPDATE oauth_clients SET last_used_at=? WHERE client_id=?', nowIso, clientId);
    return { ok: true };
  }

  consumeOAuthCode({ code, clientId, redirectUri, computedChallenge }) {
    const nowIso = new Date().toISOString();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT code, client_id, redirect_uri, code_challenge, scope, audience, expires_at, used FROM oauth_codes WHERE code=?', code).toArray()[0];
      if (!row || row.used !== 0) return { ok: false, reason: 'Authorization code already used or invalid' };
      if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return { ok: false, reason: 'Client or redirect_uri mismatch' };
      if (row.expires_at <= nowIso) return { ok: false, reason: 'Authorization code expired' };
      if (!timingSafeEqual(String(row.code_challenge ?? ''), String(computedChallenge ?? ''))) return { ok: false, reason: 'PKCE verification failed' };
      this.ctx.storage.sql.exec('UPDATE oauth_codes SET used = 1 WHERE code=?', code);
      return { ok: true, scope: row.scope, audience: row.audience };
    });
  }

  storeOAuthToken({ tokenHash, clientId, scope, audience = '', expiresAt, refreshTokenHash = null, refreshExpiresAt = null, familyId = null }) {
    const createdAt = new Date().toISOString();
    const fid = familyId || crypto.randomUUID();
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_tokens (token_hash, client_id, scope, audience, expires_at, revoked, family_id, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
      tokenHash, clientId, scope, audience, expiresAt, fid, createdAt,
    );
    if (refreshTokenHash && refreshExpiresAt) this.ctx.storage.sql.exec(
      'INSERT INTO oauth_refresh_tokens (token_hash, client_id, scope, audience, expires_at, consumed, family_id, revoked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)',
      refreshTokenHash, clientId, scope, audience, refreshExpiresAt, fid, createdAt,
    );
    return { ok: true, family_id: fid };
  }

  rotateOAuthRefreshToken({ refreshTokenHash, newAccessTokenHash, newRefreshTokenHash, clientId, audience = null, accessExpiresAt, refreshExpiresAt, requestedScope = null }) {
    const nowIso = new Date().toISOString();
    const createdAt = nowIso;
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT client_id, scope, audience, expires_at, consumed, family_id, revoked FROM oauth_refresh_tokens WHERE token_hash=?', refreshTokenHash).toArray()[0];
      if (!row) return { ok: false };
      if (row.consumed !== 0 || row.revoked !== 0) {
        if (row.family_id) {
          this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET revoked=1, consumed=1 WHERE family_id=?', row.family_id);
          this.ctx.storage.sql.exec('UPDATE oauth_tokens SET revoked=1 WHERE family_id=?', row.family_id);
          this.recordHopTelemetry(null, 'oauth_refresh_replay_revoked', { agent: row.client_id, status: 'revoked', source: 'oauth', extra: { family_id: row.family_id } });
        }
        return { ok: false, family_revoked: Boolean(row.family_id) };
      }
      if (row.expires_at <= nowIso || row.client_id !== clientId || (row.audience && audience !== undefined && audience !== row.audience)) return { ok: false };
      // SEC-06 / N138: validate scope narrowing BEFORE consuming so invalid_scope never burns the token.
      let effectiveScope = row.scope;
      if (requestedScope) {
        const granted = new Set(String(row.scope).split(/\s+/).filter(Boolean));
        const wanted = [...new Set(String(requestedScope).split(/\s+/).filter(Boolean))];
        if (!wanted.length || wanted.some(x => !granted.has(x))) return { ok: false, reason: 'invalid_scope' };
        effectiveScope = wanted.join(' ');
      }
      const updated = this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET consumed=1 WHERE token_hash=? AND consumed=0 AND revoked=0', refreshTokenHash);
      if (updated.rowsWritten !== 1) return { ok: false };
      const fid = row.family_id || crypto.randomUUID();
      this.ctx.storage.sql.exec('INSERT INTO oauth_tokens (token_hash, client_id, scope, audience, expires_at, revoked, family_id, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)', newAccessTokenHash, row.client_id, effectiveScope, row.audience, accessExpiresAt, fid, createdAt);
      this.ctx.storage.sql.exec('INSERT INTO oauth_refresh_tokens (token_hash, client_id, scope, audience, expires_at, consumed, family_id, revoked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)', newRefreshTokenHash, row.client_id, effectiveScope, row.audience, refreshExpiresAt, fid, createdAt);
      return { ok: true, scope: effectiveScope, audience: row.audience, family_id: fid };
    });
  }

  getOAuthTokenClient({ tokenHash, tokenTypeHint = null }) {
    const tables = tokenTypeHint === 'refresh_token'
      ? ['oauth_refresh_tokens', 'oauth_tokens']
      : ['oauth_tokens', 'oauth_refresh_tokens'];
    for (const table of tables) {
      const row = this.ctx.storage.sql.exec(`SELECT client_id FROM ${table} WHERE token_hash=?`, tokenHash).toArray()[0];
      if (row) return row.client_id;
    }
    return null;
  }

  revokeOAuthToken({ tokenHash, tokenTypeHint = null }) {
    return this.tx(() => {
      const revokeAccess = () => {
        const row = this.ctx.storage.sql.exec('SELECT token_hash FROM oauth_tokens WHERE token_hash=?', tokenHash).toArray()[0];
        if (!row) return { matched: false, count: 0 };
        const res = this.ctx.storage.sql.exec('UPDATE oauth_tokens SET revoked=1 WHERE token_hash=? AND revoked=0', tokenHash);
        return { matched: true, count: res.rowsWritten };
      };
      const revokeRefresh = () => {
        const row = this.ctx.storage.sql.exec('SELECT family_id, client_id FROM oauth_refresh_tokens WHERE token_hash=?', tokenHash).toArray()[0];
        if (!row) return { matched: false, count: 0 };
        let count = 0;
        if (row.family_id) {
          count += this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET revoked=1, consumed=1 WHERE family_id=?', row.family_id).rowsWritten;
          count += this.ctx.storage.sql.exec('UPDATE oauth_tokens SET revoked=1 WHERE family_id=?', row.family_id).rowsWritten;
        } else {
          count += this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET revoked=1, consumed=1 WHERE token_hash=?', tokenHash).rowsWritten;
        }
        return { matched: true, count };
      };
      let revokedCount = 0;
      if (tokenTypeHint === 'refresh_token') {
        const r = revokeRefresh();
        revokedCount += r.count;
        if (!r.matched) revokedCount += revokeAccess().count;
      } else if (tokenTypeHint === 'access_token') {
        const a = revokeAccess();
        revokedCount += a.count;
        if (!a.matched) revokedCount += revokeRefresh().count;
      } else {
        revokedCount += revokeAccess().count;
        revokedCount += revokeRefresh().count;
      }
      if (revokedCount > 0) {
        this.recordHopTelemetry(null, 'oauth_token_revoked', { agent: 'oauth', status: 'revoked', source: 'oauth', extra: { token_type_hint: tokenTypeHint, count: revokedCount } });
      }
      return { ok: true, revoked: revokedCount > 0 };
    });
  }

  verifyOAuthToken(tokenHash) {
    const nowIso = new Date().toISOString();
    const row = this.ctx.storage.sql.exec('SELECT client_id, scope, audience, expires_at, revoked FROM oauth_tokens WHERE token_hash=?', tokenHash).toArray()[0];
    if (!row || row.revoked !== 0 || row.expires_at <= nowIso) return { valid: false };
    return { valid: true, client_id: row.client_id, scope: row.scope, audience: row.audience };
  }

  async alarm() {
    const now = Date.now();
    this.tx(() => {
      pruneOAuthStorage(this.ctx.storage.sql, now, new Date(now).toISOString());
      this._oauthAuditRowCount = null;
    });
    await this.ctx.storage.setAlarm?.(now + MAINTENANCE_ALARM_MS);
  }
}

export class BridgeState extends OAuthState {
  constructor(ctx, env) {
    super(ctx, env);
    this._admission = createAdmissionController();
    this._lastTrace = null;
    this.sensitiveValues = Object.entries(this.env)
      .filter(([name, value]) => /SECRET|TOKEN|API_KEY|DISPATCH_KEY|PIN|PRIVATE_JWK/i.test(name) && typeof value === 'string')
      .map(([, value]) => value);
    if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof WebSocketRequestResponsePair !== 'undefined') {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
    // Migrations: strict numeric order, applied once per stamp.
    // Re-running eight DDL files on every cold start burned rows
    // written/read for zero effect; the stamp in bridge_meta makes
    // reconstruction a single indexed read. A crash before stamping
    // re-runs the files, which stay idempotent (IF NOT EXISTS /
    // INSERT OR IGNORE / SELECT 1 marker). Column guards below still
    // run every construction (SQLite has no ADD COLUMN IF NOT EXISTS).
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS bridge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const appliedStamp = this.ctx.storage.sql.exec('SELECT value FROM bridge_meta WHERE key=?', 'migrations_applied').toArray()[0]?.value;
    if (appliedStamp !== MIGRATION_STAMP) {
      for (const sql of MIGRATION_SQL) this.ctx.storage.sql.exec(sql);
      this.ctx.storage.sql.exec('INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'migrations_applied', MIGRATION_STAMP);
    }
    const streamEpoch = crypto.randomUUID();
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO bridge_meta(key, value) VALUES (?, ?)', 'stream_epoch', streamEpoch);
    this.getStreamEpoch = () => this.ctx.storage.sql.exec('SELECT value FROM bridge_meta WHERE key=?', 'stream_epoch').toArray()[0]?.value || streamEpoch;
    const ctorStamp = this.ctx.storage.sql.exec('SELECT value FROM bridge_meta WHERE key=?', 'ctor_schema_stamp').toArray()[0]?.value;
    if (ctorStamp !== CTOR_SCHEMA_STAMP) {
    const telegramColumns = this.ctx.storage.sql.exec('PRAGMA table_info(telegram_users)').toArray();
    const hasTelegramColumn = name => telegramColumns.some(column => column.name === name);
    if (!hasTelegramColumn('display_name')) this.ctx.storage.sql.exec('ALTER TABLE telegram_users ADD COLUMN display_name TEXT');
    if (!hasTelegramColumn('telegram_number')) this.ctx.storage.sql.exec('ALTER TABLE telegram_users ADD COLUMN telegram_number TEXT');
    if (!hasTelegramColumn('phone_number')) this.ctx.storage.sql.exec('ALTER TABLE telegram_users ADD COLUMN phone_number TEXT');
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (idempotency_key TEXT PRIMARY KEY, payload_json TEXT NOT NULL, decision_json TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_providers (provider TEXT PRIMARY KEY, daily_cap INTEGER NOT NULL, max_inflight INTEGER NOT NULL, inflight INTEGER NOT NULL DEFAULT 0, cooldown_until INTEGER NOT NULL DEFAULT 0);
      INSERT OR IGNORE INTO email_providers(provider,daily_cap,max_inflight) VALUES ('gmail',350,10),('outlook',150,3);
      CREATE TABLE IF NOT EXISTS email_send_log (id TEXT PRIMARY KEY, provider TEXT NOT NULL, sent_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS email_leases (lease_id TEXT PRIMARY KEY, provider TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hitl_approvals (approval_id TEXT PRIMARY KEY, job_key TEXT NOT NULL, action TEXT NOT NULL, channel TEXT NOT NULL, message_ts TEXT, status TEXT NOT NULL DEFAULT 'PENDING', decided_by TEXT, created_at INTEGER NOT NULL, decided_at INTEGER);
      CREATE TABLE IF NOT EXISTS bridge_metrics (name TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS consensus_sessions (session_id TEXT PRIMARY KEY, question TEXT NOT NULL, reply_target TEXT, status TEXT NOT NULL DEFAULT 'round1', muse_vote_json TEXT, instinct_vote_json TEXT, muse_round1_json TEXT, instinct_round1_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notion_verification (id INTEGER PRIMARY KEY CHECK (id=1), token TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scheduled_timers (kind TEXT NOT NULL, timer_key TEXT NOT NULL, due_ms INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, timer_key));
      CREATE INDEX IF NOT EXISTS idx_scheduled_timers_due_ms ON scheduled_timers (due_ms);
      INSERT OR IGNORE INTO bridge_metrics(name, value) VALUES ('audit_total_ever', 0);
      UPDATE bridge_metrics SET value = MAX(value, COALESCE((SELECT MAX(seq) FROM audit_events), 0)) WHERE name='audit_total_ever' AND value < COALESCE((SELECT MAX(seq) FROM audit_events), 0);
    `);
    const consensusCols = this.ctx.storage.sql.exec('PRAGMA table_info(consensus_sessions)').toArray();
    if (!consensusCols.some(c => c.name === 'participants_json')) this.ctx.storage.sql.exec('ALTER TABLE consensus_sessions ADD COLUMN participants_json TEXT');
    if (!consensusCols.some(c => c.name === 'votes_json')) this.ctx.storage.sql.exec('ALTER TABLE consensus_sessions ADD COLUMN votes_json TEXT');
    if (!consensusCols.some(c => c.name === 'round1_votes_json')) this.ctx.storage.sql.exec('ALTER TABLE consensus_sessions ADD COLUMN round1_votes_json TEXT');
    const columns = this.ctx.storage.sql.exec('PRAGMA table_info(jobs)').toArray();
    const hasColumn = name => columns.some(column => column.name === name);
    if (!hasColumn('result_json')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN result_json TEXT');
    if (!hasColumn('exit_code')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN exit_code INTEGER');
    if (!hasColumn('provider')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN provider TEXT');
    if (!hasColumn('lease_until')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_until INTEGER');
    if (!hasColumn('lease_token')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_token INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn('lease_generation')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn('legacy_fence_mode')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN legacy_fence_mode INTEGER NOT NULL DEFAULT 1');
    if (!hasColumn('target_agent')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN target_agent TEXT');
    if (!hasColumn('reply_target')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN reply_target TEXT');
    if (!hasColumn('correlation_id')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN correlation_id TEXT');
    if (!hasColumn('execution_plane')) this.ctx.storage.sql.exec("ALTER TABLE jobs ADD COLUMN execution_plane TEXT DEFAULT 'local-daemon'");
    if (!hasColumn('error_details')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN error_details TEXT');
    if (!hasColumn('heartbeat_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN heartbeat_at INTEGER');
    if (!hasColumn('handoff_expires_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN handoff_expires_at INTEGER');
    if (!hasColumn('created_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN created_at INTEGER');
    if (!hasColumn('offline_deadline_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN offline_deadline_at INTEGER');
    if (!hasColumn('offline_notice_attempts')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN offline_notice_attempts INTEGER NOT NULL DEFAULT 0');
    if (!hasColumn('offline_notice_sent_at')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN offline_notice_sent_at INTEGER');
    if (!hasColumn('last_error_code')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN last_error_code TEXT');
    if (!hasColumn('attempts_summary')) this.ctx.storage.sql.exec('ALTER TABLE jobs ADD COLUMN attempts_summary TEXT');
    this.ctx.storage.sql.exec("UPDATE jobs SET offline_deadline_at=COALESCE(created_at,updated_at)+? WHERE status IN ('queued','retry_wait') AND reply_target LIKE 'telegram:%' AND offline_deadline_at IS NULL", TELEGRAM_OFFLINE_DEADLINE_MS);
    const hitlColumns = this.ctx.storage.sql.exec('PRAGMA table_info(hitl_approvals)').toArray();
    const hasHitlCol = name => hitlColumns.some(c => c.name === name);
    if (!hasHitlCol('task_hash')) this.ctx.storage.sql.exec('ALTER TABLE hitl_approvals ADD COLUMN task_hash TEXT');
    if (!hasHitlCol('expected_actor')) this.ctx.storage.sql.exec('ALTER TABLE hitl_approvals ADD COLUMN expected_actor TEXT');
    if (!hasHitlCol('expires_at')) this.ctx.storage.sql.exec('ALTER TABLE hitl_approvals ADD COLUMN expires_at INTEGER');
    if (!hasHitlCol('consumed')) this.ctx.storage.sql.exec('ALTER TABLE hitl_approvals ADD COLUMN consumed INTEGER NOT NULL DEFAULT 0');
    if (!hasHitlCol('consumed_at')) this.ctx.storage.sql.exec('ALTER TABLE hitl_approvals ADD COLUMN consumed_at INTEGER');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_claim ON jobs (status, next_run_at, updated_at, idempotency_key)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_lease ON jobs (status, lease_until)');
    // Rows-read quota guard: reconcileAlarm's MIN() candidates must be
    // index lookups, not full jobs scans on every alarm.
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_target_status_handoff ON jobs (target_agent, status, handoff_expires_at)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_status_offline ON jobs (status, offline_deadline_at)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_status_plane_updated ON jobs (status, execution_plane, updated_at)');
    // Instinct rows-read audit 2026-12-12: status() email join,
    // earliestNotice MIN, and prune DELETEs must be index range scans.
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS email_send_log_provider_sent ON email_send_log (provider, sent_at)');
    // Track-B round3 quota: DROP INDEX DDL on every construction is
    // the same cold-start write class as trigger recreation; drop
    // the unused index only when it actually exists (once).
    if (this.ctx.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='jobs_blocked_notice'").toArray().length) {
      this.ctx.storage.sql.exec('DROP INDEX jobs_blocked_notice');
    }
    // EXPLAIN audit (ExecB): claimNextJob's OR-status select was a
    // full jobs SCAN + temp B-tree on every daemon poll. The wider
    // (status, updated_at, idempotency_key) index serves claim order
    // and prune's (status, updated_at) range; drop the narrower
    // predecessor once, only when it exists (cold-start write class).
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS jobs_status_updated_key ON jobs (status, updated_at, idempotency_key)');
    if (this.ctx.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='jobs_status_updated'").toArray().length) {
      this.ctx.storage.sql.exec('DROP INDEX jobs_status_updated');
    }
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS inbound_events_received ON inbound_events (received_at)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS slack_inbox_received ON slack_inbox (received_at)');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS email_leases_exp ON email_leases (expires_at, provider)');
    // EXPLAIN audit (ExecB): listAudits(eventType) COUNT + page were
    // full audit_events scans; (event_type, seq) makes both index
    // range scans. One extra index write per audit insert is the
    // accepted tradeoff vs a <=1000-row scan per filtered poll.
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS idx_audit_event_seq ON audit_events (event_type, seq)');
    // Audit hash-chain columns (resilience wave): tamper-evident
    // retained window; PRAGMA-guarded one-time ADD COLUMN, legacy
    // rows keep NULL hashes (legacy prefix on verify). No index on
    // the hash columns: chain reads are PK-ordered, and an index
    // would add a rows-written per audit insert for no reader.
    const auditCols = this.ctx.storage.sql.exec('PRAGMA table_info(audit_events)').toArray();
    if (!auditCols.some(c => c.name === 'prev_hash')) this.ctx.storage.sql.exec('ALTER TABLE audit_events ADD COLUMN prev_hash TEXT');
    if (!auditCols.some(c => c.name === 'entry_hash')) this.ctx.storage.sql.exec('ALTER TABLE audit_events ADD COLUMN entry_hash TEXT');
    this.ctx.storage.sql.exec(AUDIT_CHECKPOINTS_DDL);
    // Circuit-breaker streak for provider_health (escalating mesh
    // cooldown); cumulative success/error counts cannot express it.
    const providerHealthCols = this.ctx.storage.sql.exec('PRAGMA table_info(provider_health)').toArray();
    if (!providerHealthCols.some(c => c.name === 'consecutive_failures')) this.ctx.storage.sql.exec('ALTER TABLE provider_health ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0');
    // N141: digest retry backoff columns + index for digest MIN.
    const profileCols = this.ctx.storage.sql.exec('PRAGMA table_info(client_profiles)').toArray();
    if (!profileCols.some(c => c.name === 'digest_next_attempt_at')) this.ctx.storage.sql.exec('ALTER TABLE client_profiles ADD COLUMN digest_next_attempt_at INTEGER');
    if (!profileCols.some(c => c.name === 'digest_failures')) this.ctx.storage.sql.exec('ALTER TABLE client_profiles ADD COLUMN digest_failures INTEGER NOT NULL DEFAULT 0');
    this.ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS client_profiles_digest ON client_profiles (digest_enabled, last_digest_at, digest_next_attempt_at)');
    // Track-C round2 quota: recreating the trigger on every DO
    // construction is a rows-written cost per cold start. Recreate
    // only when the stored definition lacks the round2 marker
    // pattern (first construction after deploy, or fresh DB).
    const triggerSql = this.ctx.storage.sql.exec(
      "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_no_false_success_update'",
    ).toArray()[0]?.sql || '';
    // Round12 marker: recreate once for system_ok json_tree parity
    // (marker rotated json_tree -> 'system_ok' so existing DBs pick it up).
    // round12 marker rotated system_ok -> pipeline_ok
    if (!triggerSql.includes(FALSE_SUCCESS_TRIGGER_MARKER)) this.ctx.storage.sql.exec(FALSE_SUCCESS_TRIGGER_SQL);
    this.ctx.storage.sql.exec('INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', 'ctor_schema_stamp', CTOR_SCHEMA_STAMP);
    } // end ctor DDL stamp gate
    // Runtime reconciles stay outside the stamp gate (cheap, idempotent):
    // audit_total_ever floor vs MAX(seq), legacy index drop.
    this.ctx.storage.sql.exec(`INSERT OR IGNORE INTO bridge_metrics(name, value) VALUES ('audit_total_ever', 0);
      UPDATE bridge_metrics SET value = MAX(value, COALESCE((SELECT MAX(seq) FROM audit_events), 0)) WHERE name='audit_total_ever' AND value < COALESCE((SELECT MAX(seq) FROM audit_events), 0);`);
    if (this.ctx.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='jobs_blocked_notice'").toArray().length) {
      this.ctx.storage.sql.exec('DROP INDEX jobs_blocked_notice');
    }
    // DOT-3 named scopes: attribute SQL by entry point without
    // touching method bodies. Innermost scope wins for nesting
    // (e.g. recordHopTelemetry inside claimNextJob).
    this._quotaMeter?.wrapMethods(this, [
      'status', 'claimNextJob', 'completeJob', 'failJob', 'pruneExpired',
      'listAudits', 'recordHopTelemetry', 'reconcileAlarm', 'alarm',
      'routeEmail', 'releaseEmail', 'enqueue', 'jobStatus', 'listJobs', 'recordTelegramUserActivity',
      'dispatchEvent', 'completeHandoffJob', 'resumeCloudJobs', 'sweepExpiredLeases',
      'recordConversationTurn', 'postLiveChat', 'claimMeshDuty', 'meshEnvelopesFor',
    ]);
    const startupNow = Date.now();
    this.tx(() => this.sweepExpiredLeases(startupNow));
    this.ctx.waitUntil?.(this.scheduleMaintenance(startupNow).catch(() => {}));
    if (this.controlMode() === 'RUNNING') this.ctx.waitUntil?.(this.resumeCloudJobs(startupNow).catch(() => {}));
  }

  recordTelegramUserActivity(activity = {}) {
    const userId = String(activity.user_id ?? '').slice(0, 128);
    const chatId = String(activity.chat_id ?? '').slice(0, 128);
    if (!userId || !chatId) throw new Error('telegram user_id and chat_id are required');
    const now = Number.isFinite(activity.timestamp) ? Math.trunc(activity.timestamp) : Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const mediaType = ['text', 'photo', 'voice', 'audio', 'video', 'video_note', 'document', 'sticker'].includes(activity.media_type) ? activity.media_type : 'text';
    const handleMasked = typeof activity.handle_masked === 'string' ? activity.handle_masked.slice(0, 64) : 'unknown';
    const telegramNumber = String(activity.telegram_number ?? userId).slice(0, 128);
    const displayName = String(activity.display_name ?? '').trim().slice(0, 160) || (activity.username ? `@${String(activity.username).replace(/^@/, '').slice(0, 64)}` : telegramNumber);
    const phoneNumber = typeof activity.phone_number === 'string' && activity.phone_number.trim() ? activity.phone_number.trim().slice(0, 64) : null;
    const text = String(activity.text ?? '').slice(0, 12000);
    const topicSafeText = scrubSensitiveUserContext(text).replace(/\[(?:EMAIL|PHONE)_\d+\]|\[REDACTED\]/g, ' ');
    const categories = classifyLifeCategories(text, mediaType);
    // N140: cap topics per message (top-8 by score) — each topic costs
    // writes in two interest tables; a 12k-char message must not mint
    // unbounded rows-written.
    const topics = extractPersonalizationInterests(topicSafeText).map(item => ({
      ...item,
      category: item.category && item.category !== 'general' ? item.category : (categories[0] ?? 'General'),
    })).sort((a, b) => Number(b.score || 0) - Number(a.score || 0)).slice(0, 8);
    const eventId = String(activity.event_id ?? `tg-${userId}-${chatId}-${now}`).slice(0, 160);
    const activityResult = this.tx(() => {
      const existing = this.ctx.storage.sql.exec('SELECT * FROM telegram_users WHERE user_id=? AND chat_id=?', userId, chatId).toArray()[0];
      // dot quota follow-up: snapshot digest eligibility BEFORE this
      // activity writes, in one PK lookup, so the alarm is re-evaluated
      // only on a meaningful transition (below) instead of running the
      // full reconcileAlarm MIN() sweep on every Telegram message.
      // Eligibility mirrors reconcileAlarm/processClientAlarms exactly:
      // profile digest_enabled=1 AND telegram_users row AND a recent
      // (90d) interest. Activity never writes digest_enabled/cadence/
      // last_digest_at/digest_next_attempt_at, so the deadline can only
      // move when eligibility itself flips (or is already overdue).
      const digestBefore = this.ctx.storage.sql.exec(
        `SELECT p.digest_enabled AS digest_enabled, p.digest_cadence_hours AS digest_cadence_hours,
                p.last_digest_at AS last_digest_at, p.digest_next_attempt_at AS digest_next_attempt_at,
                EXISTS(SELECT 1 FROM telegram_user_interests i
                       WHERE i.user_id=p.user_id AND i.chat_id=p.chat_id AND i.last_seen_at>=?) AS recent_interest
         FROM client_profiles p WHERE p.user_id=? AND p.chat_id=?`,
        now - 90 * 24 * 60 * 60 * 1000, userId, chatId,
      ).toArray()[0] ?? null;
      const eligibleBefore = Boolean(existing && digestBefore
        && Number(digestBefore.digest_enabled) === 1 && Number(digestBefore.recent_interest) === 1);
      const newDay = !existing || existing.last_active_day !== day;
      const activeDays = Number(existing?.active_days_count ?? 0) + (newDay ? 1 : 0);
      const streak = newDay && existing?.last_active_day === new Date(now - 86400000).toISOString().slice(0, 10)
        ? Number(existing.streak_days ?? 0) + 1
        : newDay ? 1 : Number(existing?.streak_days ?? 0);
      const messageCount = Number(existing?.message_count ?? 0) + 1;
      const formats = safeJsonParse(existing?.preferred_formats_json, {});
      formats[mediaType] = Number(formats[mediaType] ?? 0) + 1;
      const user = { last_seen_at: now, active_days_count: activeDays, streak_days: streak, message_count: messageCount };
      const activityStatus = classifyCadencePersonalization(user, now);
      this.ctx.storage.sql.exec(
        `INSERT INTO telegram_users(user_id,chat_id,handle_masked,first_seen_at,last_seen_at,message_count,active_days_count,last_active_day,streak_days,activity_status,preferred_formats_json,updated_at,display_name,telegram_number,phone_number)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET handle_masked=excluded.handle_masked,last_seen_at=excluded.last_seen_at,message_count=excluded.message_count,active_days_count=excluded.active_days_count,last_active_day=excluded.last_active_day,streak_days=excluded.streak_days,activity_status=excluded.activity_status,preferred_formats_json=excluded.preferred_formats_json,updated_at=excluded.updated_at,display_name=excluded.display_name,telegram_number=excluded.telegram_number,phone_number=COALESCE(excluded.phone_number,telegram_users.phone_number)`,
        userId, chatId, handleMasked, existing?.first_seen_at ?? now, now, messageCount, activeDays, day, streak, activityStatus, JSON.stringify(formats), now, displayName, telegramNumber, phoneNumber,
      );
      this.ctx.storage.sql.exec('INSERT OR IGNORE INTO telegram_user_events(id,user_id,chat_id,media_type,topics_json,created_at) VALUES(?,?,?,?,?,?)', eventId, userId, chatId, mediaType, JSON.stringify(topics.map(topic => topic.topic)), now);
      for (const topic of topics) {
        const previous = this.ctx.storage.sql.exec('SELECT score,last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? AND topic=?', userId, chatId, topic.topic).toArray()[0];
        const daysInactive = previous ? Math.max(0, (now - Number(previous.last_seen_at)) / 86400000) : 0;
        const score = decayAndBoostScore({ score: Number(previous?.score ?? 0), daysInactive, boost: topic.score, cap: 5 });
        this.ctx.storage.sql.exec(
          `INSERT INTO telegram_user_interests(user_id,chat_id,topic,category,score,hit_count,last_seen_at) VALUES(?,?,?,?,?,?,?)
           ON CONFLICT(user_id,chat_id,topic) DO UPDATE SET score=excluded.score,hit_count=telegram_user_interests.hit_count+1,last_seen_at=excluded.last_seen_at,category=excluded.category`,
          userId, chatId, topic.topic, topic.category, score, 1, now,
        );
      }
      if (activity.language_code) {
        this.ctx.storage.sql.exec(
          `INSERT INTO user_preferences(channel,user_id,language,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET language=COALESCE(user_preferences.language,excluded.language),updated_at=excluded.updated_at`,
          'telegram', userId, String(activity.language_code).slice(0, 16), new Date(now).toISOString(),
        );
      }
      this.recordCrossChannelActivity({ channel: 'telegram', source: 'telegram', user_id: userId, text, topics, language_code: activity.language_code }, { inTransaction: true, nowMs: now });
      const profile = this.ctx.storage.sql.exec('SELECT * FROM client_profiles WHERE user_id=? AND chat_id=?', userId, chatId).toArray()[0];
      const recommendation = recommendModelForUser({ ...profile, display_name: displayName, preferred_lang: activity.language ?? activity.language_code }, categories);
      const extractedName = String(activity.preferred_name ?? '').trim().slice(0, 80) || null;
      this.ctx.storage.sql.exec(`INSERT INTO client_profiles(user_id,chat_id,preferred_name,preferred_model,first_use_notified_at,onboarding_stage,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET
        preferred_name=COALESCE(client_profiles.preferred_name,excluded.preferred_name),
        preferred_model=COALESCE(client_profiles.preferred_model,excluded.preferred_model),
        first_use_notified_at=COALESCE(client_profiles.first_use_notified_at,excluded.first_use_notified_at),
        onboarding_stage=CASE WHEN client_profiles.onboarding_stage='new' THEN excluded.onboarding_stage ELSE client_profiles.onboarding_stage END,
        updated_at=excluded.updated_at`, userId, chatId, extractedName, recommendation.model, now, 'active', now);
      const memoryText = sanitizeExtractedMemory(text, 1000);
      if (memoryText && text.length <= 1000 && isExplicitMemoryPreference(memoryText)) { // N140 + C29 Arabic triggers
        const note = createClientMemoryNote({ user_id: userId, chat_id: chatId, content: memoryText, memory_type: 'semantic', created_at: now });
        if (note.content) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO client_memory_notes(id,user_id,chat_id,memory_type,content,content_hash,confidence_score,trust_level,is_verified,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', note.id, note.user_id, note.chat_id, note.memory_type, note.content, note.content_hash, note.confidence_score, note.trust_level, note.is_verified, note.created_at, note.expires_at);
      }
      const trimmedTurn = text.trim();
      const isInternalPlaceholder = !trimmedTurn
        || /^\/(?:start|interests|preferences|recommend|mute)\b/i.test(trimmedTurn)
        || /^\[(?:media|voice|audio|photo|video|document|sticker|internal)\]$/i.test(trimmedTurn);
      if (!isInternalPlaceholder) {
        this.recordConversationTurn({
          id: `${eventId}-user`,
          user_id: userId,
          chat_id: chatId,
          role: 'user',
          content: trimmedTurn,
          provider: 'telegram',
          execution_plane: 'telegram-ingress',
          created_at: now,
        }, { inTransaction: true });
      }
      // After-state: user+profile rows now exist (digest_enabled keeps
      // its stored value, default 1 for a fresh profile); a recent
      // interest exists iff one already did or this message minted one.
      const digestEnabledAfter = digestBefore ? Number(digestBefore.digest_enabled) === 1 : true;
      const eligibleAfter = digestEnabledAfter
        && (topics.length > 0 || Number(digestBefore?.recent_interest ?? 0) === 1);
      const digestDeadline = !eligibleAfter ? null
        : digestBefore?.digest_next_attempt_at != null ? Number(digestBefore.digest_next_attempt_at)
        : digestBefore?.last_digest_at != null
          ? Number(digestBefore.last_digest_at) + Math.max(1, Number(digestBefore.digest_cadence_hours ?? 24)) * 3600000
          : now + CLIENT_ALARMS_INTERVAL_MS;
      return {
        activity_status: activityStatus, message_count: messageCount, active_days_count: activeDays,
        digest_eligible_before: eligibleBefore, digest_eligible_after: eligibleAfter, digest_deadline: digestDeadline,
      };
    });
    // dot quota follow-up: re-arm ONLY on a meaningful transition —
    // ineligible -> eligible (first activity with topics, stale-interest
    // revival, first topic after topic-less messages) — so a newly
    // eligible profile is scheduled immediately (N141), while steady-
    // state activity and digest-off profiles cost zero reconcile scans.
    // An already-eligible profile whose deadline is overdue (alarm
    // consumed without clearing it) re-arms at most once per client-
    // alarms interval per DO instance: bounded, never per-message.
    const transition = !activityResult.digest_eligible_before && activityResult.digest_eligible_after;
    const overdueCoalesce = activityResult.digest_eligible_before && activityResult.digest_eligible_after
      && activityResult.digest_deadline != null && activityResult.digest_deadline <= now
      && now - (this._lastActivityReconcileAt ?? -Infinity) >= CLIENT_ALARMS_INTERVAL_MS;
    if (transition || overdueCoalesce) {
      this._lastActivityReconcileAt = now;
      this.ctx.waitUntil?.(this.scheduleMaintenance(now).catch(() => {}));
    }
    return { ...activityResult, digest_rearm: Boolean(transition || overdueCoalesce) };
  }

  recordConversationTurn(
    { id = null, user_id, chat_id, role, content, provider = null, execution_plane = null, created_at = Date.now() } = {},
    { inTransaction = false } = {},
  ) {
    const userId = String(user_id ?? '').trim().slice(0, 128);
    const chatId = String(chat_id ?? '').trim().slice(0, 128);
    if (!userId || !chatId) return { recorded: false, reason: 'missing_identity' };
    if (role !== 'user' && role !== 'assistant') return { recorded: false, reason: 'invalid_role' };
    const cleanContent = sanitizeConversationContent(content, this.sensitiveValues, 4000);
    if (!cleanContent) return { recorded: false, reason: 'empty_content' };
    const turnId = String(id || crypto.randomUUID()).slice(0, 160);
    const safeProvider = provider ? String(provider).trim().slice(0, 80) : null;
    const safePlane = execution_plane ? String(execution_plane).trim().slice(0, 80) : null;
    const createdAt = Number.isFinite(Number(created_at)) ? Math.trunc(Number(created_at)) : Date.now();
    const apply = () => {
      const inserted = this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO conversation_turns(id,user_id,chat_id,role,content,provider,execution_plane,created_at) VALUES(?,?,?,?,?,?,?,?)',
        turnId, userId, chatId, role, cleanContent, safeProvider, safePlane, createdAt,
      );
      this.ctx.storage.sql.exec(
        `DELETE FROM conversation_turns
         WHERE user_id=? AND chat_id=?
           AND id NOT IN (
             SELECT id FROM conversation_turns
             WHERE user_id=? AND chat_id=?
             ORDER BY created_at DESC, rowid DESC
             LIMIT ?
           )`,
        userId, chatId, userId, chatId, MAX_CONVERSATION_TURNS_PER_CHAT,
      );
      return { recorded: inserted.rowsWritten > 0, id: turnId, user_id: userId, chat_id: chatId, role };
    };
    return inTransaction ? apply() : this.tx(apply);
  }

  getRecentConversationTurns(userId, chatId, limit = 8) {
    const safeUserId = String(userId ?? '').trim().slice(0, 128);
    const safeChatId = String(chatId ?? '').trim().slice(0, 128);
    if (!safeUserId || !safeChatId) return [];
    const safeLimit = clampInt(limit, 8, 1, MAX_CONVERSATION_TURNS_PER_CHAT);
    return this.ctx.storage.sql.exec(
      'SELECT role, content, provider, execution_plane, created_at FROM conversation_turns WHERE user_id=? AND chat_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?',
      safeUserId, safeChatId, safeLimit,
    ).toArray().reverse();
  }

  getCloudExecutionContext({ user_id, chat_id, task = '' } = {}) {
    const userId = String(user_id ?? '').trim().slice(0, 128);
    const chatId = String(chat_id ?? '').trim().slice(0, 128);
    if (!userId || !chatId) return null;
    const now = Date.now();
    const clientProfile = this.ctx.storage.sql.exec(
      'SELECT preferred_name, preferred_model, onboarding_stage, digest_enabled FROM client_profiles WHERE user_id=? AND chat_id=?',
      userId, chatId,
    ).toArray()[0] ?? null;
    const telegramUser = this.ctx.storage.sql.exec(
      'SELECT display_name, activity_status FROM telegram_users WHERE user_id=? AND chat_id=?',
      userId, chatId,
    ).toArray()[0] ?? null;
    const userPref = this.ctx.storage.sql.exec(
      'SELECT language, preferred_format FROM user_preferences WHERE channel=? AND user_id=?',
      'telegram', userId,
    ).toArray()[0] ?? null;
    const interests = this.ctx.storage.sql.exec(
      'SELECT topic, category, score, hit_count FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC, last_seen_at DESC LIMIT 6',
      userId, chatId,
    ).toArray().map(item => ({
      ...item,
      topic: scrubSensitiveUserContext(String(item.topic ?? '')),
    }));
    const rawNotes = this.ctx.storage.sql.exec(
      'SELECT memory_type, content, confidence_score, is_verified, created_at FROM client_memory_notes WHERE user_id=? AND chat_id=? AND (expires_at IS NULL OR expires_at>?) ORDER BY is_verified DESC, created_at DESC, confidence_score DESC LIMIT 24',
      userId, chatId, now,
    ).toArray();
    const memoryNotes = rankMemoryNotes(rawNotes, task, 6)
      .map(note => {
        const clean = scrubSensitiveUserContext(redactSensitiveText(sanitizeExtractedMemory(note.content, 400), this.sensitiveValues, 400).trim());
        return clean ? { ...note, content: clean } : null;
      })
      .filter(Boolean);
    const recentTurns = this.getRecentConversationTurns(userId, chatId, 12).map(turn => ({
      ...turn,
      content: scrubSensitiveUserContext(String(turn.content ?? '')),
    }));
    const profile = (clientProfile || telegramUser || userPref)
      ? {
          user_id: userId,
          chat_id: chatId,
          preferred_name: clientProfile?.preferred_name ? scrubSensitiveUserContext(redactSensitiveText(clientProfile.preferred_name, this.sensitiveValues, 80)) : null,
          display_name: telegramUser?.display_name ? scrubSensitiveUserContext(redactSensitiveText(telegramUser.display_name, this.sensitiveValues, 160)) : null,
          preferred_model: clientProfile?.preferred_model ?? null,
          ...(userPref?.language ? { language: userPref.language } : {}),
          ...(userPref?.preferred_format ? { preferred_format: userPref.preferred_format } : {}),
        }
      : null;
    return {
      profile,
      interests,
      memory_notes: memoryNotes,
      recent_turns: recentTurns,
    };
  }

  recordCrossChannelActivity(activity = {}, { inTransaction = false, nowMs = Date.now() } = {}) {
    const channel = String(activity.channel ?? activity.source ?? 'telegram').toLowerCase().trim();
    const userId = String(activity.user_id ?? '').trim().slice(0, 128);
    if (!userId || !CROSS_CHANNELS.has(channel)) return { recorded: false, reason: 'invalid_user_or_channel' };
    const source = String(activity.source ?? channel).trim().slice(0, 80);
    const sentiment = String(activity.sentiment ?? 'like').trim().slice(0, 24);
    const confidence = Number.isFinite(Number(activity.confidence)) ? Number(activity.confidence) : 0.6;
    const nowIso = new Date(nowMs).toISOString();
    const rawTopics = Array.isArray(activity.topics) && activity.topics.length
      ? activity.topics
      : activity.topic
        ? [{ topic: scrubSensitiveUserContext(String(activity.topic)).trim().toLowerCase().slice(0, 120), category: classifyTopic(String(activity.topic)), score: Number(activity.score || 1) }]
        : extractPersonalizationInterests(scrubSensitiveUserContext(String(activity.text ?? '').slice(0, 12000)).replace(/\[(?:EMAIL|PHONE)_\d+\]|\[REDACTED\]/g, ' '));
    const apply = () => {
      if (activity.language_code) {
        this.ctx.storage.sql.exec(
          `INSERT INTO user_preferences(channel,user_id,language,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET language=COALESCE(user_preferences.language,excluded.language),updated_at=excluded.updated_at`,
          channel, userId, String(activity.language_code).slice(0, 16), nowIso,
        );
      }
      const saved = [];
      for (const item of [...rawTopics].sort((a,b)=>Number(b?.score||0)-Number(a?.score||0)).slice(0, 8)) { // N140 cap
        const topic = String(item?.topic ?? '').trim().toLowerCase().slice(0, 120);
        if (!topic) continue;
        const category = String(item?.category || classifyTopic(topic)).slice(0, 64);
        const existing = this.ctx.storage.sql.exec('SELECT score,last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? AND topic=?', channel, userId, topic).toArray()[0];
        const daysInactive = existing ? Math.max(0, (nowMs - Date.parse(existing.last_seen_at || nowIso)) / 86400000) : 0;
        const score = decayAndBoostScore({ score: Number(existing?.score || 0), daysInactive, boost: Number(item?.score ?? 1), cap: 5 });
        this.ctx.storage.sql.exec(
          `INSERT INTO cross_channel_interests(channel,user_id,topic,category,score,hit_count,confidence,source,sentiment,last_seen_at) VALUES(?,?,?,?,?,1,?,?,?,?)
           ON CONFLICT(channel,user_id,topic) DO UPDATE SET category=excluded.category,score=excluded.score,hit_count=cross_channel_interests.hit_count+1,confidence=excluded.confidence,source=excluded.source,sentiment=excluded.sentiment,last_seen_at=excluded.last_seen_at`,
          channel, userId, topic, category, score, confidence, source, sentiment, nowIso,
        );
        saved.push({ topic, category, score });
      }
      return { recorded: true, channel, user_id: userId, topics: saved };
    };
    return inTransaction ? apply() : this.tx(apply);
  }

  getTelegramUserAnalytics({ activity_status = null, topic = null, limit = 100 } = {}) {
    const safeLimit = clampInt(limit, 100, 1, 500);
    const clauses = [];
    const args = [];
    if (activity_status && ['always_active', 'regular', 'occasional', 'dormant'].includes(activity_status)) { clauses.push('u.activity_status=?'); args.push(activity_status); }
    if (topic) { clauses.push('EXISTS (SELECT 1 FROM telegram_user_interests i WHERE i.user_id=u.user_id AND i.chat_id=u.chat_id AND i.topic=?)'); args.push(String(topic).slice(0, 80).toLowerCase()); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    // N140: limit users BEFORE grouping interests (was grouping all users).
    return this.ctx.storage.sql.exec(
      `SELECT u.user_id,u.chat_id,u.handle_masked,u.display_name,u.telegram_number,u.phone_number,u.first_seen_at,u.last_seen_at,u.message_count,u.active_days_count,u.streak_days,u.activity_status,u.preferred_formats_json,COALESCE(agg.interests_json, '[]') AS interests_json
       FROM (SELECT * FROM telegram_users u ${where} ORDER BY u.last_seen_at DESC LIMIT ?) u
       LEFT JOIN (
         SELECT i.user_id, i.chat_id, json_group_array(json_object('topic', i.topic, 'category', i.category, 'score', i.score, 'hit_count', i.hit_count)) AS interests_json
         FROM telegram_user_interests i
         WHERE (i.user_id, i.chat_id) IN (SELECT user_id, chat_id FROM telegram_users u ${where} ORDER BY u.last_seen_at DESC LIMIT ?)
         GROUP BY i.user_id, i.chat_id
       ) agg ON agg.user_id=u.user_id AND agg.chat_id=u.chat_id
       ORDER BY u.last_seen_at DESC`,
      ...args, safeLimit, ...args, safeLimit,
    ).toArray().map(row => ({ ...row, has_phone: Boolean(row.phone_number), phone_number: maskPhone(row.phone_number), preferred_formats: safeJsonParse(row.preferred_formats_json, {}), interests: safeJsonParse(row.interests_json, []) }));
  }

  getTelegramUserProfile(userId) {
    const row = this.ctx.storage.sql.exec(`SELECT user_id,chat_id,handle_masked,display_name,telegram_number,phone_number,first_seen_at,last_seen_at,message_count,active_days_count,streak_days,activity_status,preferred_formats_json FROM telegram_users WHERE user_id=? ORDER BY last_seen_at DESC LIMIT 1`, String(userId).slice(0, 128)).toArray()[0];
    if (!row) return null;
    const interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count,last_seen_at FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC LIMIT 100', row.user_id, row.chat_id).toArray();
    return { ...row, has_phone: Boolean(row.phone_number), phone_number: maskPhone(row.phone_number), preferred_formats: safeJsonParse(row.preferred_formats_json, {}), interests };
  }

  getPersonalAnalyticsReport(userId, chatId, options = {}) {
    if (String(userId) !== String(chatId)) return null;
    const profile = this.ctx.storage.sql.exec('SELECT user_id,chat_id,display_name,first_seen_at,last_seen_at,message_count,active_days_count,streak_days,activity_status,preferred_formats_json FROM telegram_users WHERE user_id=? AND chat_id=? LIMIT 1', String(userId), String(chatId)).toArray()[0];
    if (!profile) return null;
    profile.interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC LIMIT 100', String(userId), String(chatId)).toArray();
    const since = Date.now() - 7 * 86_400_000;
    const events = this.ctx.storage.sql.exec('SELECT created_at,media_type FROM telegram_user_events WHERE user_id=? AND chat_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 500', String(userId), String(chatId), since).toArray();
    const health = this.getProviderHealthMap();
    const availableRoutes = Object.fromEntries(Object.entries(options.availableRoutes || {}).map(([route, available]) => [route, available === true && Number(health?.[route]?.cooldown_until || 0) <= Date.now()]));
    return renderPersonalAnalyticsReport(profile, events, { ...options, availableRoutes });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const authHeader = request.headers.get('authorization') || '';
    // N110 + scoped tokens: DO internal auth accepts ONLY the
    // internal-do purpose token (legacy shared secret until
    // BRIDGE_INTERNAL_DO_TOKEN is issued; never under
    // SCOPED_TOKENS_STRICT=1), never master/daemon tokens.
    const internalAuth = verifyBearerPurpose(this.env, 'internal-do', authHeader).authorized;
    if (['/chat/sync', '/provider-health', '/clients/profile', '/clients/plans', '/analytics/report', '/mesh/envelope', '/mesh/digest', '/mesh/anti-entropy', '/mesh/claim', '/mesh/status'].includes(url.pathname)) {
      if (!internalAuth) return new Response('Unauthorized', { status: 401 });
      const readJsonBody = async () => { try { return JSON.parse(await readBoundedTextBody(request, 32768) || '{}'); } catch { return {}; } }; // round5/6 defense-in-depth cap
      if (url.pathname === '/chat/sync') {
        if (request.method === 'GET') return Response.json(this.getLiveChat({ since_seq: url.searchParams.get('since_seq'), limit: url.searchParams.get('limit'), mode: url.searchParams.get('mode') }));
        if (request.method === 'POST') return Response.json(this.postLiveChat(await readJsonBody()));
      }
      if (url.pathname.startsWith('/mesh/')) {
        // Decentralized mesh consensus: internal-auth (above) AND
        // exact-'1' gate; default-off returns 403 and stores nothing.
        if (!isMeshConsensusEnabled(this.env)) return Response.json({ error: 'mesh_consensus_disabled', ...meshConsensusStatus(this.env) }, { status: 403 });
        if (url.pathname === '/mesh/status' && request.method === 'GET') return Response.json(meshConsensusStatus(this.env));
        if (url.pathname === '/mesh/digest' && request.method === 'GET') return Response.json(await this.meshDigestState(url.searchParams.get('correlation_id')));
        if (url.pathname === '/mesh/envelope' && request.method === 'POST') {
          const result = await this.ingestMeshEnvelope(await readJsonBody());
          return Response.json(result, { status: result.ok ? 200 : 400 });
        }
        if (url.pathname === '/mesh/anti-entropy' && request.method === 'POST') return Response.json(await this.meshAntiEntropy(await readJsonBody()));
        if (url.pathname === '/mesh/claim' && request.method === 'POST') return Response.json(this.claimMeshDuty(await readJsonBody()));
        return new Response('Method not allowed', { status: 405 });
      }
      if (url.pathname === '/provider-health') {
        if (request.method === 'GET') return Response.json(this.getProviderHealthMap());
        if (request.method === 'POST') return Response.json(this.recordProviderHealth(await readJsonBody()));
      }
      if (url.pathname === '/clients/profile') {
        if (request.method === 'GET') return Response.json(this.getClientProfile(url.searchParams.get('user_id'), url.searchParams.get('chat_id')) ?? {});
        if (request.method === 'POST') {
          try {
            return Response.json(this.upsertClientProfile(await readJsonBody()));
          } catch (err) {
            return Response.json({ error: err?.message || 'invalid_client_profile' }, { status: 400 });
          }
        }
      }
      if (url.pathname === '/clients/plans') {
        if (request.method === 'GET') {
          return Response.json({
            plans: this.listClientPlans({
              user_id: url.searchParams.get('user_id'),
              chat_id: url.searchParams.get('chat_id'),
              status: url.searchParams.get('status'),
              limit: url.searchParams.get('limit'),
            }),
          });
        }
        if (request.method === 'POST') {
          try {
            return Response.json(this.addClientPlan(await readJsonBody()), { status: 201 });
          } catch (err) {
            return Response.json({ error: err?.message || 'invalid_client_plan' }, { status: 400 });
          }
        }
      }
      if (url.pathname === '/analytics/report' && request.method === 'GET') {
        const format = String(url.searchParams.get('format') || 'json').toLowerCase();
        const report = this.getAnalyticsReport({
          activity_status: url.searchParams.get('activity_status'),
          topic: url.searchParams.get('topic'),
          limit: url.searchParams.get('limit'),
          user_id: url.searchParams.get('user_id'),
        });
        if (format === 'svg') {
          return new Response(report?.svg_chart || '', {
            status: 200,
            headers: {
              'content-type': 'image/svg+xml; charset=utf-8',
              'content-security-policy': "default-src 'none'; sandbox",
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
            },
          });
        }
        if (format === 'mermaid') {
          const mermaid = [report?.mermaid_pie, report?.mermaid_activity_bar].filter(Boolean).join('\n\n');
          return new Response(mermaid, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
          });
        }
        return Response.json(report, { headers: { 'cache-control': 'no-store' } });
      }
    }
    if (url.pathname.startsWith('/analytics/') && !['/analytics/users', '/analytics/report'].includes(url.pathname) && !/^\/analytics\/users\/[^/]+$/.test(url.pathname)) {
      if (!internalAuth) return new Response('Unauthorized', { status: 401 });
      const readBody = async () => {
        if (request.method === 'GET') return Object.fromEntries(url.searchParams);
        try { return JSON.parse(await readBoundedTextBody(request, 32768) || 'null'); } catch { return null; } // round5/6 cap
      };
      const body = await readBody();
      if (!body || typeof body !== 'object' || Array.isArray(body)) return Response.json({ error: 'invalid_request' }, { status: 400 });
      const userId = String(body.user_id ?? '').trim().slice(0, 128);
      const channel = String(body.channel ?? 'telegram').toLowerCase();
      if (!CROSS_CHANNELS.has(channel)) return Response.json({ error: 'invalid_user_or_channel' }, { status: 400 });
      if (url.pathname === '/analytics/preferences' && ['GET','POST'].includes(request.method)) {
        if (request.method === 'GET') {
          if (!userId) {
            return Response.json({ preferences: this.ctx.storage.sql.exec('SELECT * FROM user_preferences ORDER BY updated_at DESC LIMIT 50').toArray() });
          }
          const row = this.ctx.storage.sql.exec('SELECT * FROM user_preferences WHERE channel=? AND user_id=?', channel, userId).toArray()[0];
          const topInterests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count,source,last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? ORDER BY score DESC LIMIT 20', channel, userId).toArray();
          return Response.json({ ...(row || { channel, user_id: userId }), interests: topInterests });
        }
        if (!userId) return Response.json({ error: 'invalid_user_or_channel' }, { status: 400 });
        const merged = { ...(body.preferences && typeof body.preferences === 'object' ? body.preferences : {}), ...body };
        if (typeof body.mute === 'string' && body.mute.trim()) {
          const parsedExistingMuted = safeJsonParse(this.ctx.storage.sql.exec('SELECT muted_topics_json FROM user_preferences WHERE channel=? AND user_id=?', channel, userId).toArray()[0]?.muted_topics_json, []);
          const existingMuted = Array.isArray(parsedExistingMuted) ? [...parsedExistingMuted] : [];
          const muteTopic = body.mute.trim().toLowerCase().slice(0, 120);
          if (!existingMuted.includes(muteTopic)) existingMuted.push(muteTopic);
          merged.muted_topics_json = JSON.stringify(existingMuted);
        }
        const values = PREFERENCE_FIELDS.map(field => merged[field] ?? null);
        // N146: type-check preference values (objects caused SQL bind errors).
        for (const i of [0,1,4]) if (values[i] != null && typeof values[i] !== 'string') return Response.json({ error: 'invalid_preference_type' }, { status: 400 });
        if (values[0]) values[0] = values[0].slice(0, 16);
        if (values[4]) values[4] = values[4].slice(0, 64);
        if (values[2] != null && !['concise','detailed','bullets','audio'].includes(values[2])) return Response.json({ error: 'invalid_preferred_format' }, { status: 400 });
        if (values[3] != null) values[3] = Number(Boolean(values[3]));
        if (values[5] != null) {
          const parsedMuted = typeof values[5] === 'string' ? safeJsonParse(values[5], null) : values[5];
          if (!Array.isArray(parsedMuted) || !parsedMuted.every(item => typeof item === 'string')) {
            return Response.json({ error: 'invalid_muted_topics' }, { status: 400 });
          }
          const normalizedMuted = [...new Set(parsedMuted.map(item => item.trim().toLowerCase().slice(0, 120)).filter(Boolean))].slice(0, 100); // N146 cap
          values[5] = JSON.stringify(normalizedMuted);
        }
        this.ctx.storage.sql.exec(`INSERT INTO user_preferences(channel,user_id,language,preferred_channel,preferred_format,proactive_opt_in,quiet_hours_utc,muted_topics_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET language=COALESCE(excluded.language,user_preferences.language),preferred_channel=COALESCE(excluded.preferred_channel,user_preferences.preferred_channel),preferred_format=COALESCE(excluded.preferred_format,user_preferences.preferred_format),proactive_opt_in=COALESCE(excluded.proactive_opt_in,user_preferences.proactive_opt_in),quiet_hours_utc=COALESCE(excluded.quiet_hours_utc,user_preferences.quiet_hours_utc),muted_topics_json=COALESCE(excluded.muted_topics_json,user_preferences.muted_topics_json),updated_at=excluded.updated_at`, channel, userId, ...values, new Date().toISOString());
        if (body.feedback) {
          const fb = typeof body.feedback === 'string' ? { action: body.feedback } : body.feedback;
          const fbAction = String(fb?.action ?? '').toLowerCase();
          if (fb?.id && ['like','dismiss','mute'].includes(fbAction)) {
            const status = fbAction === 'like' ? 'liked' : 'dismissed';
            this.ctx.storage.sql.exec('UPDATE proactive_recommendations SET status=? WHERE id=? AND channel=? AND user_id=?', status, String(fb.id).slice(0, 180), channel, userId);
          } else if (fb?.topic || body.topic) {
            this.recordCrossChannelActivity({ channel, user_id: userId, topic: fb?.topic ?? body.topic, sentiment: fbAction || 'like', score: fbAction === 'dislike' ? 0 : 1 });
          }
        }
        return Response.json(this.ctx.storage.sql.exec('SELECT * FROM user_preferences WHERE channel=? AND user_id=?', channel,userId).toArray()[0]);
      }
      if (url.pathname === '/analytics/recommendations' && ['GET','POST'].includes(request.method)) {
        if (request.method === 'GET' && !userId) {
          return Response.json(this.ctx.storage.sql.exec("SELECT * FROM proactive_recommendations WHERE status IN ('queued','sent') ORDER BY created_at DESC LIMIT ?", clampInt(url.searchParams.get('limit'), 25, 1, 50)).toArray());
        }
        if (!userId) return Response.json({ error: 'invalid_user_or_channel' }, { status: 400 });
        const action = String(body.action ?? '').toLowerCase();
        if (['like','dismiss','mute'].includes(action)) {
          const id = String(body.id ?? body.recommendation_id ?? '').slice(0, 180);
          const rec = this.ctx.storage.sql.exec('SELECT * FROM proactive_recommendations WHERE id=? AND channel=? AND user_id=?', id,channel,userId).toArray()[0];
          if (!rec) return Response.json({ error: 'not_found' }, { status: 404 });
          if (action === 'mute') {
            const row = this.ctx.storage.sql.exec('SELECT muted_topics_json FROM user_preferences WHERE channel=? AND user_id=?', channel,userId).toArray()[0];
            const parsedMuted = safeJsonParse(row?.muted_topics_json, []);
            const muted = Array.isArray(parsedMuted) ? [...parsedMuted] : [];
            if (!muted.includes(rec.topic)) muted.push(rec.topic);
            this.ctx.storage.sql.exec('INSERT INTO user_preferences(channel,user_id,muted_topics_json,updated_at) VALUES(?,?,?,?) ON CONFLICT(channel,user_id) DO UPDATE SET muted_topics_json=excluded.muted_topics_json,updated_at=excluded.updated_at', channel,userId,JSON.stringify(muted),new Date().toISOString());
          }
          const status = action === 'like' ? 'liked' : 'dismissed';
          this.ctx.storage.sql.exec('UPDATE proactive_recommendations SET status=? WHERE id=?', status,id);
          return Response.json({ ok: true, action, id });
        }
        const preferences = this.ctx.storage.sql.exec('SELECT * FROM user_preferences WHERE channel=? AND user_id=?', channel,userId).toArray()[0] || { channel,user_id:userId };
        const existingRecs = this.ctx.storage.sql.exec("SELECT * FROM proactive_recommendations WHERE channel=? AND user_id=? AND status IN ('queued','sent') ORDER BY created_at DESC LIMIT 50", channel,userId).toArray();
        if (request.method === 'GET' || body.generate !== true) return Response.json(existingRecs);
        const interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count,last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? ORDER BY score DESC LIMIT 100', channel,userId).toArray();
        const recs = generateTailoredRecommendations({ user:{user_id:userId,channel}, preferences, interests, existingRecs });
        for (const rec of recs) this.ctx.storage.sql.exec('INSERT OR IGNORE INTO proactive_recommendations(id,channel,user_id,topic,category,title,suggestion_text,reason,status,created_at,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', rec.id,channel,userId,rec.topic,rec.category,rec.title,rec.suggestion_text,rec.reason,rec.status,rec.created_at,null);
        return Response.json(recs);
      }
      if (url.pathname === '/analytics/cross-channel' && request.method === 'POST') {
        if (!userId) return Response.json({ error: 'invalid_user_or_channel' }, { status: 400 });
        if (!body.topic) return Response.json({ error: 'topic_required' }, { status: 400 });
        const recorded = this.recordCrossChannelActivity({ channel, user_id: userId, topic: body.topic, score: body.score, confidence: body.confidence, source: body.source, sentiment: body.sentiment, language_code: body.language_code });
        const first = recorded.topics?.[0] || {};
        return Response.json({ ok:true,channel,user_id:userId,topic:first.topic ?? String(body.topic).trim().toLowerCase(),category:first.category ?? classifyTopic(body.topic),score:first.score ?? 1 });
      }
    }
    if (url.pathname === '/analytics/users' && request.method === 'GET') {
      if (!internalAuth) return new Response('Unauthorized', { status: 401 });
      const activity_status = url.searchParams.get('activity_status');
      const topic = url.searchParams.get('topic');
      const limit = url.searchParams.get('limit');
      return Response.json(this.getTelegramUserAnalytics({ activity_status, topic, limit }));
    }
    const profileMatch = url.pathname.match(/^\/analytics\/users\/([^/]+)$/);
    if (profileMatch && request.method === 'GET') {
      if (!internalAuth) return new Response('Unauthorized', { status: 401 });
      let decodedUserId;
      try {
        decodedUserId = decodeURIComponent(profileMatch[1]);
      } catch {
        return Response.json({ error: 'invalid_user_id' }, { status: 400 });
      }
      const profile = this.getTelegramUserProfile(decodedUserId);
      return profile ? Response.json(profile) : Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (url.pathname === '/ws/daemon' && request.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      if (!internalAuth) return new Response('Unauthorized', { status: 401 });
      const active = this.activeDaemonSockets();
      while (active.length >= MAX_DAEMON_WS) {
        const oldest = active.shift();
        try { oldest?.close(1008, 'connection_limit'); } catch {}
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      // Hibernation: acceptWebSocket (not server.accept()) keeps the
      // socket across DO eviction; ping/pong auto-response is set in
      // the constructor. Attachment survives hibernation so a woken
      // instance can tell daemon sockets from any future role.
      try { server.serializeAttachment?.({ role: 'daemon', connected_at: Date.now() }); } catch {}
      this.ctx.acceptWebSocket(server, ['daemon']);
      const offered = String(request.headers.get('sec-websocket-protocol') || '').split(',').map(s => s.trim());
      return new Response(null, { status: 101, webSocket: client, ...(offered.includes('bridge-daemon-v1') ? { headers: { 'sec-websocket-protocol': 'bridge-daemon-v1' } } : {}) });
    }
    return new Response('Not found', { status: 404 });
  }

  // Decentralized mesh consensus state. Envelopes are verified
  // (origin HMAC, fail-closed) before storage; dedup_key UNIQUE makes
  // duplicate votes/claims uncountable; same id with different content
  // is a conflict, never an overwrite. No central decider: any peer
  // holding the same signed vote set derives the same decision via
  // evaluateMeshConsensus; this DO is one replica, not the master.
  async ingestMeshEnvelope(envelope) {
    if (!isMeshConsensusEnabled(this.env)) return { ok: false, reason: 'mesh_consensus_disabled' };
    const verdict = await verifyMeshEnvelope(envelope, this.env);
    if (!verdict.ok) return { ok: false, reason: verdict.reason };
    const participants = meshParticipants(this.env);
    if (!participants.includes(envelope.from)) return { ok: false, reason: 'origin_not_participant' };
    const hash = await meshContentHash(envelope);
    const existing = this.ctx.storage.sql.exec('SELECT id, content_hash FROM mesh_envelopes WHERE id=?', envelope.id).toArray()[0];
    if (existing) {
      return existing.content_hash === hash
        ? { ok: true, duplicate: true, id: envelope.id, attribution: meshAttributionLabel(envelope) }
        : { ok: false, reason: 'id_conflict', id: envelope.id };
    }
    const dedupKey = meshDedupKey(envelope);
    const now = Date.now();
    const inserted = this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO mesh_envelopes (id, correlation_id, kind, origin, recipient, round, lamport, hop, content_hash, dedup_key, envelope_json, created_at, expires_at, received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      envelope.id, envelope.correlation_id, envelope.kind, envelope.from, envelope.to ?? null,
      envelope.round ?? null, Math.trunc(Number(envelope.lamport) || 1), Math.trunc(Number(envelope.hop) || 0),
      hash, dedupKey, JSON.stringify(envelope), Math.trunc(Number(envelope.created_at)), Math.trunc(Number(envelope.expires_at)), now,
    );
    if (!inserted.rowsWritten) return { ok: true, duplicate: true, reason: 'dedup_key', id: envelope.id };
    this.recordHopTelemetry(envelope.correlation_id, 'mesh_envelope', {
      agent: envelope.from, status: envelope.kind, source: 'mesh-consensus',
      extra: { envelope_id: envelope.id, hop: envelope.hop ?? 0, attribution: meshAttributionLabel(envelope) },
    }, now);
    const routing = planMeshRouting(envelope, { participants });
    const decision = envelope.kind === 'vote'
      ? this.meshConsensusDecision(envelope.correlation_id, envelope.round ?? 1)
      : null;
    return { ok: true, duplicate: false, id: envelope.id, attribution: meshAttributionLabel(envelope), routing, decision };
  }

  meshEnvelopesFor(correlationId = null, { limit = 1000, offset = 0 } = {}) {
    const safeLimit = clampInt(limit, 1000, 1, 1000);
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const rows = correlationId
      ? this.ctx.storage.sql.exec('SELECT envelope_json FROM mesh_envelopes WHERE correlation_id=? ORDER BY lamport, origin, id LIMIT ? OFFSET ?', String(correlationId).slice(0, 128), safeLimit, safeOffset).toArray()
      : this.ctx.storage.sql.exec('SELECT envelope_json FROM mesh_envelopes ORDER BY lamport, origin, id LIMIT ? OFFSET ?', safeLimit, safeOffset).toArray();
    return rows.map(r => safeJsonParse(r.envelope_json, null)).filter(Boolean);
  }

  async meshDigestState(correlationId = null, { limit = 1000, offset = 0 } = {}) {
    const safeLimit = clampInt(limit, 1000, 1, 1000);
    const safeOffset = Math.max(0, Math.trunc(Number(offset) || 0));
    const total = correlationId
      ? this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM mesh_envelopes WHERE correlation_id=?', String(correlationId).slice(0, 128)).toArray()[0]?.c ?? 0
      : this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM mesh_envelopes').toArray()[0]?.c ?? 0;
    const envelopes = this.meshEnvelopesFor(correlationId || null, { limit: safeLimit, offset: safeOffset });
    const hasMore = safeOffset + envelopes.length < total;
    return { ...(await meshDigest(envelopes)), correlation_id: correlationId || null,
      total, offset: safeOffset, limit: safeLimit, has_more: hasMore,
      next_offset: hasMore ? safeOffset + envelopes.length : null,
      complete: !hasMore && safeOffset === 0 };
  }

  // Anti-entropy: peer sends its digest ids; we answer what we offer
  // (envelopes it lacks) and want (ids it has that we lack).
  async meshAntiEntropy({ ids = [], entries = null, correlation_id = null, limit = 1000, offset = 0 } = {}) {
    const envelopes = this.meshEnvelopesFor(correlation_id || null, { limit, offset });
    const local = await meshDigest(envelopes);
    const remote = Array.isArray(entries) && entries.length ? entries.slice(0, 1000)
      : (Array.isArray(ids) ? ids.slice(0, 1000) : []);
    const diff = diffDigests(local.entries, remote);
    const offerSet = new Set(diff.offer);
    return { ...diff, hash: local.hash, offer_envelopes: envelopes.filter(e => offerSet.has(e.id)) };
  }

  claimMeshDuty({ correlation_id, agent, duty = 'relay' } = {}) {
    if (!isMeshConsensusEnabled(this.env) || !meshParticipants(this.env).includes(agent)) return { action: 'reject', reason: isMeshConsensusEnabled(this.env) ? 'agent_not_participant' : 'mesh_consensus_disabled' };
    const now = Date.now();
    return this.tx(() => {
      const claims = this.ctx.storage.sql.exec(
        'SELECT agent, duty, claimed_at, expires_at FROM mesh_claims WHERE correlation_id=? AND duty=?',
        String(correlation_id ?? ''), String(duty ?? 'relay'),
      ).toArray();
      const decision = decideMeshClaim({ correlationId: correlation_id, agent, duty, claims, nowMs: now });
      if (decision.action === 'claim') {
        this.ctx.storage.sql.exec(
          'INSERT INTO mesh_claims (correlation_id, duty, agent, claimed_at, expires_at) VALUES (?,?,?,?,?) ON CONFLICT(correlation_id, duty) DO UPDATE SET agent=excluded.agent, claimed_at=excluded.claimed_at, expires_at=excluded.expires_at',
          correlation_id, duty, agent, decision.claimed_at, decision.expires_at,
        );
        this.recordHopTelemetry(correlation_id, 'mesh_claim', {
          agent, status: decision.reason, source: 'mesh-consensus', extra: { duty },
        }, now);
      }
      return decision;
    });
  }

  meshConsensusDecision(correlationId, round = 1) {
    const participants = meshParticipants(this.env);
    const envelopes = this.meshEnvelopesFor(correlationId);
    const { evaluation, duplicates, decided } = evaluateMeshConsensus({
      envelopes, participants, correlationId, round: Math.trunc(Number(round) || 1),
    });
    return { correlation_id: correlationId, round, participants, decided, evaluation, duplicates };
  }

  postLiveChat({ id, client_seq = null, harness = 'unknown', status = 'open', topic = 'general', message = '', peer_id = 'edge', hlc_ms = Date.now() } = {}) {
    // Stable client id: retries of the same outbox payload dedup on
    // the PRIMARY KEY instead of minting a fresh server id per retry.
    const stableId = id || (client_seq ? `live:${String(harness).slice(0, 40)}:${String(client_seq).slice(0, 100)}` : null);
    const safe = [String(stableId || crypto.randomUUID()).slice(0, 160), String(harness).slice(0, 64), String(status).slice(0, 24), String(topic).slice(0, 120), redactSensitiveText(String(message), this.sensitiveValues ?? [], 4000), String(peer_id).slice(0, 120), Math.max(0, Math.trunc(Number(hlc_ms) || Date.now())), Date.now()];
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO live_chat_messages(id,harness,status,topic,message,peer_id,hlc_ms,created_at) VALUES(?,?,?,?,?,?,?,?)', ...safe);
    return this.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE id=?', safe[0]).toArray()[0];
  }

  getLiveChat({ since_seq = 0, limit = 100, mode = null } = {}) {
    // A cursor (since_seq>0) means catch-up semantics even without an
    // explicit mode: oldest-first paging, never newest-first skipping
    // (external review: 5 msgs, limit 3, cursor advanced past 1-2).
    if (mode === 'catchup' || Math.trunc(Number(since_seq) || 0) > 0) {
      const safeSince = Math.max(0, Math.trunc(Number(since_seq) || 0));
      const safeLimit = clampInt(limit, 100, 1, 500);
      const rows = this.ctx.storage.sql.exec(
        'SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? ORDER BY seq ASC LIMIT ?',
        safeSince, safeLimit + 1,
      ).toArray();
      const hasMore = rows.length > safeLimit;
      const messages = hasMore ? rows.slice(0, safeLimit) : rows;
      const nextSinceSeq = messages.length ? messages[messages.length - 1].seq : safeSince;
      return { messages, next_since_seq: nextSinceSeq, has_more: hasMore, stream_epoch: this.getStreamEpoch() };
    }
    const rows = this.ctx.storage.sql.exec('SELECT seq,id,harness,status,topic,message,peer_id,hlc_ms,created_at FROM live_chat_messages WHERE seq>? ORDER BY seq DESC LIMIT ?', Math.max(0, Math.trunc(Number(since_seq) || 0)), clampInt(limit, 100, 1, 200)).toArray();
    return rows.reverse();
  }

  recordProviderHealth({ provider, ok, latency_ms = 0, cooldown_until = 0, last_error = null } = {}) {
    const id = String(provider || '').slice(0, 80);
    if (!id) throw new Error('provider is required');
    const previous = this.ctx.storage.sql.exec('SELECT * FROM provider_health WHERE provider=?', id).toArray()[0];
    // N140: per-attempt health writes amplify rows-written; coalesce
    // repeat successes (no cooldown) within 30s. Failures/cooldowns write.
    // Resilience wave: a success after failures must write through
    // even inside the coalesce window — it resets the breaker streak
    // and clears ejection; coalescing it would keep a recovered
    // provider circuit-open on stale state.
    if (ok && previous && !cooldown_until && !(Number(previous.consecutive_failures) > 0) && !(Number(previous.cooldown_until) > Date.now()) && Date.now() - Number(previous.updated_at || 0) < 30_000) {
      return { ...previous, throttled: true };
    }
    const latency = Math.max(0, Math.min(600000, Number(latency_ms) || 0));
    const ewma = updateLatencyEwma(Number(previous?.avg_latency_ms) || 0, latency);
    // Circuit-breaker streak: success resets, failure increments.
    // The cascade reads it from the health map to escalate cooldown.
    const consecutiveFailures = ok ? 0 : (Math.trunc(Number(previous?.consecutive_failures) || 0)) + 1;
    this.ctx.storage.sql.exec(`INSERT INTO provider_health(provider,success_count,error_count,avg_latency_ms,cooldown_until,last_error,updated_at,consecutive_failures) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(provider) DO UPDATE SET success_count=provider_health.success_count+excluded.success_count,error_count=provider_health.error_count+excluded.error_count,avg_latency_ms=excluded.avg_latency_ms,cooldown_until=excluded.cooldown_until,last_error=excluded.last_error,updated_at=excluded.updated_at,consecutive_failures=excluded.consecutive_failures`, id, ok ? 1 : 0, ok ? 0 : 1, ewma, Math.max(0, Number(cooldown_until) || 0), ok ? null : String(last_error || 'provider error').slice(0, 300), Date.now(), consecutiveFailures);
    return this.ctx.storage.sql.exec('SELECT * FROM provider_health WHERE provider=?', id).toArray()[0];
  }

  getProviderHealthMap() { return Object.fromEntries(this.ctx.storage.sql.exec('SELECT * FROM provider_health ORDER BY provider').toArray().map(row => [row.provider, row])); }

  getClientProfile(userId, chatId) { return this.ctx.storage.sql.exec('SELECT * FROM client_profiles WHERE user_id=? AND chat_id=?', String(userId || '').slice(0,128), String(chatId || '').slice(0,128)).toArray()[0] ?? null; }

  upsertClientProfile(profile = {}) {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error('invalid client profile');
    const userId = String(profile.user_id || '').trim().slice(0, 128);
    const chatId = String(profile.chat_id || '').trim().slice(0, 128);
    if (!userId || !chatId) throw new Error('user_id and chat_id are required');
    const now = Date.now();
    const current = this.getClientProfile(userId, chatId);

    let preferredName = current?.preferred_name ?? null;
    if (profile.preferred_name !== undefined) {
      if (profile.preferred_name === null || profile.preferred_name === '') preferredName = null;
      else if (typeof profile.preferred_name !== 'string') throw new Error('invalid preferred_name');
      else {
        const cleanedName = sanitizeExtractedMemory(profile.preferred_name, 80)
          .replace(/[\u0000-\u001F\u007F]/g, '')
          .trim()
          .slice(0, 80);
        preferredName = cleanedName || null;
      }
    }

    let preferredModel = current?.preferred_model ?? null;
    if (profile.preferred_model !== undefined) {
      if (profile.preferred_model === null || profile.preferred_model === '') preferredModel = null;
      else {
        const modelStr = typeof profile.preferred_model === 'string' ? profile.preferred_model.trim() : '';
        if (!modelStr || modelStr.length > 120 || PROTOTYPE_POISON_KEYS.has(modelStr) || !/^[A-Za-z0-9._:/@-]{1,120}$/.test(modelStr)) {
          throw new Error('invalid preferred_model');
        }
        preferredModel = modelStr;
      }
    }

    const firstUseNotifiedAt = profile.first_use_notified_at !== undefined
      ? (profile.first_use_notified_at === null ? null : clampInt(profile.first_use_notified_at, now, 0, Number.MAX_SAFE_INTEGER))
      : (current?.first_use_notified_at ?? null);

    let onboardingStage = current?.onboarding_stage ?? 'new';
    if (profile.onboarding_stage !== undefined && profile.onboarding_stage !== null) {
      const stage = String(profile.onboarding_stage).trim();
      if (!ONBOARDING_STAGES.has(stage)) throw new Error('invalid onboarding_stage');
      onboardingStage = stage;
    }

    const digestEnabled = profile.digest_enabled !== undefined && profile.digest_enabled !== null
      ? (Number(profile.digest_enabled) ? 1 : 0)
      : (Number(current?.digest_enabled ?? 1) ? 1 : 0);

    const digestCadenceHours = clampInt(
      profile.digest_cadence_hours !== undefined ? profile.digest_cadence_hours : (current?.digest_cadence_hours ?? 24),
      24, 1, 720,
    );

    const timezoneOffsetMin = clampInt(
      profile.timezone_offset_min !== undefined ? profile.timezone_offset_min : (current?.timezone_offset_min ?? 0),
      0, -720, 840,
    );

    const lastDigestAt = profile.last_digest_at !== undefined
      ? (profile.last_digest_at === null ? null : clampInt(profile.last_digest_at, now, 0, Number.MAX_SAFE_INTEGER))
      : (current?.last_digest_at ?? null);

    const values = [preferredName, preferredModel, firstUseNotifiedAt, onboardingStage, digestEnabled, digestCadenceHours, timezoneOffsetMin, lastDigestAt];
    this.ctx.storage.sql.exec('INSERT INTO client_profiles(user_id,chat_id,preferred_name,preferred_model,first_use_notified_at,onboarding_stage,digest_enabled,digest_cadence_hours,timezone_offset_min,last_digest_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,chat_id) DO UPDATE SET preferred_name=excluded.preferred_name,preferred_model=excluded.preferred_model,first_use_notified_at=excluded.first_use_notified_at,onboarding_stage=excluded.onboarding_stage,digest_enabled=excluded.digest_enabled,digest_cadence_hours=excluded.digest_cadence_hours,timezone_offset_min=excluded.timezone_offset_min,last_digest_at=excluded.last_digest_at,updated_at=excluded.updated_at', userId, chatId, ...values, now);
    // N141 + deep-exam coalesce: reconcile only when a digest-relevant
    // field actually changed (or the profile is new). A name/model/
    // onboarding-only upsert cannot move eligibility or the deadline,
    // so it must not pay the full reconcileAlarm MIN() sweep.
    const digestChanged = !current
      || Number(current.digest_enabled ?? 1) !== digestEnabled
      || Number(current.digest_cadence_hours ?? 24) !== digestCadenceHours
      || (current.last_digest_at ?? null) !== lastDigestAt;
    if (digestChanged) this.ctx.waitUntil?.(this.scheduleMaintenance(now).catch(() => {}));
    return this.getClientProfile(userId, chatId);
  }

  addClientPlan({ id = crypto.randomUUID(), user_id, chat_id, title, task_prompt, cadence_minutes = 0, next_run_at } = {}) {
    const safeUserId = String(user_id ?? '').trim().slice(0, 128);
    const safeChatId = String(chat_id ?? '').trim().slice(0, 128);
    const safeTitle = String(title ?? '').trim().slice(0, 160);
    const safePrompt = String(task_prompt ?? '').trim().slice(0, 4000);
    if (!safeUserId || !safeChatId || !safeTitle || !safePrompt || !Number.isFinite(Number(next_run_at))) throw new Error('plan fields are required');
    if (!/^-?\d+$/.test(safeChatId)) throw new Error('invalid chat_id');
    const now = Date.now();
    const safeId = String(id).trim().slice(0, 160);
    if (!safeId) throw new Error('invalid plan id');
    const nextRunAt = Math.max(0, Math.trunc(Number(next_run_at)));
    // N146: plan-ID reuse must not alter another owner's plan or resurrect
    // a cancelled/completed plan.
    const existingPlan = this.ctx.storage.sql.exec('SELECT user_id,chat_id,status FROM client_plans WHERE id=?', safeId).toArray()[0];
    if (existingPlan && (existingPlan.user_id !== safeUserId || existingPlan.chat_id !== safeChatId)) throw new Error('plan id belongs to another owner');
    if (existingPlan && ['cancelled', 'completed'].includes(existingPlan.status)) throw new Error('plan is terminal; use a new id');
    this.ctx.storage.sql.exec('INSERT INTO client_plans(id,user_id,chat_id,title,task_prompt,cadence_minutes,next_run_at,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,\'active\',?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,task_prompt=excluded.task_prompt,cadence_minutes=excluded.cadence_minutes,next_run_at=excluded.next_run_at,updated_at=excluded.updated_at', safeId, safeUserId, safeChatId, safeTitle, safePrompt, clampInt(cadence_minutes, 0, 0, 525600), nextRunAt, now, now);
    this.upsertScheduledTimer('client_plan', safeId, nextRunAt);
    if (typeof this.ctx.storage.getAlarm === 'function' && typeof this.ctx.storage.setAlarm === 'function') {
      const alarmPromise = this.reconcileAlarm(now, nextRunAt).catch(() => {});
      this.ctx.waitUntil?.(alarmPromise);
    } else {
      this.ctx.storage.setAlarm?.(Math.min(nextRunAt, now + MAINTENANCE_ALARM_MS));
    }
    return this.ctx.storage.sql.exec('SELECT * FROM client_plans WHERE id=?', safeId).toArray()[0];
  }

  listClientPlans(userIdOrFilter = null, chatIdArg = null) {
    const opts = userIdOrFilter && typeof userIdOrFilter === 'object' && !Array.isArray(userIdOrFilter)
      ? userIdOrFilter
      : { user_id: userIdOrFilter, chat_id: chatIdArg };
    const clauses = [];
    const params = [];
    if (opts.user_id != null && String(opts.user_id).trim()) {
      clauses.push('user_id=?');
      params.push(String(opts.user_id).trim().slice(0, 128));
    }
    if (opts.chat_id != null && String(opts.chat_id).trim()) {
      clauses.push('chat_id=?');
      params.push(String(opts.chat_id).trim().slice(0, 128));
    }
    if (opts.status != null && ['active', 'paused', 'completed', 'cancelled'].includes(String(opts.status).trim())) {
      clauses.push('status=?');
      params.push(String(opts.status).trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = clampInt(opts.limit, 200, 1, 200);
    return this.ctx.storage.sql.exec(`SELECT * FROM client_plans ${where} ORDER BY next_run_at LIMIT ?`, ...params, safeLimit).toArray();
  }

  getAnalyticsReport({ activity_status = null, topic = null, limit = 100, user_id = null } = {}) {
    const rows = user_id
      ? [this.getTelegramUserProfile(user_id)].filter(Boolean)
      : this.getTelegramUserAnalytics({ activity_status, topic, limit });
    return renderClientAnalyticsReport(rows);
  }

  webSocketMessage(ws, message) {
    if (message === 'ping') {
      try { ws.send('pong'); } catch {}
    }
  }

  webSocketError() {
    // Same offline-eligibility rearm as close; an errored socket is
    // as gone as a closed one for deadline purposes.
    this.webSocketClose();
  }

  webSocketClose() {
    // DOT-1: offline eligibility changes on disconnect; reconcile so
    // durable offline rows become actionable without waiting 6h.
    // Rearm failures are surfaced in audit telemetry, never swallowed
    // (dot sign-off gap on 8d4af13).
    const rearm = this.reconcileAlarm(Date.now(), null, { force: true }).catch(err => {
      try {
        this.recordHopTelemetry(null, 'alarm_rearm_error', {
          agent: 'bridge', status: 'error', source: 'webSocketClose',
          extra: { message: String(err?.message ?? err).slice(0, 200) },
        }, Date.now());
      } catch {}
    });
    this.ctx.waitUntil?.(rearm);
  }

  activeDaemonSockets(now = Date.now()) {
    if (typeof this.ctx.getWebSockets !== 'function') return [];
    const active = [];
    for (const ws of this.ctx.getWebSockets('daemon')) {
      if (typeof this.ctx.getWebSocketAutoResponseTimestamp === 'function') {
        const lastAuto = this.ctx.getWebSocketAutoResponseTimestamp(ws);
        if (lastAuto instanceof Date && (now - lastAuto.getTime()) > WS_STALE_MS) {
          try { ws.close(1001, 'stale'); } catch {}
          continue;
        }
      }
      active.push(ws);
    }
    return active;
  }

  broadcastJobAvailable(idempotencyKey, targetAgent = null) {
    const sockets = this.activeDaemonSockets();
    if (!sockets.length) return 0;
    const message = JSON.stringify({ type: 'job_available', idempotency_key: idempotencyKey, target_agent: targetAgent, ts: Date.now() });
    let delivered = 0;
    for (const ws of sockets) {
      try {
        ws.send(message);
        delivered += 1;
      } catch {
        try { ws.close(1011, 'send_failed'); } catch {}
      }
    }
    return delivered;
  }

  checkpointAuditPrune(rows, now) { return checkpointAuditPrune(this.ctx.storage.sql, rows, now, MAX_AUDIT_CHECKPOINTS); }
  latestAuditCheckpoint() { return latestAuditCheckpoint(this.ctx.storage.sql); }

  recordHopTelemetry(jobId, event, { agent = 'auto', status = 'ok', latencyMs = null, source = 'bridge', extra = null } = {}, now = Date.now()) {
    const detail = boundedAuditDetail({ job_id: jobId == null ? null : String(jobId), event, agent, status, latency_ms: latencyMs, created_at: now, ...(extra ?? {}) }, this.sensitiveValues ?? []);
    if (this._auditRowCount == null) {
      this._auditRowCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0;
    }
    if (this._auditTotalEver == null) {
      // F11: exact total lives in memory + MAX(seq) (seq is the rowid
      // alias and trim deletes only the oldest rows, so MAX(seq) is
      // monotonic); bridge_metrics is the durable floor for legacy
      // gaps. Persisting it on every event cost a second rows-written
      // per telemetry event.
      const floor = this.ctx.storage.sql.exec(
        "SELECT MAX(COALESCE((SELECT value FROM bridge_metrics WHERE name='audit_total_ever'), 0), COALESCE((SELECT MAX(seq) FROM audit_events), 0)) AS v",
      ).toArray()[0]?.v ?? 0;
      this._auditTotalEver = Math.max(Number(floor) || 0, this._auditRowCount);
    }
    // Hash-chain: head cached on the instance (one PK-desc read per
    // cold start, zero extra SQL per insert after that). Synchronous
    // hash because callers run inside transactionSync.
    if (this._auditChainHead == null) {
      this._auditChainHead = this.ctx.storage.sql.exec('SELECT entry_hash FROM audit_events WHERE entry_hash IS NOT NULL ORDER BY seq DESC LIMIT 1').toArray()[0]?.entry_hash ?? AUDIT_CHAIN_GENESIS;
    }
    const prevHash = this._auditChainHead;
    const entryHash = auditEntryHash({ prevHash, eventType: event, source, detail, recordedAt: now });
    this.ctx.storage.sql.exec(
      'INSERT INTO audit_events (task_id, event_type, source, detail, recorded_at, prev_hash, entry_hash) VALUES (NULL, ?, ?, ?, ?, ?, ?)',
      event, source, detail, now, prevHash, entryHash,
    );
    this._auditChainHead = entryHash;
    this._auditRowCount += 1;
    this._auditTotalEver += 1;
    // F11 batch: persist the floor every 32 events. Between persists
    // a DO eviction loses nothing exact: reconstruction reconciles
    // bridge_metrics up to MAX(seq) (constructor) and status/list
    // read max(in-memory, metrics, retained).
    if (this._auditTotalEver % 32 === 0) {
      this.ctx.storage.sql.exec(
        "INSERT INTO bridge_metrics(name, value) VALUES ('audit_total_ever', ?) ON CONFLICT(name) DO UPDATE SET value = MAX(value, excluded.value)",
        this._auditTotalEver,
      );
    }
    const excess = this._auditRowCount - MAX_AUDIT_ROWS;
    if (excess > 0) {
      this.checkpointAuditPrune(this.ctx.storage.sql.exec('SELECT seq, entry_hash FROM audit_events ORDER BY seq ASC LIMIT ?', excess).toArray(), now);
      // Indexed PK B-tree head-trim keeps the rolling window exact without per-insert OFFSET scans.
      const deleted = this.ctx.storage.sql.exec(
        'DELETE FROM audit_events WHERE seq IN (SELECT seq FROM audit_events ORDER BY seq ASC LIMIT ?)',
        excess,
      ).rowsWritten;
      this._auditRowCount = deleted < excess
        ? (this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0)
        : this._auditRowCount - deleted;
    }
    this.invalidateStatusDetails(); // F7: recent_audits/audit_total_ever changed
  }

  recordSecurityEvent(event, source, details = {}) {
    // Round7/8 quota: identical denied-scope events coalesce 60s.
    const now = Date.now();
    const key = `${event}\u0000${source}\u0000${JSON.stringify(details ?? {})}`;
    this._securityEventSeen ??= new Map();
    const last = this._securityEventSeen.get(key);
    if (last != null && now - last < 60_000) return { recorded: false, coalesced: true, event };
    if (this._securityEventSeen.size >= 128) {
      for (const [k, at] of this._securityEventSeen) if (now - at >= 60_000) this._securityEventSeen.delete(k);
      if (this._securityEventSeen.size >= 128) this._securityEventSeen.clear();
    }
    this._securityEventSeen.set(key, now);
    this.recordHopTelemetry(null, event, { agent: 'security', status: 'denied', source, extra: details });
    return { recorded: true, event };
  }

  upsertScheduledTimer(kind, timerKey, dueMs) {
    const safeKind = String(kind || '').trim().slice(0, 64);
    const safeKey = String(timerKey || '').trim().slice(0, 200);
    const safeDue = Math.max(0, Math.trunc(Number(dueMs) || 0));
    if (!safeKind || !safeKey || !Number.isFinite(safeDue)) return null;
    this.ctx.storage.sql.exec(
      `INSERT INTO scheduled_timers(kind, timer_key, due_ms, revision) VALUES(?, ?, ?, 1)
       ON CONFLICT(kind, timer_key) DO UPDATE SET due_ms=excluded.due_ms, revision=scheduled_timers.revision+1`,
      safeKind, safeKey, safeDue,
    );
    return { kind: safeKind, timer_key: safeKey, due_ms: safeDue };
  }

  deleteScheduledTimer(kind, timerKey) {
    const safeKind = String(kind || '').trim().slice(0, 64);
    const safeKey = String(timerKey || '').trim().slice(0, 200);
    if (!safeKind || !safeKey) return 0;
    return this.ctx.storage.sql.exec(
      'DELETE FROM scheduled_timers WHERE kind=? AND timer_key=?',
      safeKind, safeKey,
    ).rowsWritten;
  }

  listDueScheduledTimers(now = Date.now(), limit = 50) {
    const safeLimit = clampInt(limit, 50, 1, 500);
    return this.ctx.storage.sql.exec(
      'SELECT kind, timer_key, due_ms, revision FROM scheduled_timers WHERE due_ms<=? ORDER BY due_ms ASC LIMIT ?',
      now, safeLimit,
    ).toArray();
  }

  scheduleMaintenance(now = Date.now(), targetAt = null, opts = {}) {
    return this.reconcileAlarm(now, targetAt, opts);
  }

  async reconcileAlarm(now = Date.now(), targetAt = null, { force = false, coalesce = false } = {}) {
    if (typeof this.ctx.storage.getAlarm !== 'function' || typeof this.ctx.storage.setAlarm !== 'function') return;
    // F6: opt-in coalescing for per-event callers (claimEvent /
    // recordSlackEvent) whose rows carry no deadline of their own:
    // skip the MIN() sweep if one ran <5s ago and no explicit target
    // was requested. Direct/forced callers keep exact semantics.
    if (coalesce && !force && targetAt == null
      && this._lastReconcileSweepAt != null && now - this._lastReconcileSweepAt < 5_000) return;
    this._lastReconcileSweepAt = now;
    // Read SQLite synchronously before any await so short-lived test harnesses cannot close DB mid-schedule.
    // PAUSED policy: client_plan timers do not drive the alarm while
    // control != RUNNING (plan preserved; resume reconciles).
    const timerFilter = this.controlMode() === 'RUNNING' ? '' : "WHERE kind<>'client_plan'";
    const earliestTimer = this.ctx.storage.sql.exec(
      `SELECT MIN(due_ms) AS next_timer FROM scheduled_timers ${timerFilter}`,
    ).toArray()[0]?.next_timer ?? null;
    const earliestLease = this.ctx.storage.sql.exec(
      "SELECT MIN(lease_until) AS next_lease FROM jobs WHERE status='running' AND lease_until IS NOT NULL",
    ).toArray()[0]?.next_lease ?? null;
    const earliestMuse = this.ctx.storage.sql.exec(
      `SELECT MIN(handoff_expires_at) AS next_handoff FROM jobs WHERE (target_agent IN (${EXTERNAL_HANDOFF_AGENTS.map(a => `'${a}'`).join(',')}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NOT NULL`,
    ).toArray()[0]?.next_handoff ?? null;
    const connected = this.activeDaemonSockets(now).length;
    // dot checklist 1: offline/notice MINs only when eligible (RUNNING +
    // no daemon) — avoidable rows-read otherwise; rows stay durable.
    const offlineEligibleEarly = this.controlMode() === 'RUNNING' && connected === 0;
    const earliestOffline = offlineEligibleEarly ? this.ctx.storage.sql.exec("SELECT MIN(offline_deadline_at) AS next_deadline FROM jobs WHERE status IN ('queued','retry_wait') AND offline_deadline_at IS NOT NULL").toArray()[0]?.next_deadline ?? null : null;
    const earliestNotice = offlineEligibleEarly ? this.ctx.storage.sql.exec("SELECT MIN(next_run_at) AS next_notice FROM jobs WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3").toArray()[0]?.next_notice ?? null : null;
    const retryAgents = connected === 0 ? [...CLOUD_ONLY_TARGET_AGENTS, 'auto', 'codex', 'dsh', 'goose', 'chatgpt'] : CLOUD_ONLY_TARGET_AGENTS;
    const agentFilter = connected === 0
      ? `(target_agent IS NULL OR target_agent IN (${retryAgents.map(a => `'${a}'`).join(',')}))`
      : `target_agent IN (${retryAgents.map(a => `'${a}'`).join(',')})`;
    const earliestCloudRetry = this.controlMode() === 'RUNNING'
      ? this.ctx.storage.sql.exec(`SELECT MIN(next_run_at) AS next_retry FROM jobs WHERE status='retry_wait' AND next_run_at IS NOT NULL AND ${agentFilter} AND attempts<3`).toArray()[0]?.next_retry ?? null
      : null;
    const cloudOnlySql = CLOUD_ONLY_TARGET_AGENTS.map(a => `'${a}'`).join(',');
    const earliestUnclaimedLocal = this.controlMode() === 'RUNNING' && isCloudEligible({ targetAgent: 'auto', daemonsConnected: 0, env: this.env, fallback: true })
      ? this.ctx.storage.sql.exec(
          `SELECT MIN(updated_at) AS oldest_queued FROM jobs WHERE status='queued' AND execution_plane='local-daemon' AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudOnlySql})) AND json_extract(decision_json,'$.fallback') IS NOT 0 AND (json_extract(decision_json,'$.untrusted_source') IS NOT 1 OR json_extract(decision_json,'$.fallback') IS 1)`,
        ).toArray()[0]?.oldest_queued ?? null
      : null;
    // PAUSED due-plan policy (explicit, dot de0e7ae): a due plan while
    // control != RUNNING is PRESERVED, never recorded-missed/completed.
    // It must not drive the alarm while paused (no idle loop on a fresh
    // default-PAUSED rollout); setControlMode(RUNNING) reconciles and
    // the preserved plan drains exactly once on resume.
    const earliestPlan = this.controlMode() === 'RUNNING' ? this.ctx.storage.sql.exec(
      "SELECT MIN(next_run_at) AS next_plan FROM client_plans WHERE status='active' AND next_run_at IS NOT NULL",
    ).toArray()[0]?.next_plan ?? null : null;
    // N141 (dot de0e7ae): scheduler eligibility MUST equal
    // processClientAlarms eligibility — digest_enabled AND matching
    // telegram_users row AND a recent (90d) interest. Scheduling every
    // enabled profile made ineligible first-run profiles re-request a
    // +60s alarm forever (never processed, never given a retry time),
    // and overdue ineligible profiles kept the shared backoff active.
    // Eligibility changes re-evaluate via recordTelegramUserActivity /
    // upsertClientProfile scheduling maintenance (below).
    const digestEligible = `EXISTS(SELECT 1 FROM telegram_users u WHERE u.user_id=client_profiles.user_id AND u.chat_id=client_profiles.chat_id)
      AND EXISTS(SELECT 1 FROM telegram_user_interests i WHERE i.user_id=client_profiles.user_id AND i.chat_id=client_profiles.chat_id AND i.last_seen_at>=?)`;
    const digestDeadline = `CASE WHEN digest_next_attempt_at IS NOT NULL THEN digest_next_attempt_at
                       WHEN last_digest_at IS NULL THEN ?
                       ELSE last_digest_at + MAX(1, COALESCE(digest_cadence_hours, 24)) * 3600000 END`;
    const earliestDigest = this.ctx.storage.sql.exec(
      `SELECT MIN(${digestDeadline}) AS next_digest
       FROM client_profiles WHERE digest_enabled=1 AND ${digestEligible}`,
      now + CLIENT_ALARMS_INTERVAL_MS, now - 90 * 24 * 60 * 60 * 1000,
    ).toArray()[0]?.next_digest ?? null; // N141 eligible null-digest profiles included
    // Immediate candidates are cleared by the alarm handler itself
    // (timers are deleted, leases/handoffs transition), so a past value
    // may fire at once. Backoff candidates can stay past forever when
    // their handler cannot clear them (daemon connected, digest profile
    // without interests, unclaimable retry, ...); those must never
    // reschedule the alarm 1s later — see PAST_CANDIDATE_BACKOFF_*.
    const immediate = [now + MAINTENANCE_ALARM_MS];
    if (typeof targetAt === 'number' && Number.isFinite(targetAt)) immediate.push(Math.max(now + 1000, targetAt));
    if (earliestLease != null) immediate.push(Math.max(now + 1000, earliestLease + 1000));
    if (earliestMuse != null) immediate.push(Math.max(now + 1000, earliestMuse + 1000));
    const backoffCandidates = [];
    if (earliestTimer != null) {
      const timerAt = Number(earliestTimer);
      if (timerAt > now) immediate.push(timerAt);
      else backoffCandidates.push(timerAt);
    }
    // DOT-1: offline candidates only when expireOfflineTelegramJobs
    // would actually act (RUNNING + no daemon socket); otherwise the
    // rows stay durable and must not drive the alarm. Resume and
    // daemon disconnect both reconcile, so nothing is stranded.
    const offlineEligible = offlineEligibleEarly;
    if (offlineEligible && earliestOffline != null) backoffCandidates.push(Number(earliestOffline));
    if (offlineEligible && earliestNotice != null) backoffCandidates.push(Number(earliestNotice));
    if (earliestCloudRetry != null) backoffCandidates.push(Number(earliestCloudRetry));
    if (earliestUnclaimedLocal != null) backoffCandidates.push(Number(earliestUnclaimedLocal) + UNCLAIMED_LOCAL_FAILOVER_MS);
    if (earliestPlan != null) backoffCandidates.push(Number(earliestPlan));
    if (earliestDigest != null) backoffCandidates.push(Number(earliestDigest));
    // dot checklist 2: same-class masking — a class MIN that is overdue
    // must not hide a future deadline in the SAME class. Query each
    // class's earliest FUTURE deadline separately and wake for it exactly.
    // Budget (dot sign-off): the extra future scan runs ONLY when that
    // class's first MIN is already overdue; a future MIN is exact alone.
    const futureMin = (classMin, sql, ...params) => {
      if (classMin == null || Number(classMin) > now) return;
      const v = this.ctx.storage.sql.exec(sql, ...params).toArray()[0]?.v ?? null;
      if (v != null && Number(v) > now) immediate.push(Number(v));
    };
    futureMin(earliestTimer, `SELECT MIN(due_ms) AS v FROM scheduled_timers WHERE due_ms>?${timerFilter ? " AND kind<>'client_plan'" : ''}`, now);
    futureMin(earliestPlan, "SELECT MIN(next_run_at) AS v FROM client_plans WHERE status='active' AND next_run_at>?", now);
    if (earliestDigest != null && Number(earliestDigest) <= now) {
      const v = this.ctx.storage.sql.exec(
        `SELECT MIN(${digestDeadline}) AS v FROM client_profiles WHERE digest_enabled=1 AND ${digestEligible} AND (${digestDeadline})>?`,
        now + CLIENT_ALARMS_INTERVAL_MS, now - 90 * 24 * 60 * 60 * 1000, now + CLIENT_ALARMS_INTERVAL_MS, now,
      ).toArray()[0]?.v ?? null;
      if (v != null && Number(v) > now) immediate.push(Number(v));
    }
    if (offlineEligible) {
      futureMin(earliestOffline, "SELECT MIN(offline_deadline_at) AS v FROM jobs WHERE status IN ('queued','retry_wait') AND offline_deadline_at>?", now);
      futureMin(earliestNotice, "SELECT MIN(next_run_at) AS v FROM jobs WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at>?", now);
    }
    if (this.controlMode() === 'RUNNING') {
      futureMin(earliestCloudRetry, `SELECT MIN(next_run_at) AS v FROM jobs WHERE status='retry_wait' AND next_run_at>? AND ${agentFilter} AND attempts<3`, now);
      // Unclaimed-local failover (dot sign-off gap): deadline is
      // updated_at + UNCLAIMED_LOCAL_FAILOVER_MS, so the future class
      // minimum is over updated_at > now - failover window.
      if (earliestUnclaimedLocal != null && Number(earliestUnclaimedLocal) + UNCLAIMED_LOCAL_FAILOVER_MS <= now) {
        const v = this.ctx.storage.sql.exec(
          `SELECT MIN(updated_at) AS v FROM jobs WHERE status='queued' AND execution_plane='local-daemon' AND attempts<3 AND (target_agent IS NULL OR target_agent NOT IN (${cloudOnlySql})) AND json_extract(decision_json,'$.fallback') IS NOT 0 AND (json_extract(decision_json,'$.untrusted_source') IS NOT 1 OR json_extract(decision_json,'$.fallback') IS 1) AND updated_at>?`,
          now - UNCLAIMED_LOCAL_FAILOVER_MS,
        ).toArray()[0]?.v ?? null;
        if (v != null) immediate.push(Number(v) + UNCLAIMED_LOCAL_FAILOVER_MS);
      }
    }
    // dot DOT-1 (e548730 review): client-plan service bound. A due plan
    // skipped by the 60s client-alarms throttle must be serviced within
    // 120s even if it inherits an unrelated global alarm_backoff_until or
    // elevated streak (+15min cap) from another class. The next eligible
    // service time — max(plan due, last_client_alarms_at + interval) —
    // therefore competes directly as an immediate candidate instead of
    // only entering the shared backoff pool. Already-eligible due plans
    // floor at one interval (never a 1s wake); after service the throttle
    // timestamp has advanced, so a still-due plan re-arms at most once per
    // interval and unrelated classes keep their backoff — no idle loop.
    // One bridge_meta PK lookup, only when a plan exists.
    if (earliestPlan != null) {
      const lastClientAlarmsAt = Number(this.ctx.storage.sql.exec(
        "SELECT value FROM bridge_meta WHERE key='last_client_alarms_at'",
      ).toArray()[0]?.value) || 0;
      const serviceAt = Math.max(
        Number(earliestPlan),
        lastClientAlarmsAt ? lastClientAlarmsAt + CLIENT_ALARMS_INTERVAL_MS : 0,
      );
      immediate.push(serviceAt > now ? serviceAt : now + CLIENT_ALARMS_INTERVAL_MS);
    }
    let desired = Math.min(...immediate);
    if (backoffCandidates.length) {
      const futureCandidates = backoffCandidates.filter(t => t > now);
      if (futureCandidates.length) desired = Math.min(desired, Math.min(...futureCandidates));
      const earliestBackoff = Math.min(...backoffCandidates);
      if (earliestBackoff > now) {
        this.ctx.storage.sql.exec("DELETE FROM bridge_meta WHERE key IN ('alarm_backoff_streak','alarm_backoff_until')");
      } else {
        const meta = Object.fromEntries(this.ctx.storage.sql.exec(
          "SELECT key, value FROM bridge_meta WHERE key IN ('alarm_backoff_streak','alarm_backoff_until')",
        ).toArray().map(row => [row.key, Number(row.value) || 0]));
        if (meta.alarm_backoff_until > now) {
          desired = Math.min(desired, meta.alarm_backoff_until);
        } else {
          const streak = (meta.alarm_backoff_streak || 0) + 1;
          const backoff = Math.min(PAST_CANDIDATE_BACKOFF_BASE_MS * 2 ** (streak - 1), PAST_CANDIDATE_BACKOFF_MAX_MS);
          const until = now + backoff;
          this.ctx.storage.sql.exec(
            "INSERT INTO bridge_meta(key, value) VALUES ('alarm_backoff_streak', ?), ('alarm_backoff_until', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            String(streak), String(until),
          );
          desired = Math.min(desired, until);
        }
      }
    }
    const prev = this._alarmChain ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const current = await this.ctx.storage.getAlarm();
      if (force || !current || current <= now || desired < current) await this.ctx.storage.setAlarm(desired);
    });
    this._alarmChain = next;
    await next;
  }

  sweepExpiredLeases(now = Date.now()) {
    let swept = 0;
    let museExpired = 0;
    const expiredLeases = this.ctx.storage.sql.exec(
      "SELECT idempotency_key, attempts, execution_plane, target_agent, provider, attempts_summary FROM jobs WHERE status='running' AND lease_until IS NOT NULL AND lease_until<=?",
      now,
    ).toArray();
    for (const row of expiredLeases) {
      const dead = row.attempts >= 3;
      const nextStatus = dead ? 'dead_letter' : 'retry_wait';
      const nextRunAt = dead ? null : now + Math.min(300_000, Math.max(1, row.attempts) * 60_000);
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: row.attempts,
        at: now,
        provider: row.provider ?? row.target_agent ?? 'auto',
        plane: row.execution_plane || 'bridge-maintenance',
        code: 'LEASE_EXPIRED',
        status: nextStatus,
      });
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET lease_generation=COALESCE(lease_generation,0)+1, status=?, next_run_at=?, lease_until=NULL, last_error='Worker lease expired before completion', last_error_code='LEASE_EXPIRED', attempts_summary=?, updated_at=? WHERE idempotency_key=? AND status='running'",
        nextStatus, nextRunAt, nextSummary, now, row.idempotency_key,
      );
      this.recordHopTelemetry(row.idempotency_key, 'lease_expired', {
        agent: row.provider ?? row.target_agent ?? 'auto',
        status: nextStatus,
        source: row.execution_plane || 'bridge-maintenance',
        extra: { stuck_detected: true, attempts: row.attempts },
      }, now);
      swept += 1;
    }

    const handoffSql = EXTERNAL_HANDOFF_AGENTS.map(a => `'${a}'`).join(',');
    const expiredMuse = this.ctx.storage.sql.exec(
      `SELECT idempotency_key,target_agent FROM jobs WHERE (target_agent IN (${handoffSql}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NOT NULL AND handoff_expires_at<=?`,
      now,
    ).toArray();
    for (const row of expiredMuse) {
      const agent = row.target_agent;
      const label = agent === 'chatgpt' ? 'ChatGPT' : (agent === 'muse' ? 'Muse' : TELEGRAM_AGENTS[agent].displayName);
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        "UPDATE jobs SET status='blocked', next_run_at=NULL, last_error=?, updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')",
        `${label} external handoff expired without connector callback/completion`, now, row.idempotency_key,
      );
      this.recordHopTelemetry(row.idempotency_key, `${agent}_handoff_expired`, {
        agent,
        status: 'blocked',
        source: 'bridge-maintenance',
      }, now);
      museExpired += 1;
    }
    this.invalidateJobsStatusCounts();
    const legacyMuse = this.ctx.storage.sql.exec(
      `SELECT idempotency_key,target_agent FROM jobs WHERE (target_agent IN (${handoffSql}) OR (target_agent='chatgpt' AND execution_plane='chatgpt-connector')) AND status IN ('queued','retry_wait') AND handoff_expires_at IS NULL`,
    ).toArray();
    for (const row of legacyMuse) {
      const agent = row.target_agent;
      const label = agent === 'chatgpt' ? 'ChatGPT' : (agent === 'muse' ? 'Muse' : TELEGRAM_AGENTS[agent].displayName);
      this.ctx.storage.sql.exec("UPDATE jobs SET status='blocked',next_run_at=NULL,last_error=?,updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')", `${label} target has no configured executor; legacy handoff reconciled`, now, row.idempotency_key);
      this.recordHopTelemetry(row.idempotency_key, `${agent}_legacy_handoff_reconciled`, { agent, status: 'blocked', source: 'bridge-maintenance' }, now);
      museExpired += 1;
    }
    return { swept, museExpired };
  }

  async expireOfflineTelegramJobs(now = Date.now()) {
    if (this.controlMode() !== 'RUNNING' || this.activeDaemonSockets(now).length > 0) return { blocked: 0, notified: 0 };
    this.invalidateJobsStatusCounts();
    const expired = this.ctx.storage.sql.exec(`SELECT idempotency_key,reply_target FROM jobs WHERE status IN ('queued','retry_wait') AND offline_deadline_at IS NOT NULL AND offline_deadline_at<=? AND (target_agent IS NULL OR target_agent NOT IN (${EXTERNAL_HANDOFF_AGENTS.map(a => `'${a}'`).join(',')})) LIMIT 50`, now).toArray();
    for (const row of expired) {
      const changed = this.ctx.storage.sql.exec("UPDATE jobs SET status='blocked',next_run_at=?,last_error='No local daemon or free cloud provider completed this task before its offline deadline',updated_at=? WHERE idempotency_key=? AND status IN ('queued','retry_wait')", now, now, row.idempotency_key);
      if (changed.rowsWritten) this.recordHopTelemetry(row.idempotency_key, 'offline_deadline', { agent: 'bridge', status: 'blocked', source: 'bridge-maintenance' }, now);
    }
    const pending = this.ctx.storage.sql.exec("SELECT idempotency_key,reply_target,offline_notice_attempts FROM jobs WHERE status='blocked' AND offline_deadline_at IS NOT NULL AND offline_notice_sent_at IS NULL AND offline_notice_attempts<3 AND next_run_at<=? LIMIT 20", now).toArray();
    let notified = 0;
    for (const row of pending) {
      const notice = await deliverViaOutbox({ state: this, enqueue: row.reply_target ? { jobKey: row.idempotency_key, replyTarget: row.reply_target, output: 'offline-blocked-notice' } : null, env: this.env, replyTarget: row.reply_target, idempotencyKey: row.idempotency_key, taskSummary: '', resultSummary: 'Your task could not run while the laptop was offline and all free cloud providers were unavailable. Please try again later.', ok: false, provider: 'bridge', jobStatus: 'blocked' });
      const sent = notice?.delivered === true;
      this.ctx.storage.sql.exec('UPDATE jobs SET offline_notice_attempts=offline_notice_attempts+1,offline_notice_sent_at=?,next_run_at=? WHERE idempotency_key=? AND status=\'blocked\' AND offline_notice_sent_at IS NULL', sent ? now : null, sent ? null : now + cloudRetryDelayMs(row.offline_notice_attempts + 1, row.idempotency_key), row.idempotency_key);
      await recordTelegramReplyDelivery(this, row.idempotency_key, row.reply_target, notice, 'bridge');
      if (sent) notified++;
    }
    return { blocked: expired.length, notified };
  }

  controlMode() {
    // N141/N140: missing control row defaults PAUSED (docs), cached 2s.
    const now = Date.now();
    if (this._controlCache && now - this._controlCache.at < 2000) return this._controlCache.mode;
    const mode = this.ctx.storage.sql.exec('SELECT mode FROM bridge_control WHERE id=1').toArray()[0]?.mode ?? 'PAUSED';
    this._controlCache = { mode, at: now };
    return mode;
  }

  setControlMode(mode) {
    if (!['PAUSED', 'RUNNING', 'STOPPED'].includes(mode)) throw new Error('Invalid control mode');
    const previous = this.controlMode();
    this.ctx.storage.sql.exec('INSERT INTO bridge_control (id, mode) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET mode=excluded.mode', mode);
    this._controlCache = { mode, at: Date.now() };
    if (previous !== 'RUNNING' && mode === 'RUNNING') {
      const now = Date.now();
      this.ctx.waitUntil?.(Promise.all([
        this.resumeCloudJobs(now),
        this.scheduleMaintenance(now),
      ]).catch(() => {}));
    }
    return { mode };
  }

  async resumeCloudJobs(now = Date.now()) {
    this.tx(() => this.sweepExpiredLeases(now));
    if (this.controlMode() !== 'RUNNING') return { scheduled: 0 };
    const connected = this.activeDaemonSockets(now).length;
    const recentDaemonActivityAt = connected > 0
      ? (this.ctx.storage.sql.exec(
          "SELECT MAX(COALESCE(heartbeat_at, updated_at)) AS last_active FROM jobs WHERE status='running' AND execution_plane='local-daemon' AND (lease_until IS NULL OR lease_until>?)",
          now,
        ).toArray()[0]?.last_active ?? 0)
      : 0;
    const daemonBusyRecently = connected > 0 && recentDaemonActivityAt > 0 && (now - Number(recentDaemonActivityAt)) < UNCLAIMED_LOCAL_FAILOVER_MS;
    // Page past ineligible rows: a fixed first-32 window starved an
    // eligible job at position 33 forever (external review). Bounded
    // scan: 16 pages x 32 = 512 rows max per resume.
    let scheduled = 0;
    const tasks = [];
    let scanned = 0;
    let cursorUpdatedAt = -1;
    let cursorKey = '';
    for (let page = 0; page < 16 && scheduled < 8; page++) {
    const rows = this.ctx.storage.sql.exec(
      `SELECT idempotency_key,decision_json,target_agent,execution_plane,next_run_at,status,updated_at,heartbeat_at FROM jobs WHERE attempts<3 AND (status='queued' OR (status='retry_wait' AND (next_run_at<=? OR (execution_plane='local-daemon' AND ?=0 AND json_extract(decision_json,'$.fallback') IS NOT 0 AND (json_extract(decision_json,'$.untrusted_source') IS NOT 1 OR json_extract(decision_json,'$.fallback') IS 1))))) AND (updated_at > ? OR (updated_at = ? AND idempotency_key > ?)) ORDER BY updated_at, idempotency_key LIMIT 32`,
      now, connected, cursorUpdatedAt, cursorUpdatedAt, cursorKey,
    ).toArray();
    if (!rows.length) break;
    const lastRow = rows[rows.length - 1];
    cursorUpdatedAt = Number(lastRow.updated_at ?? 0);
    cursorKey = String(lastRow.idempotency_key ?? '');
    scanned += rows.length;
    for (const row of rows) {
      if (scheduled >= 8) break;
      const decision = { ...safeJsonParse(row.decision_json, {}), control_mode: 'RUNNING' };
      const isCloudOnlyTarget = Boolean(row.target_agent && CLOUD_ONLY_TARGET_AGENTS.includes(row.target_agent));
      const fallbackAllowed = decision.untrusted_source ? decision.fallback === true : decision.fallback !== false;
      if (!isCloudOnlyTarget && decision.fallback === false && (decision.untrusted_source || (row.target_agent && row.target_agent !== 'auto'))) continue;
      if (!isCloudOnlyTarget && decision.untrusted_source && decision.fallback !== true) continue;
      const stalledLocalRetry = row.status === 'retry_wait' && row.execution_plane === 'local-daemon' && connected === 0 && fallbackAllowed;
      if (row.status === 'retry_wait' && Number(row.next_run_at || 0) > now && !stalledLocalRetry) continue;
      const elapsedQueued = now - Number(row.updated_at || 0);
      const recentJobHeartbeat = row.heartbeat_at != null && (now - Number(row.heartbeat_at)) < UNCLAIMED_LOCAL_FAILOVER_MS;
      const failoverThreshold = daemonBusyRecently ? DEFAULT_JOB_LEASE_MS : UNCLAIMED_LOCAL_FAILOVER_MS;
      const unclaimedLocalFailover = row.status === 'queued'
        && row.execution_plane === 'local-daemon'
        && !isCloudOnlyTarget
        && !isExternalHandoffAgent(row.target_agent)
        && fallbackAllowed
        && !recentJobHeartbeat
        && elapsedQueued >= failoverThreshold;
      if (isExternalHandoffAgent(row.target_agent) || (!isCloudOnlyTarget && row.execution_plane === 'local-daemon' && connected > 0 && !unclaimedLocalFailover)) continue;
      const effectiveConnected = unclaimedLocalFailover ? 0 : connected;
      const effectiveDecision = unclaimedLocalFailover
        ? { ...decision, fallback: decision.fallback !== false }
        : decision;
      if (!isCloudEligible({ targetAgent: effectiveDecision.target_agent || row.target_agent || 'auto', daemonsConnected: effectiveConnected, env: this.env, fallback: Boolean(effectiveDecision.fallback), forceCloudFallback: unclaimedLocalFailover })) continue;
      tasks.push(runCloudExecutionForJob({
        env: this.env,
        state: () => this,
        key: row.idempotency_key,
        decision: effectiveDecision,
        daemonsConnected: connected,
        forceCloudFallback: unclaimedLocalFailover,
        options: stalledLocalRetry ? { allowEarlyRetry: true } : {},
      }));
      scheduled += 1;
    }
    }
    if (tasks.length) this.ctx.waitUntil?.(Promise.allSettled(tasks));
    return { scheduled, scanned };
  }

  recordSlackEvent(event) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO slack_inbox (event_id, event_json, received_at) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
      event.eventId, JSON.stringify(event), Date.now(),
    );
    this.ctx.waitUntil?.(this.scheduleMaintenance(Date.now(), null, { coalesce: true }).catch(() => {}));
    return result.rowsWritten > 0;
  }

  checkTelegramRate(userId, now = Date.now()) {
    // N137: 20 updates/min/user for public users.
    return this.tx(() => {
      const key = `tg-rate:${String(userId).slice(0, 64)}`;
      const rec = this.ctx.storage.sql.exec('SELECT count, window_start FROM oauth_register_attempts WHERE bucket=?', key).toArray()[0];
      if (!rec || now - rec.window_start >= 60_000) {
        this.ctx.storage.sql.exec('INSERT OR REPLACE INTO oauth_register_attempts (bucket, count, window_start) VALUES (?, 1, ?)', key, now);
        return { allowed: true };
      }
      if (rec.count >= 20) return { allowed: false, retryAfterSec: Math.ceil((rec.window_start + 60_000 - now) / 1000) };
      this.ctx.storage.sql.exec('UPDATE oauth_register_attempts SET count=count+1 WHERE bucket=?', key);
      return { allowed: true };
    });
  }

  claimEvent(eventId, source) {
    const result = this.ctx.storage.sql.exec(
      'INSERT INTO inbound_events (transport, event_id, received_at) VALUES (?, ?, ?) ON CONFLICT (transport, event_id) DO NOTHING',
      source, eventId, Date.now(),
    );
    this.ctx.waitUntil?.(this.scheduleMaintenance(Date.now(), null, { coalesce: true }).catch(() => {}));
    return result.rowsWritten > 0;
  }

  // F8: release a claimEvent claim so a failed processing attempt can
  // be retried (Telegram redelivery) instead of being deduped away.
  releaseEvent(eventId, source) {
    const result = this.ctx.storage.sql.exec(
      'DELETE FROM inbound_events WHERE transport=? AND event_id=?',
      source, eventId,
    );
    return result.rowsWritten > 0;
  }

  enqueue(key, payload, decision) {
    const now = Date.now();
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO jobs (idempotency_key,payload_json,decision_json,status,created_at,updated_at) VALUES (?,?,?,\'queued\',?,?)', key, canonicalJsonStringify(payload), canonicalJsonStringify(decision), now, now);
    return this.ctx.storage.sql.exec('SELECT status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
  }

  async dispatchEvent(eventId, source, payload, decision, options = {}) {
    const key = String(eventId);
    const timestamp = Date.now();
    const targetAgent = decision?.target_agent ?? payload?.target_agent ?? null;
    const replyTarget = decision?.reply_target ?? payload?.reply_target ?? null;
    const correlationId = decision?.correlation_id ?? payload?.correlation_id ?? key;
    // ChatGPT is a consensus-only handoff participant: a chatgpt job
    // carrying a consensus session with fallback:false queues on
    // chatgpt-connector with a handoff TTL and is never daemon-claimed
    // or mesh-answered. Ordinary chatgpt routing is unchanged.
    const isChatgptConsensusHandoff = targetAgent === 'chatgpt'
      && typeof payload?.consensus?.session_id === 'string' && payload.consensus.session_id.length > 0
      && decision?.fallback === false;
    const isHandoffTarget = isExternalHandoffAgent(targetAgent) || isChatgptConsensusHandoff;
    const executionPlane = isHandoffTarget
      ? `${targetAgent}-connector`
      : (targetAgent === 'multimodal' ? 'cloudflare-edge' : (options.executionPlane || 'local-daemon'));
    const maxQueued = clampInt(options.maxQueued ?? this.env.MAX_QUEUED_JOBS, 50, 1, 10_000);
    const handoffTtlEnv = isChatgptConsensusHandoff ? 'CHATGPT_HANDOFF_TTL_MS' : TELEGRAM_AGENTS[targetAgent]?.ttlEnv;
    const handoffExpiresAt = isHandoffTarget
      ? timestamp + Math.max(1000, Number(options.handoffTtlMs ?? this.env[handoffTtlEnv] ?? MUSE_HANDOFF_TTL_MS) || MUSE_HANDOFF_TTL_MS)
      : null;
    // Media honesty audit: explicit unreadable marker + reason travel in
    // the payload; surface them in telemetry so blind media jobs are
    // distinguishable from read ones without exposing media content.
    const mediaUnreadableReason = typeof payload?.media_unreadable_reason === 'string'
      ? payload.media_unreadable_reason.slice(0, 120)
      : (typeof payload?.media?.media_unreadable_reason === 'string' ? payload.media.media_unreadable_reason.slice(0, 120) : null);
    const mediaUnreadable = payload?.media_unreadable === true || payload?.media?.media_unreadable === true;
    const mediaReferenceQueued = payload?.media_reference_queued === true || payload?.media?.media_reference_queued === true;
    const mediaReferenceTtlMs = Math.min(7 * 24 * 3600 * 1000, Math.max(60000, Number(this.env.TELEGRAM_MEDIA_REFERENCE_TTL_MS) || 24 * 3600 * 1000));
    const mode = decision?.mode ?? payload?.mode ?? 'router';
    const approvalId = typeof payload?.approval_id === 'string' ? payload.approval_id : typeof decision?.approval_id === 'string' ? decision.approval_id : null;
    // Expected-output gate (G1): an invalid/unknown schema is a typed
    // reject at dispatch and is never stored. Absent schema = legacy.
    const expectedOutput = resolveExpectedOutputSchema(payload, decision);
    if (expectedOutput.error) {
      return { blocked: true, status: 'rejected', reason: expectedOutput.error, error_code: 'EXPECTED_OUTPUT_SCHEMA_INVALID', idempotency_key: key, ...(expectedOutput.details ? { details: expectedOutput.details } : {}) };
    }
    // W3C trace context (G2): valid incoming traceparent wins (child
    // span); malformed/absent derives deterministically from the job
    // key so dedup replays stay identical. Correlation only.
    const trace = resolveDispatchTrace({ traceparent: payload?.traceparent ?? decision?.traceparent ?? options.traceparent ?? null, seed: key });
    this._lastTrace = { job_id: key, trace_id: trace.trace_id, span_id: trace.span_id, parent_span_id: trace.parent_span_id, origin: trace.origin };
    // Approval fingerprint binds executor + destination + fallback
    // policy, not just task text: approving a local review must not
    // authorize silently rerouting it to an external provider.
    const expectedTaskHash = PRIVILEGED_MODES.has(mode) && approvalId
      ? await sha256Hex(approvalFingerprintInput(approvalScopeRecord({ jobKey: key, action: mode,
          task: decision?.task ?? payload?.task ?? '', targetAgent: targetAgent ?? '', replyTarget: replyTarget ?? '',
          fallback: (decision?.fallback ?? payload?.fallback) === true,
          maxCostUsd: decision?.max_cost_usd ?? payload?.max_cost_usd ?? null,
          writeScope: decision?.write_scope ?? payload?.write_scope ?? null,
          dataSources: decision?.data_sources ?? payload?.data_sources ?? null,
          durationSeconds: decision?.duration_seconds ?? payload?.duration_seconds ?? null })))
      : null;

    const outcome = this.tx(() => {
      const replay = options.replay;
      if (replay && this.ctx.storage.sql.exec(
        'SELECT 1 FROM inbound_events WHERE transport=? AND event_id=?', replay.source, replay.id,
      ).toArray().length) {
        return { deduplicated: true, idempotency_key: key };
      }
      const payloadJson = canonicalJsonStringify(payload);
      const decisionJson = canonicalJsonStringify(decision);
      const existing = this.ctx.storage.sql.exec('SELECT payload_json,decision_json,status FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (existing) {
        const existingPayloadCanonical = canonicalJsonStringify(safeJsonParse(existing.payload_json, existing.payload_json));
        const existingDecisionCanonical = canonicalJsonStringify(safeJsonParse(existing.decision_json, existing.decision_json));
        if (existingPayloadCanonical !== payloadJson || existingDecisionCanonical !== decisionJson) {
          return { conflict: true, idempotency_key: key, status: existing.status };
        }
        return { deduplicated: true, idempotency_key: key, status: existing.status };
      }

      const controlMode = this.controlMode();
      if (controlMode === 'STOPPED') {
        return { blocked: true, status: 'stopped', idempotency_key: key };
      }

      // Round15 quota: cap the queue-depth count scan at maxQueued
      // (only >= maxQueued matters; queue_depth is capped at maxQueued
      // when full) instead of COUNT(*) over every queued/retry row on
      // every dispatch — same capped-count pattern as oauth_clients.
      const queuedCount = this.ctx.storage.sql.exec("SELECT COUNT(*) AS c FROM (SELECT 1 FROM jobs WHERE status IN ('queued', 'retry_wait') LIMIT ?)", maxQueued).toArray()[0]?.c ?? 0;
      if (queuedCount >= maxQueued) {
        return { queue_full: true, queue_depth: queuedCount, max_queued: maxQueued, retry_after_sec: 30 };
      }

      if (PRIVILEGED_MODES.has(mode)) {
        if (!approvalId) {
          this.recordHopTelemetry(key, 'hitl_dispatch_blocked', { agent: mode, status: 'approval_required', source }, timestamp);
          return { blocked: true, status: 'blocked', reason: 'approval_required', idempotency_key: key };
        }
        const approval = this.ctx.storage.sql.exec(
          'SELECT job_key, action, status, task_hash, expires_at, consumed FROM hitl_approvals WHERE approval_id=?', approvalId,
        ).toArray()[0];
        if (!approval || approval.job_key !== key || approval.action !== mode || approval.status !== 'APPROVED' || approval.consumed !== 0 || (approval.expires_at != null && approval.expires_at <= timestamp) || !approval.task_hash || !timingSafeEqual(approval.task_hash, expectedTaskHash ?? '')) {
          this.recordHopTelemetry(key, 'hitl_dispatch_blocked', { agent: mode, status: 'approval_invalid', source }, timestamp);
          return { blocked: true, status: 'blocked', reason: 'approval_invalid', idempotency_key: key };
        }
        const consumed = this.ctx.storage.sql.exec('UPDATE hitl_approvals SET consumed=1, consumed_at=? WHERE approval_id=? AND consumed=0 AND status=\'APPROVED\'', timestamp, approvalId);
        if (consumed.rowsWritten !== 1) return { blocked: true, status: 'blocked', reason: 'approval_invalid', idempotency_key: key };
        this.recordHopTelemetry(key, 'hitl_consumed', { agent: mode, status: 'consumed', source: 'bridge-hitl' }, timestamp);
      }

      // Admission / load-shedding (G6), exact-'1' default-off. Runs
      // after dedup/conflict/queue-full/approval checks so replays and
      // parked approvals never consume tokens; control never shed.
      if (isAdmissionEnabled(this.env)) {
        const slo = computeSloBudget({ jobs: {}, quotaMetering: this.quotaMeteringSnapshot(), now: timestamp });
        const admission = this._admission.admit({
          agent: targetAgent ?? 'auto',
          channel: source,
          // Caller priority_class is downgrade-only (P0): 'control'
          // derives solely from approval-consumed privileged modes.
          priorityClass: normalizePriorityClass(payload?.priority_class ?? decision?.priority_class, { approvalConsumed: PRIVILEGED_MODES.has(mode), mode, source }),
          quotaPressure: slo.quota_pressure,
          inflight: queuedCount,
        });
        if (!admission.admitted) {
          return { load_shed: true, status: 'load_shed', reason: admission.reason, error_code: admission.error_code, retry_after_sec: admission.retry_after_sec, priority_class: admission.priority_class, idempotency_key: key };
        }
      }
      this.ctx.storage.sql.exec(
        'INSERT INTO inbound_events (transport,event_id,received_at) VALUES (?,?,?) ON CONFLICT (transport, event_id) DO NOTHING',
        source, key, timestamp,
      );
      if (replay) this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO inbound_events (transport,event_id,received_at) VALUES (?,?,?)',
        replay.source, replay.id, timestamp,
      );
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        "INSERT INTO jobs (idempotency_key,payload_json,decision_json,status,target_agent,reply_target,correlation_id,execution_plane,handoff_expires_at,created_at,updated_at,offline_deadline_at) VALUES (?,?,?,'queued',?,?,?,?,?,?,?,?)",
        key, payloadJson, decisionJson, targetAgent, replyTarget, correlationId, executionPlane, handoffExpiresAt, timestamp, timestamp,
        source === 'telegram' && !isHandoffTarget && /^telegram:-?\d+/.test(String(replyTarget || '')) ? timestamp + (mediaReferenceQueued ? mediaReferenceTtlMs : TELEGRAM_OFFLINE_DEADLINE_MS) : null,
      );
      this.recordHopTelemetry(key, 'enqueued', { agent: targetAgent ?? 'auto', status: 'queued', source, extra: { trace_id: trace.trace_id, span_id: trace.span_id, ...(trace.parent_span_id ? { parent_span_id: trace.parent_span_id } : {}), ...(isHandoffTarget ? { handoff_expires_at: handoffExpiresAt } : {}), ...(mediaUnreadable ? { media_unreadable: true, media_unreadable_reason: mediaUnreadableReason } : {}) } }, timestamp);
      if (mediaUnreadable) this.recordHopTelemetry(key, 'media_unreadable', { agent: targetAgent ?? 'auto', status: 'unreadable', source, extra: { media_unreadable: true, media_unreadable_reason: mediaUnreadableReason, media_type: typeof payload?.media?.type === 'string' ? payload.media.type.slice(0, 32) : null } }, timestamp);
      if (mediaReferenceQueued) this.recordHopTelemetry(key, 'media_reference_queued', { agent: targetAgent ?? 'auto', status: 'reference_queued', source, extra: { media_reference_queued: true, media_type: typeof payload?.media?.type === 'string' ? payload.media.type.slice(0, 32) : null, file_size: Number(payload?.media_reference?.file_size ?? payload?.media?.file_size) || null, extension: typeof (payload?.media_reference?.extension ?? payload?.media?.extension) === 'string' ? String(payload?.media_reference?.extension ?? payload?.media?.extension).slice(0, 16) : null } }, timestamp);
      return {
        deduplicated: false,
        idempotency_key: key,
        status: 'queued',
        trace_id: trace.trace_id,
        span_id: trace.span_id,
        traceparent: trace.traceparent,
        ...(handoffExpiresAt ? { handoff_expires_at: handoffExpiresAt } : {}),
        control_mode: controlMode,
        daemons_connected: this.activeDaemonSockets(timestamp).length,
      };
    });

    if (!outcome.deduplicated && !outcome.conflict && !outcome.blocked && !outcome.queue_full && !outcome.load_shed) {
      if (!isHandoffTarget) this.broadcastJobAvailable(key, targetAgent);
      const isCloudOnlyTarget = Boolean(targetAgent && CLOUD_ONLY_TARGET_AGENTS.includes(targetAgent));
      const allowFailover = decision?.untrusted_source ? decision?.fallback === true : decision?.fallback !== false;
      const cloudAvailable = isCloudEligible({ targetAgent: targetAgent ?? 'auto', daemonsConnected: 0, env: this.env, fallback: allowFailover });
      const failoverAt = (executionPlane === 'local-daemon' && !isCloudOnlyTarget && allowFailover && cloudAvailable)
        ? timestamp + UNCLAIMED_LOCAL_FAILOVER_MS
        : null;
      this.ctx.waitUntil?.(this.scheduleMaintenance(timestamp, handoffExpiresAt ? handoffExpiresAt + 1000 : failoverAt).catch(() => {}));
    }
    return outcome;
  }

  _checkLeaseGenerationFence(row, providedLeaseGeneration) {
    const hasProvided = providedLeaseGeneration !== null && providedLeaseGeneration !== undefined;
    const expectedGen = Number(row.lease_generation ?? 0);
    if (hasProvided) {
      const num = Number(providedLeaseGeneration);
      if (!Number.isFinite(num) || num !== expectedGen) {
        return { ok: false, updated: false, fenced: true, stale_lease: true, reason: 'stale_lease_generation', error: 'STALE_LEASE_GENERATION' } // N135: no expected token/generation echoed;
      }
    } else if (Number(row.legacy_fence_mode ?? 1) === 0) {
      return { ok: false, updated: false, fenced: true, stale_lease: true, reason: 'stale_lease_generation', error: 'STALE_LEASE_GENERATION' } // N135: no expected token/generation echoed;
    }
    return null;
  }

  claimJobForCloud(key, executionPlane = 'cloudflare-edge', { allowEarlyRetry = false, legacyFenceMode = true } = {}) {
    const now = Date.now();
    const fenceModeVal = legacyFenceMode === false ? 0 : 1;
    const claimed = this.tx(() => {
      if (this.controlMode() !== 'RUNNING') return null;
      this.invalidateJobsStatusCounts();
      const rows = allowEarlyRetry
        ? this.ctx.storage.sql.exec(
            "UPDATE jobs SET lease_generation=COALESCE(lease_generation,0)+1, status='running',attempts=attempts+1,lease_token=?,execution_plane=?,provider=NULL,last_error=NULL,error_details=NULL,heartbeat_at=NULL,lease_until=?,next_run_at=NULL,legacy_fence_mode=?,updated_at=? WHERE idempotency_key=? AND attempts<3 AND COALESCE(execution_plane,'') NOT LIKE '%-connector' AND status IN ('queued','retry_wait') RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_generation,lease_until,target_agent,reply_target,execution_plane,legacy_fence_mode",
            randomLeaseToken(), executionPlane, now + DEFAULT_JOB_LEASE_MS, fenceModeVal, now, key,
          ).toArray()
        : this.ctx.storage.sql.exec(
            "UPDATE jobs SET lease_generation=COALESCE(lease_generation,0)+1, status='running',attempts=attempts+1,lease_token=?,execution_plane=?,provider=NULL,last_error=NULL,error_details=NULL,heartbeat_at=NULL,lease_until=?,next_run_at=NULL,legacy_fence_mode=?,updated_at=? WHERE idempotency_key=? AND attempts<3 AND COALESCE(execution_plane,'') NOT LIKE '%-connector' AND (status='queued' OR (status='retry_wait' AND (next_run_at IS NULL OR next_run_at<=?))) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_generation,lease_until,target_agent,reply_target,execution_plane,legacy_fence_mode",
            randomLeaseToken(), executionPlane, now + DEFAULT_JOB_LEASE_MS, fenceModeVal, now, key, now,
          ).toArray();
      const row = rows[0];
      if (!row) return null;
      this.recordHopTelemetry(row.idempotency_key, 'claimed_cloud', { agent: row.target_agent ?? 'auto', status: 'running', source: executionPlane }, now);
      return {
        idempotency_key: row.idempotency_key,
        payload: safeJsonParse(row.payload_json, {}),
        decision: safeJsonParse(row.decision_json, {}),
        status: row.status,
        attempts: row.attempts,
        lease_token: row.lease_token,
        lease_generation: row.lease_generation,
        lease_until: row.lease_until,
        target_agent: row.target_agent ?? null,
        reply_target: row.reply_target ?? null,
        execution_plane: row.execution_plane ?? executionPlane,
        legacy_fence_mode: Boolean(row.legacy_fence_mode ?? 1),
      };
    });
    if (claimed) {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, claimed.lease_until + 1000).catch(() => {}));
    }
    return claimed;
  }

  markCloudDispatched(key, { leaseToken, leaseGeneration = null, lease_generation = null, provider = 'github-runner', executionPlane = 'github-cloud', leaseMs = 600_000 } = {}) {
    const now = Date.now();
    const leaseUntil = now + leaseMs;
    const outcome = this.tx(() => {
      const row = this.ctx.storage.sql.exec(
        'SELECT status, lease_token, lease_generation, lease_until, legacy_fence_mode FROM jobs WHERE idempotency_key=?',
        key,
      ).toArray()[0];
      if (!row) return { updated: false };
      const fenced = this._checkLeaseGenerationFence(row, lease_generation ?? leaseGeneration);
      if (fenced) return fenced;
      this.invalidateJobsStatusCounts();
      const result = this.ctx.storage.sql.exec(
        "UPDATE jobs SET provider=?,execution_plane=?,lease_until=MAX(lease_until,?),updated_at=? WHERE idempotency_key=? AND status='running' AND lease_token=? AND lease_until>?",
        provider, executionPlane, leaseUntil, now, key, leaseToken ?? 0, now,
      );
      if (!result.rowsWritten) return { updated: false };
      return { updated: true, status: 'running', provider, execution_plane: executionPlane, lease_generation: row.lease_generation ?? 0 };
    });
    if (outcome?.updated) {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, leaseUntil + 1000).catch(() => {}));
    }
    return outcome;
  }

  jobStatus(key) {
    // N140: reads are read-only; lease sweep runs in alarm/claim paths.
    const row = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,next_run_at,lease_until,lease_generation,heartbeat_at,handoff_expires_at,last_error,error_details,last_error_code,attempts_summary,result_json,provider,target_agent,reply_target,correlation_id,execution_plane,updated_at FROM jobs WHERE idempotency_key=?', key).toArray()[0];
    if (!row) return null;
    return {
      idempotency_key: row.idempotency_key,
      status: row.status,
      is_terminal_failure: row.status === 'dead_letter',
      attempts: row.attempts,
      next_run_at: row.next_run_at,
      lease_until: row.lease_until ?? null,
      lease_generation: row.lease_generation ?? 0,
      heartbeat_at: row.heartbeat_at ?? null,
      ...(row.handoff_expires_at != null ? { handoff_expires_at: row.handoff_expires_at } : {}),
      error: row.last_error,
      error_details: safeJsonParse(row.error_details, null),
      last_error_code: row.last_error_code ?? null,
      attempts_summary: safeJsonParse(row.attempts_summary, row.attempts_summary ?? null),
      output: safeJsonParse(row.result_json, null),
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      correlation_id: row.correlation_id ?? null,
      execution_plane: row.execution_plane ?? 'local-daemon',
      updated_at: row.updated_at,
      executor_identity: this.executorIdentity(key),
      delivery_outbox: this.listDeliveryOutbox(key),
    };
  }

  listJobs({ status = null, provider = null, limit = 50, offset = 0 } = {}) {
    // N140: read-only (no sweep on poll).
    const safeLimit = clampInt(limit, 50, 1, 100);
    const safeOffset = clampInt(offset, 0, 0, 1_000_000);
    const clauses = [];
    const params = [];
    if (typeof status === 'string' && status.trim()) { clauses.push('status = ?'); params.push(status.trim()); }
    if (typeof provider === 'string' && provider.trim()) { clauses.push('provider = ?'); params.push(provider.trim()); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS total FROM jobs ${where}`, ...params).toArray()[0]?.total ?? 0;
    const rows = this.ctx.storage.sql.exec(
      `SELECT idempotency_key,status,attempts,provider,target_agent,reply_target,correlation_id,execution_plane,last_error,error_details,updated_at FROM jobs ${where} ORDER BY updated_at DESC, idempotency_key ASC LIMIT ? OFFSET ?`,
      ...params, safeLimit, safeOffset,
    ).toArray();
    const jobs = rows.map(row => ({
      idempotency_key: row.idempotency_key,
      status: row.status,
      is_terminal_failure: row.status === 'dead_letter',
      attempts: row.attempts,
      provider: row.provider ?? null,
      target_agent: row.target_agent ?? null,
      reply_target: row.reply_target ?? null,
      correlation_id: row.correlation_id ?? null,
      execution_plane: row.execution_plane ?? 'local-daemon',
      error: row.last_error ?? null,
      error_details: safeJsonParse(row.error_details, null),
      updated_at: row.updated_at,
    }));
    return {
      jobs,
      total,
      limit: safeLimit,
      offset: safeOffset,
      has_more: safeOffset + jobs.length < total,
    };
  }

  purgeJobs({ statuses, prefixes, status, prefix, olderThan = null, olderThanMs = null, confirmAll = false, actor = 'admin' } = {}) {
    const allowedStatuses = new Set(['queued', 'running', 'retry_wait', 'blocked', 'succeeded', 'dead_letter']);
    const rawStatuses = statuses ?? (status !== undefined ? [status] : undefined);
    const hasExplicitStatusFilter = rawStatuses !== undefined;
    const requestedStatuses = rawStatuses ?? (confirmAll ? [...allowedStatuses] : ['dead_letter', 'retry_wait', 'running', 'queued']);
    const validStatuses = (Array.isArray(requestedStatuses) ? requestedStatuses : [requestedStatuses])
      .filter(s => typeof s === 'string' && allowedStatuses.has(s));
    const rawPrefixes = prefixes ?? (prefix !== undefined ? [prefix] : undefined);
    const hasExplicitPrefixFilter = rawPrefixes !== undefined;
    const safePrefixes = (Array.isArray(rawPrefixes) ? rawPrefixes : rawPrefixes !== undefined ? [rawPrefixes] : [])
      .filter(p => typeof p === 'string' && p.length > 0 && !/^[%_\\]+$/.test(p));
    const now = Date.now();
    let cutoffTs = null;
    if (olderThanMs !== null && olderThanMs !== undefined && Number.isFinite(Number(olderThanMs)) && Number(olderThanMs) >= 0) {
      cutoffTs = now - Number(olderThanMs);
    } else if (olderThan !== null && olderThan !== undefined && olderThan !== '') {
      const m = typeof olderThan === 'string' ? olderThan.trim().match(/^(\d+)\s*(ms|s|m|h|d)$/i) : null;
      if (m) {
        const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2].toLowerCase()];
        cutoffTs = now - Number(m[1]) * mult;
      } else if (Number.isFinite(Number(olderThan))) {
        cutoffTs = Number(olderThan);
      } else {
        const parsedTs = Date.parse(String(olderThan));
        if (Number.isFinite(parsedTs)) cutoffTs = parsedTs;
      }
    }
    const auditId = crypto.randomUUID();
    return this.tx(() => {
      const all = this.ctx.storage.sql.exec('SELECT idempotency_key,status,attempts,provider,target_agent,reply_target,last_error,execution_plane,updated_at FROM jobs ORDER BY updated_at ASC LIMIT 2000').toArray();
      const matched = ((hasExplicitStatusFilter && validStatuses.length === 0) || (hasExplicitPrefixFilter && safePrefixes.length === 0))
        ? []
        : all.filter(row => {
            const statusOk = validStatuses.length === 0 || validStatuses.includes(row.status);
            const prefixOk = safePrefixes.length === 0 || safePrefixes.some(p => row.idempotency_key.startsWith(p));
            const ageOk = cutoffTs === null || row.updated_at <= cutoffTs;
            return statusOk && prefixOk && ageOk;
          });
      this.invalidateJobsStatusCounts();
      for (const row of matched) {
        this.ctx.storage.sql.exec('DELETE FROM jobs WHERE idempotency_key=?', row.idempotency_key);
        // N146: keep inbound_events tombstones so purge cannot enable replay.
      }
      this.recordHopTelemetry(null, 'admin_purge', {
        agent: actor,
        status: 'completed',
        source: actor,
        extra: {
          audit_id: auditId,
          deleted_count: matched.length,
          filter: { statuses: validStatuses, prefixes: safePrefixes, older_than_cutoff: cutoffTs },
          ts: now,
        },
      }, now);
      return { purged: matched.length, audit_id: auditId, archived: matched.map(({ idempotency_key, status }) => ({ idempotency_key, status })) }; // N146 counts/ids only, no reply_target/last_error
    });
  }

  listAudits({ limit = 50, offset = 0, eventType = null } = {}) {
    const safeLimit = clampInt(limit, 50, 1, 100);
    const safeOffset = clampInt(offset, 0, 0, 1_000_000);
    const clauses = [];
    const params = [];
    if (typeof eventType === 'string' && eventType.trim()) {
      clauses.push('event_type = ?');
      params.push(eventType.trim());
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    // Round4 quota: unfiltered total is the maintained _auditRowCount
    // (recordHopTelemetry keeps it exact, pruneExpired nulls it) —
    // COUNT(*) scanned the whole retained window (<=1000 rows-read)
    // on every listAudits poll, same class status() already avoided.
    let total;
    if (!where) {
      if (this._auditRowCount == null) {
        this._auditRowCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0;
      }
      total = this._auditRowCount;
    } else {
      total = this.ctx.storage.sql.exec(`SELECT COUNT(*) AS total FROM audit_events ${where}`, ...params).toArray()[0]?.total ?? 0;
    }
    const totalEver = Math.max(this._auditTotalEver ?? 0, this.ctx.storage.sql.exec("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").toArray()[0]?.value ?? total);
    const rows = this.ctx.storage.sql.exec(
      `SELECT seq, event_type, source, detail, recorded_at, prev_hash, entry_hash FROM audit_events ${where} ORDER BY seq DESC LIMIT ? OFFSET ?`,
      ...params, safeLimit, safeOffset,
    ).toArray();
    const audits = rows.map(a => ({
      id: String(a.seq),
      event_type: a.event_type,
      actor: a.source,
      details: safeJsonParse(a.detail, null),
      created_at: new Date(a.recorded_at).toISOString(),
      prev_hash: a.prev_hash ?? null,
      entry_hash: a.entry_hash ?? null,
    }));
    return {
      audits,
      total,
      total_ever: Math.max(totalEver, total),
      retained_limit: MAX_AUDIT_ROWS,
      window_truncated: totalEver > total && !eventType,
      limit: safeLimit,
      offset: safeOffset,
      has_more: safeOffset + audits.length < total,
      // Hash-chain head for external checkpointing (deep-audit port):
      // tail truncation is only detectable against a checkpointed head.
      chain: {
        head_hash: this._auditChainHead ?? audits[0]?.entry_hash ?? null,
        genesis: AUDIT_CHAIN_GENESIS,
        checkpoint: this.latestAuditCheckpoint(),
      },
    };
  }

  // Operator-triggered chain verification over the retained window
  // (bounded by MAX_AUDIT_ROWS). Deliberately NOT part of status():
  // a <=1000-row read per poll is exactly the quota class status
  // caching exists to avoid.
  verifyAuditWindow() {
    const rows = this.ctx.storage.sql.exec(
      'SELECT seq, event_type, source, detail, recorded_at, prev_hash, entry_hash FROM audit_events ORDER BY seq ASC LIMIT ?',
      MAX_AUDIT_ROWS,
    ).toArray();
    const checkpoints = listAuditCheckpoints(this.ctx.storage.sql, MAX_AUDIT_CHECKPOINTS);
    const checkpointResult = verifyAuditCheckpoints(checkpoints);
    const latest = checkpoints[checkpoints.length - 1] ?? null;
    if (!checkpointResult.ok) return { ok: false, checked: 0, legacy_prefix: 0, anchored: Boolean(latest), first_bad_seq: checkpointResult.first_bad_seq, reason: checkpointResult.reason, retained: rows.length, retained_limit: MAX_AUDIT_ROWS, checkpoint: latest, checkpoints_checked: checkpointResult.checked };
    return { ...verifyAuditChain(rows, { checkpoint: latest }), retained: rows.length, retained_limit: MAX_AUDIT_ROWS, checkpoint: latest, checkpoints_checked: checkpointResult.checked };
  }

  claimNextJob(options = {}) {
    const now = Date.now();
    if (this.controlMode() !== 'RUNNING') return null;
    const leaseMs = Math.min(3_600_000, Math.max(30_000, Number(options.leaseMs) || DEFAULT_JOB_LEASE_MS)); // N146 lease cap 1h
    const legacyFenceMode = (options.legacyFenceMode === false || options.strictLeaseGeneration === true) ? 0 : 1;
    const targetAgent = typeof options.targetAgent === 'string' && options.targetAgent && options.targetAgent !== 'auto' ? options.targetAgent : null;
    if (targetAgent && CLOUD_ONLY_TARGET_AGENTS.includes(targetAgent)) return null;
    const cloudListSql = CLOUD_ONLY_TARGET_AGENTS.map(a => `'${a}'`).join(',');
    const claimed = this.tx(() => {
      this.sweepExpiredLeases(now);
      // EXPLAIN audit (ExecB): the previous single OR-status select
      // planned as SCAN jobs + temp B-tree (every job row read per
      // claim poll). Two indexed branches (queued / due retry_wait)
      // each walk jobs_status_updated_key in claim order and stop at
      // the first eligible row; the outer sort sees at most 2 rows.
      // INDEXED BY pins the retry branch to claim order instead of
      // jobs_claim range + sort of every due retry row. Semantics
      // unchanged: oldest updated_at, key tie-break, same filters.
      // chatgpt-connector handoffs are never locally claimable, in
      // BOTH the general and explicit-target branches (external
      // review: explicit target='chatgpt' used to match them).
      const targetFilter = targetAgent
        ? "((target_agent IS NULL OR target_agent='auto' OR target_agent=?) AND NOT (target_agent='chatgpt' AND execution_plane='chatgpt-connector'))"
        : `(target_agent IS NULL OR target_agent NOT IN (${cloudListSql})) AND NOT (target_agent='chatgpt' AND execution_plane='chatgpt-connector')`;
      const branch = statusClause => `SELECT idempotency_key, updated_at FROM (SELECT idempotency_key, updated_at FROM jobs INDEXED BY jobs_status_updated_key WHERE ${statusClause} AND attempts<3 AND ${targetFilter} ORDER BY updated_at, idempotency_key LIMIT 1)`;
      const selectSql = `SELECT idempotency_key FROM (${branch("status='queued'")} UNION ALL ${branch("status='retry_wait' AND next_run_at<=?")}) ORDER BY updated_at, idempotency_key LIMIT 1`;
      const selectParams = targetAgent ? [targetAgent, now, targetAgent] : [now];
      this.invalidateJobsStatusCounts();
      const rows = this.ctx.storage.sql.exec(`UPDATE jobs SET lease_generation=COALESCE(lease_generation,0)+1, status='running',attempts=attempts+1,lease_token=?,execution_plane='local-daemon',provider=NULL,last_error=NULL,error_details=NULL,heartbeat_at=NULL,next_run_at=NULL,lease_until=?,legacy_fence_mode=?,updated_at=? WHERE idempotency_key=(${selectSql}) RETURNING idempotency_key,payload_json,decision_json,status,attempts,lease_token,lease_generation,lease_until,target_agent,reply_target,legacy_fence_mode`, randomLeaseToken(), now + leaseMs, legacyFenceMode, now, ...selectParams).toArray();
      const row = rows[0];
      if (!row) return null;
      this.recordHopTelemetry(row.idempotency_key, 'claimed', { agent: row.target_agent ?? targetAgent ?? 'auto', status: 'running', source: 'daemon' }, now);
      return {
        idempotency_key: row.idempotency_key,
        payload: safeJsonParse(row.payload_json, {}),
        decision: safeJsonParse(row.decision_json, {}),
        status: row.status,
        attempts: row.attempts,
        lease_token: row.lease_token,
        lease_generation: row.lease_generation,
        lease_until: row.lease_until,
        target_agent: row.target_agent ?? null,
        reply_target: row.reply_target ?? null,
        legacy_fence_mode: Boolean(row.legacy_fence_mode ?? legacyFenceMode),
      };
    });
    if (claimed) {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, claimed.lease_until + 1000).catch(() => {}));
    }
    return claimed;
  }

  heartbeatJob(key, { lease_token, lease_generation = null, leaseGeneration = null, extend_seconds = 180 } = {}) {
    const now = Date.now();
    const safeExtend = Math.min(300, Math.max(30, Number(extend_seconds) || 180));
    const newLeaseUntil = now + safeExtend * 1000;
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec(
        'SELECT status, lease_token, lease_generation, lease_until, legacy_fence_mode FROM jobs WHERE idempotency_key=?',
        key,
      ).toArray()[0];
      if (!row) {
        return { ok: false, updated: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      }
      const fenced = this._checkLeaseGenerationFence(row, lease_generation ?? leaseGeneration);
      if (fenced) return fenced;
      this.invalidateJobsStatusCounts();
      const lease = this.ctx.storage.sql.exec(
        "UPDATE jobs SET lease_until=MAX(lease_until,?), heartbeat_at=?, updated_at=? WHERE idempotency_key=? AND status='running' AND lease_token=? AND lease_until>? RETURNING lease_until",
        newLeaseUntil, now, now, key, Number(lease_token), now,
      ).toArray()[0];
      if (!lease) {
        return { ok: false, updated: false, error: 'STALE_LEASE_OR_NOT_RUNNING' };
      }
      return { ok: true, job_id: key, lease_token: Number(lease_token), lease_generation: row.lease_generation ?? 0, extended_by: safeExtend, lease_until: lease.lease_until };
    });
  }

  completeJob(key, { ok, blocked = false, terminal = false, exit_code = null, output = '', error = '', error_details = null, provider = null, lease_token = null, lease_generation = null, latency_ms = null, execution_plane = null, executor = null }) {
    const now = Date.now();
    const result = this.tx(() => {
      this.sweepExpiredLeases(now);
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,lease_token,lease_generation,lease_until,legacy_fence_mode,attempts_summary,payload_json,decision_json,reply_target,target_agent,execution_plane FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      if (!row) return { updated: false };
      const fenced = this._checkLeaseGenerationFence(row, lease_generation);
      if (fenced) return fenced;
      const isMatchingLease = row.lease_token > 0 && lease_token != null && Number(lease_token) === Number(row.lease_token);
      if (row.status !== 'running') {
        if (ok && row.status === 'succeeded') {
          // Duplicate completion after a crash between result-save and
          // delivery: hand back the durable outbox state so the
          // caller can finish delivery instead of a bare 409.
          return { updated: false, already_succeeded: true, status: 'succeeded',
            reply_target: row.reply_target ?? null,
            delivery_outbox: this.listDeliveryOutbox(key) };
        }
        if (isMatchingLease && !ok && (row.status === 'dead_letter' || row.status === 'blocked')) {
          // Allow active lease holder to finalize failure details on a transitioned false-success job
        } else {
          return row.lease_token > 0 || row.status === 'retry_wait'
            ? { updated: false, stale_lease: true } // N135
            : { updated: false };
        }
      }
      if ((row.lease_until != null && row.lease_until <= now && !isMatchingLease) || (row.lease_token > 0 && (lease_token === null || lease_token === undefined || Number(lease_token) !== Number(row.lease_token)))) {
        return { updated: false, stale_lease: true } // N135;
      }
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedDecision = safeJsonParse(row.decision_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      const plane = execution_plane || row.execution_plane || 'local-daemon';
      if (ok) {
        if (typeof output !== 'string') {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'non_string_output' },
          }, now);
          return { updated: false, invalid_success: true, reason: 'non_string_output' };
        }
        if (exit_code !== null && exit_code !== undefined && Number(exit_code) !== 0) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'non_zero_exit_code' },
          }, now);
          return { updated: false, invalid_success: true, reason: 'non_zero_exit_code' };
        }
        const falseSuccess = verifyPreCommitJobOutcome(output, { mode: storedDecision?.mode, expectedAgent: provider, expectedJobId: key, env: this.env });
        if (error || !provider || falseSuccess.invalid) {
          const reason = falseSuccess.reason || (error ? 'error_present' : !provider ? 'provider_missing' : 'invalid_success');
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason },
          }, now);
          if (falseSuccess.invalid) {
            const classification = classifyJobFailure({ error: reason, output, terminal, reason });
            const isTerminal = terminal || isTerminalFailure({ error: reason, output, terminal }) || classification.deterministic;
            // F10: a non-terminal false success retries with backoff;
            // dead-letter only when terminal/deterministic or attempts
            // are exhausted (the old `|| falseSuccess.invalid` made the
            // retry_wait branch dead code).
            const dead = row.attempts >= 3 || isTerminal;
            const nextStatus = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
            const errorCode = classification.code || 'FALSE_SUCCESS';
            const failError = `Rejected false-success cloud output (${reason})`;
            const sanitized = sanitizeDiagnosticError(failError, { stage: 'cloud-executor-verdict', reason, false_success: true, error_code: errorCode }, this.sensitiveValues);
            const nextSummary = appendAttemptSummary(row.attempts_summary, {
              attempt: row.attempts,
              at: now,
              provider: provider ?? row.target_agent ?? 'auto',
              plane,
              code: errorCode,
              status: nextStatus,
            });
            this.invalidateJobsStatusCounts();
            this.ctx.storage.sql.exec(
              'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
              nextStatus, exit_code ?? 1, provider, plane, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextStatus === 'retry_wait' ? now + row.attempts * 60000 : null, now, key,
            );
            return { updated: false, invalid_success: true, reason, last_error_code: errorCode,
              status: nextStatus, next_run_at: nextStatus === 'retry_wait' ? now + row.attempts * 60000 : null };
          }
          return { updated: false, invalid_success: true, reason };
        }
        // Expected-output gate (G1): schema-carrying jobs must match
        // their declared shape or dead-letter (no retry: a shape
        // mismatch is deterministic). Legacy no-schema jobs unchanged.
        const schemaGate = checkExpectedOutput(output, storedPayload, storedDecision);
        if (schemaGate.applies && !schemaGate.ok) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'schema_validation_failed', schema_errors: schemaGate.errors.slice(0, 4) },
          }, now);
          const sanitizedSchema = sanitizeDiagnosticError('Rejected output failing expected_output schema (schema_validation_failed)', { stage: 'expected-output-gate', reason: 'schema_validation_failed', error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors }, this.sensitiveValues);
          this.invalidateJobsStatusCounts();
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,next_run_at=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
            'dead_letter', exit_code ?? 1, provider, plane, sanitizedSchema.error, sanitizedSchema.error_details, 'SCHEMA_VALIDATION_FAILED', now, key,
          );
          return { updated: false, invalid_success: true, reason: 'schema_validation_failed', last_error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors };
        }
        const serializedOutput = JSON.stringify(output);
        try {
          this.invalidateJobsStatusCounts();
          this.ctx.storage.sql.exec(
            "UPDATE jobs SET status='succeeded',result_json=?,exit_code=?,provider=?,execution_plane=?,last_error=NULL,error_details=NULL,last_error_code=NULL,attempts_summary=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?",
            serializedOutput, exit_code, provider, plane, now, key,
          );
        } catch (err) {
          if (!/FALSE_SUCCESS_REJECTED/.test(String(err?.message ?? err))) throw err;
          // N120: SQL-trigger backstop rejection must emit the same
          // invalid_success audit event as classifier rejections and
          // preserve the provider output for read-back.
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent ?? 'auto', status: 'rejected', source: plane,
            extra: { reason: 'sql_trigger_rejected' },
          }, now);
          const sanitized = sanitizeDiagnosticError('Rejected false-success output (sql_trigger_rejected)', { stage: 'sql-trigger-verdict', reason: 'sql_trigger_rejected', false_success: true, output_preview: output.slice(0, 1024) }, this.sensitiveValues);
          this.invalidateJobsStatusCounts();
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,next_run_at=NULL,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
            'dead_letter', exit_code ?? 1, provider, plane, sanitized.error, sanitized.error_details, 'FALSE_SUCCESS', now, key,
          );
          return { updated: false, invalid_success: true, reason: 'sql_trigger_rejected', last_error_code: 'FALSE_SUCCESS' };
        }
        this.recordHopTelemetry(key, 'succeeded', { agent: provider ?? row.target_agent ?? 'auto', status: 'succeeded', latencyMs: latency_ms, source: plane }, now);
        const replyTargetStr = typeof (row.reply_target ?? storedDecision?.reply_target ?? storedPayload?.reply_target) === 'string'
          ? (row.reply_target ?? storedDecision?.reply_target ?? storedPayload?.reply_target)
          : '';
        const tgMatch = /^telegram:([^:]+)/.exec(replyTargetStr);
        const turnChatId = String(storedPayload?.chat_id ?? storedPayload?.media?.chat_id ?? storedDecision?.chat_id ?? tgMatch?.[1] ?? '').trim().slice(0, 128);
        let turnUserId = String(storedPayload?.user_id ?? storedPayload?.media?.user_id ?? storedDecision?.user_id ?? '').trim().slice(0, 128);
        if (!turnUserId && turnChatId && !turnChatId.startsWith('-')) {
          const distinctUsers = this.ctx.storage.sql.exec(
            'SELECT DISTINCT user_id FROM telegram_users WHERE chat_id=? LIMIT 2',
            turnChatId,
          ).toArray();
          if (distinctUsers.length === 1) {
            turnUserId = distinctUsers[0].user_id;
          } else if (distinctUsers.length === 0 && tgMatch) {
            turnUserId = turnChatId;
          }
        }
        if (turnUserId && turnChatId && output.trim()) {
          this.recordConversationTurn({
            id: `job-${key}-assistant`,
            user_id: turnUserId,
            chat_id: turnChatId,
            role: 'assistant',
            content: output,
            provider,
            execution_plane: plane,
            created_at: now,
          }, { inTransaction: true });
        }
        const identity = this.recordExecutorIdentity(key, {
          intended_agent: executor?.intended_agent ?? row.target_agent ?? null,
          actual_provider: executor?.actual_provider ?? provider,
          actual_model: executor?.actual_model ?? null,
          adapter: executor?.adapter ?? null,
          execution_plane: plane,
          fallback_used: executor?.fallback_used === true,
        }, now);
        const outbox = replyTargetStr
          ? this.enqueueDeliveryIntent(key, replyTargetStr, output, now)
          : null;
        return { updated: true, status: 'succeeded', attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, execution_plane: plane, executor_identity: identity, delivery_outbox: outbox ? [outbox] : [] };
      }
      const isTransientCloudRate = plane === 'cloudflare-edge' && isTransientFreeProviderError(error);
      const classification = classifyJobFailure({ error, error_details, output, terminal });
      const terminalFailure = isTransientCloudRate
        ? false
        : (isTerminalFailure({ error, error_details, output, terminal }) || classification.deterministic);
      const dead = row.attempts >= 3 || terminalFailure;
      const status = blocked ? 'blocked' : dead ? 'dead_letter' : 'retry_wait';
      const errorCode = isTransientCloudRate
        ? 'TRANSIENT_RATE_LIMIT'
        : (classification.code || (terminalFailure ? 'TERMINAL_FAILURE' : 'TRANSIENT_FAILURE'));
      const sanitized = sanitizeDiagnosticError(error, error_details, this.sensitiveValues);
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: row.attempts,
        at: now,
        provider: provider ?? row.target_agent ?? 'auto',
        plane,
        code: errorCode,
        status,
      });
      const nextRunAt = status === 'retry_wait'
        ? now + (plane === 'cloudflare-edge' ? cloudRetryDelayMs(row.attempts, key) : row.attempts * 60000)
        : null;
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET status=?,exit_code=?,provider=?,execution_plane=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
        status, exit_code, provider, plane, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextRunAt, now, key,
      );
      this.recordHopTelemetry(key, status, { agent: provider ?? row.target_agent ?? 'auto', status, latencyMs: latency_ms, source: plane, extra: { is_terminal_failure: terminalFailure, last_error_code: errorCode } }, now);
      // Terminal-failure notice is a delivery too: durable intent in
      // the same txn (retry_wait gets none; a later attempt replies).
      const failOutbox = (status === 'blocked' || status === 'dead_letter') && row.reply_target
        ? this.enqueueDeliveryIntent(key, row.reply_target, `${status}:${errorCode}:${output || error || ''}`, now)
        : null;
      return { updated: true, status, next_run_at: nextRunAt, is_terminal_failure: status === 'dead_letter', last_error_code: errorCode, attempts: row.attempts, task: storedTask, reply_target: row.reply_target ?? null, execution_plane: plane, delivery_outbox: failOutbox ? [failOutbox] : [] };
    });
    // Retry wakeup must fire for false-success rejections too
    // (updated:false but status retry_wait), not only clean failures.
    if (result?.status === 'retry_wait' && result.next_run_at) {
      this.ctx.waitUntil?.(this.scheduleMaintenance(now, result.next_run_at).catch(() => {}));
    }
    return result;
  }

  // ---- Delivery outbox (0012) ----
  enqueueDeliveryIntent(jobKey, replyTarget, output, now = Date.now()) {
    const channel = String(replyTarget).split(':')[0].slice(0, 40) || 'unknown';
    const fingerprint = contentFingerprint(output);
    const id = `${jobKey}:${channel}:0:${fingerprint}`.slice(0, 300);
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO delivery_outbox(id,job_key,channel,part,reply_target,content_fingerprint,status,attempts,created_at,updated_at)
       VALUES(?,?,?,?,?,?, 'pending',0,?,?)`,
      id, jobKey, channel, 0, String(replyTarget).slice(0, 300), fingerprint, now, now,
    );
    return this.ctx.storage.sql.exec('SELECT id,job_key,channel,part,status,attempts,created_at,updated_at,sent_at FROM delivery_outbox WHERE id=?', id).toArray()[0] ?? null;
  }
  listDeliveryOutbox(jobKey = null, { status = null, limit = 50 } = {}) {
    const safeLimit = clampInt(limit, 50, 1, 200);
    if (jobKey) return this.ctx.storage.sql.exec(
      'SELECT id,job_key,channel,part,reply_target,status,attempts,last_error,created_at,updated_at,sent_at FROM delivery_outbox WHERE job_key=? ORDER BY part,created_at LIMIT ?',
      jobKey, safeLimit).toArray();
    if (status) return this.ctx.storage.sql.exec(
      'SELECT id,job_key,channel,part,reply_target,status,attempts,last_error,created_at,updated_at,sent_at FROM delivery_outbox WHERE status=? ORDER BY created_at LIMIT ?',
      status, safeLimit).toArray();
    return this.ctx.storage.sql.exec(
      'SELECT id,job_key,channel,part,reply_target,status,attempts,last_error,created_at,updated_at,sent_at FROM delivery_outbox ORDER BY created_at LIMIT ?',
      safeLimit).toArray();
  }
  // Claim a pending intent for one delivery attempt. 'ambiguous' and
  // 'sent' rows are never claimable (no auto-resend of maybe-sent).
  claimDeliveryIntent(id, now = Date.now()) {
    const rows = this.ctx.storage.sql.exec(
      "UPDATE delivery_outbox SET status='sending',attempts=attempts+1,updated_at=? WHERE id=? AND status IN ('pending','failed') RETURNING id,job_key,channel,part,reply_target,status,attempts",
      now, id).toArray();
    return rows[0] ?? null;
  }
  markDeliveryIntent(id, status, error = null, now = Date.now()) {
    if (!['sent', 'ambiguous', 'failed', 'pending'].includes(status)) return null;
    const rows = this.ctx.storage.sql.exec(
      'UPDATE delivery_outbox SET status=?,last_error=?,updated_at=?,sent_at=? WHERE id=? RETURNING id,status,attempts,sent_at',
      status, error ? String(error).slice(0, 300) : null, now, status === 'sent' ? now : null, id).toArray();
    return rows[0] ?? null;
  }
  // Stale 'sending' rows (crash mid-delivery) become 'ambiguous':
  // the channel may have accepted; a human/review decides, we do not
  // blindly resend.
  sweepStaleDeliveries(now = Date.now(), staleMs = 5 * 60 * 1000) {
    const result = this.ctx.storage.sql.exec(
      "UPDATE delivery_outbox SET status='ambiguous',last_error='stale_sending_crash_window',updated_at=? WHERE status='sending' AND updated_at<?",
      now, now - staleMs);
    return { ambiguous: result.rowsWritten ?? 0 };
  }
  // Phase0 (adapted): retry pending/failed delivery intents from the
  // alarm. 'ambiguous'/'sent' are never claimable (claimDeliveryIntent
  // enforces), so a maybe-sent reply is never blindly resent. Rows
  // whose job_key is not a job (consensus-session intents) are left
  // untouched pre-claim: their content is not reconstructible here
  // and claiming would burn attempts toward a false 'failed'.
  // A 60s floor after the last update avoids hot-looping a failing
  // channel on every alarm tick.
  async drainPendingDeliveries(now = Date.now(), limit = 10) {
    if (this.controlMode() !== 'RUNNING') return { drained: 0, sent: 0, failed: 0, ambiguous: 0, skipped: 0 };
    const safeLimit = clampInt(limit, 10, 1, 50);
    const pending = this.ctx.storage.sql.exec(
      "SELECT id,job_key,channel,part,reply_target,status,attempts FROM delivery_outbox WHERE status IN ('pending','failed') AND attempts<3 AND updated_at<=? ORDER BY created_at ASC LIMIT ?",
      now - 60_000, safeLimit,
    ).toArray();
    let drained = 0; let sent = 0; let failed = 0; let ambiguous = 0; let skipped = 0;
    for (const row of pending) {
      if (this.controlMode() !== 'RUNNING') break;
      const job = this.ctx.storage.sql.exec(
        'SELECT payload_json,result_json,last_error,status,provider,target_agent,reply_target FROM jobs WHERE idempotency_key=?',
        row.job_key,
      ).toArray()[0];
      const replyTarget = row.reply_target || job?.reply_target || null;
      if (!job || !replyTarget) { skipped += 1; continue; }
      const claimed = this.claimDeliveryIntent(row.id, now);
      if (!claimed) continue;
      const payload = safeJsonParse(job.payload_json, {});
      const rawTask = payload?.task ?? row.job_key;
      const taskSummary = redactSensitiveText(String(rawTask).replace(/[\r\n]+/g, ' '), this.sensitiveValues ?? []).slice(0, 180);
      const parsedRes = safeJsonParse(job.result_json, job.result_json);
      const rawOutput = typeof parsedRes === 'string'
        ? parsedRes
        : (parsedRes != null ? JSON.stringify(parsedRes) : (job.last_error || ''));
      const resultSummary = redactSensitiveText(String(rawOutput), this.sensitiveValues ?? [], 16000);
      let replyStatus;
      try {
        replyStatus = await deliverReplyTarget({
          env: this.env,
          replyTarget,
          idempotencyKey: row.job_key,
          taskSummary,
          resultSummary,
          ok: job.status === 'succeeded',
          provider: job.provider ?? job.target_agent ?? 'bridge',
          jobStatus: job.status,
          body: {},
          secrets: this.sensitiveValues ?? [],
          state: this,
        });
      } catch (err) {
        replyStatus = { delivered: false, ambiguous: true, error: String(err?.message ?? err).slice(0, 200) };
      }
      const mark = replyStatus?.delivered ? 'sent' : replyStatus?.ambiguous ? 'ambiguous' : 'failed';
      this.markDeliveryIntent(row.id, mark, replyStatus?.error ?? null, Date.now());
      if (mark === 'sent') sent += 1;
      else if (mark === 'ambiguous') ambiguous += 1;
      else failed += 1;
      drained += 1;
    }
    return { drained, sent, failed, ambiguous, skipped };
  }
  recordExecutorIdentity(jobKey, identity = {}, now = Date.now()) {
    const intended = identity.intended_agent ? String(identity.intended_agent).slice(0, 80) : null;
    const actual = identity.actual_provider ? String(identity.actual_provider).slice(0, 80) : null;
    const mismatch = Boolean(intended && actual && intended !== 'auto' && intended !== actual && !identity.fallback_used);
    this.ctx.storage.sql.exec(
      `INSERT INTO job_executor_identity(job_key,intended_agent,actual_provider,actual_model,adapter,execution_plane,fallback_used,identity_mismatch,recorded_at)
       VALUES(?,?,?,?,?,?,?,?,?)
       ON CONFLICT(job_key) DO UPDATE SET intended_agent=excluded.intended_agent,actual_provider=excluded.actual_provider,actual_model=excluded.actual_model,adapter=excluded.adapter,execution_plane=excluded.execution_plane,fallback_used=excluded.fallback_used,identity_mismatch=excluded.identity_mismatch,recorded_at=excluded.recorded_at`,
      jobKey, intended, actual,
      identity.actual_model ? String(identity.actual_model).slice(0, 120) : null,
      identity.adapter ? String(identity.adapter).slice(0, 80) : null,
      identity.execution_plane ? String(identity.execution_plane).slice(0, 80) : null,
      identity.fallback_used ? 1 : 0, mismatch ? 1 : 0, now,
    );
    return { intended_agent: intended, actual_provider: actual,
      actual_model: identity.actual_model ?? null, adapter: identity.adapter ?? null,
      fallback_used: Boolean(identity.fallback_used), identity_mismatch: mismatch };
  }
  executorIdentity(jobKey) {
    const row = this.ctx.storage.sql.exec('SELECT intended_agent,actual_provider,actual_model,adapter,execution_plane,fallback_used,identity_mismatch,recorded_at FROM job_executor_identity WHERE job_key=?', jobKey).toArray()[0];
    return row ? { ...row, fallback_used: Boolean(row.fallback_used), identity_mismatch: Boolean(row.identity_mismatch) } : null;
  }

  completeExternalHandoff(key, { ok, blocked = false, terminal = false, output = '', error = '', error_details = null, provider = 'muse', latency_ms = null, execution_plane = 'muse-connector', exit_code = null } = {}) {
    // N146: validate types/exit code before touching state.
    if (typeof ok !== 'boolean') return { updated: false, reason: 'invalid_ok' };
    if (output != null && typeof output !== 'string' && typeof output !== 'object') return { updated: false, reason: 'invalid_output' };
    if (exit_code != null && (!Number.isInteger(exit_code) || exit_code < 0 || exit_code > 255)) return { updated: false, reason: 'invalid_exit_code' };
    if (ok && exit_code) return { updated: false, invalid_success: true, reason: 'nonzero_exit_code' };
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT attempts,status,attempts_summary,payload_json,decision_json,reply_target,target_agent,execution_plane FROM jobs WHERE idempotency_key=?', key).toArray()[0];
      const isChatgptConsensusRow = row?.target_agent === 'chatgpt' && row?.execution_plane === 'chatgpt-connector'
        && typeof safeJsonParse(row.payload_json, {})?.consensus?.session_id === 'string';
      if (!row || !(isExternalHandoffAgent(row.target_agent) || isChatgptConsensusRow) || !['queued', 'retry_wait'].includes(row.status)) {
        return { updated: false };
      }
      // Anti-impersonation: completion provider must equal the job's
      // target agent — an instinct job cannot be completed as muse/dot
      // (or by a mesh provider) and vice versa.
      if (provider !== row.target_agent) {
        this.recordHopTelemetry(key, 'handoff_provider_mismatch', {
          agent: provider ?? 'unknown', status: 'rejected', source: execution_plane,
          extra: { reason: 'provider_mismatch', target_agent: row.target_agent, handoff: true },
        }, now);
        return { updated: false, reason: 'provider_mismatch' };
      }
      if (execution_plane === 'muse-connector' && row.target_agent !== 'muse') execution_plane = `${row.target_agent}-connector`;
      const storedPayload = safeJsonParse(row.payload_json, {});
      const storedDecision = safeJsonParse(row.decision_json, {});
      const storedTask = typeof storedPayload?.task === 'string' ? storedPayload.task : (typeof storedPayload?.text === 'string' ? storedPayload.text : null);
      if (ok) {
        const falseSuccess = verifyPreCommitJobOutcome(output, { mode: storedDecision?.mode, expectedAgent: provider, expectedJobId: key, env: this.env });
        if (error || !provider || falseSuccess.invalid) {
          const reason = falseSuccess.reason || (error ? 'error_present' : !provider ? 'provider_missing' : 'invalid_success');
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason, handoff: true },
          }, now);
          return { updated: false, invalid_success: true, reason };
        }
        const schemaGate = checkExpectedOutput(output, storedPayload, storedDecision);
        if (schemaGate.applies && !schemaGate.ok) {
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason: 'schema_validation_failed', handoff: true, schema_errors: schemaGate.errors.slice(0, 4) },
          }, now);
          const sanitizedSchema = sanitizeDiagnosticError('Rejected handoff output failing expected_output schema (schema_validation_failed)', { stage: 'expected-output-gate', reason: 'schema_validation_failed', error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors }, this.sensitiveValues);
          this.invalidateJobsStatusCounts();
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,updated_at=? WHERE idempotency_key=?',
            'dead_letter', provider, execution_plane, sanitizedSchema.error, sanitizedSchema.error_details, 'SCHEMA_VALIDATION_FAILED', now, key,
          );
          return { updated: false, invalid_success: true, reason: 'schema_validation_failed', last_error_code: 'SCHEMA_VALIDATION_FAILED', schema_errors: schemaGate.errors };
        }
        this.invalidateJobsStatusCounts();
        try {
          this.ctx.storage.sql.exec(
            "UPDATE jobs SET status='succeeded',attempts=attempts+1,result_json=?,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=NULL,error_details=NULL,last_error_code=NULL,attempts_summary=NULL,updated_at=? WHERE idempotency_key=?",
            JSON.stringify(output), provider, execution_plane, now, key,
          );
        } catch (err) {
          // Round3 parity with completeJob: a SQL-trigger-only shape
          // must dead-letter as invalid_success, not throw and leave
          // the handoff job queued forever.
          if (!/FALSE_SUCCESS_REJECTED/.test(String(err?.message ?? err))) throw err;
          this.recordHopTelemetry(key, 'invalid_success', {
            agent: provider ?? row.target_agent, status: 'rejected', source: execution_plane,
            extra: { reason: 'sql_trigger_rejected', handoff: true },
          }, now);
          const sanitized = sanitizeDiagnosticError('Rejected false-success output (sql_trigger_rejected)', { stage: 'sql-trigger-verdict', reason: 'sql_trigger_rejected', false_success: true, output_preview: String(output).slice(0, 1024) }, this.sensitiveValues);
          this.ctx.storage.sql.exec(
            'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,updated_at=? WHERE idempotency_key=?',
            'dead_letter', provider, execution_plane, sanitized.error, sanitized.error_details, 'FALSE_SUCCESS', now, key,
          );
          return { updated: false, invalid_success: true, reason: 'sql_trigger_rejected', last_error_code: 'FALSE_SUCCESS' };
        }
        this.recordHopTelemetry(key, `${row.target_agent}_handoff_succeeded`, { agent: provider, status: 'succeeded', latencyMs: latency_ms, source: execution_plane }, now);
        const handoffOutbox = row.reply_target
          ? this.enqueueDeliveryIntent(key, row.reply_target, typeof output === 'string' ? output : JSON.stringify(output ?? ''), now)
          : null;
        return { updated: true, status: 'succeeded', attempts: row.attempts + 1, task: storedTask, reply_target: row.reply_target ?? null, execution_plane, delivery_outbox: handoffOutbox ? [handoffOutbox] : [] };
      }
      const nextStatus = blocked ? 'blocked' : 'dead_letter';
      const classification = classifyJobFailure({ error, error_details, output, terminal });
      const errorCode = classification.code || (blocked ? 'BLOCKED' : 'TERMINAL_FAILURE');
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: row.attempts + 1,
        at: now,
        provider,
        plane: execution_plane,
        code: errorCode,
        status: nextStatus,
      });
      const sanitized = sanitizeDiagnosticError(error || `${row.target_agent === 'chatgpt' ? 'ChatGPT' : (row.target_agent === 'muse' ? 'Muse' : TELEGRAM_AGENTS[row.target_agent].displayName)} external handoff failed`, error_details, this.sensitiveValues);
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET status=?,attempts=attempts+1,provider=?,execution_plane=?,handoff_expires_at=NULL,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,updated_at=? WHERE idempotency_key=?',
        nextStatus, provider, execution_plane, sanitized.error, sanitized.error_details, errorCode, nextSummary, now, key,
      );
      this.recordHopTelemetry(key, `${row.target_agent}_handoff_${nextStatus}`, { agent: provider, status: nextStatus, source: execution_plane, extra: { last_error_code: errorCode } }, now);
      const handoffFailOutbox = row.reply_target
        ? this.enqueueDeliveryIntent(key, row.reply_target, `${nextStatus}:${errorCode}:${output || error || ''}`, now)
        : null;
      return { updated: true, status: nextStatus, attempts: row.attempts + 1, last_error_code: errorCode, task: storedTask, reply_target: row.reply_target ?? null, execution_plane, delivery_outbox: handoffFailOutbox ? [handoffFailOutbox] : [] };
    });
  }

  // Multi-agent consensus session state (dual Muse+Instinct, trio
  // +dot, quad +ChatGPT). Every transition is audited; the decision is
  // deterministic (evaluateMultiConsensus majority) and a final reply
  // is produced exactly once (status flips to 'done' in the same
  // transaction that decides it). Legacy dual rows without
  // participants_json read as [muse, instinct] with votes from the
  // legacy per-agent columns.
  createConsensusSession({ sessionId, question, replyTarget, participants = ['muse', 'instinct'] }) {
    const now = Date.now();
    const roster = CONSENSUS_AGENTS.filter(a => participants.includes(a));
    const inserted = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO consensus_sessions (session_id, question, reply_target, status, participants_json, created_at, updated_at) VALUES (?, ?, ?, 'round1', ?, ?, ?)",
      sessionId, String(question ?? '').slice(0, 8000), replyTarget ?? null, JSON.stringify(roster), now, now,
    );
    if (inserted.rowsWritten) {
      this.recordHopTelemetry(sessionId, 'consensus_started', {
        agent: roster.join('+'), status: 'round1', source: 'dual-consensus',
        extra: { participants: roster },
      }, now);
    }
    return { created: Boolean(inserted.rowsWritten), session_id: sessionId, participants: roster };
  }

  recordConsensusVote({ sessionId, agent, round, ok, output }) {
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT * FROM consensus_sessions WHERE session_id=?', sessionId).toArray()[0];
      if (!row || row.status === 'done') return { action: 'ignore', reason: row ? 'already_done' : 'no_session' };
      const storedRoster = row.participants_json ? safeJsonParse(row.participants_json, null) : null;
      const participants = Array.isArray(storedRoster) && storedRoster.length
        ? CONSENSUS_AGENTS.filter(a => storedRoster.includes(a))
        : ['muse', 'instinct'];
      if (!participants.includes(agent) || ![1, 2].includes(round)) return { action: 'ignore', reason: 'bad_vote' };
      const votes = row.votes_json ? (safeJsonParse(row.votes_json, {}) ?? {}) : {};
      if (!row.votes_json) {
        for (const legacy of ['muse', 'instinct']) {
          const col = row[`${legacy}_vote_json`];
          if (col) votes[legacy] = safeJsonParse(col, null);
        }
      }
      if (votes[agent] && votes[agent].round === round) return { action: 'ignore', reason: 'duplicate_vote' };
      const vote = ok ? parseConsensusVote(typeof output === 'string' ? output : JSON.stringify(output ?? '')) : { ok: false, reason: 'agent_failed' };
      votes[agent] = { ...vote, round };
      const legacyCol = agent === 'muse' || agent === 'instinct' ? `, ${agent}_vote_json=?` : '';
      const legacyParams = legacyCol ? [JSON.stringify(votes[agent])] : [];
      this.ctx.storage.sql.exec(
        `UPDATE consensus_sessions SET votes_json=?${legacyCol}, updated_at=? WHERE session_id=?`,
        JSON.stringify(votes), ...legacyParams, now, sessionId,
      );
      this.recordHopTelemetry(sessionId, 'consensus_vote', {
        agent, status: vote.ok ? 'voted' : 'failed', source: 'dual-consensus',
        extra: { round, structured: Boolean(vote.structured), confidence: vote.confidence ?? null, participants },
      }, now);
      const roundVotes = Object.fromEntries(participants
        .filter(a => votes[a] && votes[a].round === round)
        .map(a => [a, votes[a]]));
      const evaluation = evaluateMultiConsensus(roundVotes, participants);
      const allVoted = evaluation.pending.length === 0;
      const finish = (text, outcome, evalExtra = evaluation) => {
        this.ctx.storage.sql.exec("UPDATE consensus_sessions SET status='done', updated_at=? WHERE session_id=?", now, sessionId);
        this.recordHopTelemetry(sessionId, 'consensus_decided', {
          agent: participants.join('+'), status: outcome, source: 'dual-consensus',
          extra: {
            round, reason: evalExtra?.reason ?? outcome, similarity: evalExtra?.similarity ?? null,
            participants, majority: evalExtra?.majority ?? [], dissent: evalExtra?.dissent ?? [],
            failed: evalExtra?.failed ?? [], pending: evalExtra?.pending ?? [],
          },
        }, now);
        return { action: 'final', session_id: sessionId, reply_target: row.reply_target, text, outcome, participants, evaluation: evalExtra };
      };
      // Majority already reached (pending votes cannot overturn a
      // >half bloc): decide now, naming dissent/failed/pending.
      if (evaluation.agreed) {
        return finish(
          consensusFinalText({ votes: roundVotes, evaluation, round, participants }),
          evaluation.reason === 'unanimous_agreement' ? 'agreed' : 'majority',
        );
      }
      if (!allVoted) return { action: 'wait', session_id: sessionId, round, participants };
      if (evaluation.ok_agents.length === 0) return finish(consensusFailedText(participants), 'all_failed');
      if (evaluation.ok_agents.length === 1) {
        const survivor = evaluation.ok_agents[0];
        return finish(consensusSingleAgentText({
          agent: survivor, vote: roundVotes[survivor],
          failedAgents: participants.filter(a => a !== survivor), participants,
        }), 'single_agent');
      }
      if (round === 1) {
        this.ctx.storage.sql.exec(
          "UPDATE consensus_sessions SET status='round2', round1_votes_json=?, muse_round1_json=?, instinct_round1_json=?, votes_json='{}', muse_vote_json=NULL, instinct_vote_json=NULL, updated_at=? WHERE session_id=?",
          JSON.stringify(roundVotes),
          roundVotes.muse ? JSON.stringify(roundVotes.muse) : null,
          roundVotes.instinct ? JSON.stringify(roundVotes.instinct) : null,
          now, sessionId,
        );
        this.recordHopTelemetry(sessionId, 'consensus_escalated', {
          agent: participants.join('+'), status: 'round2', source: 'dual-consensus',
          extra: { reason: evaluation.reason, similarity: evaluation.similarity ?? null, participants, dissent: evaluation.dissent, failed: evaluation.failed },
        }, now);
        return {
          action: 'escalate', session_id: sessionId, question: row.question,
          reply_target: row.reply_target, evaluation, participants,
          answers: Object.fromEntries(evaluation.ok_agents.map(a => [a, roundVotes[a].answer])),
          muse_answer: roundVotes.muse?.answer ?? null,
          instinct_answer: roundVotes.instinct?.answer ?? null,
        };
      }
      return finish(consensusDisagreementText({ votes: roundVotes, evaluation, participants }), 'disagreed');
    });
  }

  createApproval({ approvalId, jobKey, action, channel, messageTs, taskHash = null, expectedActor = null, expiresAt = null }) {
    const now = Date.now();
    const exp = expiresAt ?? (now + 15 * 60 * 1000);
    // N146: insert-only — ID reuse must not resurrect a consumed approval.
    const inserted = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO hitl_approvals (approval_id, job_key, action, channel, message_ts, status, task_hash, expected_actor, expires_at, consumed, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, 0, ?)",
      approvalId, jobKey, action, channel, messageTs, taskHash, expectedActor, exp, now,
    );
    if (!inserted.rowsWritten) throw new Error('approval id already exists');
    return { approval_id: approvalId, job_key: jobKey, action, channel, message_ts: messageTs, status: 'PENDING', expires_at: exp };
  }

  resolveApproval(approvalId, { status, decidedBy }) {
    if (!['APPROVED', 'REJECTED'].includes(status)) throw new Error('invalid approval status'); // N146
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT approval_id, job_key, action, channel, message_ts, status, expected_actor, expires_at FROM hitl_approvals WHERE approval_id=?', approvalId).toArray()[0];
      if (!row) return null;
      if (row.status !== 'PENDING') return { ...row, already_resolved: true };
      if (row.expires_at != null && row.expires_at <= now) {
        this.ctx.storage.sql.exec("UPDATE hitl_approvals SET status='EXPIRED', decided_at=? WHERE approval_id=?", now, approvalId);
        return { ...row, status: 'EXPIRED', expired: true };
      }
      if (row.expected_actor && decidedBy !== row.expected_actor) {
        return { ...row, actor_mismatch: true };
      }
      this.ctx.storage.sql.exec('UPDATE hitl_approvals SET status=?, decided_by=?, decided_at=? WHERE approval_id=?', status, decidedBy, now, approvalId);
      this.recordHopTelemetry(row.job_key, `hitl_${status.toLowerCase()}`, { agent: decidedBy ?? 'human', status, source: 'slack-hitl' }, now);
      return { ...row, status, decided_by: decidedBy, decided_at: now };
    });
  }

  consumeApproval({ approvalId, jobKey, action, taskHash = null }) {
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT approval_id, job_key, action, status, task_hash, expires_at, consumed FROM hitl_approvals WHERE approval_id=?', approvalId).toArray()[0];
      if (!row) return { ok: false, reason: 'approval_not_found' };
      if (row.consumed !== 0 || row.status !== 'APPROVED') return { ok: false, reason: 'approval_not_approved_or_consumed' };
      if (row.expires_at != null && row.expires_at <= now) return { ok: false, reason: 'approval_expired' };
      if (row.job_key !== jobKey || row.action !== action) return { ok: false, reason: 'approval_scope_mismatch' };
      if (!row.task_hash || !taskHash || !timingSafeEqual(row.task_hash, taskHash)) return { ok: false, reason: 'approval_task_mismatch' };
      const upd = this.ctx.storage.sql.exec('UPDATE hitl_approvals SET consumed=1, consumed_at=? WHERE approval_id=? AND consumed=0', now, approvalId);
      if (upd.rowsWritten !== 1) return { ok: false, reason: 'approval_race_lost' };
      this.recordHopTelemetry(jobKey, 'hitl_consumed', { agent: action, status: 'consumed', source: 'bridge-hitl' }, now);
      return { ok: true };
    });
  }

  invalidateJobsStatusCounts() { this._jobsStatusCounts = null; this._statusDetailCache = null; }
  invalidateStatusDetails() { this._statusDetailCache = null; }

  // Subjects + consumer offsets (G3), SUBJECT_ROUTER_ENABLED exact-'1'
  // default-off: gate-off methods store nothing and return a typed
  // disabled result. At-least-once, bounded pull, max_deliver => DLQ
  // + advisory, offset advances only over contiguous resolved seqs.
  publishSubject({ subject, dedupKey, payload = null, traceId = null } = {}) {
    if (!isSubjectRouterEnabled(this.env)) return { ok: false, reason: 'subject_router_disabled' };
    if (!isValidSubject(subject)) return { ok: false, reason: 'invalid_subject' };
    const dedup = String(dedupKey ?? '').slice(0, 256);
    if (!dedup) return { ok: false, reason: 'dedup_key_required' };
    const now = Date.now();
    const inserted = this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO event_log (subject, dedup_key, payload_json, trace_id, published_at) VALUES (?, ?, ?, ?, ?)',
      subject, dedup, canonicalJsonStringify(payload ?? null), typeof traceId === 'string' ? traceId.slice(0, 32) : null, now,
    );
    const row = this.ctx.storage.sql.exec('SELECT seq FROM event_log WHERE subject=? AND dedup_key=?', subject, dedup).toArray()[0];
    return { ok: true, seq: row?.seq ?? null, deduplicated: inserted.rowsWritten === 0, subject };
  }

  _subjectOffset(consumer, pattern) {
    return this.ctx.storage.sql.exec(
      'SELECT offset_seq FROM consumer_offsets WHERE consumer=? AND subject_pattern=?', consumer, pattern,
    ).toArray()[0]?.offset_seq ?? 0;
  }

  pullSubject({ consumer, pattern, batch = 10, ackWaitMs = 30_000 } = {}) {
    if (!isSubjectRouterEnabled(this.env)) return { ok: false, reason: 'subject_router_disabled', messages: [] };
    const name = String(consumer ?? '').slice(0, 128);
    if (!name || !isValidSubjectPattern(pattern)) return { ok: false, reason: 'invalid_consumer_or_pattern', messages: [] };
    const limit = clampPullBatch(batch);
    const now = Date.now();
    return this.tx(() => {
      const offset = this._subjectOffset(name, pattern);
      const exact = !pattern.includes('*') && !pattern.includes('>');
      // Bounded scan window: rows-read is O(window), never O(table).
      const window = Math.min(1000, limit * 10);
      const rows = exact
        ? this.ctx.storage.sql.exec('SELECT seq,subject,payload_json,trace_id,published_at FROM event_log WHERE subject=? AND seq>? ORDER BY seq ASC LIMIT ?', pattern, offset, window).toArray()
        : this.ctx.storage.sql.exec('SELECT seq,subject,payload_json,trace_id,published_at FROM event_log WHERE seq>? ORDER BY seq ASC LIMIT ?', offset, window).toArray();
      const messages = [];
      for (const row of rows) {
        if (messages.length >= limit) break;
        if (!subjectMatches(pattern, row.subject)) continue;
        const delivery = this.ctx.storage.sql.exec('SELECT deliveries,state,visible_at FROM event_deliveries WHERE consumer=? AND seq=?', name, row.seq).toArray()[0];
        if (delivery && ['acked', 'terminated', 'dead_letter'].includes(delivery.state)) continue;
        if (delivery && delivery.visible_at > now) continue; // in-flight, ack-wait not expired
        const deliveries = (delivery?.deliveries ?? 0) + 1;
        if (deliveries > DEFAULT_MAX_DELIVER) {
          this._deadLetterSubject(name, row, 'max_deliver_exceeded', deliveries - 1, now);
          continue;
        }
        this.ctx.storage.sql.exec(
          `INSERT INTO event_deliveries (consumer,seq,deliveries,state,visible_at,updated_at) VALUES (?,?,?,'pending',?,?)
           ON CONFLICT(consumer,seq) DO UPDATE SET deliveries=excluded.deliveries, visible_at=excluded.visible_at, updated_at=excluded.updated_at`,
          name, row.seq, deliveries, now + Math.max(1000, Number(ackWaitMs) || 30_000), now,
        );
        messages.push({ seq: row.seq, subject: row.subject, payload: safeJsonParse(row.payload_json, null), trace_id: row.trace_id ?? null, deliveries, published_at: row.published_at });
      }
      return { ok: true, consumer: name, pattern, offset_seq: offset, messages };
    });
  }

  _deadLetterSubject(consumer, row, reason, deliveries, now) {
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO event_dlq (consumer,seq,subject,reason,deliveries,advisory,created_at) VALUES (?,?,?,?,?,?,?)',
      consumer, row.seq, row.subject, reason, deliveries,
      canonicalJsonStringify({ advisory: 'event_dead_lettered', consumer, seq: row.seq, subject: row.subject, reason }),
      now,
    );
    this.ctx.storage.sql.exec(
      `INSERT INTO event_deliveries (consumer,seq,deliveries,state,visible_at,updated_at) VALUES (?,?,?,'dead_letter',0,?)
       ON CONFLICT(consumer,seq) DO UPDATE SET state='dead_letter', visible_at=0, updated_at=excluded.updated_at`,
      consumer, row.seq, deliveries, now,
    );
  }

  // action: ack | nak | term. nak makes the message visible again
  // (or DLQs at max_deliver); term DLQs immediately; ack resolves.
  // Offset then advances over the contiguous resolved matching prefix.
  resolveSubjectDelivery({ consumer, pattern, seq, action } = {}) {
    if (!isSubjectRouterEnabled(this.env)) return { ok: false, reason: 'subject_router_disabled' };
    const name = String(consumer ?? '').slice(0, 128);
    const seqNum = Math.trunc(Number(seq));
    if (!name || !isValidSubjectPattern(pattern) || !Number.isFinite(seqNum) || seqNum < 1) return { ok: false, reason: 'invalid_delivery' };
    if (!['ack', 'nak', 'term'].includes(action)) return { ok: false, reason: 'invalid_action' };
    const now = Date.now();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT seq,subject FROM event_log WHERE seq=?', seqNum).toArray()[0];
      if (!row || !subjectMatches(pattern, row.subject)) return { ok: false, reason: 'unknown_seq' };
      const delivery = this.ctx.storage.sql.exec('SELECT deliveries,state FROM event_deliveries WHERE consumer=? AND seq=?', name, seqNum).toArray()[0];
      if (!delivery || !(delivery.deliveries >= 1)) return { ok: false, reason: 'not_delivered' }; // ack w/o delivery
      if (['acked', 'terminated', 'dead_letter'].includes(delivery.state)) return { ok: true, consumer: name, pattern, seq: seqNum, state: delivery.state, dead_letter: delivery.state !== 'acked', offset_seq: this._subjectOffset(name, pattern), already_resolved: true };
      const deliveries = delivery.deliveries, decision = deliveryDecision({ deliveries, action });
      if (decision.dead_letter) {
        this._deadLetterSubject(name, row, decision.reason, deliveries, now);
      } else {
        this.ctx.storage.sql.exec(
          `INSERT INTO event_deliveries (consumer,seq,deliveries,state,visible_at,updated_at) VALUES (?,?,?,?,?,?)
           ON CONFLICT(consumer,seq) DO UPDATE SET state=excluded.state, visible_at=excluded.visible_at, updated_at=excluded.updated_at`,
          name, seqNum, deliveries, decision.state, decision.state === 'pending' ? now : 0, now,
        );
      }
      // Advance offset over contiguous resolved matching seqs (bounded).
      let offset = this._subjectOffset(name, pattern);
      const exact = !pattern.includes('*') && !pattern.includes('>');
      const candidates = exact
        ? this.ctx.storage.sql.exec('SELECT seq FROM event_log WHERE subject=? AND seq>? ORDER BY seq ASC LIMIT 1000', pattern, offset).toArray()
        : this.ctx.storage.sql.exec('SELECT seq,subject FROM event_log WHERE seq>? ORDER BY seq ASC LIMIT 1000', offset).toArray()
          .filter(r => subjectMatches(pattern, r.subject));
      for (const cand of candidates) {
        const state = this.ctx.storage.sql.exec('SELECT state FROM event_deliveries WHERE consumer=? AND seq=?', name, cand.seq).toArray()[0]?.state;
        if (!['acked', 'terminated', 'dead_letter'].includes(state)) break;
        offset = cand.seq;
      }
      this.ctx.storage.sql.exec(
        `INSERT INTO consumer_offsets (consumer,subject_pattern,offset_seq,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(consumer,subject_pattern) DO UPDATE SET offset_seq=excluded.offset_seq, updated_at=excluded.updated_at`,
        name, pattern, offset, now,
      );
      return { ok: true, consumer: name, pattern, seq: seqNum, state: decision.state, dead_letter: decision.dead_letter, offset_seq: offset };
    });
  }

  // DOT-3: named rowsRead/rowsWritten reader. Pure memory read —
  // sampling it cannot burn the quota it reports. Counters reset on
  // DO eviction; since_boot_at/instance_id delimit the window, so
  // DOT-3 verification samples deltas within one instance lifetime.
  quotaMeteringSnapshot() {
    return this._quotaMeter?.snapshot() ?? { metering_installed: false };
  }

  status() {
    const now = Date.now();
    // N140: status polling must not write. Counts use a DO-instance
    // cache (Instinct decision): 60s TTL, invalidated on job mutations
    // via invalidateJobsStatusCounts(). The old bridge_meta
    // 'jobs_status_counts' reader had no writer, so it never hit.
    if (!this._jobsStatusCounts || now - this._jobsStatusCounts.at >= 60_000) {
      this._jobsStatusCounts = {
        at: now,
        rows: this.ctx.storage.sql.exec('SELECT status,COUNT(*) AS count FROM jobs GROUP BY status').toArray(),
      };
    }
    const counts = this._jobsStatusCounts.rows;
    // F7: email join + recent audits + audit_total_ever are cached for
    // 15s on the DO instance; invalidated by recordHopTelemetry (audit
    // writes), routeEmail/releaseEmail (email state) and
    // invalidateJobsStatusCounts (job mutations). Polling loops no
    // longer pay the join/audit queries on every status().
    if (!this._statusDetailCache || now - this._statusDetailCache.at >= 15_000) {
      const email = this.ctx.storage.sql.exec(`SELECT p.provider,p.daily_cap,p.max_inflight,p.inflight,p.cooldown_until,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider`, now - 86400000).toArray();
      const audits = this.ctx.storage.sql.exec('SELECT seq, event_type, source, detail, recorded_at, prev_hash, entry_hash FROM audit_events ORDER BY seq DESC LIMIT 5').toArray();
      const auditTotalEver = Math.max(this._auditTotalEver ?? 0, this.ctx.storage.sql.exec("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").toArray()[0]?.value ?? 0) || null;
      this._statusDetailCache = { at: now, email, audits, auditTotalEver };
    }
    const { email, audits } = this._statusDetailCache;
    // Cached by recordHopTelemetry; a COUNT(*) here scans the whole
    // retained audit window on every status poll (rows-read quota).
    if (this._auditRowCount == null) {
      this._auditRowCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM audit_events').toArray()[0]?.c ?? 0;
    }
    const auditTotalRetained = this._auditRowCount;
    const auditTotalEver = this._statusDetailCache.auditTotalEver ?? auditTotalRetained;
    const wsConnected = this.activeDaemonSockets().length;
    const jobCounts = Object.fromEntries(counts.map(row => [row.status, row.count]));
    return {
      control_mode: this.controlMode(),
      // Degraded-mode verdict derived from already-read rows only:
      // polling health must not burn rows-read quota (zero extra SQL).
      health: deriveBridgeHealth({ controlMode: this.controlMode(), daemonsConnected: wsConnected, jobs: jobCounts, email, now }),
      daemons_connected: wsConnected,
      // N117: daemon inventory (count + socket ages; no identity exists)
      daemons: this.activeDaemonSockets().map(ws => {
        const last = typeof this.ctx.getWebSocketAutoResponseTimestamp === 'function' ? this.ctx.getWebSocketAutoResponseTimestamp(ws) : null;
        return { last_auto_response_at: last instanceof Date ? last.toISOString() : null };
      }),
      jobs: jobCounts,
      dead_letter: counts.find(row => row.status === 'dead_letter')?.count ?? 0,
      email,
      circuit_breakers: email.map(({ provider, cooldown_until }) => ({ provider, open: cooldown_until > Date.now(), cooldown_until })),
      recent_audits: audits.map(a => ({ id: String(a.seq), event_type: a.event_type, actor: a.source, details: safeJsonParse(a.detail, null), created_at: new Date(a.recorded_at).toISOString(), prev_hash: a.prev_hash ?? null, entry_hash: a.entry_hash ?? null })),
      audit_window: { retained: auditTotalRetained, retained_limit: MAX_AUDIT_ROWS, total_ever: Math.max(auditTotalEver, auditTotalRetained) },
      // DOT-3 named reader: aggregated rowsRead/rowsWritten by scope
      // and SQL label. In-memory snapshot, zero extra SQL per poll.
      quota_metering: this.quotaMeteringSnapshot(),
      // SLO/error-budget (G5) from already-read counters only.
      slo_budget: computeSloBudget({ jobs: jobCounts, quotaMetering: this.quotaMeteringSnapshot(), now }),
      admission: { enabled: isAdmissionEnabled(this.env), ...this._admission.snapshot() },
      subject_router: { enabled: isSubjectRouterEnabled(this.env) },
      last_trace: this._lastTrace,
    };
  }

  syncEmailInflight(now = Date.now()) {
    this.ctx.storage.sql.exec('DELETE FROM email_leases WHERE expires_at <= ?', now);
    // Round3 quota: only rewrite rows whose inflight actually changed
    // (route/release/prune call this on every email operation).
    this.ctx.storage.sql.exec('UPDATE email_providers SET inflight = COALESCE((SELECT COUNT(*) FROM email_leases WHERE email_leases.provider = email_providers.provider), 0) WHERE inflight <> COALESCE((SELECT COUNT(*) FROM email_leases WHERE email_leases.provider = email_providers.provider), 0)');
  }

  routeEmail(now = Date.now(), ttlMs = DEFAULT_EMAIL_LEASE_MS) {
    const safeTtl = Math.min(15 * 60 * 1000, Math.max(2 * 60 * 1000, Number(ttlMs) || DEFAULT_EMAIL_LEASE_MS));
    return this.tx(() => {
      this.syncEmailInflight(now);
      const rows = this.ctx.storage.sql.exec(`SELECT p.*,COUNT(l.id) AS used_24h FROM email_providers p LEFT JOIN email_send_log l ON l.provider=p.provider AND l.sent_at>? GROUP BY p.provider ORDER BY (CAST(COUNT(l.id) AS REAL)/p.daily_cap) ASC`, now - 86400000).toArray();
      const row = rows.find(p => p.inflight < p.max_inflight && p.cooldown_until <= now && p.used_24h < p.daily_cap);
      if (!row) return null;
      const leaseId = crypto.randomUUID();
      const expiresAt = now + safeTtl;
      this.ctx.storage.sql.exec('INSERT INTO email_leases (lease_id, provider, created_at, expires_at) VALUES (?, ?, ?, ?)', leaseId, row.provider, now, expiresAt);
      this.ctx.storage.sql.exec('UPDATE email_providers SET inflight=inflight+1 WHERE provider=?', row.provider);
      this.invalidateStatusDetails(); // F7
      return { provider: row.provider, lease_id: leaseId, max_inflight: row.max_inflight, expires_at: expiresAt };
    });
  }

  releaseEmail(leaseId, { ok = true, messageId = null, rateLimited = false } = {}, now = Date.now()) {
    return this.tx(() => {
      const lease = this.ctx.storage.sql.exec('SELECT lease_id, provider FROM email_leases WHERE lease_id=?', leaseId).toArray()[0];
      if (!lease) return { released: false };
      this.ctx.storage.sql.exec('DELETE FROM email_leases WHERE lease_id=?', leaseId);
      this.syncEmailInflight(now);
      // N142: every ok release counts toward the daily cap, even without
      // a message_id (synthetic id) or with a duplicate id across providers.
      const recorded = Boolean(ok);
      if (recorded) {
        const baseId = (typeof messageId === 'string' && messageId.trim()) ? messageId.trim().slice(0, 200) : `no-id:${leaseId}`;
        const inserted = this.ctx.storage.sql.exec('INSERT OR IGNORE INTO email_send_log (id, provider, sent_at) VALUES (?, ?, ?)', baseId, lease.provider, now);
        if (!inserted.rowsWritten) {
          this.ctx.storage.sql.exec('INSERT OR IGNORE INTO email_send_log (id, provider, sent_at) VALUES (?, ?, ?)', `${baseId}#dup:${leaseId}`, lease.provider, now);
        }
      }
      if (rateLimited) {
        this.ctx.storage.sql.exec('UPDATE email_providers SET cooldown_until=? WHERE provider=?', now + 16 * 60 * 1000, lease.provider);
      }
      this.invalidateStatusDetails(); // F7
      return { released: true, provider: lease.provider, recorded, rate_limited: Boolean(rateLimited) };
    });
  }

  failJob(key, error, details = null, terminal = false, options = {}) {
    const now = Date.now();
    const outcome = this.tx(() => {
      this.sweepExpiredLeases(now);
      const row = this.ctx.storage.sql.exec(
        'SELECT attempts,status,lease_token,lease_generation,legacy_fence_mode,attempts_summary,execution_plane,provider,target_agent FROM jobs WHERE idempotency_key=?',
        key,
      ).toArray()[0];
      if (!row || ['succeeded', 'dead_letter', 'blocked'].includes(row.status)) return null; // N146: cannot fail terminal/blocked jobs
      // Track-C round2: a job already in retry_wait has consumed this
      // attempt's failure; a duplicate failJob (same lease holder
      // retrying the call) must not burn another attempt toward
      // dead_letter. Next claim moves it to running, where failing
      // counts again.
      if (row.status === 'retry_wait') return { updated: false, already_failed: true, attempts: row.attempts, status: row.status };
      const fenced = this._checkLeaseGenerationFence(row, options?.lease_generation ?? options?.leaseGeneration);
      if (fenced) return fenced;
      // Strict-fence running jobs: lease_token is mandatory, not
      // check-only-if-provided (stale holder omitting it must not fail
      // the current holder's job). Legacy-fence rows keep compat.
      if (row.status === 'running' && Number(row.legacy_fence_mode ?? 1) === 0
        && (options?.lease_token === undefined || options?.lease_token === null)) {
        return { updated: false, stale_lease: true, fenced: true, reason: 'stale_lease_token', error: 'STALE_LEASE_TOKEN' };
      }
      if (options?.lease_token !== undefined && options?.lease_token !== null && Number(options.lease_token) !== Number(row.lease_token)) {
        return { updated: false, stale_lease: true } // N135;
      }
      // F9: claim already incremented attempts for a running job;
      // only an unclaimed queued/retry_wait fail counts a new attempt.
      const attempts = row.status === 'running' ? row.attempts : row.attempts + 1;
      const classification = classifyJobFailure({ error, error_details: details, terminal });
      const terminalFailure = isTerminalFailure({ error, error_details: details, terminal }) || classification.deterministic;
      const status = (attempts >= 3 || terminalFailure) ? 'dead_letter' : 'retry_wait';
      const errorCode = classification.code || (terminalFailure ? 'TERMINAL_FAILURE' : 'TRANSIENT_FAILURE');
      const nextSummary = appendAttemptSummary(row.attempts_summary, {
        attempt: attempts,
        at: now,
        provider: row.provider ?? row.target_agent ?? 'auto',
        plane: row.execution_plane || 'local-daemon',
        code: errorCode,
        status,
      });
      const sanitized = sanitizeDiagnosticError(error, details, this.sensitiveValues);
      const nextRunAt = status === 'retry_wait' ? now + attempts * 60000 : null;
      this.invalidateJobsStatusCounts();
      this.ctx.storage.sql.exec(
        'UPDATE jobs SET attempts=?,status=?,last_error=?,error_details=?,last_error_code=?,attempts_summary=?,next_run_at=?,lease_until=NULL,updated_at=? WHERE idempotency_key=?',
        attempts, status, sanitized.error, sanitized.error_details, errorCode, nextSummary, nextRunAt, now, key,
      );
      return { updated: true, attempts, status, is_terminal_failure: terminalFailure, last_error_code: errorCode, _nextRunAt: nextRunAt };
    });
    if (outcome?.updated && outcome.status === 'retry_wait') {
      this.ctx.waitUntil?.(this.reconcileAlarm(now, outcome._nextRunAt).catch(() => {}));
    }
    if (outcome && Object.prototype.hasOwnProperty.call(outcome, '_nextRunAt')) {
      const { _nextRunAt, ...rest } = outcome;
      return rest;
    }
    return outcome;
  }

  storeNotionVerification(token, ttlMs = 600_000) {
    if (typeof token !== 'string') return { stored: false };
    const trimmed = token.trim();
    if (!trimmed || trimmed.length > 512 || /[\u0000-\u001F\u007F]/.test(trimmed)) return { stored: false };
    const now = Date.now();
    return this.tx(() => {
      this.ctx.storage.sql.exec('DELETE FROM notion_verification WHERE id=1 AND expires_at <= ?', now);
      const inserted = this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO notion_verification (id, token, expires_at) VALUES (1, ?, ?)',
        trimmed, now + Math.max(60_000, Math.min(900_000, ttlMs)),
      );
      return { stored: inserted.rowsWritten === 1 };
    });
  }

  consumeNotionVerification(now = Date.now()) {
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT token, expires_at FROM notion_verification WHERE id=1').toArray()[0];
      this.ctx.storage.sql.exec('DELETE FROM notion_verification WHERE id=1');
      if (!row || row.expires_at <= now) return null;
      return row.token;
    });
  }

  pruneExpired(now = Date.now(), retentionMs = DEFAULT_RETENTION_MS) {
    const cutoff = now - retentionMs;
    const nowIso = new Date(now).toISOString();
    return this.tx(() => {
      this.syncEmailInflight(now);
      this.ctx.storage.sql.exec('DELETE FROM notion_verification WHERE expires_at <= ?', now);
      const inbound = this.ctx.storage.sql.exec('DELETE FROM inbound_events WHERE received_at < ?', cutoff).rowsWritten;
      const slack = this.ctx.storage.sql.exec('DELETE FROM slack_inbox WHERE received_at < ?', cutoff).rowsWritten;
      this.invalidateJobsStatusCounts();
      const emailLogs = this.ctx.storage.sql.exec('DELETE FROM email_send_log WHERE sent_at < ?', cutoff).rowsWritten;
      const jobs = this.ctx.storage.sql.exec("DELETE FROM jobs WHERE status IN ('succeeded', 'dead_letter', 'blocked') AND updated_at < ?", cutoff).rowsWritten;
      this.ctx.storage.sql.exec('DELETE FROM hitl_approvals WHERE (expires_at IS NOT NULL AND expires_at < ?) OR (consumed = 1 AND consumed_at IS NOT NULL AND consumed_at < ?)', now - retentionMs, cutoff);
      // EXPLAIN audit (ExecB): NOT IN (SELECT ... LIMIT 1000) scanned
      // every retained row; deleting seq below the retained window's
      // floor (1000th-newest seq) is a PK range delete after a
      // bounded reverse-PK walk of at most MAX_AUDIT_ROWS entries.
      // Equivalent: seq is unique, newest MAX_AUDIT_ROWS survive;
      // with fewer rows the subquery is NULL and nothing deletes.
      const auditFloor = this.ctx.storage.sql.exec('SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?', MAX_AUDIT_ROWS - 1).toArray()[0]?.seq;
      if (auditFloor != null) this.checkpointAuditPrune(this.ctx.storage.sql.exec('SELECT seq, entry_hash FROM audit_events WHERE seq < ? ORDER BY seq ASC', auditFloor).toArray(), now);
      const audits = this.ctx.storage.sql.exec('DELETE FROM audit_events WHERE seq < (SELECT seq FROM audit_events ORDER BY seq DESC LIMIT 1 OFFSET ?)', MAX_AUDIT_ROWS - 1).rowsWritten;
      // N146 retention for previously unbounded tables.
      for (const [table, col] of [['telegram_user_events','created_at'],['sent_digests','sent_at'],['proactive_recommendations','created_at'],['conversation_turns','created_at']]) {
        try { this.ctx.storage.sql.exec(`DELETE FROM ${table} WHERE ${col} < ?`, table === 'proactive_recommendations' ? new Date(cutoff).toISOString() : cutoff); } catch {}
      }
      try { this.ctx.storage.sql.exec('DELETE FROM client_memory_notes WHERE expires_at IS NOT NULL AND expires_at < ?', now); } catch {}
      try { this.ctx.storage.sql.exec('DELETE FROM provider_health WHERE updated_at < ?', cutoff); } catch {}
      try { this.ctx.storage.sql.exec('DELETE FROM scheduled_timers WHERE due_ms < ?', now - retentionMs); } catch {}
      const { oauthCodes, oauthTokens } = pruneOAuthStorage(this.ctx.storage.sql, now, nowIso);
      this._auditRowCount = null;
      this._oauthAuditRowCount = null;
      return { inbound, slack, emailLogs, jobs, audits, oauthCodes, oauthTokens };
    });
  }

  // Heavy alarm sections (full-table DELETE scans, recommendation and
  // digest sweeps) run at most once per interval, tracked in bridge_meta
  // so the throttle survives Durable Object eviction. First run after
  // deploy always executes (no meta row yet).
  shouldRunThrottled(key, intervalMs, now = Date.now()) {
    // N141: check only; stamp AFTER handler success (markThrottled) so a
    // failure does not skip the whole interval.
    const last = Number(this.ctx.storage.sql.exec('SELECT value FROM bridge_meta WHERE key=?', key).toArray()[0]?.value) || 0;
    return now - last >= intervalMs;
  }
  markThrottled(key, now = Date.now()) {
    this.ctx.storage.sql.exec(
      'INSERT INTO bridge_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      key, String(now),
    );
  }

  async alarm() {
    const now = Date.now();
    const runIsolated = async (label, fn) => {
      try {
        return await fn();
      } catch (err) {
        try {
          this.recordHopTelemetry(null, 'alarm_handler_error', {
            agent: 'bridge',
            status: 'error',
            source: 'alarm',
            extra: { handler: label, message: String(err?.message ?? err).slice(0, 200) },
          }, Date.now());
        } catch {}
        return null;
      }
    };
    try {
      await runIsolated('sweepExpiredLeases', () => {
        this.tx(() => {
          this.sweepExpiredLeases(now);
        });
      });
      await runIsolated('expireOfflineTelegramJobs', () => this.expireOfflineTelegramJobs(now));
      await runIsolated('sweepStaleDeliveries', () => this.sweepStaleDeliveries(now));
      await runIsolated('drainPendingDeliveries', () => this.drainPendingDeliveries(now));
      if (this.controlMode() === 'RUNNING') {
        await runIsolated('resumeCloudJobs', () => this.resumeCloudJobs(now));
      }
      if (this.shouldRunThrottled('last_recommendations_at', RECOMMENDATIONS_INTERVAL_MS, now)) {
        const r = await runIsolated('generateDueRecommendations', () => this.generateDueRecommendations(now));
        if (r !== null) this.markThrottled('last_recommendations_at', now);
      }
      if (this.shouldRunThrottled('last_client_alarms_at', CLIENT_ALARMS_INTERVAL_MS, now)) {
        const r = await runIsolated('processClientAlarms', () => this.processClientAlarms(now));
        if (r !== null) this.markThrottled('last_client_alarms_at', now);
      }
      await runIsolated('scheduledTimers', async () => {
        const dueTimers = this.listDueScheduledTimers(now, 50);
        for (const timer of dueTimers) {
          try {
            if (typeof this.onScheduledTimer !== 'function') {
              // Unknown kind (e.g. client_plan wakeups handled by
              // processClientAlarms): the wakeup is served; delete with
              // audit instead of deferring into a permanent 60s alarm
              // (Instinct review of 806cd88).
              this.ctx.storage.sql.exec('DELETE FROM scheduled_timers WHERE kind=? AND timer_key=? AND revision<=?', timer.kind, timer.timer_key, timer.revision);
              // dot checklist 3: honest status — unsupported kind is
              // discarded, not "wakeup_served". client_plan is a redundant
              // hint only if its durable row survives; record that proof.
              const planRowSurvives = timer.kind === 'client_plan'
                ? this.ctx.storage.sql.exec("SELECT id FROM client_plans WHERE id=? AND status='active'", timer.timer_key).toArray().length > 0
                : null;
              this.recordHopTelemetry(null, 'scheduled_timer_unknown', { agent: 'bridge', status: 'discarded_unsupported', source: 'alarm', extra: { kind: timer.kind, timer_key: timer.timer_key, plan_row_survives: planRowSurvives } }, Date.now());
              continue;
            }
            await this.onScheduledTimer(timer, now);
            this.ctx.storage.sql.exec(
              'DELETE FROM scheduled_timers WHERE kind=? AND timer_key=? AND revision<=?',
              timer.kind, timer.timer_key, timer.revision,
            );
          } catch (timerErr) {
            try { this.ctx.storage.sql.exec('UPDATE scheduled_timers SET due_ms=? WHERE kind=? AND timer_key=? AND revision<=?', now + PAST_CANDIDATE_BACKOFF_MAX_MS, timer.kind, timer.timer_key, timer.revision); } catch {}
            try {
              this.recordHopTelemetry(null, 'scheduled_timer_error', {
                agent: 'bridge',
                status: 'error',
                source: 'alarm',
                extra: { kind: timer.kind, timer_key: timer.timer_key, message: String(timerErr?.message ?? timerErr).slice(0, 200) },
              }, Date.now());
            } catch {}
          }
        }
      });
      if (this.shouldRunThrottled('last_prune_at', PRUNE_INTERVAL_MS, now)) {
        const r = await runIsolated('pruneExpired', () => this.pruneExpired(now));
        if (r !== null) this.markThrottled('last_prune_at', now);
      }
    } catch (err) {
      try {
        this.recordHopTelemetry(null, 'alarm_error', {
          agent: 'bridge',
          status: 'error',
          source: 'alarm',
          extra: { message: String(err?.message ?? err).slice(0, 200) },
        }, Date.now());
      } catch {}
    } finally {
      await this.reconcileAlarm(Date.now(), null, { force: true }).catch(err => {
        try { this.recordHopTelemetry(null, 'alarm_rearm_error', { agent: 'bridge', status: 'error', source: 'alarm', extra: { message: String(err?.message ?? err).slice(0, 200) } }, Date.now()); } catch {}
      });
    }
  }

  async onScheduledTimer(timer, now = Date.now()) {
    // N141: timers are implemented, not discarded. client_plan timers
    // service due plans (throttle-respecting); other kinds are recorded.
    if (timer.kind === 'client_plan') {
      if (this.shouldRunThrottled('last_client_alarms_at', CLIENT_ALARMS_INTERVAL_MS, now)) {
        await this.processClientAlarms(now);
        this.markThrottled('last_client_alarms_at', now);
      }
      return;
    }
    this.recordHopTelemetry(null, 'scheduled_timer_unknown', { agent: 'bridge', status: 'discarded_unsupported', source: 'alarm', extra: { kind: timer.kind, timer_key: timer.timer_key } }, now);
  }

  generateDueRecommendations(now = Date.now()) {
    // Bounded + opt-in in SQL (was unbounded GROUP BY + per-user
    // preferences query = N+1 over every user incl. non-opted-in).
    const users = this.ctx.storage.sql.exec(`SELECT i.channel AS channel, i.user_id AS user_id, p.* FROM cross_channel_interests i
      JOIN user_preferences p ON p.channel=i.channel AND p.user_id=i.user_id AND p.proactive_opt_in=1
      GROUP BY i.channel, i.user_id ORDER BY MAX(i.last_seen_at) DESC LIMIT 100`).toArray();
    let generated = 0;
    for (const row of users) {
      const { channel, user_id: userId } = row;
      const preferences = row; // N151 opt-in enforced by JOIN
      const existing = this.ctx.storage.sql.exec("SELECT * FROM proactive_recommendations WHERE channel=? AND user_id=? AND status IN ('queued','sent') ORDER BY created_at DESC LIMIT 50",channel,userId).toArray();
      if (existing.some(rec => now - Date.parse(rec.created_at) < 12 * 3600000)) continue;
      const interests = this.ctx.storage.sql.exec('SELECT topic,category,score,hit_count,last_seen_at FROM cross_channel_interests WHERE channel=? AND user_id=? ORDER BY score DESC LIMIT 100',channel,userId).toArray()
        .map(item => ({ ...item, topic: scrubSensitiveUserContext(String(item.topic ?? '')) }));
      const recs = generateTailoredRecommendations({ user:{user_id:userId,channel},preferences,interests,existingRecs:existing,nowIso:new Date(now).toISOString() });
      for (const rec of recs) {
        generated += this.ctx.storage.sql.exec('INSERT OR IGNORE INTO proactive_recommendations(id,channel,user_id,topic,category,title,suggestion_text,reason,status,created_at,sent_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',rec.id,channel,userId,rec.topic,rec.category,rec.title,rec.suggestion_text,rec.reason,rec.status,rec.created_at,null).rowsWritten || 0;
      }
    }
    return generated;
  }

  async processClientAlarms(now = Date.now(), buildDigest = buildProactiveDigestMessage) {
    // PAUSED policy (above): due plans are preserved untouched while
    // control != RUNNING — no dispatch, no recorded miss, no completion.
    // Recorded misses below are only for RUNNING-time failures
    // (invalid prompt / queue full / blocked / conflict / error).
    const duePlans = this.controlMode() === 'RUNNING'
      ? this.ctx.storage.sql.exec("SELECT * FROM client_plans WHERE status='active' AND next_run_at<=? ORDER BY next_run_at LIMIT 20", now).toArray()
      : [];
    let plansMissed = 0;
    for (const plan of duePlans) {
      const cadence = Math.max(0, Number(plan.cadence_minutes) || 0);
      // N141: advance only on accepted dispatch; otherwise record missed.
      // Cadence-0 is one-shot (completed after accept or recorded miss),
      // never a silent 6h repeat.
      let accepted = false; let missReason = null;
      if (!plan.task_prompt || plan.task_prompt.length > 4000) missReason = 'invalid_prompt';
      else {
        try {
          // Stable occurrence key: scheduled time, not wake time, so
          // reprocessing the same occurrence dedups instead of
          // minting a second job.
          const outcome = await this.dispatchEvent(`plan-${plan.id}-${plan.next_run_at}`, 'client-plan', { task: plan.task_prompt, reply_target: `telegram:${plan.chat_id}` }, { task: plan.task_prompt, target_agent: 'auto', fallback: true, reply_target: `telegram:${plan.chat_id}` }, { maxQueued: 100 });
          accepted = Boolean(outcome && !outcome.blocked && !outcome.queue_full && !outcome.conflict);
          if (!accepted) missReason = outcome?.queue_full ? 'queue_full' : outcome?.blocked ? 'blocked' : 'conflict';
        } catch { missReason = 'dispatch_error'; }
      }
      const anchoredNext = cadence
        ? Number(plan.next_run_at) + cadence * 60000 * Math.max(1, Math.floor((now - Number(plan.next_run_at)) / (cadence * 60000)) + 1)
        : null;
      if (accepted) {
        if (cadence) {
          const next = anchoredNext;
          this.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND status='active'", now, next, now, plan.id);
          this.upsertScheduledTimer('client_plan', plan.id, next);
        } else {
          this.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,status='completed',updated_at=? WHERE id=? AND status='active'", now, now, plan.id);
          this.deleteScheduledTimer('client_plan', plan.id);
        }
      } else {
        plansMissed++;
        this.recordHopTelemetry(null, 'client_plan_missed', { agent: 'bridge', status: 'missed', source: 'client-plan', extra: { plan_id: plan.id, reason: missReason } }, now);
        if (cadence) {
          const next = anchoredNext;
          this.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,next_run_at=?,updated_at=? WHERE id=? AND status='active'", now, next, now, plan.id);
          this.upsertScheduledTimer('client_plan', plan.id, next);
        } else {
          // A missed one-shot is 'missed', never shown 'completed'.
          this.ctx.storage.sql.exec("UPDATE client_plans SET last_run_at=?,status='missed',updated_at=? WHERE id=? AND status='active'", now, now, plan.id);
          this.deleteScheduledTimer('client_plan', plan.id);
        }
      }
    }
    // Pause scope: digests are external sends; while control is not
    // RUNNING they wait like plans do (external review).
    const profiles = this.controlMode() !== 'RUNNING' ? [] : this.ctx.storage.sql.exec(`SELECT p.*,u.display_name FROM client_profiles p JOIN telegram_users u ON u.user_id=p.user_id AND u.chat_id=p.chat_id
      WHERE p.digest_enabled=1 AND (p.digest_next_attempt_at IS NULL OR p.digest_next_attempt_at<=?)
      AND (p.last_digest_at IS NULL OR p.last_digest_at<=? - MAX(1,COALESCE(p.digest_cadence_hours,24)) * 3600000)
      AND EXISTS(SELECT 1 FROM telegram_user_interests i WHERE i.user_id=p.user_id AND i.chat_id=p.chat_id AND i.last_seen_at>=?) LIMIT 20`, now, now, now - 90 * 24 * 60 * 60 * 1000).toArray();
    let digests = 0;
    const digestBackoff = (profile) => {
      // N141: exponential backoff on failed/unavailable digest.
      const failures = Number(profile.digest_failures || 0) + 1;
      const delay = Math.min(3600000 * 2 ** (failures - 1), 24 * 3600000);
      this.ctx.storage.sql.exec('UPDATE client_profiles SET digest_failures=?,digest_next_attempt_at=?,updated_at=? WHERE user_id=? AND chat_id=?', failures, now + delay, now, profile.user_id, profile.chat_id);
    };
    for (const profile of profiles) {
      if (this.controlMode() !== 'RUNNING') break;
      const interests = this.ctx.storage.sql.exec('SELECT topic,category,score FROM telegram_user_interests WHERE user_id=? AND chat_id=? ORDER BY score DESC,last_seen_at DESC LIMIT 5', profile.user_id, profile.chat_id).toArray();
      if (!interests.length) { digestBackoff(profile); continue; }
      const digest = buildDigest({ profile, topTopics: interests, preferredLang: profile.preferred_lang });
      const text = typeof digest === 'string' ? digest : String(digest?.text ?? '');
      const id = `digest-${profile.user_id}-${profile.chat_id}-${now}`;
      if (!this.env.TELEGRAM_BOT_TOKEN || typeof fetch !== 'function') { digestBackoff(profile); continue; }
      let sentOk = true;
      try {
        for (const chunk of splitTelegramReply(text)) {
          if (this.controlMode() !== 'RUNNING') { sentOk = false; break; }
          const response = await fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: profile.chat_id, text: chunk, disable_web_page_preview: true }),
            signal: AbortSignal.timeout(8000),
          });
          const result = await readBoundedJsonBody(response).catch(() => ({}));
          if (!response.ok || result?.ok !== true) { sentOk = false; break; }
        }
      } catch { sentOk = false; }
      if (this.controlMode() !== 'RUNNING') break;
      if (sentOk) {
        this.ctx.storage.sql.exec('INSERT OR IGNORE INTO sent_digests(id,user_id,chat_id,topic,summary,sent_at) VALUES(?,?,?,?,?,?)', id, profile.user_id, profile.chat_id, String(interests[0].topic).slice(0,120), String(text).slice(0,4000), now);
        this.ctx.storage.sql.exec('UPDATE client_profiles SET last_digest_at=?,digest_failures=0,digest_next_attempt_at=NULL,updated_at=? WHERE user_id=? AND chat_id=?', now, now, profile.user_id, profile.chat_id);
        digests++;
      } else digestBackoff(profile);
    }
    return { plans: duePlans.length, plans_missed: plansMissed, digests };
  }
}

export default { fetch: handleIngress };
