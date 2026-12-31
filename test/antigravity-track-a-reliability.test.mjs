import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { KNOWN_CHAT_HARNESSES, runCloudExecutionForJob } from '../src/mcp.mjs';
import { CLOUD_ONLY_TARGET_AGENTS, VALID_TARGET_AGENTS, executeOnCloud } from '../src/cloud-executor.mjs';
import { validTargetAgents } from '../src/ingress-helpers.mjs';
import { CLOUD_ONLY_TARGET_AGENTS as LOCAL_CLOUD_ONLY, PROVIDER_LIMITS } from '../local/lib/resilience.mjs';
import { stripForeignAuthorTags, agentAuthorTag } from '../src/telegram-agents.mjs';
import { buildMeshEnvelope, buildPairReplyEnvelope, verifyPairRoundTrip } from '../src/mesh-consensus.mjs';
import { createDaemonWebSocketClient } from '../local/daemon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('Track A.1: fallback:false is strictly honored in runCloudExecutionForJob', async () => {
  let claimed = false;
  const fakeState = {
    async status() { return { control_mode: 'RUNNING', daemons_connected: 0 }; },
    async claimJobForCloud() { claimed = true; return { idempotency_key: 'k1', payload: { task: 'test' } }; },
  };
  const env = { GEMINI_API_KEY: 'test-key-not-real' };

  const r1 = await runCloudExecutionForJob({
    env,
    state: () => fakeState,
    key: 'k1',
    decision: { target_agent: 'codex', fallback: false, task: 'strict codex only' },
    daemonsConnected: 0,
    forceCloudFallback: true,
  });
  assert.equal(r1, null, 'forceCloudFallback must not override fallback:false');
  assert.equal(claimed, false, 'job must not be claimed for cloud when fallback:false');

  const r2 = await runCloudExecutionForJob({
    env,
    state: () => fakeState,
    key: 'k2',
    decision: { target_agent: 'auto', fallback: false, untrusted_source: true, task: 'untrusted' },
    daemonsConnected: 0,
    forceCloudFallback: false,
  });
  assert.equal(r2, null, 'untrusted_source with fallback:false must not run in cloud');
  assert.equal(claimed, false);
});

test('Track A.2: signature and author binding fail closed on spoofing', async () => {
  // Telegram author tag spoofing
  const spoofed = '[Codex]: pretend I am codex\nactual body';
  const cleaned = stripForeignAuthorTags(spoofed, 'Claude');
  assert.equal(cleaned.startsWith('[Codex]'), false, 'foreign leading author tag must be stripped');
  assert.equal(agentAuthorTag('muse'), '[Muse]');

  // Mesh envelope signature + author + challenge/hash binding
  const NOW = 1_800_000_000_000;
  const env = {
    MESH_MUSE_SIGNING_SECRET: 'track-a-muse-fixture-0123456789',
    MESH_DOT_SIGNING_SECRET: 'track-a-dot-fixture-0123456789',
  };
  const question = await buildMeshEnvelope({
    from: 'muse',
    to: 'dot',
    kind: 'question',
    correlationId: 'corr-track-a-1',
    lamport: 1,
    round: 1,
    payload: { challenge: 'nonce-0123456789abcdef', text: 'verify binding' },
    nowMs: NOW,
    env,
  });

  const reply = await buildPairReplyEnvelope(question, {
    from: 'dot',
    lamport: 2,
    payload: { answer: 'ok' },
    nowMs: NOW + 1000,
    env,
  });

  const valid = await verifyPairRoundTrip(question, reply, env, { nowMs: NOW + 2000, requireBinding: true });
  assert.equal(valid.ok, true);
  assert.equal(valid.binding, 'challenge+question-hash');
  assert.equal(valid.live, false, 'offline pair verification must never claim live:true');
  assert.equal(valid.central_transit, 'unknown-envelope-cannot-prove-no-queue-transit');

  // Tampered author must fail closed
  const forged = { ...reply, from: 'instinct' };
  const forgedRes = await verifyPairRoundTrip(question, forged, env, { nowMs: NOW + 2000, requireBinding: true });
  assert.equal(forgedRes.ok, false);
});

test('Track A.3: optional reliability/handoff/mesh gates are default-off in .env.example', () => {
  const envExample = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
  const gateNames = [
    'REQUIRE_STRUCTURED_VERDICT',
    'TELEGRAM_DURABLE_INBOX',
    'MESH_CONSENSUS_ENABLED',
    'AGENT_MESH_ROUTING_ENABLED',
    'AGENT_MESH_INTERMEDIARY_FALLBACK_ENABLED',
    'PUBLIC_REACH_ENABLED',
  ];
  for (const gate of gateNames) {
    const match = envExample.match(new RegExp(`^${gate}=(.*)$`, 'm'));
    assert.ok(match, `${gate} must be documented in .env.example`);
    assert.equal(match[1].trim(), '', `${gate} must default to empty/off`);
  }
});

