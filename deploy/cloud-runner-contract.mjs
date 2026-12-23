// Validate credentials before installers or fetch construct HTTP headers. Never echo values.
import { createHash, createHmac } from 'node:crypto';
import { readBoundedJsonBody } from '../src/security.mjs'; // round12 capped bridge body

const SAFE_TRACE_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function computeOutputFingerprint(output) {
  return createHash('sha256').update(String(output ?? ''), 'utf8').digest('hex');
}

export function computeCompletionFingerprint({ output = '', artifacts = [], lease_generation = 0 } = {}) {
  const meta = Array.isArray(artifacts)
    ? artifacts
      .filter(a => a && typeof a === 'object')
      .map((a, i) => {
        const cleaned = typeof a.base64 === 'string' ? a.base64.replace(/\s+/g, '') : '';
        const bytes = cleaned ? Buffer.from(cleaned, 'base64') : Buffer.alloc(0);
        return {
          filename: String(a.filename || `artifact-${i + 1}.txt`),
          sha256: createHash('sha256').update(bytes).digest('hex'),
          byteLength: bytes.byteLength,
        };
      })
    : [];
  const gen = Number.isFinite(Number(lease_generation)) ? Math.trunc(Number(lease_generation)) : 0;
  return createHash('sha256').update(JSON.stringify({
    output_text: String(output ?? ''),
    artifacts: meta,
    lease_generation: gen,
  }), 'utf8').digest('hex');
}

export function resolveRunnerEndpoint(endpoint, env = process.env) {
  const raw = String(endpoint ?? env?.BRIDGE_WORKER_URL ?? env?.BRIDGE_URL ?? '').trim();
  if (!raw) {
    throw new Error('BRIDGE_WORKER_URL is required; refusing to fall back to a default host');
  }
  const base = new URL(raw);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('BRIDGE_WORKER_URL must be an HTTPS origin');
  }
  return base;
}

export async function parseAllowlistedConflictError(response, status, label) {
  let data = null;
  if (status === 409) {
    try {
      data = await readBoundedJsonBody(response, 16_384);
    } catch {
      data = null;
    }
  }
  let reason = 'conflict';
  if (data && typeof data === 'object') {
    const rawReason = String(data.reason ?? '').trim().toLowerCase();
    if (data.stale_lease === true || data.fenced === true || rawReason === 'stale_lease' || rawReason === 'stale_lease_generation' || rawReason === 'stale_lease_token') {
      reason = 'stale_lease';
    } else if (data.invalid_success === true || rawReason === 'invalid_success') {
      reason = 'invalid_success';
    } else if (data.substitution === true || rawReason === 'substitution' || rawReason === 'agent_substitution') {
      reason = 'substitution';
    }
  }
  const headerTrace = response?.headers?.get?.('x-trace-id') ?? response?.headers?.get?.('cf-ray') ?? '';
  const bodyTrace = typeof data?.trace_id === 'string' ? data.trace_id.trim() : '';
  const traceCandidate = bodyTrace || String(headerTrace).trim();
  const trace_id = traceCandidate && SAFE_TRACE_ID_RE.test(traceCandidate) ? traceCandidate : null;
  const suffix = status === 409 ? ` (${reason}${trace_id ? `, trace=${trace_id}` : ''})` : '';
  const err = new Error(`Bridge ${label} HTTP ${status}${suffix}`);
  err.status = status;
  if (status === 409) {
    err.reason = reason;
    err.stale_lease = reason === 'stale_lease';
    err.invalid_success = reason === 'invalid_success';
    err.substitution = reason === 'substitution';
    if (trace_id) err.trace_id = trace_id;
  }
  return err;
}

