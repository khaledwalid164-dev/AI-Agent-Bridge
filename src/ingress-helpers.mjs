// Ingress pure helpers (expand-2323 monolith extraction from
// ingress.mjs, verbatim): webhook-secret/mode/email-auth/target
// validation + bounded body readers. No behavior change; ingress
// imports these back so call sites are unchanged.
import { timingSafeEqual } from './security.mjs';
import { CLOUD_ONLY_TARGET_AGENTS, VALID_TARGET_AGENTS } from './cloud-executor.mjs';
import { isExternalHandoffAgent, isTelegramAgentEnabled } from './telegram-agents.mjs';
import { PURPOSE_TOKENS, resolvePurposeToken } from './scoped-tokens.mjs';

export const maxBytes = 32768;
export const completionMaxBytes = 262144;
export const completionArtifactsMaxBytes = 9 * 1024 * 1024;
export const validModes = new Set(['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline']);
export const validTargetAgents = new Set(VALID_TARGET_AGENTS);
export const inboxModeMap = Object.freeze({
  solo: 'solo',
  router: 'router',
  code: 'router',
  ops: 'router',
  linear: 'router',
  review: 'builder-reviewer',
  'builder-reviewer': 'builder-reviewer',
  research: 'parallel-research', deep: 'parallel-research',
  'parallel-research': 'parallel-research',
  council: 'council',
  'autonomous-pipeline': 'autonomous-pipeline',
});
export const PRIVILEGED_MODES = new Set(['builder-reviewer', 'autonomous-pipeline']);

export function getWebhookHmacSecret(env) {
  const hmac = typeof env.CF_HMAC_SECRET === 'string' ? env.CF_HMAC_SECRET.trim() : '';
  const daemon = typeof env.CF_WEBHOOK_SHARED_SECRET === 'string' ? env.CF_WEBHOOK_SHARED_SECRET.trim() : '';
  if (!hmac) return null;
  if (daemon && timingSafeEqual(hmac, daemon)) return null;
  if (!daemon) {
    // Legacy shared secret may be retired only in strict mode with every
    // legacy-shared purpose token issued; otherwise its absence is a
    // misconfiguration (a legacy surface would silently lose its credential).
    const strict = String(env.SCOPED_TOKENS_STRICT || '').trim() === '1';
    const allIssued = Object.values(PURPOSE_TOKENS).filter(s => s.legacyShared)
      .every(s => typeof env[s.envName] === 'string' && env[s.envName].trim());
    if (!strict || !allIssued) return null;
  }
  // Scoped tokens: the HMAC surface secret must also differ from every
  // configured per-purpose token, or one value unlocks two surfaces.
  for (const spec of Object.values(PURPOSE_TOKENS)) {
    const value = typeof env[spec.envName] === 'string' ? env[spec.envName].trim() : '';
    if (value && timingSafeEqual(hmac, value)) return null;
  }
  return hmac;
}

export function authMisconfiguredResponse() {
  return Response.json({ error: 'auth_misconfigured' }, { status: 503 });
}

export function resolveValidMode(explicitMode, prefixMode) {
  if (explicitMode !== undefined && explicitMode !== null && explicitMode !== '') {
    if (typeof explicitMode !== 'string' || !validModes.has(explicitMode)) {
      throw new Error(`Invalid mode: ${explicitMode}`);
    }
    return explicitMode;
  }
  if (prefixMode) return inboxModeMap[prefixMode.toLowerCase()] ?? 'router';
  return 'router';
}

export function resolveUntrustedMode(prefixMode) {
  const mapped = resolveValidMode(null, prefixMode);
  if (PRIVILEGED_MODES.has(mapped) || prefixMode === 'code' || prefixMode === 'review') {
    return { mode: 'router', downgraded: true };
  }
  return { mode: mapped, downgraded: false };
}

