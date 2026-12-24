import { createHmac } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPublicUrl, readBoundedJsonBody } from '../src/security.mjs'; // round14 capped bridge body

export function resolveEmailEndpoint(env = process.env) {
  const direct = typeof env?.BRIDGE_EMAIL_WEBHOOK_URL === 'string' ? env.BRIDGE_EMAIL_WEBHOOK_URL.trim() : '';
  if (direct) return direct;
  const workerBase = String(env?.BRIDGE_WORKER_URL || env?.BRIDGE_URL || '').trim().replace(/\/+$/, '');
  if (workerBase) return `${workerBase}/webhooks/email`;
  return '';
}
export function authorizeEmail(payload, policy = {}) {
  const from = typeof payload?.from === 'string' ? payload.from.trim().toLowerCase() : '';
  if (!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(from) || from.includes('..')) {
    throw new Error('Email requires a single canonical from mailbox');
  }
  const values = value => (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map(item => item.trim().toLowerCase()).filter(Boolean);
  const domain = from.split('@')[1];
  if (!values(policy.senders).includes(from) && !values(policy.domains).includes(domain)) {
    throw new Error('Email sender is not authorized by local forwarding policy');
  }
  // An operator-configured allowlist is not proof of SMTP sender authentication.
  // Preserve provenance, but do not relay caller-selected execution controls.
  return {
    message_id: payload.message_id,
    from,
    original_sender: from,
    subject: typeof payload.subject === 'string' ? payload.subject : '',
    text: typeof payload.text === 'string' ? payload.text : '',
    source_authorization: { policy: 'local-allowlist-v1', smtp_identity_verified: false },
  };
}
export function signEmail(payload, secret, now = Date.now()) {
  if (!secret?.trim()) throw new Error('Webhook secret is unavailable');
  if (!payload || Array.isArray(payload) || typeof payload !== 'object' || typeof payload.message_id !== 'string' || !payload.message_id.trim()) throw new Error('Email JSON requires a stable message_id');
  const body = JSON.stringify({ ...payload, sender: 'instinct' });
  if (Buffer.byteLength(body) > 32768) throw new Error('Email exceeds 32 KiB');
  const timestamp = String(Math.floor(now / 1000));
  return { body, headers: { 'content-type': 'application/json', 'x-bridge-timestamp': timestamp,
    'x-bridge-signature': `sha256=${createHmac('sha256', secret.trim()).update(`${timestamp}.${body}`).digest('hex')}` } };
}

export async function forwardEmail(payload, { secret, request = fetch, now, policy, endpoint = resolveEmailEndpoint() } = {}) {
  if (!String(endpoint || '').trim()) {
    throw new Error('BRIDGE_EMAIL_WEBHOOK_URL, BRIDGE_WORKER_URL, or BRIDGE_URL is required');
  }
  let safeEndpoint;
  try {
    safeEndpoint = assertPublicUrl(endpoint);
    if (new URL(safeEndpoint).protocol !== 'https:') throw new Error('HTTPS required');
  } catch {
    throw new Error('Email webhook endpoint must be a public HTTPS URL');
  }
  const signed = signEmail(authorizeEmail(payload, policy), secret, now);
  const response = await request(safeEndpoint, { method: 'POST', ...signed, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Email webhook HTTP ${response.status}`);
  const result = await readBoundedJsonBody(response, 262144); // round14 was unbounded
  return { http_status: response.status, deduped: result.deduped === true };
}

export function dryRunEmail(payload, secret, now = Date.now(), policy) {
  const signed = signEmail(authorizeEmail(payload, policy), secret, now);
  return { dry_run: true, valid: true, payload_bytes: Buffer.byteLength(signed.body), signature_ready: true };
}

export async function resolveWebhookSecret({ env = process.env, read = readFile } = {}) {
  const inMemory = env.CF_HMAC_SECRET; // N133 exact name only
  if (inMemory) return inMemory;
  throw new Error('CF_HMAC_SECRET must be injected from the DPAPI vault');
}

async function main() {
  const args = process.argv.slice(2);
  let dryRun = false;
  let inputFile = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dry-run') dryRun = true;
    else if (args[i] === '--file' && args[i + 1] && inputFile === null) inputFile = args[++i];
    else throw new Error('Usage: node scripts/instinct-email-forwarder.mjs [--dry-run] [--file email.json]');
  }
  let raw = '';
  if (inputFile) {
    if ((await stat(inputFile)).size > 32768) throw new Error('Email exceeds 32 KiB');
    raw = await readFile(inputFile, 'utf8');
  } else for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (Buffer.byteLength(raw) > 32768) throw new Error('Email exceeds 32 KiB');
  }
  if (Buffer.byteLength(raw) > 32768) throw new Error('Email exceeds 32 KiB');
  const secret = await resolveWebhookSecret();
  const payload = JSON.parse(raw);
  const policy = { senders: process.env.INSTINCT_ALLOWED_SENDERS, domains: process.env.INSTINCT_ALLOWED_DOMAINS };
  const result = dryRun ? dryRunEmail(payload, secret, Date.now(), policy) : await forwardEmail(payload, { secret, policy });
  process.stdout.write(JSON.stringify(result) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('Email forwarding failed; check payload, local secret file, and webhook availability.\n'); process.exitCode = 1; });
}
