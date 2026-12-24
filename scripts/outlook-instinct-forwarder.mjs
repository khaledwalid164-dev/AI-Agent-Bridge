import { createHmac } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPublicUrl, readBoundedJsonBody } from '../src/security.mjs'; // round14 capped bridge body
import { readVaultSecret } from './lib/vault-secret.mjs';

const CANONICAL_EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/;

export function resolveOutlookEndpoint(env = process.env) {
  const direct = typeof env?.BRIDGE_EMAIL_WEBHOOK_URL === 'string' ? env.BRIDGE_EMAIL_WEBHOOK_URL.trim() : '';
  if (direct) return direct;
  const workerBase = String(env?.BRIDGE_WORKER_URL || env?.BRIDGE_URL || '').trim().replace(/\/+$/, '');
  return workerBase ? `${workerBase}/webhooks/email` : '';
}

export function extractCanonicalOutlookSender(payload) {
  const raw = typeof payload?.from === 'string'
    ? payload.from
    : (typeof payload?.from?.emailAddress?.address === 'string' ? payload.from.emailAddress.address : '');
  if (!raw || /[\r\n\0]/.test(raw)) return '';
  const trimmed = raw.trim();
  const angleMatches = trimmed.match(/<([^<>]+)>/g);
  let candidate = trimmed;
  if (angleMatches) {
    if (angleMatches.length !== 1) return '';
    // Ambiguous: a bare address before the angle address must not be ignored.
    if (trimmed.slice(0, trimmed.indexOf('<')).includes('@')) return '';
    candidate = angleMatches[0].slice(1, -1).trim();
  }
  const lowered = candidate.toLowerCase();
  return CANONICAL_EMAIL_RE.test(lowered) ? lowered : '';
}

function extractTopmostAuthResults(payload) {
  const direct = payload?.authentication_results ?? payload?.authenticationResults;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (Array.isArray(direct) && typeof direct[0] === 'string' && direct[0].trim()) return direct[0];
  const headers = payload?.headers;
  if (headers && typeof headers === 'object') {
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() === 'authentication-results') {
        if (typeof val === 'string' && val.trim()) return val;
        if (Array.isArray(val) && typeof val[0] === 'string' && val[0].trim()) return val[0];
      }
    }
  }
  if (Array.isArray(payload?.internetMessageHeaders)) {
    const found = payload.internetMessageHeaders.find(
      h => typeof h?.name === 'string' && h.name.toLowerCase() === 'authentication-results' && typeof h?.value === 'string' && h.value.trim(),
    );
    if (found) return found.value;
  }
  return '';
}

const TRUSTED_OUTLOOK_AUTHSERV_RE = /^(?:authentication-results:\s*)?(?:[a-z0-9-]+\.)*(?:protection\.outlook\.com|prod\.outlook\.com|outlook\.com)(?:\s+\d+)?\s*;/i;

export function hasPassingOutlookAuthResults(payload) {
  const topmost = extractTopmostAuthResults(payload).replace(/\r?\n[ \t]+/g, ' ').trim();
  if (!topmost || !TRUSTED_OUTLOOK_AUTHSERV_RE.test(topmost)) return false;
  return /\bspf=pass\b/i.test(topmost) || /\bdkim=pass\b/i.test(topmost);
}

