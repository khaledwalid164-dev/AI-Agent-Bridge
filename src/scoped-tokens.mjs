// Scoped per-purpose tokens (Track A, 2026-12-13).
//
// One secret per surface, enforced in code instead of only documented.
// Each purpose has its own env NAME (values are Khaled-issued, never in
// repo/chat/docs). Rules, fail-closed:
//  - Purpose token configured  -> ONLY that token is accepted for that
//    purpose. The legacy shared secret (CF_WEBHOOK_SHARED_SECRET) and
//    every other purpose's token are rejected on that surface, so a
//    leaked daemon token cannot call the DO-internal, MCP-static,
//    runner-callback, mesh-relay, OpenClaw, or operator surfaces.
//  - Purpose token NOT configured -> legacy behaviour is preserved ONLY
//    for the three surfaces that historically used the shared secret
//    (daemon, internal-do, internal-mcp), and only while
//    SCOPED_TOKENS_STRICT is not exactly '1'. The result reports
//    source:'legacy-shared' so audits/status can see the residual.
//    runner-callback (CLOUD_CALLBACK_SECRET), mesh-relay, operator and
//    openclaw never fall back to the shared secret.
//  - SCOPED_TOKENS_STRICT='1' (exact) -> legacy-shared fallback is off
//    everywhere; a surface without its purpose token fails closed.
//    Khaled flips this only after issuing the purpose tokens.
//  - Distinctness: a purpose token equal to any other configured
//    purpose/master/shared token is a misconfiguration, not a scope:
//    verification fails closed with reason
//    'purpose_token_not_distinct'. Copy-pasting one value into every
//    slot must not silently recreate the shared-secret problem.
//  - OpenClaw keeps its landed rule: OPENCLAW_API_TOKEN when set is the
//    only credential; otherwise BRIDGE_MASTER_TOKEN when non-strict
//    (SCOPED_TOKENS_STRICT!='1'). The shared secret is never accepted there (N110).
// Status helpers expose env NAMES and booleans only, never values.

import { timingSafeEqual } from './security.mjs';

export const LEGACY_SHARED_SECRET_ENV = 'CF_WEBHOOK_SHARED_SECRET';
export const SCOPED_TOKENS_STRICT_ENV = 'SCOPED_TOKENS_STRICT';

export const PURPOSE_TOKENS = Object.freeze({
  daemon: Object.freeze({
    envName: 'BRIDGE_DAEMON_TOKEN', legacyShared: true,
    scope: 'mcp:read mcp:private mcp:write', actor: 'daemon',
    surface: 'daemon routes (/jobs/*, /ws/daemon, /ai/complete, /hitl/request) + static MCP',
  }),
  'internal-do': Object.freeze({
    envName: 'BRIDGE_INTERNAL_DO_TOKEN', legacyShared: true,
    scope: '', actor: 'internal-do',
    surface: 'Worker -> BridgeState DO internal fetch only',
  }),
  'internal-mcp': Object.freeze({
    envName: 'BRIDGE_INTERNAL_MCP_TOKEN', legacyShared: true,
    scope: 'mcp:read mcp:private mcp:write', actor: 'internal-mcp',
    surface: 'static MCP bearer (never bridge:control)',
  }),
  'job-callback': Object.freeze({
    envName: 'BRIDGE_JOB_CALLBACK_TOKEN', legacyShared: true,
    scope: '', actor: 'job-callback',
    surface: 'job lifecycle callbacks (/jobs/claim(-next), /jobs/heartbeat, /jobs/complete, /jobs/status)',
  }),
  'runner-callback': Object.freeze({
    envName: 'CLOUD_CALLBACK_SECRET', legacyShared: false,
    scope: '', actor: 'runner-callback',
    surface: '/jobs/cloud-callback bearer/HMAC only',
  }),
  'mesh-relay': Object.freeze({
    envName: 'BRIDGE_MESH_RELAY_TOKEN', legacyShared: false,
    scope: '', actor: 'mesh-relay',
    surface: '/mesh/relay envelope relay only (gate MESH_PROTOCOL_ENABLED)',
  }),
  openclaw: Object.freeze({
    envName: 'OPENCLAW_API_TOKEN', legacyShared: false, masterFallback: true,
    scope: '', actor: 'openclaw',
    surface: 'OpenClaw chat completions only',
  }),
  operator: Object.freeze({
    envName: 'BRIDGE_MASTER_TOKEN', legacyShared: false,
    scope: 'mcp:read mcp:private mcp:write bridge:control', actor: 'master',
    surface: 'operator/admin routes + bridge:control',
  }),
});

export const PURPOSE_NAMES = Object.freeze(Object.keys(PURPOSE_TOKENS));

