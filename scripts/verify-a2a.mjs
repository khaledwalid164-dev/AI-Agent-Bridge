#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { assertPublicUrl, canonicalJcs, readBoundedJsonBody } from '../src/security.mjs';

const DEFAULT_BASE_URL = 'https://ai-agent-bridge.khaledwalid164.workers.dev';
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_A2A_BODY_BYTES = 131_072;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseArgs(argv) {
  let baseUrl = process.env.BRIDGE_BASE_URL || DEFAULT_BASE_URL;
  let json = false;
  let requireSignature = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true, baseUrl, json, requireSignature };
    }
    if (arg === '--json') {
      json = true;
    } else if (arg === '--require-signature') {
      requireSignature = true;
    } else if (arg.startsWith('--url=')) {
      baseUrl = arg.slice('--url='.length);
    } else if (arg === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (!arg.startsWith('-')) {
      baseUrl = arg;
    }
  }
  return { help: false, baseUrl, json, requireSignature };
}

function assertSafeTargetUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  if (parsed.protocol === 'https:') {
    assertPublicUrl(parsed.toString());
    return parsed;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    if (parsed.username || parsed.password) {
      throw new Error('SSRF_BLOCKED: credentials in URL are not allowed');
    }
    return parsed;
  }
  throw new Error(`SSRF_BLOCKED: https required for non-loopback host "${parsed.hostname}"`);
}

function normalizeBaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || '').trim());
  } catch {
    throw new Error(`Invalid base URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" (must be http or https)`);
  }
  assertSafeTargetUrl(parsed.toString());
  return {
    baseUrl: parsed.origin + parsed.pathname.replace(/\/+$/, ''),
    origin: parsed.origin,
  };
}

