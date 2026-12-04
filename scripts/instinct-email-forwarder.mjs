import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ENDPOINT = 'https://ai-agent-bridge.khaledwalid164.workers.dev/webhooks/email';
export function signEmail(payload, secret, now = Date.now()) {
  if (!secret?.trim()) throw new Error('Webhook secret is unavailable');
  if (!payload || Array.isArray(payload) || typeof payload !== 'object' || typeof payload.message_id !== 'string' || !payload.message_id.trim()) throw new Error('Email JSON requires a stable message_id');
  const body = JSON.stringify({ ...payload, sender: 'instinct' });
  if (Buffer.byteLength(body) > 32768) throw new Error('Email exceeds 32 KiB');
  const timestamp = String(Math.floor(now / 1000));
  return { body, headers: { 'content-type': 'application/json', 'x-bridge-timestamp': timestamp,
    'x-bridge-signature': `sha256=${createHmac('sha256', secret.trim()).update(`${timestamp}.${body}`).digest('hex')}` } };
}

export async function forwardEmail(payload, { secret, request = fetch, now } = {}) {
  const signed = signEmail(payload, secret, now);
  const response = await request(ENDPOINT, { method: 'POST', ...signed, redirect: 'error', signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Email webhook HTTP ${response.status}`);
  const result = await response.json();
  return { http_status: response.status, deduped: result.deduped === true };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--file')) throw new Error('Usage: node scripts/instinct-email-forwarder.mjs [--file email.json]');
  let raw = '';
  if (args.length) raw = await readFile(args[1], 'utf8');
  else for await (const chunk of process.stdin) {
    raw += chunk.toString();
    if (Buffer.byteLength(raw) > 32768) throw new Error('Email exceeds 32 KiB');
  }
  if (Buffer.byteLength(raw) > 32768) throw new Error('Email exceeds 32 KiB');
  let secret = process.env.CF_WEBHOOK_SHARED_SECRET;
  if (!secret) secret = await readFile(process.env.BRIDGE_SECRET_FILE ?? 'E:\\AI-Workspace\\secrets\\bridge-secret.txt', 'utf8');
  const result = await forwardEmail(JSON.parse(raw), { secret });
  process.stdout.write(JSON.stringify(result) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => { process.stderr.write('Email forwarding failed; check payload, local secret file, and webhook availability.\n'); process.exitCode = 1; });
}