/** Fail-closed sender authorization: requires explicit allowlist match AND passing SPF/DKIM Authentication-Results. */
export function authorizeOutlookSender(payload, { allowedSenders, env = process.env } = {}) {
  const rawList = allowedSenders ?? env?.OUTLOOK_ALLOWED_SENDERS ?? env?.ALLOWED_SENDERS ?? '';
  const entries = (Array.isArray(rawList) ? rawList : String(rawList).split(','))
    .map(entry => String(entry ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error('Outlook sender allowlist is not configured (OUTLOOK_ALLOWED_SENDERS)');
  }
  const canonicalSender = extractCanonicalOutlookSender(payload);
  if (!canonicalSender) {
    throw new Error('Outlook alert missing valid canonical sender address');
  }
  if (!entries.includes(canonicalSender)) {
    throw new Error(`Outlook sender is not allowlisted: ${canonicalSender}`);
  }
  if (!hasPassingOutlookAuthResults(payload)) {
    throw new Error('Outlook sender failed SPF/DKIM Authentication-Results check');
  }
  return { canonicalSender, spfOrDkimVerified: true };
}

export function classifyInstinctAlert(payload) {
  const subject = String(payload?.subject ?? '');
  const body = String(payload?.text ?? payload?.body ?? payload?.bodyPreview ?? '');
  const category = /\binstinct\b/i.test(`${subject}\n${body}`) ? 'instinct' : 'email';
  const canonicalSender = extractCanonicalOutlookSender(payload);
  const rawFrom = typeof payload?.from === 'string' ? payload.from.trim() : String(payload?.from?.emailAddress?.address ?? '').trim();
  const preservedSender = canonicalSender || rawFrom;
  return {
    message_id: String(payload?.message_id ?? payload?.id ?? '').trim(),
    sender: 'instinct',
    original_sender: preservedSender,
    channel: 'outlook',
    tags: category === 'instinct' ? ['instinct'] : [],
    category,
    from: preservedSender,
    subject,
    text: body,
  };
}

export function signOutlookAlert(payload, secret, now = Date.now()) {
  if (!secret?.trim()) throw new Error('Webhook secret is unavailable');
  const classified = classifyInstinctAlert(payload);
  if (!classified.message_id) throw new Error('Outlook alert JSON requires a stable message_id');
  const body = JSON.stringify(classified);
  if (Buffer.byteLength(body) > 32768) throw new Error('Outlook alert exceeds 32 KiB');
  const timestamp = String(Math.floor(now / 1000));
  return { body, headers: { 'content-type': 'application/json', 'x-bridge-timestamp': timestamp,
    'x-bridge-signature': `sha256=${createHmac('sha256', secret.trim()).update(`${timestamp}.${body}`).digest('hex')}` } };
}

export async function forwardOutlookAlert(payload, { secret, request = fetch, now, endpoint = resolveOutlookEndpoint(), allowedSenders, env = process.env } = {}) {
  if (!String(endpoint || '').trim()) {
    throw new Error('BRIDGE_EMAIL_WEBHOOK_URL, BRIDGE_WORKER_URL, or BRIDGE_URL is required');
  }
  let safeEndpoint;
  try {
    const parsed = new URL(endpoint);
    const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase());
    if (parsed.username || parsed.password || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))) throw new Error('unsafe endpoint');
    safeEndpoint = parsed.protocol === 'https:' ? assertPublicUrl(endpoint) : parsed.href;
    if (!safeEndpoint.startsWith('https:') && !loopback) throw new Error('non-public endpoint');
  } catch {
    throw new Error('Outlook webhook endpoint must use HTTPS or loopback HTTP');
  }
  const auth = authorizeOutlookSender(payload, { allowedSenders, env });
  const normalizedPayload = { ...payload, from: auth.canonicalSender };
  const signed = signOutlookAlert(normalizedPayload, secret, now);
  const response = await request(safeEndpoint, { method: 'POST', ...signed, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Outlook webhook HTTP ${response.status}`);
  const result = await readBoundedJsonBody(response, 262144); // round14 was unbounded
  return { http_status: response.status, deduped: result.deduped === true };
}

export function selfCheckOutlookForwarder() {
  const sample = {
    id: 'self-check',
    from: { emailAddress: { address: 'Alerts@Example.Test' } },
    headers: { 'Authentication-Results': 'mx.outlook.com; spf=pass; dkim=pass' },
    subject: 'Instinct alert',
    body: 'Triggered from Outlook',
  };
  const auth = authorizeOutlookSender(sample, { allowedSenders: ['alerts@example.test'] });
  const signed = signOutlookAlert({ ...sample, from: auth.canonicalSender }, 'self-check-secret', 1_800_000_000_000);
  const parsed = JSON.parse(signed.body);
  return parsed.channel === 'outlook'
    && parsed.category === 'instinct'
    && parsed.tags.includes('instinct')
    && parsed.from === 'alerts@example.test'
    && parsed.original_sender === 'alerts@example.test'
    && signed.headers['x-bridge-signature'].startsWith('sha256=');
}

export async function resolveOutlookWebhookSecret({ env = process.env, read = readFile, readSecret = readVaultSecret, platform = process.platform } = {}) {
  const direct = env.CF_HMAC_SECRET; // N133: HMAC surface only; daemon/shared secret must never sign
  if (direct) return direct;
  if (env.CF_HMAC_SECRET_FILE) return (await read(env.CF_HMAC_SECRET_FILE, 'utf8')).trim();
  if (env.BRIDGE_AUTO_DPAPI === '1' && platform === 'win32') {
    try {
      const vaultVal = readSecret('CF_HMAC_SECRET', { env, platform });
      if (vaultVal) return vaultVal;
    } catch {}
  }
  throw new Error('CF_HMAC_SECRET must be injected from the DPAPI vault');
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-check')) {
    if (!selfCheckOutlookForwarder()) throw new Error('self-check failed');
    process.stdout.write('{"ok":true,"self_check":true}\n');
    return;
  }
  let dryRun = false;
  let inputFile = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dry-run') dryRun = true;
    else if (args[i] === '--file' && args[i + 1] && inputFile === null) inputFile = args[++i];
    else throw new Error('Usage: node scripts/outlook-instinct-forwarder.mjs [--self-check] [--dry-run] [--file alert.json]');
  }
  let raw = '';
  if (inputFile) {
    if ((await stat(inputFile)).size > 32768) throw new Error('Outlook alert exceeds 32 KiB');
    raw = await readFile(inputFile, 'utf8');
  } else for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (Buffer.byteLength(raw) > 32768) throw new Error('Outlook alert exceeds 32 KiB');
  }
  if (Buffer.byteLength(raw) > 32768) throw new Error('Outlook alert exceeds 32 KiB');
  const secret = await resolveOutlookWebhookSecret();
  const payload = JSON.parse(raw);
  const auth = authorizeOutlookSender(payload);
  const normalizedPayload = { ...payload, from: auth.canonicalSender };
  const signed = signOutlookAlert(normalizedPayload, secret);
  if (dryRun) process.stdout.write(JSON.stringify({ dry_run: true, valid: true, payload_bytes: Buffer.byteLength(signed.body), signature_ready: true }) + '\n');
  else process.stdout.write(JSON.stringify(await forwardOutlookAlert(normalizedPayload, { secret })) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('Outlook forwarding failed; check payload, local secret configuration, and webhook availability.\n'); process.exitCode = 1; });
}
