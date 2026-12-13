#!/usr/bin/env node
import { handleIngress } from '../src/ingress.mjs';

const ORIGIN = 'https://bridge-fuzz.invalid';
const routes = [
  '/', '/health', '/status', '/.well-known/agent-card.json', '/.well-known/jwks.json',
  '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
  '/mcp', '/a2a', '/inbox', '/email/route', '/email/release', '/webhooks/slack',
  '/webhooks/email', '/webhooks/notion', '/webhooks/linear', '/webhooks/telegram',
  '/analytics/users', '/analytics/users/u-1',
  '/jobs/claim-next', '/jobs/complete', '/jobs/cloud-callback', '/mesh/relay', '/oauth/register',
  '/oauth/token', '/oauth/revoke', '/admin/audits', '/admin/purge-jobs',
];
const bodies = [
  '', '{', 'null', '[]', '"unicode-اختبار-🧪"',
  JSON.stringify({ idempotency_key: '', task: 'x', mode: 'invalid_enum_test' }),
  JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_dispatch', arguments: { idempotency_key: 'fuzz', task: 'x' } } }),
  JSON.stringify({ update_id: 101, message: { message_id: 1, chat: { id: 9001 }, from: { id: 9001 }, voice: { file_id: 'v1', duration: 3 } } }),
  JSON.stringify({ update_id: 102, message: { message_id: 2, chat: { id: 9002 }, from: { id: 9002 }, video: { file_id: 'vid1', duration: 5 }, photo: [{ file_id: 'p1' }], document: { file_id: 'd1', file_name: 'notes.txt' } } }),
  JSON.stringify({ update_id: 201, message: { message_id: 10, chat: { id: 777111 }, from: { id: 777111, first_name: 'أحمد', language_code: 'ar' }, text: '/start' } }),
  JSON.stringify({ update_id: 202, message: { message_id: 11, chat: { id: 777111 }, from: { id: 777111, first_name: 'أحمد' }, contact: { phone_number: '+201000000000', first_name: 'أحمد', user_id: 777111 } } }),
  JSON.stringify({ update_id: 203, message: { message_id: 12, chat: { id: 777222 }, from: { id: 777222, first_name: 'Sara' }, voice: { file_id: 'v-ar', duration: 4 } } }),
  JSON.stringify({ update_id: 204, message: { message_id: 13, chat: { id: 777222 }, from: { id: 777222, first_name: 'Sara' }, photo: [{ file_id: 'p-ar' }] } }),
  JSON.stringify({ from: 'instinct@example.test', subject: 'Alert', body: 'Status ok' }),
  'x'.repeat(32_769),
];
const env = {
  CF_WEBHOOK_SHARED_SECRET: 'fuzz-daemon-secret',
  CF_HMAC_SECRET: 'fuzz-independent-hmac-secret',
  TELEGRAM_WEBHOOK_SECRET: 'fuzz-telegram-secret',
  BRIDGE_STATE: {
    getByName: () => ({
      status: () => ({ control_mode: 'RUNNING', jobs: {}, daemons_connected: 0 }),
      claimEvent: () => false,
      recordNotionVerification: () => ({ accepted: true }),
    }),
  },
};

let requests = 0;
let failures = 0;
const examples = [];
for (const route of routes) {
  for (const method of ['GET', 'POST']) {
    for (const body of bodies) {
      const headers = method === 'POST' ? { 'content-type': 'application/json' } : undefined;
      try {
        const response = await handleIngress(new Request(`${ORIGIN}${route}`, { method, headers, ...(method === 'POST' ? { body } : {}) }), env);
        requests += 1;
        if (response.status === 500) {
          failures += 1;
          if (examples.length < 10) examples.push({ route, method, status: response.status });
        }
      } catch (error) {
        requests += 1;
        failures += 1;
        if (examples.length < 10) examples.push({ route, method, exception: error?.name || 'Error' });
      }
    }
  }
}
const result = { requests, http_500_or_uncaught: failures, examples };
process.stdout.write(`${JSON.stringify(result)}\n`);
if (failures > 0) process.exitCode = 1;
