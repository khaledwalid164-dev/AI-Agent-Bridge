import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { fullJitterBackoff, processOne } from '../scripts/local-daemon.mjs';
import { handleGatewayRpc } from '../scripts/mcp-dynamic-gateway.mjs';

const secret = 'v3-bridge-secret';

test('lease_token fencing rejects stale attempt and accepts active lease', async () => {
  const jobs = new Map([
    ['fence-1', { idempotency_key: 'fence-1', status: 'running', attempts: 2, lease_token: 2, payload: { task: 'test' }, reply_target: null }],
  ]);
  const env = {
    CF_WEBHOOK_SHARED_SECRET: secret,
    BRIDGE_STATE: {
      getByName: () => ({
        completeJob: async (key, opts) => {
          const job = jobs.get(key);
          if (!job || job.status !== 'running') return { updated: false };
          if (opts.lease_token != null && Number(opts.lease_token) !== job.lease_token) {
            return { updated: false, stale_lease: true, expected_lease_token: job.lease_token };
          }
          job.status = opts.ok ? 'succeeded' : 'retry_wait';
          return { updated: true, status: job.status, attempts: job.attempts };
        },
      }),
    },
  };

  const stale = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'fence-1', ok: true, output: 'old', lease_token: 1 }),
  }), env);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).stale_lease, true);

  const valid = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'fence-1', ok: true, output: 'fresh', lease_token: 2 }),
  }), env);
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).status, 'succeeded');
});

test('ws/daemon rejects unauthorized upgrade and /ai/complete calls Workers AI binding', async () => {
  const denied = await handleIngress(new Request('https://bridge.test/ws/daemon', { headers: { upgrade: 'websocket' } }), { CF_WEBHOOK_SHARED_SECRET: secret });
  assert.equal(denied.status, 401);

  const aiRes = await handleIngress(new Request('https://bridge.test/ai/complete', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'ping' }),
  }), {
    CF_WEBHOOK_SHARED_SECRET: secret,
    AI: { run: async () => ({ response: 'pong-from-workers-ai' }) },
  });
  assert.equal(aiRes.status, 200);
  assert.equal((await aiRes.json()).output, 'pong-from-workers-ai');
});

test('Slack HITL interactive action verifies HMAC and resolves stored approval', async () => {
  const slackSecret = 'slack-hitl-secret';
  const ts = String(Math.floor(Date.now() / 1000));
  const payload = JSON.stringify({ team: { id: 'T1' }, user: { username: 'khaled' }, actions: [{ action_id: 'bridge_hitl_approve', value: 'apr-1' }] });
  const rawBody = new URLSearchParams({ payload }).toString();
  const sig = `v0=${createHmac('sha256', slackSecret).update(`v0:${ts}:${rawBody}`).digest('hex')}`;
  let resolvedArgs;
  const res = await handleIngress(new Request('https://bridge.test/webhooks/slack/actions', {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
    body: rawBody,
  }), {
    SLACK_TEAM_ID:'T1',SLACK_HITL_ALLOWED_USERS:'khaled,U1,U9',SLACK_SIGNING_SECRET: slackSecret,
    BRIDGE_STATE: {
      getByName: () => ({
        resolveApproval: async (id, info) => { resolvedArgs = { id, ...info }; return { approval_id: id, job_key: 'job-1', action: 'deploy', channel: 'C1', message_ts: '123.456' }; },
      }),
    },
  });
  assert.equal(res.status, 200);
  assert.equal(resolvedArgs.status, 'APPROVED');
  assert.equal(resolvedArgs.decidedBy, 'khaled');
});

test('Telegram webhook enforces secret token and chat allowlist', async () => {
  const dispatched = [];
  const env = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '999',
    BRIDGE_STATE: { getByName: () => ({ dispatchEvent: async (...args) => { dispatched.push(args); return { deduplicated: false, status: 'queued' }; } }) },
  };
  const bad = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': 'wrong' }, body: '{}',
  }), env);
  assert.equal(bad.status, 401);

  const ok = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
    method: 'POST',
    headers: { 'x-telegram-bot-api-secret-token': 'tg-secret', 'content-type': 'application/json' },
    body: JSON.stringify({ update_id: 77, message: { message_id: 5, chat: { id: 999 }, text: '/research distillation' } }),
  }), env);
  assert.equal(ok.status, 200);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0][3].mode, 'parallel-research');
});

test('daemon rejects CreateProcessWithLogonW sandbox failure and computes bounded jitter backoff', async () => {
  let completion;
  await processOne('unused', {
    request: async (route, _sec, body) => {
      if (route === '/jobs/claim-next') return { job: { idempotency_key: 'win-sandbox-fail', lease_token: 4, payload: { task: 'test' }, decision: { mode: 'router' }, attempts: 1 } };
      completion = body;
      return { updated: true, status: 'retry_wait' }; // real Worker ack always carries status
    },
    routeTask: async () => ({ provider: 'codex', output: 'CreateProcessWithLogonW failed: setup refresh had errors' }),
    log: async () => {},
  });
  assert.equal(completion.ok, false);
  assert.equal(completion.lease_token, 4);
  assert.match(completion.error, /runtime error/);

  const delay = fullJitterBackoff(3, 1000, 60000, () => 0.5);
  assert.equal(delay, 4000);
});

test('Dynamic MCP gateway exposes 2 meta-tools and finds ChemEng tools', async () => {
  const list = await handleGatewayRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(t => t.name), ['search_tools', 'execute_tool']);
  const search = await handleGatewayRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_tools', arguments: { query: 'CoolProp' } } });
  const parsed = JSON.parse(search.result.content[0].text);
  assert.equal(parsed.matches[0].name, 'thermo_flash');
});
