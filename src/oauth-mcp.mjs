import { assertPublicUrl, timingSafeEqual } from './security.mjs';

const enc = new TextEncoder();
const CODE_TTL_MS = 180 * 1000;
const TOKEN_TTL_SECONDS = 2_592_000; // 30 days
const CIMD_MAX_BYTES = 65_536;
const CIMD_TIMEOUT_MS = 5000;
const DEFAULT_SCOPE = 'mcp:read mcp:write offline_access';
const ALLOWED_CIMD_AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic', 'private_key_jwt']);

function normalizeResourceUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

function normalizeScope(rawScope) {
  const parts = String(rawScope ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return DEFAULT_SCOPE;
  return [...new Set(parts)].join(' ');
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
  const url = new URL(rawUri);
  if (url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')) {
    return url.toString();
  }
  return assertPublicUrl(rawUri);
}

async function readBoundedResponseText(response, maxBytes = CIMD_MAX_BYTES) {
  if (!response.body || typeof response.body.getReader !== 'function') {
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
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function resolveOAuthClient(clientId, redirectUri, state, env) {
  const stored = await state.getOAuthClient(clientId);
  if (stored) {
    if (!stored.redirect_uris?.includes(redirectUri)) {
      return { ok: false, errorCode: 'unregistered_redirect_uri', errorDescription: 'Unknown client_id or unregistered redirect_uri' };
    }
    return { ok: true, client: stored };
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

  if (!validUris.includes(redirectUri) && !metadata.redirect_uris.includes(redirectUri)) {
    return { ok: false, errorCode: 'cimd_redirect_uri_mismatch', errorDescription: 'Requested redirect_uri is not listed in CIMD metadata' };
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
    },
  };
}

async function verifyClientAssertionIfPresent(body, issuer, state, env) {
  if (!body?.client_assertion && !body?.client_assertion_type) return { ok: true };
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
  if (typeof claims?.exp !== 'number' || claims.exp <= nowSec - 30) {
    return { ok: false, reason: 'client_assertion expired' };
  }
  let keys = [];
  if (/^https:\/\//i.test(clientId)) {
    const resolved = await resolveOAuthClient(clientId, 'https://chatgpt.com/connector_platform_oauth_redirect', state, env).catch(() => null);
    const c = resolved?.client;
    if (c?.jwks?.keys && Array.isArray(c.jwks.keys)) keys = c.jwks.keys;
    else if (typeof c?.jwks_uri === 'string') {
      try {
        const jwksUrl = assertPublicUrl(c.jwks_uri);
        const fetchFn = env?.CIMD_FETCH ?? fetch;
        const r = await fetchFn(jwksUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(CIMD_TIMEOUT_MS) });
        if (r.ok) {
          const j = JSON.parse(await readBoundedResponseText(r, CIMD_MAX_BYTES));
          if (Array.isArray(j?.keys)) keys = j.keys;
        }
      } catch {}
    }
  }
  const sigBytes = fromBase64Url(parts[2]);
  const signingInput = enc.encode(`${parts[0]}.${parts[1]}`);
  for (const jwk of keys) {
    if (header.kid && jwk.kid && jwk.kid !== header.kid) continue;
    try {
      if (header.alg === 'ES256' && jwk.kty === 'EC') {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        if (await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sigBytes, signingInput)) return { ok: true };
      } else if (header.alg === 'RS256' && jwk.kty === 'RSA') {
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
        if (await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, sigBytes, signingInput)) return { ok: true };
      }
    } catch {}
  }
  return { ok: false, reason: 'Unable to verify client_assertion signature' };
}

export async function verifyBearerOrOAuthToken(request, env, state, expectedAudience = null) {
  const auth = request.headers.get('authorization') || '';
  if (!auth.toLowerCase().startsWith('bearer ')) {
    return { authorized: false };
  }
  const token = auth.slice(7).trim();
  if (!token) return { authorized: false };
  if (env.CF_WEBHOOK_SHARED_SECRET && timingSafeEqual(token, env.CF_WEBHOOK_SHARED_SECRET)) {
    return { authorized: true, method: 'static', scope: 'mcp:read mcp:write bridge:control', actor: 'daemon' };
  }
  if (token.startsWith('ab_oauth_') && typeof state?.verifyOAuthToken === 'function') {
    const tokenHash = await sha256Hex(token);
    const verified = await state.verifyOAuthToken(tokenHash);
    const expectedNorm = normalizeResourceUrl(expectedAudience);
    const verifiedNorm = normalizeResourceUrl(verified?.audience);
    if (verified?.valid && (!expectedNorm || verifiedNorm === expectedNorm)) {
      return { authorized: true, method: 'oauth', client_id: verified.client_id, scope: verified.scope, actor: verified.client_id };
    }
  }
  return { authorized: false };
}