function envToken(env, name) {
  const value = env && typeof env === 'object' ? env[name] : null;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

export function isScopedTokensStrict(env) {
  return Boolean(env) && typeof env === 'object' && env[SCOPED_TOKENS_STRICT_ENV] === '1';
}

// Every configured credential value that a purpose token must differ
// from. Values stay inside this module; callers get names/reasons only.
function otherConfiguredTokens(env, purpose) {
  const out = [];
  for (const [name, spec] of Object.entries(PURPOSE_TOKENS)) {
    if (name === purpose) continue;
    const value = envToken(env, spec.envName);
    if (value) out.push({ name, envName: spec.envName, value });
  }
  const shared = envToken(env, LEGACY_SHARED_SECRET_ENV);
  if (shared) out.push({ name: 'legacy-shared', envName: LEGACY_SHARED_SECRET_ENV, value: shared });
  return out;
}

// Resolve the credential a surface should PRESENT (internal callers)
// or accept. Returns { token, source, envName } with token '' when the
// surface is unconfigured/fail-closed. Never log the token.
export function resolvePurposeToken(env, purpose) {
  const spec = PURPOSE_TOKENS[purpose];
  if (!spec) return { token: '', source: null, envName: null, purpose: null };
  const own = envToken(env, spec.envName);
  if (own) return { token: own, source: 'purpose', envName: spec.envName, purpose };
  if (spec.masterFallback && !isScopedTokensStrict(env)) {
    const master = envToken(env, PURPOSE_TOKENS.operator.envName);
    if (master) return { token: master, source: 'master-fallback', envName: PURPOSE_TOKENS.operator.envName, purpose };
  }
  if (spec.legacyShared && !isScopedTokensStrict(env)) {
    const shared = envToken(env, LEGACY_SHARED_SECRET_ENV);
    if (shared) return { token: shared, source: 'legacy-shared', envName: LEGACY_SHARED_SECRET_ENV, purpose };
  }
  return { token: '', source: null, envName: spec.envName, purpose };
}

// Verify a presented token for exactly one purpose. A token that is
// valid for another purpose is simply invalid here (no oracle about
// which purpose it belongs to beyond the distinctness misconfig flag
// for the surface's own configured value).
export function verifyPurposeToken(env, purpose, presented) {
  const spec = PURPOSE_TOKENS[purpose];
  const deny = reason => ({ authorized: false, purpose: purpose ?? null, source: null, scope: '', actor: null, reason });
  if (!spec) return deny('unknown_purpose');
  const candidate = typeof presented === 'string' ? presented.trim() : '';
  if (!candidate) return deny('missing_token');
  const resolved = resolvePurposeToken(env, purpose);
  if (!resolved.token) return deny('purpose_unconfigured');
  // Distinctness on EVERY source: equal master/shared/purpose values
  // must fail closed even via master-fallback or legacy-shared.
  const clash = otherConfiguredTokens(env, purpose)
    .filter(other => other.envName !== resolved.envName)
    .find(other => timingSafeEqual(resolved.token, other.value));
  if (clash) return deny('purpose_token_not_distinct');
  if (!timingSafeEqual(candidate, resolved.token)) return deny('token_mismatch');
  return {
    authorized: true, purpose, source: resolved.source,
    scope: spec.scope, actor: spec.actor, reason: null,
  };
}

export function verifyBearerPurpose(env, purpose, authorizationHeader) {
  const header = typeof authorizationHeader === 'string' ? authorizationHeader : '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return verifyPurposeToken(env, purpose, match ? match[1] : '');
}

// Names/booleans only — safe for /status, audits, docs generation.
export function purposeTokenStatus(env) {
  return PURPOSE_NAMES.map(purpose => {
    const spec = PURPOSE_TOKENS[purpose];
    const resolved = resolvePurposeToken(env, purpose);
    const own = envToken(env, spec.envName);
    const distinct = !own || !otherConfiguredTokens(env, purpose)
      .some(other => timingSafeEqual(own, other.value));
    return {
      purpose,
      env_name: spec.envName,
      configured: Boolean(own),
      distinct,
      effective_source: resolved.source,
      legacy_shared_fallback: spec.legacyShared && !own && resolved.source === 'legacy-shared',
      strict: isScopedTokensStrict(env),
    };
  });
}

// --- Compat API from the 55f54c1 remaining wave (union) ---
// SCOPED_TOKEN_PURPOSES / authorizePurpose / scopedTokenStatus keep
// their landed shapes; they now delegate to the purpose table above
// so daemon + job-callback share the strict/distinctness rules.
export const SCOPED_TOKEN_PURPOSES = Object.freeze(Object.fromEntries(
  Object.entries(PURPOSE_TOKENS).map(([purpose, spec]) => [purpose, Object.freeze({
    envName: spec.envName,
    legacyEnvName: spec.legacyShared ? LEGACY_SHARED_SECRET_ENV : null,
  })]),
));

export function authorizePurpose(env, authorizationHeader, purpose) {
  return verifyBearerPurpose(env, purpose, authorizationHeader).authorized;
}

export function authorizeAnyPurpose(env, authorizationHeader, purposes) {
  return (purposes ?? []).some(p => authorizePurpose(env, authorizationHeader, p));
}

export function scopedTokenStatus(env) {
  return Object.fromEntries(purposeTokenStatus(env).map(row => [row.purpose, {
    env_name: row.env_name,
    configured: row.configured,
    legacy_env_name: PURPOSE_TOKENS[row.purpose].legacyShared ? LEGACY_SHARED_SECRET_ENV : null,
    distinct: row.distinct,
    effective_source: row.effective_source,
  }]));
}
