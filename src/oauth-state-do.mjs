import { DurableObject } from 'cloudflare:workers';
import { createDoQuotaGuard } from './do-quota-guard.mjs';
import { installQuotaMeter } from './metering.mjs';
import { envSecrets } from './reply-delivery.mjs';
import { timingSafeEqual } from './security.mjs';
import { OAUTH_PIN_WINDOW_MS, OAUTH_REG_WINDOW_MS, initOAuthSchema, pruneOAuthStorage } from './worker-gates.mjs';
import { safeJsonParse } from './worker-helpers.mjs';
import { recordOAuthHopTelemetry, runDoTx } from './worker-wave11-helpers.mjs';
import { withConsolidatedFlags } from './feature-flags.mjs';

const MAINTENANCE_ALARM_MS = 6 * 60 * 60 * 1000;
const MAX_OAUTH_AUDIT_ROWS = 500;
const MAX_OAUTH_CLIENTS = 100;
const OAUTH_REG_BUCKET_LIMIT = 20;
const OAUTH_REG_GLOBAL_LIMIT = 60;

export class OAuthState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = withConsolidatedFlags(env ?? {});
    this.sensitiveValues = envSecrets(this.env);
    // DOT-3 metering: wrap sql.exec before any schema work so cold
    // start DDL is attributed too. Zero-SQL aggregation (metering.mjs).
    this._quotaMeter = installQuotaMeter(this.ctx);
    this._quotaGuard = createDoQuotaGuard();
    this._quotaMeter.withScope('constructor', () => {
      initOAuthSchema(this.ctx.storage.sql);
      this.ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS oauth_code_families (code TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT NOT NULL)');
    });
    this.scheduleOAuthPrune();
  }
  // Audit-cache rollback guard: defer in-memory audit mutations until tx commits.
  tx(fn) { return runDoTx(this, fn); }
  scheduleOAuthPrune(now = Date.now()) {
    if (typeof this.ctx.storage.getAlarm !== 'function' || typeof this.ctx.storage.setAlarm !== 'function') return;
    this.ctx.waitUntil?.(
      Promise.resolve(this.ctx.storage.getAlarm())
        .then(cur => (!cur ? this.ctx.storage.setAlarm(now + MAINTENANCE_ALARM_MS) : null))
        .catch(() => {}),
    );
  }
  recordHopTelemetry(jobId, event, opts = {}, now = Date.now()) {
    return recordOAuthHopTelemetry(this, jobId, event, opts, now, MAX_OAUTH_AUDIT_ROWS);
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
      let clientCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM (SELECT 1 FROM oauth_clients LIMIT ?)', MAX_OAUTH_CLIENTS + 1).toArray()[0]?.c ?? 0; // round13w quota: cap count scan
      if (clientCount >= MAX_OAUTH_CLIENTS) {
        const evicted = this.ctx.storage.sql.exec(
          'DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE last_used_at IS NULL ORDER BY created_at ASC LIMIT ?)',
          Math.max(1, clientCount - MAX_OAUTH_CLIENTS + 1),
        );
        if (evicted.rowsWritten > 0) {
          clientCount = this.ctx.storage.sql.exec('SELECT COUNT(*) AS c FROM (SELECT 1 FROM oauth_clients LIMIT ?)', MAX_OAUTH_CLIENTS + 1).toArray()[0]?.c ?? 0;
        }
      }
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

  checkOAuthAuthorizeRate(bucket, scopeOrNow = 'authorize', maybeNow = Date.now()) {
    const scope = typeof scopeOrNow === 'string' ? scopeOrNow : 'authorize';
    const now = typeof scopeOrNow === 'number' ? scopeOrNow : maybeNow;
    const safeScope = ['authorize', 'token', 'revoke', 'register'].includes(scope) ? scope : 'authorize';
    // N138: bound unauthenticated authorize/token/revoke GET/POST per endpoint.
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
      const ipKey = `${safeScope}:${bucket || 'ip:unknown'}`;
      const perIp = peek(ipKey, 30);
      if (!perIp.allowed) return perIp;
      const globalKey = 'authorize:__global__' + `:${safeScope}`;
      const global = peek('authorize:__global__' + `:${safeScope}`, 300);
      if (!global.allowed) return global;
      bump(ipKey, perIp.fresh);
      bump(globalKey, global.fresh);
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
      const globalScale = key === 'global:owner_pin' ? 10 : 1;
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

  createOAuthCode({ code, clientId, redirectUri, codeChallenge, codeChallengeMethod = 'S256', scope, audience = '', expiresAt, familyId = null }) {
    const nowIso = new Date().toISOString();
    const fid = familyId || crypto.randomUUID();
    this.ctx.storage.sql.exec(
      'INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, code_challenge_method, scope, audience, expires_at, used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)',
      code, clientId, redirectUri, codeChallenge, codeChallengeMethod, scope, audience, expiresAt,
    );
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO oauth_code_families (code, family_id, client_id) VALUES (?, ?, ?)',
      code, fid, clientId,
    );
    this.ctx.storage.sql.exec('UPDATE oauth_clients SET last_used_at=? WHERE client_id=?', nowIso, clientId);
    return { ok: true, family_id: fid };
  }

  consumeOAuthCode({ code, clientId, redirectUri, computedChallenge, audience = null }) {
    const nowIso = new Date().toISOString();
    return this.tx(() => {
      const row = this.ctx.storage.sql.exec('SELECT code, client_id, redirect_uri, code_challenge, scope, audience, expires_at, used FROM oauth_codes WHERE code=?', code).toArray()[0];
      if (!row) return { ok: false, reason: 'Authorization code already used or invalid' };
      const fam = this.ctx.storage.sql.exec('SELECT family_id FROM oauth_code_families WHERE code=?', code).toArray()[0];
      if (row.used !== 0) {
        if (fam?.family_id) {
          this.ctx.storage.sql.exec('UPDATE oauth_tokens SET revoked=1 WHERE family_id=?', fam.family_id);
          this.ctx.storage.sql.exec('UPDATE oauth_refresh_tokens SET revoked=1, consumed=1 WHERE family_id=?', fam.family_id);
          this.recordHopTelemetry(null, 'oauth_code_replay_revoked', {
            agent: row.client_id, status: 'revoked', source: 'oauth', extra: { family_id: fam.family_id },
          });
          return { ok: false, family_revoked: true, reason: 'Authorization code already used; token family revoked' };
        }
        return { ok: false, reason: 'Authorization code already used or invalid' };
      }
      if (row.client_id !== clientId || row.redirect_uri !== redirectUri) return { ok: false, reason: 'Client or redirect_uri mismatch' };
      if (row.expires_at <= nowIso) return { ok: false, reason: 'Authorization code expired' };
      if (!timingSafeEqual(String(row.code_challenge ?? ''), String(computedChallenge ?? ''))) return { ok: false, reason: 'PKCE verification failed' };
      if (audience !== null && audience !== row.audience) return { ok: false, reason: 'invalid_target' };
      this.ctx.storage.sql.exec('UPDATE oauth_codes SET used = 1 WHERE code=?', code);
      return { ok: true, scope: row.scope, audience: row.audience, family_id: fam?.family_id || null };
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
      // CORE-05: When incoming audience is empty/null/omitted, preserve stored row.audience.
      const hasIncomingAudience = audience !== undefined && audience !== null && audience !== '';
      if (row.expires_at <= nowIso || row.client_id !== clientId || (row.audience && hasIncomingAudience && audience !== row.audience)) return { ok: false };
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
      this.ctx.storage.sql.exec('DELETE FROM oauth_code_families WHERE code NOT IN (SELECT code FROM oauth_codes)');
      this._oauthAuditRowCount = null;
    });
    await this.ctx.storage.setAlarm?.(now + MAINTENANCE_ALARM_MS);
  }
}