export const EXPOSE_HEADERS = 'WWW-Authenticate, Retry-After, X-Queue-Depth';

export function buildWwwAuthenticateHeader(origin) {
  const base = origin || 'https://ai-agent-bridge.khaledwalid164.workers.dev';
  return `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`;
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
  const raw = await request.text();
  if (raw.length > 32768) throw new Error('Payload too large');
  let parsed;
  if (contentType.includes('application/x-www-form-urlencoded') || (raw.trim() && !raw.trim().startsWith('{') && !raw.trim().startsWith('['))) {
    parsed = Object.fromEntries(new URLSearchParams(raw).entries());
  } else {
    parsed = JSON.parse(raw || '{}');
  }
  const auth = request.headers.get('authorization') || '';
  if (!parsed.client_id && auth.toLowerCase().startsWith('basic ')) {
    try {
      const decoded = atob(auth.slice(6).trim());
      const colonIdx = decoded.indexOf(':');
      if (colonIdx > 0) {
        parsed.client_id = decodeURIComponent(decoded.slice(0, colonIdx));
      }
    } catch {}
  }
  return parsed;
}

function renderConsentPage({ clientId, clientName, redirectUri, codeChallenge, codeChallengeMethod, scope, stateParam, resource, errorMessage = '' }) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AI-Agent-Bridge OAuth Consent</title></head>
<body style="font-family:system-ui,sans-serif;max-width:460px;margin:48px auto;padding:20px;background:#0f172a;color:#e2e8f0;border-radius:12px">
  <h2 style="margin-top:0">Authorize AI-Agent-Bridge MCP</h2>
  <p>Client: <strong>${escapeHtml(clientName || clientId)}</strong></p>
  <p>Scope: <code>${escapeHtml(scope)}</code></p>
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

  if (request.method === 'OPTIONS' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-authorization-server' || path === '/oauth/register' || path === '/oauth/token')) {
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

  if (request.method === 'GET' && path === '/.well-known/oauth-protected-resource') {
    return oauthJson({
      resource: `${issuer}/mcp`,
      authorization_servers: [issuer],
      bearer_methods_supported: ['header'],
      scopes_supported: ['mcp:read', 'mcp:write', 'bridge:control', 'offline_access'],
    });
  }

  if (request.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
    return oauthJson({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['mcp:read', 'mcp:write', 'bridge:control', 'offline_access'],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
  }

  if (request.method === 'POST' && path === '/oauth/register') {
    let body;
    try { body = await parseOAuthBody(request); } catch (err) {
      return Response.json({ error: 'invalid_client_metadata', error_description: err.message }, { status: 400 });
    }
    const rawUris = body?.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0) {
      return Response.json({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' }, { status: 400 });
    }
    let redirectUris;
    try {
      redirectUris = rawUris.map(validateRedirectUri);
    } catch (err) {
      return Response.json({ error: 'invalid_redirect_uri', error_description: err.message }, { status: 400 });
    }
    const clientId = `cgpt_${crypto.randomUUID()}`;
    const clientName = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 120) : 'ChatGPT MCP Client';
    await getState().registerOAuthClient({ clientId, clientName, redirectUris });
    return Response.json({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
    }, { status: 201 });
  }

  if ((request.method === 'GET' || request.method === 'POST') && path === '/oauth/authorize') {
    let params;
    if (request.method === 'GET') {
      params = Object.fromEntries(url.searchParams.entries());
    } else {
      try { params = await parseOAuthBody(request); } catch { return new Response('Invalid form body', { status: 400 }); }
    }
    const clientId = params.client_id || '';
    const redirectUri = params.redirect_uri || '';
    const responseType = params.response_type || (request.method === 'POST' ? 'code' : '');
    const codeChallenge = params.code_challenge || '';
    const codeChallengeMethod = params.code_challenge_method || 'S256';
    const scope = normalizeScope(params.scope);
    const stateParam = params.state || '';
    const resource = normalizeResourceUrl(`${issuer}/mcp`);

    if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !codeChallenge || !clientId || !redirectUri) {
      return Response.json({ error: 'invalid_request', error_description: 'Requires client_id, redirect_uri, response_type=code, code_challenge, and S256' }, { status: 400 });
    }
    const resolved = await resolveOAuthClient(clientId, redirectUri, getState(), env);
    if (!resolved.ok) {
      return oauthJson({
        error: 'invalid_client',
        error_code: resolved.errorCode,
        error_description: resolved.errorDescription,
      }, 400);
    }
    const client = resolved.client;
    const requestedResource = normalizeResourceUrl(params.resource);
    if (requestedResource && requestedResource !== resource) {
      return Response.json({ error: 'invalid_target', error_description: 'resource must identify this MCP server' }, { status: 400 });
    }

    if (request.method === 'GET') {
      return new Response(renderConsentPage({
        clientId,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        stateParam,
        resource,
      }), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }

    const expectedPin = env.CF_OAUTH_OWNER_PIN || env.CF_WEBHOOK_SHARED_SECRET;
    const suppliedPin = String(params.pin ?? '');
    if (!expectedPin || !timingSafeEqual(suppliedPin, expectedPin)) {
      return new Response(renderConsentPage({
        clientId,
        clientName: client.client_name,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
        scope,
        stateParam,
        resource,
        errorMessage: 'Invalid Owner PIN.',
      }), { status: 403, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    }

    const code = randomBase64Url(32);
    const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
    await getState().createOAuthCode({ code, clientId, redirectUri, codeChallenge, codeChallengeMethod: 'S256', scope, audience: resource, expiresAt });
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (stateParam) target.searchParams.set('state', stateParam);
    target.searchParams.set('iss', issuer);
    return new Response(null, { status: 302, headers: { location: target.toString(), 'cache-control': 'no-store' } });
  }

  if (request.method === 'POST' && path === '/oauth/token') {
    let body;
    try { body = await parseOAuthBody(request); } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const assertionCheck = await verifyClientAssertionIfPresent(body, issuer, getState(), env);
    if (!assertionCheck.ok) {
      return Response.json({ error: 'invalid_client', error_description: assertionCheck.reason }, { status: 401 });
    }
    if (body.grant_type === 'refresh_token') {
      if (!body.refresh_token || !body.client_id) return Response.json({ error: 'invalid_request' }, { status: 400 });
      const refreshHash = await sha256Hex(String(body.refresh_token));
      const accessToken = `ab_oauth_${randomTokenHex(32)}`;
      const refreshToken = `ab_oauth_refresh_${randomTokenHex(32)}`;
      const audience = body.resource ? normalizeResourceUrl(String(body.resource)) : null;
      const rotated = await getState().rotateOAuthRefreshToken({
        refreshTokenHash: refreshHash,
        newAccessTokenHash: await sha256Hex(accessToken),
        newRefreshTokenHash: await sha256Hex(refreshToken),
        clientId: String(body.client_id),
        audience,
        accessExpiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      });
      if (!rotated?.ok) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return oauthJson({ access_token: accessToken, refresh_token: refreshToken, token_type: 'Bearer', expires_in: TOKEN_TTL_SECONDS, scope: rotated.scope, resource: rotated.audience }, 200, { 'cache-control': 'no-store' });
    }
    if (body.grant_type !== 'authorization_code' || !body.code || !body.client_id || !body.redirect_uri || !body.code_verifier) {
      return Response.json({ error: 'invalid_request', error_description: 'authorization_code, code, client_id, redirect_uri, and code_verifier are required' }, { status: 400 });
    }
    const computedChallenge = await sha256Base64Url(String(body.code_verifier));
    const consumed = await getState().consumeOAuthCode({
      code: String(body.code),
      clientId: String(body.client_id),
      redirectUri: String(body.redirect_uri),
      computedChallenge,
    });
    if (!consumed?.ok) {
      return Response.json({ error: 'invalid_grant', error_description: consumed?.reason || 'Invalid or expired authorization code' }, { status: 400 });
    }
    const accessToken = `ab_oauth_${randomTokenHex(32)}`;
    const tokenHash = await sha256Hex(accessToken);
    const expiresAt = new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString();
    const refreshToken = consumed.scope.split(/\s+/).includes('offline_access') ? `ab_oauth_refresh_${randomTokenHex(32)}` : null;
    await getState().storeOAuthToken({ tokenHash, clientId: String(body.client_id), scope: consumed.scope, audience: consumed.audience, expiresAt, refreshTokenHash: refreshToken ? await sha256Hex(refreshToken) : null, refreshExpiresAt: refreshToken ? new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString() : null });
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
