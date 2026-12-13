import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertPublicUrl, readBoundedJsonBody } from '../src/security.mjs'; // round14 capped bridge body
import { readVaultSecret } from './lib/vault-secret.mjs';

const DEFAULT_ENDPOINT = 'https://ai-agent-bridge.khaledwalid164.workers.dev/webhooks/email';

export function resolveOutlookEndpoint(env = process.env) {
  const direct = typeof env?.BRIDGE_EMAIL_WEBHOOK_URL === 'string' ? env.BRIDGE_EMAIL_WEBHOOK_URL.trim() : '';
  if (direct) return direct;
  const workerBase = typeof env?.BRIDGE_WORKER_URL === 'string' ? env.BRIDGE_WORKER_URL.trim().replace(/\/+$/, '') : '';
  return workerBase ? `${workerBase}/webhooks/email` : DEFAULT_ENDPOINT;
}

export function classifyInstinctAlert(payload) {
  const subject = String(payload?.subject ?? '');
  const body = String(payload?.text ?? payload?.body ?? payload?.bodyPreview ?? '');
  const category = /\binstinct\b/i.test(`${subject}\n${body}`) ? 'instinct' : 'email';
  return {
    message_id: String(payload?.message_id ?? payload?.id ?? '').trim(),
    sender: 'instinct',
    channel: 'outlook',
    tags: category === 'instinct' ? ['instinct'] : [],
    category,
    from: typeof payload?.from === 'string' ? payload.from : (payload?.from?.emailAddress?.address ?? ''),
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

export async function forwardOutlookAlert(payload, { secret, request = fetch, now, endpoint = resolveOutlookEndpoint() } = {}) {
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
  const signed = signOutlookAlert(payload, secret, now);
  const response = await request(safeEndpoint, { method: 'POST', ...signed, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Outlook webhook HTTP ${response.status}`);
  const result = await readBoundedJsonBody(response, 262144); // round14 was unbounded
  return { http_status: response.status, deduped: result.deduped === true };
}

export function selfCheckOutlookForwarder() {
  const signed = signOutlookAlert({ id: 'self-check', subject: 'Instinct alert', body: 'Triggered from Outlook' }, 'self-check-secret', 1_800_000_000_000);
  const parsed = JSON.parse(signed.body);
  return parsed.channel === 'outlook' && parsed.category === 'instinct' && parsed.tags.includes('instinct') && signed.headers['x-bridge-signature'].startsWith('sha256=');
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
  if (inputFile) raw = await readFile(inputFile, 'utf8');
  else for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (Buffer.byteLength(raw) > 32768) throw new Error('Outlook alert exceeds 32 KiB');
  }
  if (Buffer.byteLength(raw) > 32768) throw new Error('Outlook alert exceeds 32 KiB');
  const secret = await resolveOutlookWebhookSecret();
  const payload = JSON.parse(raw);
  const signed = signOutlookAlert(payload, secret);
  if (dryRun) process.stdout.write(JSON.stringify({ dry_run: true, valid: true, payload_bytes: Buffer.byteLength(signed.body), signature_ready: true }) + '\n');
  else process.stdout.write(JSON.stringify(await forwardOutlookAlert(payload, { secret })) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('Outlook forwarding failed; check payload, local secret configuration, and webhook availability.\n'); process.exitCode = 1; });
}
