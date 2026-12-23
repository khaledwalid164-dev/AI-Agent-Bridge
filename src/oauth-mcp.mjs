import { assertPublicUrl, readBoundedTextBody, timingSafeEqual } from './security.mjs';
import { verifyPurposeToken } from './scoped-tokens.mjs';

const enc = new TextEncoder();
const CODE_TTL_MS = 180 * 1000;
const CONSENT_TTL_MS = 10 * 60 * 1000;
const TOKEN_TTL_SECONDS = 3600; // 1 hour
const REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CIMD_MAX_BYTES = 65_536;
const CIMD_TIMEOUT_MS = 5000;
const DEFAULT_SCOPE = 'mcp:read'; // SPEC-4 step2: omitted scope = read-only; write/offline must be requested explicitly
const ALLOWED_DCR_AUTH_METHODS = new Set(['none', 'private_key_jwt']);
const ALLOWED_CIMD_AUTH_METHODS = new Set(['none', 'private_key_jwt']); // N138 secret methods dropped (unverifiable)
const VALID_OAUTH_SCOPES = new Set(['mcp:read', 'mcp:private', 'mcp:write', 'offline_access']);

function normalizeResourceUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

function normalizeScope(rawScope) {
  if (typeof rawScope !== 'string') return DEFAULT_SCOPE;
  const parts = rawScope.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return DEFAULT_SCOPE;
  return [...new Set(parts)].join(' ');
}

function findInvalidScopes(scope) {
  return [...parseScopes(scope)].filter(s => !VALID_OAUTH_SCOPES.has(s));
}

export function parseScopes(rawScope) {
  return new Set(String(rawScope ?? '').trim().split(/\s+/).filter(Boolean));
}

export function hasRequiredScope(grantedScope, requiredScope) {
  if (!requiredScope) return true;
  const granted = parseScopes(grantedScope);
  return granted.has(requiredScope);
}

export function getClientRateBucket(request) {
  // SEC01 residual: only cf-connecting-ip is set by the edge and is
  // trustworthy. x-forwarded-for is caller-controlled when the edge
  // header is absent, so honouring it let a caller rotate spoofed
  // values to reset PIN/authorize lockouts. Absent edge IP shares
  // one bucket (fail-closed; NAT-shared lockout is the lesser risk).
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  if (cfIp) return `ip:${cfIp}`;
  return 'ip:unknown';
}

function fromBase64Url(input) {
  const norm = String(input).replace(/-/g, '+').replace(/_/g, '/');
  const pad = norm.length % 4 === 0 ? '' : '='.repeat(4 - (norm.length % 4));
  const bin = atob(norm + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function toHex(bytes) {
  return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Base64Url(input) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(input)));
  return toBase64Url(digest);
}

export async function sha256Hex(input) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(input)));
  return toHex(digest);
}

function randomBase64Url(byteLen = 32) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function randomTokenHex(byteLen = 32) {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return toHex(buf);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function validateRedirectUri(rawUri) {
  if (typeof rawUri !== 'string' || !rawUri.trim()) throw new Error('Invalid redirect_uri');
  if (rawUri !== rawUri.trim()) throw new Error('redirect_uri must not contain leading/trailing whitespace');
  const url = new URL(rawUri);
  // RFC 9700: redirect URIs MUST NOT include fragments or embedded credentials; never strip to coerce valid match.
  if (url.hash || url.username || url.password) {
    throw new Error('redirect_uri must not contain fragments or credentials');
  }
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')) {
    return rawUri;
  }
  assertPublicUrl(rawUri);
  return rawUri;
}