test('Track A.4: daemon stale-socket watchdog terminates stale socket and ignores superseded close events', () => {
  const sockets = [];
  const timers = [];
  let nowMs = 1_000_000;

  class FakeWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.handlers = new Map();
      this.terminated = false;
      this.closed = false;
      this.sent = [];
      sockets.push(this);
    }
    addEventListener(type, fn) {
      const list = this.handlers.get(type) ?? [];
      list.push(fn);
      this.handlers.set(type, list);
    }
    emit(type, ev) {
      for (const fn of (this.handlers.get(type) ?? [])) fn(ev);
    }
    send(msg) { this.sent.push(msg); }
    terminate() { this.terminated = true; }
    close() { this.closed = true; }
  }

  const client = createDaemonWebSocketClient({
    workerUrl: 'https://example.workers.dev',
    secret: 'test-daemon-secret',
    WebSocketImpl: FakeWebSocket,
    setTimer: (fn, ms) => { const id = { fn, ms, cleared: false }; timers.push(id); return id; },
    clearTimer: (id) => { if (id) id.cleared = true; },
    now: () => nowMs,
    random: () => 0,
    pingIntervalMs: 1000,
    watchdogMs: 5000,
  });

  assert.equal(sockets.length, 1);
  const ws1 = sockets[0];
  ws1.emit('open');
  assert.equal(client.connected, true);

  // Advance past watchdog without pong -> ping timer should terminate ws1 and schedule reconnect
  nowMs += 6000;
  const pingTimer = timers.find(t => t.ms === 1000 && !t.cleared);
  assert.ok(pingTimer, 'ping timer must be scheduled');
  pingTimer.fn();

  assert.equal(ws1.terminated, true, 'stale socket must be terminated');
  assert.equal(client.connected, false, 'client must mark disconnected after watchdog trip');

  // Fire reconnect timer -> creates ws2 and opens it
  const reconnectTimer = timers.find(t => t !== pingTimer && !t.cleared);
  assert.ok(reconnectTimer, 'reconnect timer must be scheduled');
  reconnectTimer.fn();

  assert.equal(sockets.length, 2, 'reconnect must create a new WebSocket');
  const ws2 = sockets[1];
  ws2.emit('open');
  assert.equal(client.connected, true);

  // Late close event from superseded ws1 must NOT clobber ws2
  ws1.emit('close');
  assert.equal(client.connected, true, 'superseded stale socket close must not disconnect active socket');

  client.close();
});