export function verifyIdempotentCompletionAck(result, requestBody = {}, { authOk = true } = {}) {
  if (!result || typeof result !== 'object') {
    return { accepted: false, reason: 'missing_ack' };
  }
  if (result.updated === true) {
    return { accepted: true, idempotent: false };
  }
  if (result.error || result.stale_lease === true || result.invalid_success === true || result.fenced === true) {
    return { accepted: false, reason: 'conflict_or_error' };
  }
  if (result.already_succeeded === true && result.status === 'succeeded') {
    if (!authOk) return { accepted: false, reason: 'auth_mismatch' };
    if (requestBody?.ok !== true) return { accepted: false, reason: 'status_mismatch' };
    const reqKey = String(requestBody?.idempotency_key ?? '').trim();
    if (!reqKey) return { accepted: false, reason: 'missing_job_key' };
    const ackKey = result.idempotency_key ?? result.job_key ?? null;
    if (ackKey !== null && String(ackKey).trim() !== reqKey) {
      return { accepted: false, reason: 'job_key_mismatch' };
    }
    const reqAttempt = requestBody?.attempt ?? requestBody?.lease_token ?? null;
    const ackAttempt = result.attempt ?? result.lease_token ?? null;
    if (ackAttempt !== null && reqAttempt !== null && Number(ackAttempt) !== Number(reqAttempt)) {
      return { accepted: false, reason: 'attempt_mismatch' };
    }
    const ackFp = result.output_fingerprint ?? result.content_fingerprint ?? null;
    if (ackFp !== null) {
      const reqFp = typeof requestBody?.output_fingerprint === 'string' && requestBody.output_fingerprint.trim()
        ? requestBody.output_fingerprint.trim().toLowerCase()
        : result.fingerprint_version === 'v2'
          ? computeCompletionFingerprint({
            output: requestBody?.output ?? '',
            artifacts: result.fingerprint_has_artifacts ? (requestBody?.artifacts ?? []) : [],
            lease_generation: requestBody?.lease_generation ?? result?.lease_generation ?? 0,
          })
          : computeOutputFingerprint(requestBody?.output ?? '');
      if (String(ackFp).trim().toLowerCase() !== reqFp) {
        return { accepted: false, reason: 'output_fingerprint_mismatch' };
      }
    }
    return { accepted: true, idempotent: true };
  }
  return { accepted: false, reason: 'not_acknowledged' };
}

function firstNonEmptyEnv(env, keys) {
  for (const key of keys) {
    const value = typeof env?.[key] === 'string' ? env[key].trim() : '';
    if (value) return value;
  }
  return '';
}

/** Resolve credential for /jobs/heartbeat & /jobs/complete (jobCallbackAuthorized). */
export function resolveHeartbeatCallbackSecret(env = {}) {
  return firstNonEmptyEnv(env, ['BRIDGE_JOB_CALLBACK_TOKEN', 'CF_WEBHOOK_SHARED_SECRET']);
}

/** Resolve credential for /jobs/cloud-callback (CLOUD_CALLBACK_SECRET, legacy CF_WEBHOOK_SHARED_SECRET only if unset). */
export function resolveCloudCallbackSecret(env = {}) {
  return firstNonEmptyEnv(env, ['CLOUD_CALLBACK_SECRET', 'CF_WEBHOOK_SHARED_SECRET']);
}

/** Resolve HMAC fallback secret for /jobs/cloud-callback matching src/ingress.mjs. */
export function resolveCloudCallbackHmacSecret(env = {}) {
  return firstNonEmptyEnv(env, ['CLOUD_CALLBACK_SECRET', 'CF_HMAC_SECRET']);
}

export function validateRunnerEnvironment(env) {
  const target = env.TARGET_AGENT || 'gemini';
  if (!['goose', 'gemini', 'github-runner', 'antigravity-runner', 'chemeng-cloud'].includes(target)) throw new Error('Unsupported cloud runner target');
  if (!env.TASK_TEXT?.trim()) throw new Error('Task text is required');
  if (Buffer.byteLength(env.TASK_TEXT) > 32768) throw new Error('Task exceeds 32 KiB');
  // Bridge job = repository_dispatch, or workflow_dispatch carrying a
  // job key+lease (deep-audit Actions:write token path). A manual
  // workflow_dispatch without them stays a plain runner task.
  const bridgeJob = env.GITHUB_EVENT_NAME === 'repository_dispatch'
    || (env.GITHUB_EVENT_NAME === 'workflow_dispatch' && Boolean(env.JOB_KEY?.trim()) && Number(env.LEASE_TOKEN) >= 1);
  if (bridgeJob) {
    const heartbeatSecret = resolveHeartbeatCallbackSecret(env);
    const cloudCallbackSecret = resolveCloudCallbackSecret(env);
    const hmacSecret = typeof env.CF_HMAC_SECRET === 'string' ? env.CF_HMAC_SECRET.trim() : '';
    if (!heartbeatSecret && !cloudCallbackSecret && !hmacSecret) {
      throw new Error('BRIDGE_JOB_CALLBACK_TOKEN, CLOUD_CALLBACK_SECRET, CF_HMAC_SECRET, or CF_WEBHOOK_SHARED_SECRET must contain a valid ASCII bearer credential; securely rebind the Actions secret from the vault');
    }
    for (const candidate of [heartbeatSecret, cloudCallbackSecret]) {
      if (candidate && !/^[A-Za-z0-9._~+\/-]+=*$/.test(candidate)) {
        throw new Error('BRIDGE_JOB_CALLBACK_TOKEN, CLOUD_CALLBACK_SECRET, or CF_WEBHOOK_SHARED_SECRET must contain a valid ASCII bearer credential; securely rebind the Actions secret from the vault');
      }
    }
    if (hmacSecret && !/^[\x21-\x7e]+$/.test(hmacSecret)) {
      throw new Error('CF_HMAC_SECRET must contain valid ASCII characters');
    }
    if (!env.JOB_KEY?.trim() || !Number.isSafeInteger(Number(env.LEASE_TOKEN)) || Number(env.LEASE_TOKEN) < 1) throw new Error('Bridge job key or positive lease token is missing');
  }
  if (target !== 'chemeng-cloud' && (!env.GEMINI_API_KEY || !/^[\x21-\x7e]+$/.test(env.GEMINI_API_KEY))) throw new Error('GEMINI_API_KEY is missing or invalid in Actions Secrets');
  return { target, bridgeJob };
}