async function fetchSameOriginJson(url, baseOrigin, fetchImpl, timeoutMs) {
  const target = assertSafeTargetUrl(url);
  if (target.origin !== baseOrigin) {
    throw new Error(`Origin mismatch: expected ${baseOrigin}, got ${target.origin}`);
  }
  const response = await fetchImpl(target.toString(), {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status !== 200) {
    await response.body?.cancel?.().catch(() => {});
    return { ok: false, status: response.status, error: `Expected HTTP 200, got ${response.status}` };
  }
  let json;
  try {
    json = await readBoundedJsonBody(response, MAX_A2A_BODY_BYTES);
  } catch (err) {
    return {
      ok: false,
      status: response.status,
      error: err?.code === 'PAYLOAD_TOO_LARGE' ? 'Response exceeded byte limit' : 'Invalid JSON response',
    };
  }
  return { ok: true, status: response.status, json };
}

async function verifyEs256SignatureEntry(sigObj, payloadB64, jwksKeys) {
  if (!sigObj || typeof sigObj !== 'object' || Array.isArray(sigObj)) {
    return { ok: false, error: 'Malformed JWS signature entry' };
  }
  if (typeof sigObj.protected !== 'string' || !sigObj.protected || typeof sigObj.signature !== 'string' || !sigObj.signature) {
    return { ok: false, error: 'Missing JWS protected header or signature' };
  }
  let header;
  try {
    header = JSON.parse(Buffer.from(sigObj.protected, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, error: 'Invalid JWS protected header JSON' };
  }
  if (!header || typeof header !== 'object' || header.alg !== 'ES256') {
    return { ok: false, error: `Unsupported JWS alg "${header?.alg ?? 'missing'}" (expected ES256)` };
  }
  if (Object.prototype.hasOwnProperty.call(header, 'crit') && header.crit !== undefined) {
    return { ok: false, error: 'Unsupported JWS protected header "crit" (RFC 7515 §4.1.11)' };
  }
  if (Object.prototype.hasOwnProperty.call(header, 'b64') && header.b64 !== undefined) {
    return { ok: false, error: 'Unsupported JWS protected header "b64" (RFC 7797)' };
  }
  const kid = typeof header.kid === 'string' ? header.kid.trim() : '';
  if (!kid) {
    return { ok: false, error: 'Missing JWS protected header kid' };
  }
  const sigBytes = Buffer.from(sigObj.signature, 'base64url');
  if (sigBytes.length !== 64) {
    return { ok: false, error: `Invalid ES256 signature byte length (${sigBytes.length}, expected 64)` };
  }
  const candidates = jwksKeys.filter((k) => {
    if (!k || typeof k !== 'object' || Array.isArray(k)) return false;
    if (k.kid !== kid || k.kty !== 'EC' || k.crv !== 'P-256') return false;
    if (k.alg && k.alg !== 'ES256') return false;
    if (k.use && k.use !== 'sig') return false;
    if (k.key_ops !== undefined && (!Array.isArray(k.key_ops) || !k.key_ops.includes('verify'))) return false;
    return typeof k.x === 'string' && typeof k.y === 'string';
  });
  if (candidates.length === 0) {
    return { ok: false, error: `No matching ES256 P-256 key in JWKS for kid "${kid}"` };
  }
  if (typeof crypto?.subtle?.importKey !== 'function') {
    return { ok: false, error: 'WebCrypto crypto.subtle.importKey is unavailable (requires Node.js >=24; see .nvmrc)' };
  }
  const signingInput = new TextEncoder().encode(`${sigObj.protected}.${payloadB64}`);
  let importedAny = false;
  let lastImportError = null;
  for (const jwk of candidates) {
    const publicJwk = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true };
    let cryptoKey;
    try {
      cryptoKey = await crypto.subtle.importKey('jwk', publicJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    } catch (err) {
      lastImportError = err;
      continue;
    }
    importedAny = true;
    const valid = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, cryptoKey, sigBytes, signingInput);
    if (valid) {
      return { ok: true, kid };
    }
  }
  if (!importedAny) {
    const detail = lastImportError?.message ? `: ${lastImportError.message}` : '';
    return { ok: false, error: `Invalid EC P-256 JWK for kid "${kid}"${detail}` };
  }
  return { ok: false, error: `ES256 JWS signature verification failed for kid "${kid}"` };
}

async function verifyAgentCardSignatures(card, getJwks, { requireSignature = false } = {}) {
  const hasSignaturesField = Object.prototype.hasOwnProperty.call(card, 'signatures');
  if (!hasSignaturesField) {
    const jwks = await getJwks();
    if (!jwks.ok) {
      return { ok: false, error: `Failed to fetch same-origin JWKS: ${jwks.error}` };
    }
    const publishedKeys = Array.isArray(jwks.json?.keys) ? jwks.json.keys : [];
    if (requireSignature || publishedKeys.length > 0) {
      return { ok: false, error: 'Missing required ES256 JWS signatures on agent card' };
    }
    return { ok: true, checked: false, verified: false, kids: [] };
  }
  if (!Array.isArray(card.signatures) || card.signatures.length === 0) {
    return { ok: false, error: 'Agent card signatures must be a non-empty array' };
  }
  const jwks = await getJwks();
  if (!jwks.ok) {
    return { ok: false, error: `Failed to fetch same-origin JWKS: ${jwks.error}` };
  }
  const jwksKeys = Array.isArray(jwks.json?.keys) ? jwks.json.keys : null;
  if (!jwksKeys || jwksKeys.length === 0) {
    return { ok: false, error: 'JWKS response contains no signing keys' };
  }
  const unsigned = { ...card };
  delete unsigned.signatures;
  const payloadB64 = Buffer.from(canonicalJcs(unsigned), 'utf8').toString('base64url');
  const kids = [];
  for (const sigObj of card.signatures) {
    const verdict = await verifyEs256SignatureEntry(sigObj, payloadB64, jwksKeys);
    if (!verdict.ok) return { ok: false, error: verdict.error };
    kids.push(verdict.kid);
  }
  return { ok: true, checked: true, verified: true, kids };
}

const CHECKS = [
  {
    path: '/.well-known/agent-card.json',
    verifySignature: true,
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.name !== 'string' || !data.name.trim()) return 'Missing non-empty "name"';
      if (typeof data.version !== 'string' || !data.version.trim()) return 'Missing non-empty "version"';
      if (!Array.isArray(data.supportedInterfaces) || data.supportedInterfaces.length === 0) {
        return 'Missing non-empty "supportedInterfaces" array';
      }
      return null;
    },
  },
  {
    path: '/.well-known/agent.json',
    verifySignature: true,
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.name !== 'string' || !data.name.trim()) return 'Missing non-empty "name"';
      if (typeof data.version !== 'string' || !data.version.trim()) return 'Missing non-empty "version"';
      if (!Array.isArray(data.supportedInterfaces) || data.supportedInterfaces.length === 0) {
        return 'Missing non-empty "supportedInterfaces" array';
      }
      return null;
    },
  },
  {
    path: '/.well-known/oauth-authorization-server',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.issuer !== 'string' || !data.issuer.trim()) return 'Missing "issuer"';
      if (typeof data.authorization_endpoint !== 'string' || !data.authorization_endpoint.trim()) {
        return 'Missing "authorization_endpoint"';
      }
      if (typeof data.token_endpoint !== 'string' || !data.token_endpoint.trim()) {
        return 'Missing "token_endpoint"';
      }
      return null;
    },
  },
  {
    path: '/.well-known/oauth-protected-resource',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (typeof data.resource !== 'string' || !data.resource.trim()) return 'Missing "resource"';
      if (!Array.isArray(data.authorization_servers) || data.authorization_servers.length === 0) {
        return 'Missing non-empty "authorization_servers" array';
      }
      return null;
    },
  },
  {
    path: '/health',
    validate(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) return 'Expected JSON object';
      if (data.ok !== true) return 'Expected "ok": true';
      return null;
    },
  },
];