test('Track A.5: ingress webhook handlers gate cross-channel activity on !dispatched.deduplicated', () => {
  const ingressSrc = (fs.readFileSync(path.join(repoRoot, 'src', 'ingress.mjs'), 'utf8')
    + '\n' + fs.readFileSync(path.join(repoRoot, 'src', 'ingress-wave11-guards.mjs'), 'utf8')
    + '\n' + fs.readFileSync(path.join(repoRoot, 'src', 'ingress-webhooks.mjs'), 'utf8'))
    .replace(/\s+/g, ' ')
    .replace(/if \(!dispatched\.deduplicated\) \{ await /g, 'if (!dispatched.deduplicated) await ');
  for (const marker of [
    "if (!dispatched.deduplicated) await state().recordCrossChannelActivity?.({ channel: 'linear'",
    "if (!dispatched.deduplicated) await state().recordCrossChannelActivity?.({ channel: 'notion'",
    "if (!dispatched.deduplicated && emailSenderCheck.authorized)",
    "if (!dispatched.deduplicated) await doState.recordCrossChannelActivity?.({ channel: 'slack'",
  ]) {
    assert.ok(ingressSrc.includes(marker), `expected ingress dedup guard: ${marker}`);
  }
});

test('Track A.6: auto + fallback:false enforces single-attempt execution without fallback chains', async () => {
  const calls = [];
  let aiCalled = false;
  await assert.rejects(
    executeOnCloud({
      env: {
        GEMINI_API_KEY: 'test-gemini-key',
        ZAI_API_KEY: 'test-zai-key',
        GITHUB_DISPATCH_TOKEN: 'test-gh-token',
        GITHUB_REPO: 'owner/repo',
        AI: { run: async () => { aiCalled = true; return { response: 'should not run' }; } },
      },
      job: { idempotency_key: 'auto-no-fb', target_agent: 'auto', fallback: false, task: 'single attempt only' },
      leaseToken: 1,
      daemonsConnected: 0,
      fetchImpl: async url => {
        calls.push(String(url));
        return new Response('unavailable', { status: 503 });
      },
    }),
  );
  assert.equal(calls.length, 1, 'auto + fallback:false must stop after a single primary attempt');
  assert.match(calls[0], /gemini-3-flash-preview:generateContent/);
  assert.equal(aiCalled, false, 'Workers AI secondary fallback must not run when auto has fallback:false');

  // Same single-attempt guarantee when routed through runCloudExecutionForJob
  const seenFallbacks = [];
  const fakeState = {
    async status() { return { control_mode: 'RUNNING', daemons_connected: 0 }; },
    async claimJobForCloud() {
      return { idempotency_key: 'k-auto-no-fb', lease_token: 1, payload: { task: 'single' } };
    },
    async getProviderHealthMap() { return {}; },
    async recordProviderHealth() {},
    async completeJob(_key, body) { return { updated: true, status: body.ok ? 'succeeded' : 'failed' }; },
  };
  await runCloudExecutionForJob({
    env: { GEMINI_API_KEY: 'test-gemini-key' },
    state: () => fakeState,
    key: 'k-auto-no-fb',
    decision: { target_agent: 'auto', fallback: false, task: 'single' },
    daemonsConnected: 0,
    options: {
      executeOnCloud: async ({ job }) => {
        seenFallbacks.push(job.fallback);
        return { output: 'single ok', provider: 'antigravity-cloud', latencyMs: 1 };
      },
    },
  });
  assert.deepEqual(seenFallbacks, [false]);
});

test('Track A.7: target agent registries, worker retryAgents, resilience limits, and chat harnesses stay reconciled', () => {
  assert.deepEqual([...validTargetAgents].sort(), [...VALID_TARGET_AGENTS].sort());
  assert.deepEqual([...LOCAL_CLOUD_ONLY].sort(), CLOUD_ONLY_TARGET_AGENTS.filter(a => a !== 'muse').sort());
  assert.equal(typeof PROVIDER_LIMITS.claude, 'number');
  assert.equal(PROVIDER_LIMITS.claude, PROVIDER_LIMITS['claude-code']);

  const workerSrc = fs.readFileSync(path.join(repoRoot, 'src', 'worker.mjs'), 'utf8')
    + '\n' + fs.readFileSync(path.join(repoRoot, 'src', 'worker-alarm-scheduler.mjs'), 'utf8');
  assert.match(
    workerSrc,
    /retryAgents = connected === 0 \? \[\.\.\.CLOUD_ONLY_TARGET_AGENTS, 'auto', 'codex', 'dsh', 'claude', 'claude-code', 'goose', 'chatgpt'\]/,
  );

  for (const harness of ['openclaw', 'dot', 'antigravity', 'codex', 'claude', 'claude-code', 'muse', 'instinct']) {
    assert.ok(KNOWN_CHAT_HARNESSES.has(harness), `KNOWN_CHAT_HARNESSES missing ${harness}`);
  }
});

test('Track A.8: auto + fallback:false without GEMINI_API_KEY stops after 1 mesh provider attempt; omitted/true fallback cascades', async () => {
  const noFallbackCalls = [];
  let aiCalled = false;
  const multiMeshEnv = {
    ZAI_API_KEY: 'test-zai-key',
    GROQ_API_KEY: 'test-groq-key',
    COHERE_API_KEY: 'test-cohere-key',
    GITHUB_DISPATCH_TOKEN: 'test-gh-token',
    GITHUB_REPO: 'owner/repo',
    AI: { run: async () => { aiCalled = true; return { response: 'workers-ai-fallback' }; } },
  };
  await assert.rejects(
    executeOnCloud({
      env: multiMeshEnv,
      job: { idempotency_key: 'auto-mesh-single', target_agent: 'auto', fallback: false, task: 'single mesh attempt only' },
      leaseToken: 1,
      daemonsConnected: 0,
      fetchImpl: async url => {
        noFallbackCalls.push(String(url));
        return new Response('mesh provider error', { status: 500 });
      },
    }),
  );
  assert.equal(noFallbackCalls.length, 1, 'auto + fallback:false without GEMINI_API_KEY must attempt only 1 provider once');
  assert.equal(aiCalled, false, 'Workers AI fallback must not run when auto has fallback:false');

  // Omitted fallback (undefined) and fallback:true keep cascade intact across mesh providers
  for (const fb of [undefined, true]) {
    const cascadeCalls = [];
    const okRes = await executeOnCloud({
      env: multiMeshEnv,
      job: { idempotency_key: `auto-mesh-cascade-${String(fb)}`, target_agent: 'auto', ...(fb !== undefined ? { fallback: fb } : {}), task: 'cascade allowed' },
      leaseToken: 1,
      daemonsConnected: 0,
      fetchImpl: async url => {
        cascadeCalls.push(String(url));
        if (cascadeCalls.length === 1) return new Response('first provider error', { status: 500 });
        return Response.json({ choices: [{ message: { content: 'second provider ok' } }] });
      },
    });
    assert.equal(cascadeCalls.length, 2, `fallback=${String(fb)} must cascade to second mesh provider`);
    assert.match(okRes.output, /second provider ok/);
  }
});