async function postBridgeJob(route, body, { secret = '', hmacSecret = '', request = fetch, endpoint = undefined, env = process.env, attempts = 3, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const base = resolveRunnerEndpoint(endpoint, env);
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 5) throw new RangeError('attempts must be a safe integer between 1 and 5');
  const label = route === '/jobs/complete' ? 'completion' : route === '/jobs/cloud-callback' ? 'cloud-callback' : 'heartbeat';
  const rawBody = JSON.stringify(body);
  // F3: bounded retry on transient failures only (network error / HTTP 5xx).
  // A lost completion POST after a successful task would otherwise let lease
  // expiry re-dispatch and duplicate execution. 4xx stays fail-fast (fencing,
  // auth, validation will not heal by retrying). Completion is idempotent via
  // idempotency_key + lease_token, so re-POSTing the same body is safe.
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (secret) headers.Authorization = `Bearer ${secret}`;
      if (route === '/jobs/cloud-callback' && hmacSecret) {
        const ts = String(Math.floor(Date.now() / 1000));
        const sig = createHmac('sha256', hmacSecret).update(`${ts}.${rawBody}`).digest('hex');
        headers['x-bridge-timestamp'] = ts;
        headers['x-bridge-signature'] = `sha256=${sig}`;
      }
      const response = await request(new URL(route, base).href, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
        headers,
        body: rawBody,
      });
      if (response.ok) return readBoundedJsonBody(response, 262_144);
      lastError = await parseAllowlistedConflictError(response, response.status, label);
      if (response.status < 500) throw lastError;
    } catch (error) {
      if (error === lastError) throw error;
      lastError = error;
    }
    if (attempt < attempts) await sleep(attempt * 1000);
  }
  throw lastError;
}

export async function postBridgeHeartbeat(body, options) {
  return postBridgeJob('/jobs/heartbeat', body, options);
}

// Leave headroom beneath the Worker's 256 KiB completion limit for future fields.
export const RUNNER_RESULT_MAX_JSON_BYTES = 240 * 1024;

export function boundRunnerResultBody(body, maxBytes = RUNNER_RESULT_MAX_JSON_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256) throw new RangeError('maxBytes must be a safe integer of at least 256');
  const encodedBytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (encodedBytes(body) <= maxBytes) return { body, truncated: false };

  const original = typeof body.output === 'string' ? body.output : '';
  const originalBytes = Buffer.byteLength(original, 'utf8');
  const chars = Array.from(original);
  const marker = `\n\n[Result truncated by GitHub runner: original output was ${originalBytes} UTF-8 bytes]\n`;
  const make = count => ({
    ...body,
    output: `${chars.slice(0, count).join('')}${marker}`,
    output_truncated: true,
    output_original_bytes: originalBytes,
  });

  // Find the longest Unicode-safe prefix whose fully escaped JSON body fits.
  let low = 0;
  let high = chars.length;
  let best = null;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = make(middle);
    if (encodedBytes(candidate) <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (!best) throw new RangeError('Runner result metadata exceeds the JSON byte limit');
  return { body: best, truncated: true };
}

export async function postBridgeResult(body, options) {
  const bounded = boundRunnerResultBody(body);
  const result = await postBridgeJob('/jobs/complete', bounded.body, options);
  const ack = verifyIdempotentCompletionAck(result, bounded.body, { authOk: true });
  if (!ack.accepted) {
    throw new Error(`Bridge rejected job completion (${ack.reason}); no success acknowledged`);
  }
  return ack.idempotent ? { ...result, idempotent_replay: true } : result;
}

export async function postBridgeCloudCallback(body, options) {
  const bounded = boundRunnerResultBody(body);
  const result = await postBridgeJob('/jobs/cloud-callback', bounded.body, options);
  const ack = verifyIdempotentCompletionAck(result, bounded.body, { authOk: true });
  if (!ack.accepted) {
    throw new Error(`Bridge rejected cloud callback (${ack.reason}); no success acknowledged`);
  }
  return ack.idempotent ? { ...result, idempotent_replay: true } : result;
}