async function readBoundedResponseText(response, maxBytes = CIMD_MAX_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) throw new Error('CIMD metadata exceeds 64 KB limit'); // round13w fallback cap precheck
    const text = await response.text();
    if (enc.encode(text).byteLength > maxBytes) throw new Error('CIMD metadata exceeds 64 KB limit');
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  let out = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) throw new Error('CIMD metadata exceeds 64 KB limit');
      out += decoder.decode(value, { stream: true });
    }
  } catch (err) {
    if (err instanceof TypeError) throw new Error('CIMD metadata contains invalid UTF-8');
    throw err;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// SEC03: bounded TTL + single-flight cache, scoped per env object so
// test rigs / distinct bindings never share entries. Positive 5 min,
// negative 30 s; caps upstream CIMD fetch amplification.
const cimdCaches = new WeakMap();
async function resolveOAuthClient(clientId, redirectUri, state, env, opts = {}) {
  const cacheable = env && (typeof env === 'object' || typeof env === 'function')
    && /^https?:\/\//i.test(String(clientId ?? ''));
  if (!cacheable) return resolveOAuthClientUncached(clientId, redirectUri, state, env, opts);
  let cache = cimdCaches.get(env);
  if (!cache) { cache = new Map(); cimdCaches.set(env, cache); }
  const key = `${clientId}\n${opts.skipRedirectCheck ? '1' : '0'}\n${String(redirectUri ?? '')}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.promise;
  if (hit) cache.delete(key);
  const promise = resolveOAuthClientUncached(clientId, redirectUri, state, env, opts)
    .then(result => {
      const entry = cache.get(key);
      if (entry && entry.promise === promise) entry.expiresAt = Date.now() + (result?.ok ? 300_000 : 30_000);
      return result;
    });
  cache.set(key, { promise, expiresAt: now + 30_000 });
  while (cache.size > 128) cache.delete(cache.keys().next().value);
  return promise;
}
async function resolveOAuthClientUncached(clientId, redirectUri, state, env, { skipRedirectCheck = false } = {}) {
  const stored = await state.getOAuthClient(clientId);
  if (stored) {
    if (!skipRedirectCheck && !stored.redirect_uris?.includes(redirectUri)) {
      return { ok: false, errorCode: 'unregistered_redirect_uri', errorDescription: 'Unknown client_id or unregistered redirect_uri' };
    }
    return { ok: true, client: { ...stored, cimd: Boolean(stored.cimd) } };
  }

  if (!/^https?:\/\//i.test(clientId)) {
    return { ok: false, errorCode: 'unknown_client', errorDescription: 'Unknown client_id or unregistered redirect_uri' };
  }

  let safeClientUrl;
  try {
    safeClientUrl = assertPublicUrl(clientId);
    const parsed = new URL(safeClientUrl);
    if (parsed.username || parsed.password || parsed.hash) {
      throw new Error('CIMD client_id must not contain credentials or fragments');
    }
  } catch (err) {
    return { ok: false, errorCode: 'cimd_ssrf_blocked', errorDescription: err?.message || 'CIMD client_id URL rejected' };
  }

  let res;
  try {
    const fetchFn = env?.CIMD_FETCH ?? fetch;
    res = await fetchFn(safeClientUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, errorCode: 'cimd_fetch_failed', errorDescription: `Failed to fetch CIMD metadata: ${err?.name === 'TimeoutError' ? 'timeout' : 'network error'}` };
  }

  if (res.status >= 300 && res.status < 400) {
    return { ok: false, errorCode: 'cimd_redirect_blocked', errorDescription: 'CIMD metadata endpoint must not redirect' };
  }
  if (!res.ok) {
    return { ok: false, errorCode: 'cimd_fetch_http_error', errorDescription: `CIMD metadata endpoint returned HTTP ${res.status}` };
  }

  let rawText;
  try {
    rawText = await readBoundedResponseText(res, CIMD_MAX_BYTES);
  } catch (err) {
    return { ok: false, errorCode: 'cimd_metadata_too_large', errorDescription: err?.message || 'CIMD metadata too large' };
  }

  let metadata;
  try {
    metadata = JSON.parse(rawText);
  } catch {
    return { ok: false, errorCode: 'cimd_invalid_json', errorDescription: 'CIMD metadata document is not valid JSON' };
  }

  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { ok: false, errorCode: 'cimd_invalid_metadata', errorDescription: 'CIMD metadata must be a JSON object' };
  }
  if (metadata.client_id !== clientId) {
    return { ok: false, errorCode: 'cimd_client_id_mismatch', errorDescription: 'CIMD metadata client_id does not match request client_id' };
  }

  const authMethod = metadata.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== null && !ALLOWED_CIMD_AUTH_METHODS.has(authMethod)) {
    return { ok: false, errorCode: 'cimd_unsupported_auth_method', errorDescription: `Unsupported token_endpoint_auth_method: ${authMethod}` };
  }

  if (!Array.isArray(metadata.redirect_uris) || metadata.redirect_uris.length === 0) {
    return { ok: false, errorCode: 'cimd_missing_redirect_uris', errorDescription: 'CIMD metadata must declare non-empty redirect_uris' };
  }

  let validUris;
  try {
    validUris = metadata.redirect_uris.map(validateRedirectUri);
  } catch {
    return { ok: false, errorCode: 'cimd_invalid_redirect_uri', errorDescription: 'CIMD metadata contains an unsafe redirect_uri' };
  }

  if (!skipRedirectCheck && !validUris.includes(redirectUri)) {
    return { ok: false, errorCode: 'cimd_redirect_uri_mismatch', errorDescription: 'Requested redirect_uri is not listed in CIMD metadata' };
  }

  if (typeof metadata.jwks_uri === 'string' && metadata.jwks_uri.trim()) {
    try {
      assertPublicUrl(metadata.jwks_uri.trim());
    } catch {
      return { ok: false, errorCode: 'cimd_invalid_jwks_uri', errorDescription: 'CIMD metadata contains an unsafe jwks_uri' };
    }
  }

  const clientName = typeof metadata.client_name === 'string' && metadata.client_name.trim()
    ? metadata.client_name.trim().slice(0, 120)
    : safeClientUrl;

  return {
    ok: true,
    client: {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: validUris,
      token_endpoint_auth_method: authMethod || 'none',
      jwks: metadata.jwks ?? null,
      jwks_uri: metadata.jwks_uri ?? null,
      cimd: true,
      origin: new URL(safeClientUrl).origin,
    },
  };
}


// SEC03 residual: JWKS fetches were uncached (one upstream fetch per
// client_assertion). Bounded TTL + single-flight cache scoped per env
// object, mirroring the CIMD cache: positive 5 min, negative 30 s,
// 128-entry cap. Returns [] on any failure (fail-closed upstream).
const jwksCaches = new WeakMap();
export async function fetchJwksKeysCached(jwksUrl, env) {
  const MAX_JWKS_KEYS = 8;
  const fetchOnce = async () => {
    try {
      const safeUrl = assertPublicUrl(jwksUrl);
      const fetchFn = env?.CIMD_FETCH ?? fetch;
      const r = await fetchFn(safeUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(CIMD_TIMEOUT_MS) });
      if (!r.ok || (r.status >= 300 && r.status < 400)) return [];
      const j = JSON.parse(await readBoundedResponseText(r, CIMD_MAX_BYTES));
      return Array.isArray(j?.keys) ? j.keys.slice(0, MAX_JWKS_KEYS) : [];
    } catch { return []; }
  };
  if (!env || (typeof env !== 'object' && typeof env !== 'function')) return fetchOnce();
  let cache = jwksCaches.get(env);
  if (!cache) { cache = new Map(); jwksCaches.set(env, cache); }
  const key = String(jwksUrl);
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expiresAt > now) return hit.promise;
  if (hit) cache.delete(key);
  const promise = fetchOnce().then(keys => {
    const entry = cache.get(key);
    if (entry && entry.promise === promise) entry.expiresAt = Date.now() + (keys.length ? 300_000 : 30_000);
    return keys;
  });
  cache.set(key, { promise, expiresAt: now + 30_000 });
  while (cache.size > 128) cache.delete(cache.keys().next().value);
  return promise;
}

async function resolveClientJwks(clientId, state, env) {
  const MAX_JWKS_KEYS = 8;
  const stored = typeof state?.getOAuthClient === 'function' ? await state.getOAuthClient(clientId) : null;
  if (stored?.jwks?.keys && Array.isArray(stored.jwks.keys)) return { keys: stored.jwks.keys.slice(0, MAX_JWKS_KEYS), client: stored };
  const jwksSourceUrl = stored?.jwks_uri;
  if (jwksSourceUrl) {
    const keys = await fetchJwksKeysCached(jwksSourceUrl, env);
    if (keys.length) return { keys, client: stored };
  }
  if (/^https:\/\//i.test(clientId)) {
    const resolved = await resolveOAuthClient(clientId, null, state, env, { skipRedirectCheck: true }).catch(() => null);
    const c = resolved?.client;
    if (c?.jwks?.keys && Array.isArray(c.jwks.keys)) return { keys: c.jwks.keys.slice(0, MAX_JWKS_KEYS), client: c };
    if (typeof c?.jwks_uri === 'string') {
      const keys = await fetchJwksKeysCached(c.jwks_uri, env);
      if (keys.length) return { keys, client: c };
    }
    return { keys: [], client: c };
  }
  return { keys: [], client: stored };
}

async function verifyClientAssertionIfPresent(body, issuer, state, env) {
  const clientIdInput = body?.client_id ? String(body.client_id) : '';
  const hasAssertion = Boolean(body?.client_assertion || body?.client_assertion_type);
  let resolvedClient = null;
  if (clientIdInput && typeof state?.getOAuthClient === 'function') {
    resolvedClient = await state.getOAuthClient(clientIdInput);
  }
  if (!hasAssertion) {
    if (resolvedClient?.token_endpoint_auth_method === 'private_key_jwt') {
      return { ok: false, reason: 'private_key_jwt client_assertion is required for this client' };
    }
    if (!resolvedClient && /^https:\/\//i.test(clientIdInput)) {
      // SEC02 fail-closed: a CIMD-shaped client whose metadata cannot
      // be resolved may be private_key_jwt; absence of assertion is
      // not proof of the none method.
      const cimd = await resolveOAuthClient(clientIdInput, null, state, env, { skipRedirectCheck: true }).catch(() => null);
      if (!cimd?.ok || !cimd?.client) {
        return { ok: false, reason: 'CIMD client metadata could not be resolved; client_assertion required' };
      }
      if (cimd.client.token_endpoint_auth_method === 'private_key_jwt') {
        return { ok: false, reason: 'private_key_jwt client_assertion is required for this client' };
      }
    }
    return { ok: true };
  }
  if (body.client_assertion_type !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' || typeof body.client_assertion !== 'string') {
    return { ok: false, reason: 'Invalid client_assertion_type or missing client_assertion' };
  }
  const parts = body.client_assertion.split('.');
  if (parts.length !== 3) return { ok: false, reason: 'Malformed JWT client_assertion' };
  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(parts[1])));
  } catch {
    return { ok: false, reason: 'Invalid JSON in client_assertion' };
  }
  const clientId = String(body.client_id || claims?.sub || claims?.iss || '');
  if (!clientId || claims?.iss !== clientId || claims?.sub !== clientId) {
    return { ok: false, reason: 'client_assertion iss/sub mismatch' };
  }
  const audList = Array.isArray(claims?.aud) ? claims.aud : [claims?.aud];
  if (!audList.includes(issuer) && !audList.includes(`${issuer}/oauth/token`)) {
    return { ok: false, reason: 'client_assertion aud mismatch' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims?.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= nowSec - 30) {
    return { ok: false, reason: 'client_assertion expired' };
  }
  if (claims.exp > nowSec + 600) {
    return { ok: false, reason: 'client_assertion exp lifetime exceeds 600s limit' };
  }
  if (typeof claims?.nbf === 'number' && claims.nbf > nowSec + 30) {
    return { ok: false, reason: 'client_assertion not yet valid' };
  }
  if (typeof claims?.jti !== 'string' || !claims.jti.trim()) {
    return { ok: false, reason: 'client_assertion jti claim is required for replay protection' };
  }
  const { keys } = await resolveClientJwks(clientId, state, env);
  const sigBytes = fromBase64Url(parts[2]);
  const signingInput = enc.encode(`${parts[0]}.${parts[1]}`);
  let verifiedSig = false;
  for (const jwk of keys) {
    if (!jwk || typeof jwk !== 'object') continue;
    if (jwk.use && jwk.use !== 'sig') continue;
    if (jwk.alg && jwk.alg !== header.alg) continue;
    if (header.kid && jwk.kid && jwk.kid !== header.kid) continue;
    try {
      if (header.alg === 'ES256' && jwk.kty === 'EC') {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        if (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, signingInput)) {
          verifiedSig = true;
          break;
        }
      } else if (header.alg === 'RS256' && jwk.kty === 'RSA') {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
        if (await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sigBytes, signingInput)) {
          verifiedSig = true;
          break;
        }
      }
    } catch {}
  }
  if (!verifiedSig) {
    return { ok: false, reason: 'Unable to verify client_assertion signature' };
  }
  if (typeof state?.consumeOAuthJti === 'function') {
    const jtiRes = await state.consumeOAuthJti({ jti: claims.jti.trim(), clientId, expiresAt: claims.exp * 1000 });
    if (!jtiRes?.ok) {
      return { ok: false, reason: 'client_assertion jti replay detected' };
    }
  }
  return { ok: true };
}

export async function verifyBearerOrOAuthToken(request, env, state, expectedAudience = null, legacyState = null) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.toLowerCase().startsWith('bearer ')) {
    return { authorized: false };
  }
  const token = auth.slice(7).trim();
  if (!token) return { authorized: false };
  // F1 + scoped tokens: static MCP credentials are the daemon and
  // internal-mcp purpose tokens (legacy shared secret only until
  // either purpose token is issued, and never under
  // SCOPED_TOKENS_STRICT=1). They keep MCP read/write (dispatch,
  // email lease, chat) but bridge:control is reserved for the master
  // token or an OAuth-allowlisted scope. Static is checked first so
  // even if values collided the reduced scope wins — and a purpose
  // token colliding with another surface fails closed entirely.
  const requestedWs = String(request.headers.get('x-bridge-workspace') ?? '').trim();
  const checkWsMismatch = (boundRaw) => {
    const bound = String(boundRaw ?? '').trim().replace(/^ws:/, '');
    if (!bound) return null;
    if (requestedWs && requestedWs !== bound) {
      return { authorized: false, status: 403, error: 'workspace_mismatch', bound_workspace: bound, requested_workspace: requestedWs };
    }
    return bound;
  };
  const anyMcpPurposeIssued = ['BRIDGE_DAEMON_TOKEN', 'BRIDGE_INTERNAL_MCP_TOKEN']
    .some(name => typeof env[name] === 'string' && env[name].trim());
  for (const purpose of ['daemon', 'internal-mcp']) {
    const verdict = verifyPurposeToken(env, purpose, token);
    // Once either MCP purpose token exists, the legacy shared secret
    // no longer enters MCP through the other purpose's fallback.
    if (verdict.authorized && !(anyMcpPurposeIssued && verdict.source === 'legacy-shared')) {
      const boundEnv = verdict.workspace
        ?? (purpose === 'daemon' ? env?.BRIDGE_DAEMON_WORKSPACE : env?.BRIDGE_INTERNAL_MCP_WORKSPACE)
        ?? env?.BRIDGE_TOKEN_WORKSPACE
        ?? (env?.BRIDGE_MULTI_WORKSPACE === '1' ? (env?.BRIDGE_WORKSPACE_ID ?? env?.BRIDGE_DO_NAME) : null);
      const ws = checkWsMismatch(boundEnv);
      if (ws && typeof ws === 'object') return ws;
      return { authorized: true, method: 'static', scope: verdict.scope, actor: verdict.actor, purpose, source: verdict.source, ...(ws ? { workspace: ws } : {}) };
    }
  }
  const masterVerdict = verifyPurposeToken(env, 'operator', token);
  if (masterVerdict.authorized) {
    const boundEnv = masterVerdict.workspace
      ?? env?.BRIDGE_MASTER_WORKSPACE
      ?? (env?.BRIDGE_MULTI_WORKSPACE === '1' ? (env?.BRIDGE_WORKSPACE_ID ?? env?.BRIDGE_DO_NAME) : null);
    const ws = checkWsMismatch(boundEnv);
    if (ws && typeof ws === 'object') return ws;
    return { authorized: true, method: 'master', scope: masterVerdict.scope, actor: masterVerdict.actor, purpose: 'operator', source: masterVerdict.source, ...(ws ? { workspace: ws } : {}) };
  }
  if (token.startsWith('ab_oauth_') && typeof state?.verifyOAuthToken === 'function') {
    const tokenHash = await sha256Hex(token);
    let verified = await state.verifyOAuthToken(tokenHash);
    if (!verified?.valid && legacyState && legacyState !== state && typeof legacyState.verifyOAuthToken === 'function') {
      verified = await legacyState.verifyOAuthToken(tokenHash);
    }
    const expectedNorm = normalizeResourceUrl(expectedAudience);
    const verifiedNorm = normalizeResourceUrl(verified?.audience);
    if (verified?.valid && (!expectedNorm || verifiedNorm === expectedNorm)) {
      const boundEnv = verified.workspace
        ?? (env?.BRIDGE_MULTI_WORKSPACE === '1' ? (env?.BRIDGE_WORKSPACE_ID ?? env?.BRIDGE_DO_NAME) : null);
      const ws = checkWsMismatch(boundEnv);
      if (ws && typeof ws === 'object') return ws;
      return { authorized: true, method: 'oauth', client_id: verified.client_id, scope: verified.scope, actor: verified.client_id, ...(ws ? { workspace: ws } : {}) };
    }
  }
  return { authorized: false };
}

export const EXPOSE_HEADERS = 'WWW-Authenticate, Retry-After, X-Queue-Depth';

export function buildWwwAuthenticateHeader(origin, { error = null, scope = null, resourceMetadataPath = '/.well-known/oauth-protected-resource' } = {}) {
  if (!origin) throw new TypeError('buildWwwAuthenticateHeader requires an explicit origin (no hardcoded production fallback)');
  const base = origin;
  const parts = [`resource_metadata="${new URL(resourceMetadataPath, base).href}"`];
  if (error) parts.push(`error="${error}"`);
  if (scope) parts.push(`scope="${scope}"`);
  return `Bearer ${parts.join(', ')}`;
}

function oauthJson(data, status = 200, extraHeaders = {}) {
  return Response.json(data, {
    status,
    headers: {
      'access-control-allow-origin': '*',
      'access-control-expose-headers': EXPOSE_HEADERS,
      ...extraHeaders,
    },
  });
}

async function parseOAuthBody(request) {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  const raw = await readBoundedTextBody(request, 32768); // round5/6 streaming cap (was full-buffer then check)
  let parsed;
  const trimmed = raw.trim();
  if (contentType.includes('application/x-www-form-urlencoded') || (!contentType.includes('application/json') && trimmed && !trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    parsed = Object.fromEntries(new URLSearchParams(raw).entries());
  } else {
    parsed = JSON.parse(raw || '{}');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object');
  }
  const auth = request.headers.get('authorization') || '';
  if (auth.toLowerCase().startsWith('basic ')) {
    try {
      const decodedBytes = Uint8Array.from(atob(auth.slice(6).trim()), c => c.charCodeAt(0));
      const decoded = new TextDecoder('utf-8', { fatal: true }).decode(decodedBytes);
      const colonIdx = decoded.indexOf(':');
      if (colonIdx > 0) {
        // N138: Basic secret cannot be verified — reject rather than ignore.
        if (decoded.slice(colonIdx + 1)) throw Object.assign(new Error('client_secret_basic unsupported'), { code: 'client_secret_basic_unsupported' });
        if (!parsed.client_id) parsed.client_id = decodeURIComponent(decoded.slice(0, colonIdx));
      }
    } catch (err) { if (err?.code === 'client_secret_basic_unsupported') throw err; }
  }
  return parsed;
}

const CONSENT_SECURITY_HEADERS = Object.freeze({
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  pragma: 'no-cache',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

function renderConsentPage({ clientId, clientName, redirectUri, codeChallenge, codeChallengeMethod, scope, stateParam, resource, isCimd = false, cimdOrigin = '', consentNonce = '', errorMessage = '' }) {
  let redirectOrigin = redirectUri;
  try {
    redirectOrigin = new URL(redirectUri).origin;
  } catch {}
  const trustLabel = isCimd
    ? `Verified CIMD origin (${cimdOrigin || clientId})`
    : 'Unverified dynamic client registration (self-declared client name)';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI-Agent-Bridge OAuth Consent</title></head>
<body style="font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:20px;background:#0f172a;color:#e2e8f0;border-radius:12px">
  <h2 style="margin-top:0">Authorize AI-Agent-Bridge MCP</h2>
  <p>Client: <strong>${escapeHtml(clientName || clientId)}</strong></p>
  <p style="font-size:12px;color:${isCimd ? '#34d399' : '#fbbf24'}">Identity: ${escapeHtml(trustLabel)}</p>
  <p>Scope: <code>${escapeHtml(scope)}</code></p>
  <p style="font-size:12px;color:#cbd5e1">Redirect Host: <strong>${escapeHtml(redirectOrigin)}</strong></p>
  <p style="font-size:12px;color:#94a3b8">Redirect: ${escapeHtml(redirectUri)}</p>
  ${errorMessage ? `<p style="color:#f87171">${escapeHtml(errorMessage)}</p>` : ''}
  <form method="POST" action="/oauth/authorize">
    <input type="hidden" name="client_id" value="${escapeHtml(clientId)}">
    <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}">
    <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}">
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(codeChallengeMethod)}">
    <input type="hidden" name="scope" value="${escapeHtml(scope)}">
    <input type="hidden" name="state" value="${escapeHtml(stateParam)}">
    <input type="hidden" name="resource" value="${escapeHtml(resource)}">
    ${consentNonce ? `<input type="hidden" name="consent_nonce" value="${escapeHtml(consentNonce)}">` : ''}
    <label style="display:block;margin:12px 0">Owner PIN
      <input type="password" name="pin" required autocomplete="off" style="display:block;width:100%;padding:8px;margin-top:6px;border-radius:6px;border:1px solid #334155;background:#1e293b;color:#fff">
    </label>
    <button type="submit" style="width:100%;padding:10px;border:0;border-radius:6px;background:#38bdf8;color:#0f172a;font-weight:700;cursor:pointer">Approve &amp; Connect</button>
  </form>
</body>
</html>`;
}

export async function handleOAuthRequest(request, env, getState) {
  const url = new URL(request.url);
  const path = url.pathname;
  const issuer = env.OAUTH_ISSUER || url.origin;

  if (request.method === 'OPTIONS' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource/a2a' || path === '/.well-known/oauth-authorization-server' || path === '/oauth/register' || path === '/oauth/token' || path === '/oauth/revoke')) {
    return new Response(null, {
      status: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Accept',
        'access-control-expose-headers': EXPOSE_HEADERS,
        'access-control-max-age': '86400',
      },
    });
  }

  const supportedScopes = ['mcp:read', 'mcp:private', 'mcp:write', ...(env?.OAUTH_ALLOW_CONTROL_SCOPE === 'true' ? ['bridge:control'] : []), 'offline_access'];
  if (request.method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp' || path === '/.well-known/oauth-protected-resource/a2a')) {
    return oauthJson({
      resource: `${issuer}${path.endsWith('/a2a') ? '/a2a' : '/mcp'}`,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: supportedScopes,
    });
  }

  if (request.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
    return oauthJson({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: supportedScopes,
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  }

  if (request.method === 'POST' && path === '/oauth/register') {
    let body;
    try { body = await parseOAuthBody(request); } catch (err) {
      return oauthJson({ error: 'invalid_client_metadata', error_description: err.message }, 400);
    }
    const rawUris = body?.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 20 || rawUris.some(u => typeof u !== 'string' || u.length > 2048)) {
      return oauthJson({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array of at most 20 valid URIs' }, 400);
    }
    let redirectUris;
    try {
      redirectUris = rawUris.map(validateRedirectUri);
    } catch (err) {
      return oauthJson({ error: 'invalid_redirect_uri', error_description: err.message }, 400);
    }
    const authMethod = body.token_endpoint_auth_method ?? 'none';
    if (typeof authMethod !== 'string' || !ALLOWED_DCR_AUTH_METHODS.has(authMethod)) {
      return oauthJson({ error: 'invalid_client_metadata', error_description: 'Public DCR supports token_endpoint_auth_method none or private_key_jwt only' }, 400);
    }
    let jwks = null;
    let jwksUri = null;
    if (body.jwks_uri !== undefined && body.jwks_uri !== null) {
      try { jwksUri = assertPublicUrl(String(body.jwks_uri)); } catch (err) {
        return oauthJson({ error: 'invalid_client_metadata', error_description: err.message }, 400);
      }
    }
    if (body.jwks && typeof body.jwks === 'object' && Array.isArray(body.jwks.keys)) {
      jwks = { keys: body.jwks.keys.slice(0, 8) };
    }
    if (authMethod === 'private_key_jwt' && !jwks && !jwksUri) {
      return oauthJson({ error: 'invalid_client_metadata', error_description: 'private_key_jwt requires jwks or jwks_uri' }, 400);
    }
    const clientId = `cgpt_${crypto.randomUUID()}`;
    const clientName = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 120) : 'ChatGPT MCP Client';
    const regResult = await getState().registerOAuthClient({
      clientId,
      clientName,
      redirectUris,
      tokenEndpointAuthMethod: authMethod,
      jwks,
      jwksUri,
      rateLimitBucket: getClientRateBucket(request),
    });
    if (regResult?.ok === false) {
      return oauthJson(
        { error: regResult.error || 'too_many_requests', error_description: regResult.error_description || 'Client registration limit reached' },
        429,
        { 'retry-after': String(regResult.retryAfterSec || 60) },
      );
    }
    return oauthJson({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: authMethod,
    }, 201);
  }

  if ((request.method === 'GET' || request.method === 'POST') && path === '/oauth/authorize') {
    let params;
    if (request.method === 'GET') {
      params = Object.fromEntries(url.searchParams.entries());
    } else {
      try { params = await parseOAuthBody(request); } catch { return new Response('Invalid form body', { status: 400 }); }
    }
    const clientId = typeof params.client_id === 'string' ? params.client_id : '';
    const redirectUri = typeof params.redirect_uri === 'string' ? params.redirect_uri : '';
    const responseType = typeof params.response_type === 'string' ? params.response_type : (request.method === 'POST' ? 'code' : '');
    const codeChallenge = typeof params.code_challenge === 'string' ? params.code_challenge : '';
    const codeChallengeMethod = typeof params.code_challenge_method === 'string' ? params.code_challenge_method : 'S256';
    if (params.scope !== undefined && typeof params.scope !== 'string') {
      return oauthJson({ error: 'invalid_scope', error_description: 'scope must be a string' }, 400);
    }
    const scope = normalizeScope(params.scope);
    const stateParam = typeof params.state === 'string' ? params.state : '';
    if (stateParam.length > 2048) {
      return oauthJson({ error: 'invalid_request', error_description: 'state parameter exceeds maximum length' }, 400);
    }
    const defaultResource = normalizeResourceUrl(`${issuer}/mcp`);
    const requestedResource = normalizeResourceUrl(params.resource);
    const allowedResources = new Set([defaultResource, normalizeResourceUrl(`${issuer}/a2a`)]);
    if (requestedResource && !allowedResources.has(requestedResource)) {
      return oauthJson({ error: 'invalid_target', error_description: 'resource must identify a supported Bridge endpoint' }, 400);
    }
    const resource = requestedResource || defaultResource;

    if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9\-_]{43,128}$/.test(codeChallenge) || !clientId || !redirectUri) {
      return oauthJson({ error: 'invalid_request', error_description: 'Requires client_id, redirect_uri, response_type=code, valid S256 code_challenge, and S256' }, 400);
    }
    try {
      validateRedirectUri(redirectUri);
    } catch (err) {
      return oauthJson({ error: 'invalid_request', error_description: err.message }, 400);
    }
    if (parseScopes(scope).has('bridge:control') && env.OAUTH_ALLOW_CONTROL_SCOPE !== 'true') {
      return oauthJson({ error: 'invalid_scope', error_description: 'bridge:control cannot be requested via OAuth consent' }, 400);
    }
    const invalidScopes = findInvalidScopes(scope).filter(s => !(s === 'bridge:control' && env.OAUTH_ALLOW_CONTROL_SCOPE === 'true'));
    if (invalidScopes.length > 0) {
      return oauthJson({ error: 'invalid_scope', error_description: `Unsupported scope: ${invalidScopes.join(', ')}` }, 400);
    }
    const doState = getState();
    if (typeof doState.checkOAuthAuthorizeRate === 'function') {
      const rate = await doState.checkOAuthAuthorizeRate(getClientRateBucket(request));
      if (rate && !rate.allowed) return oauthJson({ error: 'too_many_requests' }, 429, { 'retry-after': String(rate.retryAfterSec || 60) }); // N138
    }
    const resolved = await resolveOAuthClient(clientId, redirectUri, doState, env);
    if (!resolved.ok) {
      return oauthJson({
        error: 'invalid_client',
        error_code: resolved.errorCode,
        error_description: resolved.errorDescription,
      }, 400);
    }
    const client = resolved.client;
    const challengeKey = await sha256Hex([clientId, redirectUri, codeChallenge, scope, stateParam, resource].join('\n'));

    if (request.method === 'GET') {
      const consentNonce = randomBase64Url(24);
      await doState.recordOAuthConsent?.({
        challengeKey,
        nonce: await sha256Hex(consentNonce), // N138 hashed at rest
        clientId,
        redirectUri,
        codeChallenge,
        scope,
        stateParam,
        expiresAt: new Date(Date.now() + CONSENT_TTL_MS).toISOString(),
      });
      return new Response(renderConsentPage({
        clientId,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        stateParam,
        resource,
        isCimd: Boolean(client.cimd),
        cimdOrigin: client.origin || '',
        consentNonce,
      }), { status: 200, headers: CONSENT_SECURITY_HEADERS });
    }

    const bucket = getClientRateBucket(request); // SEC01: IP-primary; rotating client_id must not reset PIN lockout
    if (typeof doState.claimOAuthConsent === 'function' || typeof doState.verifyOAuthConsent === 'function') {
      const consentCheck = typeof doState.claimOAuthConsent === 'function'
        ? await doState.claimOAuthConsent({ challengeKey, consentNonce: params.consent_nonce ? await sha256Hex(String(params.consent_nonce)) : null })
        : await doState.verifyOAuthConsent({ challengeKey, consentNonce: params.consent_nonce ? String(params.consent_nonce) : null });
      if (!consentCheck?.ok) {
        doState.recordHopTelemetry?.(null, 'oauth_consent_invalid', { agent: clientId, status: 'rejected', source: 'oauth', extra: { reason: consentCheck?.reason || 'missing_consent' } });
        return new Response(renderConsentPage({
          clientId,
          clientName: client.client_name,
          redirectUri,
          codeChallenge,
          codeChallengeMethod,
          scope,
          stateParam,
          resource,
          isCimd: Boolean(client.cimd),
          cimdOrigin: client.origin || '',
          errorMessage: 'Authorization session missing, expired, or already used. Reload GET /oauth/authorize to retry.',
        }), { status: 403, headers: CONSENT_SECURITY_HEADERS });
      }
    }

    const expectedPin = typeof env.CF_OAUTH_OWNER_PIN === 'string' ? env.CF_OAUTH_OWNER_PIN : '';
    if (expectedPin.trim().length < 8
      || (env.CF_WEBHOOK_SHARED_SECRET && timingSafeEqual(expectedPin, env.CF_WEBHOOK_SHARED_SECRET))
      || (env.CF_HMAC_SECRET && timingSafeEqual(expectedPin, env.CF_HMAC_SECRET))) {
      doState.recordHopTelemetry?.(null, 'oauth_pin_misconfigured', { agent: clientId, status: 'error', source: 'oauth' });
      return oauthJson({
        error: 'auth_misconfigured',
        error_description: 'CF_OAUTH_OWNER_PIN must be at least 8 characters and distinct from bridge/HMAC secrets',
      }, 503);
    }

    if (typeof doState.checkOAuthPinRateLimit === 'function') {
      const rateCheck = await doState.checkOAuthPinRateLimit(['global:owner_pin', bucket]);
      if (rateCheck && !rateCheck.allowed) {
        const retryNonce = randomBase64Url(24);
        await doState.recordOAuthConsent?.({
          challengeKey,
          nonce: await sha256Hex(retryNonce),
          clientId,
          redirectUri,
          codeChallenge,
          scope,
          stateParam,
          expiresAt: new Date(Date.now() + CONSENT_TTL_MS).toISOString(),
        });
        doState.recordHopTelemetry?.(null, 'oauth_pin_locked', { agent: clientId, status: 'locked', source: 'oauth', extra: { bucket, retry_after_sec: rateCheck.retryAfterSec } });
        return new Response(renderConsentPage({
          clientId,
          clientName: client.client_name,
          redirectUri,
          codeChallenge,
          codeChallengeMethod,
          scope,
          stateParam,
          resource,
          isCimd: Boolean(client.cimd),
          cimdOrigin: client.origin || '',
          consentNonce: retryNonce,
          errorMessage: `Too many invalid PIN attempts. Try again in ${rateCheck.retryAfterSec}s.`,
        }), {
          status: 429,
          headers: { ...CONSENT_SECURITY_HEADERS, 'retry-after': String(rateCheck.retryAfterSec) },
        });
      }
    }

    const suppliedPin = String(params.pin ?? '');
    if (!timingSafeEqual(suppliedPin, expectedPin)) {
      await doState.recordOAuthPinFailure?.(['global:owner_pin', bucket]);
      const retryNonce = randomBase64Url(24);
      await doState.recordOAuthConsent?.({
        challengeKey,
        nonce: await sha256Hex(retryNonce),
        clientId,
        redirectUri,
        codeChallenge,
        scope,
        stateParam,
        expiresAt: new Date(Date.now() + CONSENT_TTL_MS).toISOString(),
      });
      doState.recordHopTelemetry?.(null, 'oauth_pin_failed', { agent: clientId, status: 'rejected', source: 'oauth', extra: { bucket } });
      return new Response(renderConsentPage({
        clientId,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        stateParam,
        resource,
        isCimd: Boolean(client.cimd),
        cimdOrigin: client.origin || '',
        consentNonce: retryNonce,
        errorMessage: 'Invalid Owner PIN.',
      }), { status: 403, headers: CONSENT_SECURITY_HEADERS });
    }

    await doState.resetOAuthPinFailures?.(['global:owner_pin', bucket]);
    await doState.consumeOAuthConsent?.(challengeKey);

    const code = randomBase64Url(32);
    const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
    await doState.createOAuthCode({ code: await sha256Hex(code), clientId, redirectUri, codeChallenge, codeChallengeMethod: 'S256', scope, audience: resource, expiresAt });
    doState.recordHopTelemetry?.(null, 'oauth_authorize_approved', { agent: clientId, status: 'ok', source: 'oauth' });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (stateParam) target.searchParams.set('state', stateParam);
    target.searchParams.set('iss', issuer);
    return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store' } });
  }

  if (request.method === 'POST' && path === '/oauth/revoke') {
    const doState = getState();
    const ipBucket = getClientRateBucket(request);
    if (doState && typeof doState.checkOAuthAuthorizeRate === 'function') {
      const rate = await doState.checkOAuthAuthorizeRate(`${ipBucket}:${path}`);
      if (rate && !rate.allowed) return oauthJson({ error: 'too_many_requests' }, 429, { 'retry-after': String(rate.retryAfterSec || 60) });
    }
    let body;
    try { body = await parseOAuthBody(request); } catch {
      return oauthJson({ error: 'invalid_request' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthJson({ error: 'invalid_request', error_description: 'Request body must be a JSON object' }, 400);
    }
    const token = typeof body?.token === 'string' ? body.token.trim() : '';
    if (!token) {
      return oauthJson({ error: 'invalid_request', error_description: 'token is required' }, 400);
    }
    const tokenHash = await sha256Hex(token);
    const hint = typeof body.token_type_hint === 'string' ? body.token_type_hint : null;
    const tokenOwnerClientId = typeof doState.getOAuthTokenClient === 'function' ? await doState.getOAuthTokenClient({ tokenHash, tokenTypeHint: hint }) : null;
    const effectiveAuthBody = (!body.client_id && tokenOwnerClientId) ? { ...body, client_id: tokenOwnerClientId } : body;
    const assertionCheck = await verifyClientAssertionIfPresent(effectiveAuthBody, issuer, doState, env);
    if (!assertionCheck.ok) {
      return oauthJson({ error: 'invalid_client', error_description: assertionCheck.reason }, 401);
    }
    if (tokenOwnerClientId && body.client_id && String(body.client_id) !== tokenOwnerClientId) {
      return oauthJson({ error: 'invalid_client', error_description: 'Token does not belong to specified client_id' }, 401);
    }
    await doState.revokeOAuthToken?.({ tokenHash, tokenTypeHint: hint });
    return oauthJson({ revoked: true }, 200, { 'cache-control': 'no-store' });
  }

  if (request.method === 'POST' && path === '/oauth/token') {
    const doState = getState();
    const ipBucket = getClientRateBucket(request);
    if (doState && typeof doState.checkOAuthAuthorizeRate === 'function') {
      const rate = await doState.checkOAuthAuthorizeRate(`${ipBucket}:${path}`);
      if (rate && !rate.allowed) return oauthJson({ error: 'too_many_requests' }, 429, { 'retry-after': String(rate.retryAfterSec || 60) });
    }
    let body;
    try { body = await parseOAuthBody(request); } catch {
      return oauthJson({ error: 'invalid_request' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return oauthJson({ error: 'invalid_request', error_description: 'Request body must be a JSON object' }, 400);
    }
    const assertionCheck = await verifyClientAssertionIfPresent(body, issuer, doState, env);
    if (!assertionCheck.ok) {
      return oauthJson({ error: 'invalid_client', error_description: assertionCheck.reason }, 401);
    }
    if (body.grant_type === 'refresh_token') {
      if (typeof body.refresh_token !== 'string' || !body.refresh_token || typeof body.client_id !== 'string' || !body.client_id) {
        return oauthJson({ error: 'invalid_request' }, 400);
      }
      if (body.resource !== undefined && typeof body.resource !== 'string') {
        return oauthJson({ error: 'invalid_request', error_description: 'resource must be a string' }, 400);
      }
      if (body.resource !== undefined) {
        const resource = body.resource.trim();
        if (!resource) return oauthJson({ error: 'invalid_target' }, 400);
        try { new URL(resource); } catch { return oauthJson({ error: 'invalid_target' }, 400); }
      }
      const refreshHash = await sha256Hex(body.refresh_token);
      const accessToken = `ab_oauth_${randomTokenHex(32)}`;
      const refreshToken = `ab_oauth_refresh_${randomTokenHex(32)}`;
      // A refresh token's audience is part of its binding. Supplying the
      // endpoint's default audience when omitted prevents the DO from treating
      // omission as an instruction to skip audience comparison.
      const audience = body.resource === undefined
        ? `${env.OAUTH_ISSUER || url.origin}/mcp`
        : normalizeResourceUrl(body.resource);
      const rotated = await getState().rotateOAuthRefreshToken({
        refreshTokenHash: refreshHash,
        newAccessTokenHash: await sha256Hex(accessToken),
        newRefreshTokenHash: await sha256Hex(refreshToken),
        clientId: body.client_id,
        audience,
        requestedScope: typeof body.scope === 'string' ? body.scope : null, // N138
        accessExpiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS).toISOString(),
      });
      if (!rotated?.ok) return oauthJson({ error: rotated?.reason === 'invalid_scope' ? 'invalid_scope' : 'invalid_grant' }, 400);
      return oauthJson({ access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS, scope: rotated.scope, resource: rotated.audience }, 200, { 'cache-control': 'no-store' });
    }
    if (body.grant_type !== 'authorization_code' || typeof body.code !== 'string' || !body.code || typeof body.client_id !== 'string' || !body.client_id || typeof body.redirect_uri !== 'string' || !body.redirect_uri || typeof body.code_verifier !== 'string' || !body.code_verifier) {
      return oauthJson({ error: 'invalid_request', error_description: 'authorization_code, code, client_id, redirect_uri, and code_verifier strings are required' }, 400);
    }
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(body.code_verifier)) {
      return oauthJson({ error: 'invalid_grant', error_description: 'code_verifier violates RFC 7636 length/character requirements' }, 400);
    }
    const computedChallenge = await sha256Base64Url(String(body.code_verifier));
    const consumed = await getState().consumeOAuthCode({
      code: await sha256Hex(String(body.code)),
      clientId: String(body.client_id),
      redirectUri: String(body.redirect_uri),
      computedChallenge,
    });
    if (!consumed?.ok) {
      return oauthJson({ error: 'invalid_grant', error_description: consumed?.reason || 'Invalid or expired authorization code' }, 400);
    }
    const accessToken = `ab_oauth_${randomTokenHex(32)}`;
    const tokenHash = await sha256Hex(accessToken);
    const expiresAt = new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString();
    const refreshToken = consumed.scope.split(/\s+/).includes('offline_access') ? `ab_oauth_refresh_${randomTokenHex(32)}` : null;
    await getState().storeOAuthToken({
      tokenHash,
      clientId: String(body.client_id),
      scope: consumed.scope,
      audience: consumed.audience,
      expiresAt,
      refreshTokenHash: refreshToken ? await sha256Hex(refreshToken) : null,
      refreshExpiresAt: refreshToken ? new Date(Date.now() + REFRESH_TTL_MS).toISOString() : null,
    });
    return oauthJson({
      access_token: accessToken,
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_SECONDS,
      scope: consumed.scope,
      resource: consumed.audience,
    }, 200, { 'cache-control': 'no-store' });
  }

  return null;
}