/**
 * Verify A2A v1.0, OAuth 2.1 discovery, ES256 JWS signatures, and health endpoints against a base URL.
 * @param {string} rawBaseUrl
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number, requireSignature?: boolean }} [options]
 */
export async function verifyA2aEndpoints(rawBaseUrl = DEFAULT_BASE_URL, { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT_MS, requireSignature = false } = {}) {
  const { baseUrl, origin } = normalizeBaseUrl(rawBaseUrl);
  const results = [];
  let cachedJwksPromise = null;
  const getJwks = () => {
    if (!cachedJwksPromise) {
      cachedJwksPromise = fetchSameOriginJson(`${origin}/.well-known/jwks.json`, origin, fetchImpl, timeoutMs)
        .catch((err) => ({ ok: false, status: 0, error: err?.message || 'JWKS fetch failed' }));
    }
    return cachedJwksPromise;
  };

  for (const check of CHECKS) {
    const url = `${baseUrl}${check.path}`;
    try {
      const fetched = await fetchSameOriginJson(url, origin, fetchImpl, timeoutMs);
      if (!fetched.ok) {
        results.push({ path: check.path, ok: false, status: fetched.status, error: fetched.error });
        continue;
      }
      const fieldError = check.validate(fetched.json);
      if (fieldError) {
        results.push({ path: check.path, ok: false, status: fetched.status, error: fieldError });
        continue;
      }
      if (check.verifySignature) {
        const sigVerdict = await verifyAgentCardSignatures(fetched.json, getJwks, { requireSignature });
        if (!sigVerdict.ok) {
          results.push({ path: check.path, ok: false, status: fetched.status, signatureVerified: false, error: sigVerdict.error });
          continue;
        }
        results.push({
          path: check.path,
          ok: true,
          status: fetched.status,
          ...(sigVerdict.checked ? { signatureVerified: sigVerdict.verified, signatureKids: sigVerdict.kids } : {}),
        });
        continue;
      }
      results.push({ path: check.path, ok: true, status: fetched.status });
    } catch (err) {
      results.push({ path: check.path, ok: false, status: 0, error: err?.message || 'Request failed' });
    }
  }

  return {
    baseUrl,
    ok: results.every((r) => r.ok),
    results,
  };
}

async function main() {
  const nodeMajor = Number(String(process.versions?.node || '0').split('.')[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 24) {
    process.stderr.write(`Error: Node.js >=24 is required to run scripts/verify-a2a.mjs (detected ${process.versions?.node || 'unknown'}). See .nvmrc.\n`);
    process.exitCode = 1;
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('Usage: node scripts/verify-a2a.mjs [--json] [--require-signature] [baseUrl]\n');
    return;
  }
  const report = await verifyA2aEndpoints(args.baseUrl, { requireSignature: args.requireSignature });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const entry of report.results) {
      const mark = entry.ok ? 'PASS' : 'FAIL';
      const sigTag = entry.signatureVerified ? ', ES256 verified' : '';
      const detail = entry.ok ? `HTTP ${entry.status}${sigTag}` : `${entry.error}`;
      process.stdout.write(`${mark}  ${entry.path} (${detail})\n`);
    }
  }
  process.exitCode = report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
