import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';

const secret = 'fixture-signing-secret';
const event = {
  type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev1',
  event: { channel: 'C1', type: 'message', user: 'U1', ts: '1795828791.001', text: 'SENDER: INSTINCT' },
};
function request(body = JSON.stringify(event)) {
  const ts = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex');
  return new Request('https://example.test/webhooks/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=' + signature },
  });
}
function environment(recordSlackEvent) {
  return {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: { getByName: () => ({ recordSlackEvent }) },
  };
}
test('acknowledges signed messages only after storage completes', async () => {
  const received = [];
  const response = await handleIngress(request(), environment(async value => received.push(value)));
  assert.equal(response.status, 200);
  assert.equal(received[0].eventId, 'Ev1');
  assert.equal(received[0].sender, undefined);
  const error = await handleIngress(request(), environment(async () => { throw new Error('storage unavailable'); }));
  assert.equal(error.status, 503);
});
test('rejects oversized input and missing configuration before touching storage', async () => {
  const env = environment(() => assert.fail('unexpected storage call'));
  assert.equal((await handleIngress(request('x'.repeat(32769)), env)).status, 400);
  assert.equal((await handleIngress(request(), {})).status, 503);
});

test('job completion accepts a bounded large Unicode result with JSON escaping without widening task ingress', async () => {
  const output = `${'تقرير عربي '.repeat(2200)}${'"\\'.repeat(9000)}`;
  assert.ok(Buffer.byteLength(JSON.stringify({ output }), 'utf8') > 32768);
  let received;
  const response = await handleIngress(new Request('https://bridge.test/jobs/complete', {
    method: 'POST',
    headers: { authorization: 'Bearer daemon-fixture', 'content-type': 'application/json' },
    body: JSON.stringify({ idempotency_key: 'large-arabic-result', ok: true, output, provider: 'fixture' }),
  }), {
    CF_WEBHOOK_SHARED_SECRET: 'daemon-fixture',
    BRIDGE_STATE: { getByName: () => ({
      completeJob: async (_key, completion) => {
        received = completion.output;
        return { updated: true, status: 'succeeded', reply_target: null };
      },
    }) },
  });
  assert.equal(response.status, 200);
  assert.equal(received, output);
});

test('serves health modes and an A2A v1.0 Agent Card contract', async () => {
  const health = await handleIngress(new Request('https://example.test/health'), {});
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    ok: true, budget: '$0', a2a: 'v1.0',
    modes: ['solo', 'router', 'council', 'builder-reviewer', 'parallel-research', 'autonomous-pipeline'],
  });
  const cardResponse = await handleIngress(new Request('https://example.test/.well-known/agent-card.json'), {});
  const card = await cardResponse.json();
  assert.equal(cardResponse.status, 200);
  assert.equal(card.supportedInterfaces[0].protocolVersion, '1.0');
  assert.equal(card.supportedInterfaces[0].protocolBinding, 'JSONRPC');
  assert.equal(typeof card.description, 'string');
  assert.deepEqual(card.capabilities.extensions, []);
  assert.ok(card.skills[0].tags && card.skills[0].examples && card.skills[0].inputModes && card.skills[0].outputModes);
});

