import { assertPublicUrl, timingSafeEqual } from './security.mjs';

const enc = new TextEncoder();
const CODE_TTL_MS = 180 * 1000;
const TOKEN_TTL_SECONDS = 2_592_000; // 30 days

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
    if (verified?.valid && (!expectedAudience || verified.audience === expectedAudience)) {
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
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  return JSON.parse(raw || '{}');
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
    const scope = params.scope || 'mcp:read mcp:write';
    const stateParam = params.state || '';
    const resource = `${issuer}/mcp`;

    if (responseType !== 'code' || codeChallengeMethod !== 'S256' || !codeChallenge || !clientId || !redirectUri) {
      return Response.json({ error: 'invalid_request', error_description: 'Requires client_id, redirect_uri, response_type=code, code_challenge, and S256' }, { status: 400 });
    }
    const client = await getState().getOAuthClient(clientId);
    if (!client || !client.redirect_uris.includes(redirectUri)) {
      return Response.json({ error: 'invalid_client', error_description: 'Unknown client_id or unregistered redirect_uri' }, { status: 400 });
    }
    if (params.resource && params.resource !== resource) {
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
    if (body.grant_type === 'refresh_token') {
      if (!body.refresh_token || !body.client_id) return Response.json({ error: 'invalid_request' }, { status: 400 });
      const refreshHash = await sha256Hex(String(body.refresh_token));
      const accessToken = `ab_oauth_${randomTokenHex(32)}`;
      const refreshToken = `ab_oauth_refresh_${randomTokenHex(32)}`;
      const audience = body.resource ? String(body.resource) : null;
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
