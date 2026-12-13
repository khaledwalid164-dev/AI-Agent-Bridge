// Scoped per-purpose bearer tokens (Track A remaining wave).
// One secret per surface: each purpose may carry its own token env
// (NAMES only here, values are Khaled-issued Worker secrets). When a
// purpose token is configured (non-empty), ONLY that token authorizes
// the purpose — the legacy shared secret stops working for it, the
// same narrowing pattern as OPENCLAW_API_TOKEN. When unset, behaviour
// is byte-identical to before (legacy CF_WEBHOOK_SHARED_SECRET), so
// nothing breaks until Khaled issues values and flips each purpose
// independently. Fail-closed: unknown purpose never authorizes.
import { timingSafeEqual } from './security.mjs';

export const SCOPED_TOKEN_PURPOSES = Object.freeze({
  // Local daemon surface: /ws/daemon, /status subset, /ai/complete,
  // /hitl/request.
  daemon: Object.freeze({ envName: 'BRIDGE_DAEMON_TOKEN', legacyEnvName: 'CF_WEBHOOK_SHARED_SECRET' }),
  // Job lifecycle callbacks (local daemon + GitHub runner):
  // /jobs/claim(-next), /jobs/heartbeat, /jobs/complete, /jobs/status.
  'job-callback': Object.freeze({ envName: 'BRIDGE_JOB_CALLBACK_TOKEN', legacyEnvName: 'CF_WEBHOOK_SHARED_SECRET' }),
});

function envValue(env, name) {
  const v = env && typeof env[name] === 'string' ? env[name].trim() : '';
  return v || null;
}

// Names/booleans only — safe for status/docs surfaces.
export function scopedTokenStatus(env) {
  return Object.fromEntries(Object.entries(SCOPED_TOKEN_PURPOSES).map(([purpose, cfg]) => [
    purpose,
    { env_name: cfg.envName, configured: Boolean(envValue(env, cfg.envName)), legacy_env_name: cfg.legacyEnvName },
  ]));
}

export function authorizePurpose(env, authorizationHeader, purpose) {
  const cfg = SCOPED_TOKEN_PURPOSES[purpose];
  if (!cfg) return false;
  const scoped = envValue(env, cfg.envName);
  const expected = scoped ?? envValue(env, cfg.legacyEnvName);
  if (!expected) return false;
  return timingSafeEqual(String(authorizationHeader ?? ''), `Bearer ${expected}`);
}

export function authorizeAnyPurpose(env, authorizationHeader, purposes) {
  return (purposes ?? []).some(p => authorizePurpose(env, authorizationHeader, p));
}