test('email webhook authenticates, stores once, and deduplicates replay', async () => {
  const { createHmac } = await import('node:crypto');
  const secretValue = 'test-bridge-secret';
  const hmacSecret = 'test-independent-hmac-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ message_id: 'email-1' });
  const signature = `sha256=${createHmac('sha256', hmacSecret).update(`${timestamp}.${body}`).digest('hex')}`;
  const ids = new Set();
  const env = { CF_WEBHOOK_SHARED_SECRET: secretValue, CF_HMAC_SECRET: hmacSecret, BRIDGE_STATE: { getByName: () => ({
    dispatchEvent: async id => ids.has(id)
      ? { deduplicated: true, idempotency_key: id }
      : (ids.add(id), { deduplicated: false, status: 'queued', idempotency_key: id }),
  }) } };
  const request = () => new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature } });
  const first = await handleIngress(request(), env);
  const replay = await handleIngress(request(), env);
  const tampered = await handleIngress(new Request('https://example.test/webhooks/email', { method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': 'sha256=bad' } }), env);
  assert.equal(first.status, 200);
  assert.equal((await replay.json()).deduped, true);
  assert.equal(tampered.status, 401);
});

test('email webhook returns retryable backpressure without consuming the event dedupe key', async () => {
  const hmacSecret = 'test-independent-hmac-secret';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ message_id: 'email-backpressure', subject: 'retry me' });
  const signature = `sha256=${createHmac('sha256', hmacSecret).update(`${timestamp}.${body}`).digest('hex')}`;
  let dispatchCalls = 0;
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'test-bridge-secret',
    CF_HMAC_SECRET: hmacSecret,
    BRIDGE_STATE: { getByName: () => ({ dispatchEvent: async id => {
      dispatchCalls += 1;
      if (dispatchCalls === 1) return { queue_full: true, queue_depth: 50, retry_after_sec: 30 };
      if (dispatchCalls === 2) return { status: 'queued', idempotency_key: id };
      return { deduplicated: true, status: 'queued', idempotency_key: id };
    } }) },
  };
  const send = () => handleIngress(new Request('https://example.test/webhooks/email', {
    method: 'POST', body, headers: { 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signature },
  }), env);

  const full = await send();
  assert.equal(full.status, 429);
  assert.equal(full.headers.get('retry-after'), '30');
  assert.equal((await full.json()).error, 'queue_full');
  assert.equal((await send()).status, 200);
  assert.equal((await (await send()).json()).deduped, true);
  assert.equal(dispatchCalls, 3);
});

test('Slack webhook returns retryable backpressure and does not persist a text event before enqueue', async () => {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const payload = { ...event, event_id: 'EvSlackBackpressure', event: { ...event.event, ts: `${timestamp}.001`, text: 'please retry' } };
  const body = JSON.stringify(payload);
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  let dispatchCalls = 0;
  const env = {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: { getByName: () => ({
      recordSlackEvent: async () => assert.fail('text event must be persisted atomically with dispatch'),
      dispatchEvent: async id => {
        dispatchCalls += 1;
        if (dispatchCalls === 1) return { queue_full: true, queue_depth: 50, retry_after_sec: 30 };
        if (dispatchCalls === 2) return { status: 'queued', idempotency_key: id };
        return { deduplicated: true, status: 'queued', idempotency_key: id };
      },
    }) },
  };
  const send = () => handleIngress(new Request('https://example.test/webhooks/slack', {
    method: 'POST', body, headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature },
  }), env);

  const full = await send();
  assert.equal(full.status, 429);
  assert.equal(full.headers.get('retry-after'), '30');
  assert.equal((await full.json()).error, 'queue_full');
  assert.equal((await send()).status, 200);
  assert.equal((await send()).status, 200);
  assert.equal(dispatchCalls, 3);
});