export function isEmailSenderAuthorized(payload, env) {
  const allowedSenders = String(env?.ALLOWED_EMAIL_SENDERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const allowedDomains = String(env?.ALLOWED_EMAIL_DOMAINS || '').split(',').map(s => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  if (allowedSenders.length === 0 && allowedDomains.length === 0) {
    return { configured: false, authorized: false, sender: null };
  }
  const candidate = payload?.original_sender
    || payload?.from
    || (typeof payload?.sender === 'string' && payload.sender.includes('@') ? payload.sender : '')
    || '';
  const rawInput = String(candidate).trim();
  if (!rawInput || /[\r\n]/.test(rawInput)) {
    return { configured: true, authorized: false, sender: null };
  }
  const rfcMatch = /^(?:[^<>@]*<([^<>\s@]+@[^<>\s@]+)>|([^<>\s@]+@[^<>\s@]+))$/.exec(rawInput);
  const rawSender = (rfcMatch?.[1] || rfcMatch?.[2] || '').trim().toLowerCase();
  const atParts = rawSender.split('@');
  if (!rawSender || atParts.length !== 2 || !atParts[0] || !atParts[1]) {
    return { configured: true, authorized: false, sender: rawSender || null };
  }
  const domain = atParts[1];
  const ok = allowedSenders.includes(rawSender) || allowedDomains.includes(domain);
  return { configured: true, authorized: ok, sender: rawSender };
}

export function doProxyHeader(env, req = null) { // N110+scoped: internal-do only
  const { token } = resolvePurposeToken(env, 'internal-do');
  if (!req) return token ? { authorization: `Bearer ${token}` } : {};
  const headers = new Headers(req.headers);
  if (token) headers.set('authorization', `Bearer ${token}`); else headers.delete('authorization');
  return new Request(req, { headers });
}

export function truncateUtf8(value, maxByteLength = maxBytes) {
  const text = String(value ?? '');
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= maxByteLength) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (encoder.encode(text.slice(0, mid)).byteLength <= maxByteLength) low = mid;
    else high = mid - 1;
  }
  let sliced = text.slice(0, low);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  if (lastCode >= 0xD800 && lastCode <= 0xDBFF) sliced = sliced.slice(0, -1);
  return sliced;
}

export function escapeSlackMrkdwn(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`/g, "'");
}

export function hasMuseBacking(env) {
  // N68: muse is default-OFF. Generic cloud/mesh backing must not admit
  // muse jobs that then strand waiting_external_connector; only an
  // explicit operator opt-in (MUSE_ENABLED=1) enables the target.
  return isTelegramAgentEnabled('muse', env);
}

export function validateTargetAgent(targetAgent, env = null) {
  if (targetAgent === undefined || targetAgent === null || targetAgent === '') return null;
  if (targetAgent === 'antigravity') throw new Error('Invalid target_agent: antigravity; the local CLI has no enforced read-only sandbox');
  if (typeof targetAgent !== 'string' || !validTargetAgents.has(targetAgent.trim())) {
    throw new Error(`Invalid target_agent: ${targetAgent}`);
  }
  const normalized = targetAgent.trim();
  if (isExternalHandoffAgent(normalized) && env !== null && !isTelegramAgentEnabled(normalized, env)) {
    throw new Error(`Invalid target_agent: ${normalized}`);
  }
  // ChatGPT is trio/consensus-only with its own exact-'1' gate; a
  // plain dispatch must not bypass CHATGPT_ENABLED (it previously
  // queued/cloud-substituted with the gate off).
  if (normalized === 'chatgpt' && env !== null && env.CHATGPT_ENABLED !== '1') {
    throw new Error('Invalid target_agent: chatgpt');
  }
  return normalized;
}

export function validateTaskSize(task) {
  if (typeof task !== 'string' || !task.trim()) throw new Error('task must be a non-empty string');
  if (new TextEncoder().encode(task).byteLength > maxBytes) throw new Error('task exceeds 32 KiB limit');
}

export function extractCommandPrefix(text) {
  const normalized = String(text || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/^(?:\s*(?:<@[A-Z0-9]+>[\s,:-]*))+/i, '')
    .trimStart()
    .replace(/^\uFF0F/, '/');
  return normalized.match(/^\/(code|review|research|council|ops|linear|solo|router|builder-reviewer|parallel-research|autonomous-pipeline)\b/i)?.[1]?.toLowerCase() ?? null;
}

export async function readBoundedBody(request, limit = maxBytes) {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let size = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      size += value.byteLength;
      if (size > limit) throw new Error('Request exceeds size limit');
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function readJsonBounded(request, limit = maxBytes) {
  let raw;
  try {
    raw = await readBoundedBody(request, limit);
  } catch (err) {
    if (err instanceof TypeError) return { status: 400, error: 'Invalid UTF-8 body' };
    return { status: 413, error: 'Payload too large' };
  }
  try {
    return { ok: true, raw, data: JSON.parse(raw || '{}') };
  } catch {
    return { status: 400, error: 'Invalid JSON' };
  }
}

export async function readRawBodySafely(request, limit = maxBytes) {
  try {
    return { ok: true, raw: await readBoundedBody(request, limit) };
  } catch (err) {
    if (err instanceof TypeError) return { ok: false, response: new Response('Invalid UTF-8 body', { status: 400 }) };
    return { ok: false, response: new Response('Payload too large', { status: 413 }) };
  }
}