test('inbox normalizes /ops mode, enforces 32 KiB limit, and /status redacts email telemetry publicly', async () => {
  const { createHmac } = await import('node:crypto');
  const secretValue = 'test-bridge-secret';
  const hmacSecret = 'test-independent-hmac-secret';
  const ts = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ idempotency_key: 'ops-1', task: '/ops restart check' });
  const sig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${body}`).digest('hex')}`;
  const env = {
    CF_WEBHOOK_SHARED_SECRET: secretValue,
    CF_HMAC_SECRET: hmacSecret,
    BRIDGE_STATE: {
      getByName: () => ({
        status: async () => ({ control_mode: 'RUNNING', jobs: { queued: 1 }, dead_letter: 0, email: [{ provider: 'gmail', cooldown_until: 999 }], circuit_breakers: [] }),
        dispatchEvent: async (id, _src, _p, decision) => ({ deduplicated: false, idempotency_key: id, status: 'queued', decision }),
        jobStatus: async id => ({ idempotency_key: id, status: 'queued' }),
      }),
    },
  };
  const inboxRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body, headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
  }), env);
  assert.equal(inboxRes.status, 200);
  const inboxJson = await inboxRes.json();
  assert.equal(inboxJson.idempotency_key, 'ops-1');
  assert.equal(inboxJson.decision.mode, 'router');

  const bigRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body: 'x'.repeat(32769), headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
  }), env);
  assert.equal(bigRes.status, 413);

  const pubStatus = await (await handleIngress(new Request('https://example.test/status'), env)).json();
  assert.equal(pubStatus.email, undefined);
  const authStatus = await (await handleIngress(new Request('https://example.test/status', { headers: { authorization: `Bearer ${secretValue}` } }), env)).json();
  assert.equal(authStatus.email[0].provider, 'gmail');

  const a2aRes = await handleIngress(new Request('https://example.test/a2a', {
    method: 'POST',
    headers: { authorization: `Bearer ${secretValue}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/send', params: { id: 'a2a-1', task: 'hello' } }),
  }), env);
  assert.equal(a2aRes.status, 200);
  assert.equal((await a2aRes.json()).result.id, 'a2a-1');

  const notionUnconfigured = await handleIngress(new Request('https://example.test/webhooks/notion', {
    method: 'POST', body: JSON.stringify({ verification_token: 'secret-probe' }),
  }), env);
  assert.equal(notionUnconfigured.status, 503);

  const badModeBody = JSON.stringify({ idempotency_key: 'bad-mode-1', task: 'run', mode: 'bogus-mode' });
  const badModeSig = `sha256=${createHmac('sha256', hmacSecret).update(`${ts}.${badModeBody}`).digest('hex')}`;
  const badModeRes = await handleIngress(new Request('https://example.test/inbox', {
    method: 'POST', body: badModeBody, headers: { 'x-bridge-timestamp': ts, 'x-bridge-signature': badModeSig },
  }), env);
  assert.equal(badModeRes.status, 400);

  const slackDispatched = [];
  const slackTs = String(Math.floor(Date.now() / 1000));
  const slackBody = JSON.stringify({
    type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'EvWebhook1',
    event: { channel: 'C1', type: 'message', user: 'U1', ts: `${slackTs}.001`, text: '/research catalysts' },
  });
  const slackSig = `v0=${createHmac('sha256', secret).update(`v0:${slackTs}:${slackBody}`).digest('hex')}`;
  const slackRes = await handleIngress(new Request('https://example.test/webhooks/slack', {
    method: 'POST', body: slackBody, headers: { 'x-slack-request-timestamp': slackTs, 'x-slack-signature': slackSig },
  }), {
    SLACK_SIGNING_SECRET: secret, SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1',
    BRIDGE_STATE: {
      getByName: () => ({
        recordSlackEvent: async () => true,
        dispatchEvent: async (id, source, payload, decision) => { slackDispatched.push({ id, source, payload, decision }); return { deduplicated: false, status: 'queued' }; },
      }),
    },
  });
  assert.equal(slackRes.status, 200);
  assert.equal(slackDispatched.length, 1);
  assert.equal(slackDispatched[0].decision.mode, 'parallel-research');
});

test('email HMAC endpoints fail closed if the independent key is missing or equals the daemon bearer', async () => {
  const body = JSON.stringify({ idempotency_key: 'hmac-config-check', task: 'safe probe' });
  for (const env of [
    { CF_WEBHOOK_SHARED_SECRET: 'daemon-only' },
    { CF_WEBHOOK_SHARED_SECRET: 'same-secret', CF_HMAC_SECRET: 'same-secret' },
  ]) {
    const res = await handleIngress(new Request('https://example.test/inbox', { method: 'POST', body }), {
      ...env,
      BRIDGE_STATE: { getByName: () => ({}) },
    });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'auth_misconfigured' });
  }
});
