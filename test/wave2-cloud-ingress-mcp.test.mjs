import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import {
  CLOUD_ONLY_TARGET_AGENTS,
  VALID_TARGET_AGENTS,
  executeOnCloud,
  isCloudEligible,
} from '../src/cloud-executor.mjs';
import { handleIngress } from '../src/ingress.mjs';
import { handleMcpRequest, runCloudExecutionForJob } from '../src/mcp.mjs';
import { LIFE_CATEGORIES, renderClientAnalyticsReport } from '../src/client-intelligence.mjs';

const DAEMON_SECRET = 'wave2-daemon-secret';
const HMAC_SECRET = 'wave2-hmac-secret';

function hmacHeaders(rawBody, secret = HMAC_SECRET) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex')}`;
  return { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig };
}

function createStoppedState(overrides = {}) {
  const dispatches = [];
  const stateObj = {
    status: async () => ({ control_mode: 'STOPPED', daemons_connected: 0 }),
    dispatchEvent: async (id, source, payload, decision, opts) => {
      dispatches.push({ id, source, payload, decision, opts });
      return {
        status: 'queued',
        deduplicated: false,
        control_mode: 'STOPPED',
        daemons_connected: 0,
      };
    },
    recordCrossChannelActivity: async () => {},
    ...overrides,
  };
  return { dispatches, stateObj };
}

// ---------------------------------------------------------------------------
// 1. Shared CLOUD_ONLY_TARGET_AGENTS (P2 #22)
// ---------------------------------------------------------------------------

test('P2 #22: every agent in CLOUD_ONLY_TARGET_AGENTS is accepted by /inbox and bridge_dispatch', async () => {
  for (const required of ['ovhcloud', 'llm7', 'kilo', 'muse', 'workers-ai', 'gemini', 'llm-mesh']) {
    assert.ok(CLOUD_ONLY_TARGET_AGENTS.includes(required), `missing ${required} in CLOUD_ONLY_TARGET_AGENTS`);
    assert.ok(VALID_TARGET_AGENTS.includes(required), `missing ${required} in VALID_TARGET_AGENTS`);
  }

  const { dispatches, stateObj } = createStoppedState();
  const env = {
    CF_WEBHOOK_SHARED_SECRET: DAEMON_SECRET,
    CF_HMAC_SECRET: HMAC_SECRET,
    MUSE_ENABLED: '1',
    INSTINCT_ENABLED: '1',
    DOT_ENABLED: '1',
    BRIDGE_STATE: { getByName: () => stateObj },
  };

  for (const agent of CLOUD_ONLY_TARGET_AGENTS) {
    const inboxBody = JSON.stringify({
      idempotency_key: `inbox-${agent}`,
      task: `Run task via ${agent}`,
      target_agent: agent,
    });
    const inboxRes = await handleIngress(
      new Request('https://bridge.test/inbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...hmacHeaders(inboxBody) },
        body: inboxBody,
      }),
      env,
    );
    assert.equal(inboxRes.status, 200, `/inbox should accept ${agent}`);
    const inboxJson = await inboxRes.json();
    assert.equal(inboxJson.decision.target_agent, agent);

    const mcpRes = await handleMcpRequest({
      request: new Request('https://bridge.test/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${DAEMON_SECRET}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `mcp-${agent}`,
          method: 'tools/call',
          params: {
            name: 'bridge_dispatch',
            arguments: {
              idempotency_key: `mcp-${agent}`,
              task: `Run MCP task via ${agent}`,
              target_agent: agent,
            },
          },
        }),
      }),
      env,
      state: () => stateObj,
      readJsonBounded: async req => ({ ok: true, data: await req.json() }),
      validateTaskSize: () => {},
      resolveValidMode: m => m || 'router',
      extractCommandPrefix: () => null,
      validateReplyTarget: r => r ?? null,
      validateTargetAgent: a => a ?? null,
    });
    assert.equal(mcpRes.status, 200, `bridge_dispatch should accept ${agent}`);
    const mcpJson = await mcpRes.json();
    assert.equal(mcpJson.result.isError, false, `bridge_dispatch should not return error for ${agent}`);
  }

  assert.equal(dispatches.length, CLOUD_ONLY_TARGET_AGENTS.length * 2);

  // Unknown agent is still rejected on /inbox
  const badBody = JSON.stringify({ idempotency_key: 'bad-agent', task: 'hi', target_agent: 'unknown-xyz' });
  const badInbox = await handleIngress(
    new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(badBody) },
      body: badBody,
    }),
    env,
  );
  assert.equal(badInbox.status, 400);

  // Unknown agent is rejected via /mcp (using real validateTargetAgent wired by handleIngress)
  const badMcp = await handleIngress(
    new Request('https://bridge.test/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${DAEMON_SECRET}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 'bad-mcp',
        method: 'tools/call',
        params: {
          name: 'bridge_dispatch',
          arguments: { idempotency_key: 'bad-mcp', task: 'hi', target_agent: 'unknown-xyz' },
        },
      }),
    }),
    env,
  );
  assert.equal(badMcp.status, 200);
  const badMcpJson = await badMcp.json();
  assert.equal(badMcpJson.result.isError, true);
  assert.match(badMcpJson.result.content[0].text, /Invalid target_agent/);
});

// ---------------------------------------------------------------------------
// 2. src/cloud-executor.mjs (P1 #5, #6, #13 & P2 #20)
// ---------------------------------------------------------------------------

test('P1 #5: enriched userContext is preserved and forwarded into all laptop-off fallback branches', async () => {
  const userContext = {
    preferred_name: 'Nadia',
    interests: ['thermodynamics (Science & Engineering)', 'distillation'],
    memory_notes: ['Prefers SI units and concise bullet points.'],
    recent_turns: [
      { role: 'user', content: 'Previous question about tray efficiency' },
      { role: 'assistant', content: 'Previous answer about Murphree efficiency' },
    ],
  };

  function assertContextInMessages(messages, label) {
    assert.ok(Array.isArray(messages) && messages.length >= 4, `${label}: expected enriched messages array`);
    const joined = messages.map(m => `${m.role}:${m.content}`).join('\n');
    assert.match(joined, /Preferred name: Nadia/, `${label}: missing preferred_name`);
    assert.match(joined, /Interests: thermodynamics/, `${label}: missing interests`);
    assert.match(joined, /Relevant memory: Prefers SI units/, `${label}: missing memory_notes`);
    assert.match(joined, /Previous question about tray efficiency/, `${label}: missing recent user turn`);
    assert.match(joined, /Previous answer about Murphree efficiency/, `${label}: missing recent assistant turn`);
  }

  function assertContextInPrompt(prompt, label) {
    assert.match(prompt, /Preferred name: Nadia/, `${label}: missing preferred_name`);
    assert.match(prompt, /Interests: thermodynamics/, `${label}: missing interests`);
    assert.match(prompt, /Relevant memory: Prefers SI units/, `${label}: missing memory_notes`);
    assert.match(prompt, /Previous question about tray efficiency/, `${label}: missing recent user turn`);
    assert.match(prompt, /Previous answer about Murphree efficiency/, `${label}: missing recent assistant turn`);
  }

  // 2a. dsh & claude-code mesh + Gemini + Workers AI fallbacks
  for (const agent of ['dsh', 'claude-code']) {
    let seenMeshMessages = null;
    const meshRes = await executeOnCloud({
      env: { ZAI_API_KEY: 'test-zai-key' },
      job: { idempotency_key: `${agent}-mesh`, target_agent: agent, task: 'Summarize column sizing', userContext },
      daemonsConnected: 0,
      fetchImpl: async (_url, init) => {
        seenMeshMessages = JSON.parse(init.body).messages;
        return Response.json({ choices: [{ message: { content: 'MESH_OK' } }] });
      },
    });
    assert.match(meshRes.output, /MESH_OK/);
    assertContextInMessages(seenMeshMessages, `${agent}-mesh`);

    let seenGeminiPrompt = '';
    const geminiRes = await executeOnCloud({
      env: { GEMINI_API_KEY: 'test-gemini-key' },
      job: { idempotency_key: `${agent}-gem`, target_agent: agent, task: 'Summarize column sizing', userContext },
      daemonsConnected: 0,
      fetchImpl: async (_url, init) => {
        seenGeminiPrompt = JSON.parse(init.body).contents[0].parts[0].text;
        return Response.json({ candidates: [{ content: { parts: [{ text: 'GEMINI_OK' }] } }] });
      },
    });
    assert.match(geminiRes.output, /GEMINI_OK/);
    assertContextInPrompt(seenGeminiPrompt, `${agent}-gemini`);
  }

  // 2b. goose offline Gemini fallback
  let gooseGeminiPrompt = '';
  const gooseRes = await executeOnCloud({
    env: { GEMINI_API_KEY: 'test-gemini-key' },
    job: { idempotency_key: 'goose-ctx', target_agent: 'goose', task: 'Check reflux ratio', userContext },
    daemonsConnected: 0,
    fetchImpl: async (_url, init) => {
      gooseGeminiPrompt = JSON.parse(init.body).contents[0].parts[0].text;
      return Response.json({ candidates: [{ content: { parts: [{ text: 'GOOSE_GEMINI_OK' }] } }] });
    },
  });
  assert.match(gooseRes.output, /GOOSE_GEMINI_OK/);
  assertContextInPrompt(gooseGeminiPrompt, 'goose-gemini');

  // 2c. codex, auto, chatgpt offline Gemini + mesh fallbacks
  for (const agent of ['codex', 'auto', 'chatgpt']) {
    let promptSeen = '';
    const resGem = await executeOnCloud({
      env: { GEMINI_API_KEY: 'test-gemini-key' },
      job: { idempotency_key: `${agent}-gem-ctx`, target_agent: agent, task: 'Analyze stage efficiency', userContext },
      daemonsConnected: 0,
      fetchImpl: async (_url, init) => {
        promptSeen = JSON.parse(init.body).contents[0].parts[0].text;
        return Response.json({ candidates: [{ content: { parts: [{ text: 'OFFLINE_GEM_OK' }] } }] });
      },
    });
    assert.match(resGem.output, /OFFLINE_GEM_OK/);
    assertContextInPrompt(promptSeen, `${agent}-gemini`);

    let meshMessagesSeen = null;
    const resMesh = await executeOnCloud({
      env: { ZAI_API_KEY: 'test-zai-key' },
      job: { idempotency_key: `${agent}-mesh-ctx`, target_agent: agent, task: 'Analyze stage efficiency', userContext },
      daemonsConnected: 0,
      fetchImpl: async (_url, init) => {
        meshMessagesSeen = JSON.parse(init.body).messages;
        return Response.json({ choices: [{ message: { content: 'OFFLINE_MESH_OK' } }] });
      },
    });
    assert.match(resMesh.output, /OFFLINE_MESH_OK/);
    assertContextInMessages(meshMessagesSeen, `${agent}-mesh`);
  }

  // 2d. llm-mesh target
  let llmMeshMessages = null;
  const llmMeshRes = await executeOnCloud({
    env: { ZAI_API_KEY: 'test-zai-key' },
    job: { idempotency_key: 'llm-mesh-ctx', target_agent: 'llm-mesh', task: 'Run via mesh', userContext },
    daemonsConnected: 0,
    fetchImpl: async (_url, init) => {
      llmMeshMessages = JSON.parse(init.body).messages;
      return Response.json({ choices: [{ message: { content: 'LLM_MESH_OK' } }] });
    },
  });
  assert.equal(llmMeshRes.output, 'LLM_MESH_OK');
  assertContextInMessages(llmMeshMessages, 'llm-mesh');

  // 2e. MESH_PROVIDER_CONFIGS secondary fallback preserves enriched messages
  let primaryCalled = false;
  let secondaryMessages = null;
  const secondaryRes = await executeOnCloud({
    env: { ZAI_API_KEY: 'test-zai-key', GROQ_API_KEY: 'test-groq-key' },
    job: { idempotency_key: 'mesh-secondary-ctx', target_agent: 'zai', fallback: true, task: 'Compute Cp/Cv', userContext },
    daemonsConnected: 0,
    fetchImpl: async (url, init) => {
      const host = new URL(url).hostname;
      if (host === 'api.z.ai') {
        primaryCalled = true;
        return new Response('zai unavailable', { status: 400 });
      }
      if (host === 'api.groq.com') {
        secondaryMessages = JSON.parse(init.body).messages;
        return Response.json({ choices: [{ message: { content: 'GROQ_SECONDARY_OK' } }] });
      }
      throw new Error(`Unexpected host: ${host}`);
    },
  });
  assert.equal(primaryCalled, true);
  assert.equal(secondaryRes.provider, 'groq');
  assert.equal(secondaryRes.output, 'GROQ_SECONDARY_OK');
  assertContextInMessages(secondaryMessages, 'mesh-secondary-fallback');
});

test('P1 #6: isCloudEligible and executeOnCloud handle chatgpt consistently with offline local agents even when fallback=false', async () => {
  assert.equal(
    isCloudEligible({ targetAgent: 'chatgpt', daemonsConnected: 0, env: { GEMINI_API_KEY: 'k' }, fallback: false }),
    true,
  );
  assert.equal(
    isCloudEligible({ targetAgent: 'codex', daemonsConnected: 0, env: { GEMINI_API_KEY: 'k' }, fallback: false }),
    true,
  );
  assert.equal(
    isCloudEligible({ targetAgent: 'chatgpt', daemonsConnected: 1, env: { GEMINI_API_KEY: 'k' }, fallback: true }),
    false,
  );
  assert.equal(
    isCloudEligible({ targetAgent: 'chatgpt', daemonsConnected: 0, env: {}, fallback: true }),
    false,
  );

  const onlineResult = await executeOnCloud({
    env: { GEMINI_API_KEY: 'test-gemini-key' },
    job: { idempotency_key: 'cg-online', target_agent: 'chatgpt', task: 'Stay local' },
    daemonsConnected: 1,
    fetchImpl: async () => assert.fail('must not call cloud when daemon connected'),
  });
  assert.equal(onlineResult, null);

  const offlineResult = await executeOnCloud({
    env: { GEMINI_API_KEY: 'test-gemini-key' },
    job: { idempotency_key: 'cg-offline', target_agent: 'chatgpt', fallback: false, task: 'Answer offline' },
    daemonsConnected: 0,
    fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ text: 'CHATGPT_OFFLINE_OK' }] } }] }),
  });
  assert.equal(offlineResult.provider, 'antigravity-cloud');
  assert.match(offlineResult.output, /CHATGPT_OFFLINE_OK/);
});

test('P1 #13: auto with daemonsConnected=0, GitHub dispatch config, and leaseToken>=1 reaches dispatchGitHubCloudRunner when Gemini and mesh fail', async () => {
  const attemptedHosts = [];
  const env = {
    GEMINI_API_KEY: 'test-gemini-key',
    ZAI_API_KEY: 'test-zai-key',
    GITHUB_DISPATCH_TOKEN: 'fixture-gh-dispatch-token-001',
    GITHUB_REPO: 'owner/repo',
  };
  const failingFetch = async url => {
    attemptedHosts.push(new URL(url).hostname);
    return new Response('unavailable', { status: 400 });
  };

  // Without a positive leaseToken, execution throws at the Gemini/mesh branch and never reaches dispatchGitHubCloudRunner
  await assert.rejects(
    executeOnCloud({
      env,
      job: { idempotency_key: 'auto-no-lease', target_agent: 'auto', task: 'Run offline auto' },
      leaseToken: 0,
      daemonsConnected: 0,
      fetchImpl: failingFetch,
    }),
    err => {
      assert.match(err.message, /Local auto runtime was offline; Antigravity Cloud and Gemini fallbacks failed/);
      assert.equal(attemptedHosts.includes('api.github.com'), false);
      return true;
    },
  );
  assert.ok(attemptedHosts.includes('generativelanguage.googleapis.com'));
  assert.ok(attemptedHosts.includes('api.z.ai'));

  // With leaseToken >= 1, execution falls through to dispatchGitHubCloudRunner with normalized target_agent: 'antigravity-runner'
  attemptedHosts.length = 0;
  let dispatchedPayload = null;
  const result = await executeOnCloud({
    env,
    job: { idempotency_key: 'auto-with-lease', target_agent: 'auto', task: 'Run offline auto' },
    leaseToken: 3,
    daemonsConnected: 0,
    fetchImpl: async (url, init) => {
      const host = new URL(url).hostname;
      attemptedHosts.push(host);
      if (host === 'api.github.com') {
        dispatchedPayload = JSON.parse(init.body);
        return new Response(null, { status: 204 });
      }
      return new Response('unavailable', { status: 400 });
    },
  });
  assert.ok(attemptedHosts.includes('generativelanguage.googleapis.com'));
  assert.ok(attemptedHosts.includes('api.z.ai'));
  assert.ok(attemptedHosts.includes('api.github.com'));
  assert.equal(result.asyncDispatched, true);
  assert.equal(result.provider, 'github-runner');
  assert.equal(dispatchedPayload?.client_payload?.target_agent, 'antigravity-runner');
  assert.equal(dispatchedPayload?.client_payload?.lease_token, 3);
});

test('P2 #20: chained error diagnostics surface root failures while redacting secrets', async () => {
  const secretGemini = 'fixture-gemini-secret-value-001';
  const secretGh = 'fixture-gh-dispatch-secret-001';
  const secretZai = 'fixture-zai-secret-value-001';

  await assert.rejects(
    executeOnCloud({
      env: {
        GEMINI_API_KEY: secretGemini,
        ZAI_API_KEY: secretZai,
        AI: { run: async () => { throw new Error(`workers boom token=${secretZai}`); } },
      },
      job: { idempotency_key: 'chained-dsh', target_agent: 'dsh', task: 'Fail all' },
      daemonsConnected: 0,
      fetchImpl: async url => {
        const host = new URL(url).hostname;
        if (host === 'api.z.ai') throw new Error(`zai socket error key=${secretZai}`);
        throw new Error(`gemini boom key=${secretGemini}`);
      },
    }),
    err => {
      assert.match(err.message, /zai socket error/i);
      assert.match(err.message, /gemini boom/i);
      assert.match(err.message, /workers boom/i);
      assert.equal(err.message.includes(secretGemini), false, 'GEMINI_API_KEY leaked');
      assert.equal(err.message.includes(secretZai), false, 'ZAI_API_KEY leaked');
      return true;
    },
  );

  await assert.rejects(
    executeOnCloud({
      env: {
        GITHUB_DISPATCH_TOKEN: secretGh,
        GITHUB_REPO: 'owner/repo',
        GEMINI_API_KEY: secretGemini,
      },
      job: { idempotency_key: 'chained-goose', target_agent: 'goose', task: 'Fail goose' },
      leaseToken: 1,
      daemonsConnected: 0,
      fetchImpl: async url => {
        const host = new URL(url).hostname;
        if (host === 'api.github.com') throw new Error(`gh err ${secretGh}`);
        throw new Error(`gem err ${secretGemini}`);
      },
    }),
    err => {
      assert.match(err.message, /Goose cloud dispatch failed/);
      assert.match(err.message, /gh err/);
      assert.match(err.message, /gem err/);
      assert.equal(err.message.includes(secretGh), false, 'GITHUB_DISPATCH_TOKEN leaked');
      assert.equal(err.message.includes(secretGemini), false, 'GEMINI_API_KEY leaked');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 3. src/ingress.mjs (P0 #3, P1 #10, Dot, P2 #16 & P0 #2)
// ---------------------------------------------------------------------------

test('P0 #3 & P1 #10: Telegram media download follows <=3 public HTTPS redirects, blocks private/HTTP & >3 hops, and enforces uniform 19.5MiB Bot-API cap', async () => {
  const originalFetch = globalThis.fetch;
  const fetchedUrls = [];
  const dispatched = [];

  const sendTelegramMediaUpdate = async (updateId, message, fetchHandler) => {
    fetchedUrls.length = 0;
    globalThis.fetch = async (url, init) => {
      const href = String(url);
      fetchedUrls.push(href);
      return fetchHandler(href, init);
    };
    const state = {
      recordTelegramUserActivity: async () => {},
      recordCrossChannelActivity: async () => {},
      dispatchEvent: async (_id, _source, payload) => {
        dispatched.push(payload);
        return { status: 'queued', control_mode: 'STOPPED' };
      },
    };
    const res = await handleIngress(
      new Request('https://bridge.test/webhooks/telegram', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': 'tg-secret',
        },
        body: JSON.stringify({ update_id: updateId, message }),
      }),
      {
        TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
        TELEGRAM_ALLOWED_CHAT_ID: '100',
        TELEGRAM_BOT_TOKEN: 'tg-bot-token',
        BRIDGE_STATE: { getByName: () => state },
      },
    );
    assert.equal(res.status, 200);
    return dispatched.at(-1);
  };

  try {
    // Valid <= 3 hop HTTPS redirect to public CDN
    const okPayload = await sendTelegramMediaUpdate(
      1001,
      { message_id: 1, chat: { id: 100 }, from: { id: 1 }, document: { file_id: 'doc-ok', file_name: 'note.txt', mime_type: 'text/plain' } },
      href => {
        if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/note.txt', file_size: 15 } });
        if (href.includes('/file/bot')) return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/hop1' } });
        if (href === 'https://cdn.telegram.org/hop1') return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/hop2' } });
        if (href === 'https://cdn.telegram.org/hop2') return new Response('DOC_REDIRECT_OK', { status: 200 });
        return new Response('unexpected', { status: 404 });
      },
    );
    assert.equal(okPayload.document_excerpt, 'DOC_REDIRECT_OK');

    // Reject redirect to http://127.0.0.1 and https://10.0.0.1 without fetching private target
    for (const [idx, privateTarget] of ['http://127.0.0.1/secret', 'https://10.0.0.1/internal'].entries()) {
      const blockedPayload = await sendTelegramMediaUpdate(
        1002 + idx,
        { message_id: 2 + idx, chat: { id: 100 }, from: { id: 1 }, document: { file_id: `doc-ssrf-${idx}`, file_name: 'a.txt', mime_type: 'text/plain' } },
        href => {
          if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/a.txt', file_size: 10 } });
          if (href.includes('/file/bot')) return new Response(null, { status: 302, headers: { location: privateTarget } });
          assert.fail(`SSRF redirect target should never be fetched: ${href}`);
        },
      );
      assert.equal(blockedPayload.document_excerpt, undefined);
      assert.equal(fetchedUrls.some(u => u.includes('127.0.0.1') || u.includes('10.0.0.1')), false);
    }

    // Reject > 3 redirect hops
    const tooManyHopsPayload = await sendTelegramMediaUpdate(
      1004,
      { message_id: 4, chat: { id: 100 }, from: { id: 1 }, document: { file_id: 'doc-4hops', file_name: 'b.txt', mime_type: 'text/plain' } },
      href => {
        if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/b.txt', file_size: 10 } });
        if (href.includes('/file/bot')) return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/h1' } });
        if (href.endsWith('/h1')) return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/h2' } });
        if (href.endsWith('/h2')) return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/h3' } });
        if (href.endsWith('/h3')) return new Response(null, { status: 302, headers: { location: 'https://cdn.telegram.org/h4' } });
        assert.fail(`4th redirect hop should not be followed: ${href}`);
      },
    );
    assert.equal(tooManyHopsPayload.document_excerpt, undefined);

    // 7 MiB file_size metadata accepted for document (cap 19.5 MiB)
    const doc7MbPayload = await sendTelegramMediaUpdate(
      1005,
      { message_id: 5, chat: { id: 100 }, from: { id: 1 }, document: { file_id: 'doc-7mb', file_name: 'big.txt', mime_type: 'text/plain' } },
      href => {
        if (href.includes('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/big.txt', file_size: 7 * 1024 * 1024 } });
        if (href.includes('/file/bot')) return new Response('DOC_7MB_ALLOWED', { status: 200 });
        return new Response('unexpected', { status: 404 });
      },
    );
    assert.equal(doc7MbPayload.document_excerpt, 'DOC_7MB_ALLOWED');

    // 100 MiB photo rejected before download (Bot API ceiling 20MB)
    const photo7MbPayload = await sendTelegramMediaUpdate(
      1006,
      { message_id: 6, chat: { id: 100 }, from: { id: 1 }, photo: [{ file_id: 'photo-100mb', file_size: 100 * 1024 * 1024 }] },
      href => {
        assert.fail(`Oversized photo download should have been rejected before fetching: ${href}`);
      },
    );
    assert.equal(photo7MbPayload.image_description, undefined);
    assert.equal(photo7MbPayload.media_unreadable_reason, 'oversized');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('/jobs/heartbeat and /jobs/complete forward lease_generation to state', async () => {
  let heartbeatCall = null;
  let completeCall = null;
  const env = {
    CF_WEBHOOK_SHARED_SECRET: DAEMON_SECRET,
    BRIDGE_STATE: {
      getByName: () => ({
        heartbeatJob: async (key, args) => {
          heartbeatCall = { key, args };
          return { ok: true, lease_expires_at: Date.now() + 60_000 };
        },
        completeJob: async (key, args) => {
          completeCall = { key, args };
          return { updated: true, status: 'succeeded', reply_target: null };
        },
      }),
    },
  };

  const hbRes = await handleIngress(
    new Request('https://bridge.test/jobs/heartbeat', {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ job_id: 'job-lease-gen', lease_token: 2, lease_generation: 7, extend_seconds: 120 }),
    }),
    env,
  );
  assert.equal(hbRes.status, 200);
  assert.deepEqual(heartbeatCall, {
    key: 'job-lease-gen',
    args: { lease_token: 2, extend_seconds: 120, lease_generation: 7 },
  });

  const compRes = await handleIngress(
    new Request('https://bridge.test/jobs/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        idempotency_key: 'job-lease-gen',
        ok: true,
        output: 'DONE',
        provider: 'codex',
        lease_token: 2,
        lease_generation: 7,
      }),
    }),
    env,
  );
  assert.equal(compRes.status, 200);
  assert.equal(completeCall.key, 'job-lease-gen');
  assert.equal(completeCall.args.lease_token, 2);
  assert.equal(completeCall.args.lease_generation, 7);
});

test('P2 #16: /webhooks/telegram awaits durable intake before returning 200 and returns 503 when durable store fails', async () => {
  let dispatchCompleted = false;
  let resolveDispatch;
  const dispatchGate = new Promise(resolve => { resolveDispatch = resolve; });
  const bgPromises = [];

  const envOk = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '100',
    BRIDGE_STATE: {
      getByName: () => ({
        recordTelegramUserActivity: async () => {},
        recordCrossChannelActivity: async () => {},
        dispatchEvent: async () => {
          await dispatchGate;
          dispatchCompleted = true;
          return { status: 'queued', control_mode: 'STOPPED' };
        },
      }),
    },
  };

  let settled = false;
  const pendingRes = handleIngress(
    new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: JSON.stringify({ update_id: 9001, message: { message_id: 11, chat: { id: 100 }, from: { id: 1 }, text: 'hello, run the durable intake check' } }),
    }),
    envOk,
    { waitUntil: p => bgPromises.push(p) },
  ).then(res => { settled = true; return res; });

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, '/webhooks/telegram must await durable intake even when ctx.waitUntil is present');
  assert.equal(dispatchCompleted, false);

  resolveDispatch();
  const okRes = await pendingRes;
  assert.equal(okRes.status, 200);
  assert.equal(dispatchCompleted, true);
  await Promise.allSettled(bgPromises);

  const envFail = {
    TELEGRAM_WEBHOOK_SECRET: 'tg-secret',
    TELEGRAM_ALLOWED_CHAT_ID: '100',
    BRIDGE_STATE: {
      getByName: () => ({
        recordTelegramUserActivity: async () => {},
        recordCrossChannelActivity: async () => {},
        dispatchEvent: async () => { throw new Error('DO storage down'); },
      }),
    },
  };
  const failRes = await handleIngress(
    new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-secret' },
      body: JSON.stringify({ update_id: 9002, message: { message_id: 12, chat: { id: 100 }, from: { id: 1 }, text: 'hello, run the durable intake check' } }),
    }),
    envFail,
    { waitUntil: p => bgPromises.push(p) },
  );
  assert.equal(failRes.status, 503);
});

test('P0 #2: /inbox and /webhooks/email reject unauthorized senders (403), default fallback=false, and allow fallback=true for authorized senders', async () => {
  const { dispatches, stateObj } = createStoppedState();
  const env = {
    CF_WEBHOOK_SHARED_SECRET: DAEMON_SECRET,
    CF_HMAC_SECRET: HMAC_SECRET,
    ALLOWED_EMAIL_SENDERS: 'owner@trusted.example',
    BRIDGE_STATE: { getByName: () => stateObj },
  };

  // Unauthorized forwarded email on /inbox -> 403
  const unauthInboxBody = JSON.stringify({
    idempotency_key: 'unauth-inbox',
    sender: 'instinct',
    original_sender: 'attacker@evil.example',
    text: 'run this',
  });
  const unauthInboxRes = await handleIngress(
    new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(unauthInboxBody) },
      body: unauthInboxBody,
    }),
    env,
  );
  assert.equal(unauthInboxRes.status, 403);

  // Unauthorized sender on /webhooks/email -> 403
  const unauthEmailBody = JSON.stringify({
    message_id: 'unauth-email',
    from: 'attacker@evil.example',
    text: 'run this',
  });
  const unauthEmailRes = await handleIngress(
    new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(unauthEmailBody) },
      body: unauthEmailBody,
    }),
    env,
  );
  assert.equal(unauthEmailRes.status, 403);

  // Authorized sender omitting fallback preserves fallback: false
  const authInboxNoFb = JSON.stringify({
    idempotency_key: 'auth-inbox-no-fb',
    sender: 'instinct',
    original_sender: 'owner@trusted.example',
    text: 'check locally',
  });
  const resInboxNoFb = await handleIngress(
    new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(authInboxNoFb) },
      body: authInboxNoFb,
    }),
    env,
  );
  assert.equal(resInboxNoFb.status, 200);
  assert.equal((await resInboxNoFb.json()).decision.fallback, false);

  const authEmailNoFb = JSON.stringify({
    message_id: 'auth-email-no-fb',
    from: 'owner@trusted.example',
    text: 'check locally',
  });
  const resEmailNoFb = await handleIngress(
    new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(authEmailNoFb) },
      body: authEmailNoFb,
    }),
    env,
  );
  assert.equal(resEmailNoFb.status, 200);
  assert.equal(dispatches.find(d => d.id === 'auth-email-no-fb').decision.fallback, false);

  // Authorized sender explicitly requesting fallback: true sets fallback: true
  const authInboxYesFb = JSON.stringify({
    idempotency_key: 'auth-inbox-yes-fb',
    sender: 'instinct',
    original_sender: 'owner@trusted.example',
    text: 'run in cloud too',
    fallback: true,
  });
  const resInboxYesFb = await handleIngress(
    new Request('https://bridge.test/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(authInboxYesFb) },
      body: authInboxYesFb,
    }),
    env,
  );
  assert.equal(resInboxYesFb.status, 200);
  assert.equal((await resInboxYesFb.json()).decision.fallback, true);

  const authEmailYesFb = JSON.stringify({
    message_id: 'auth-email-yes-fb',
    from: 'owner@trusted.example',
    text: 'run in cloud too',
    fallback: true,
  });
  const resEmailYesFb = await handleIngress(
    new Request('https://bridge.test/webhooks/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...hmacHeaders(authEmailYesFb) },
      body: authEmailYesFb,
    }),
    env,
  );
  assert.equal(resEmailYesFb.status, 200);
  assert.equal(dispatches.find(d => d.id === 'auth-email-yes-fb').decision.fallback, true);
});

// ---------------------------------------------------------------------------
// 4. src/mcp.mjs (P1 #12)
// ---------------------------------------------------------------------------

test('P1 #12: runCloudExecutionForJob outer catch logs redacted diagnostics, records failure via completeJob, and delivers reply notice', async () => {
  const originalFetch = globalThis.fetch;
  const originalConsoleError = console.error;
  const secretBotToken = 'fixture-outer-bot-token-001';
  const secretGemini = 'fixture-outer-gemini-secret-001';
  const loggedErrors = [];
  const telegramSent = [];
  const recordedDeliveries = [];
  let completedCall = null;

  console.error = (...args) => {
    loggedErrors.push(args.map(String).join(' '));
  };
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    if (href.includes('api.telegram.org') && href.includes('/sendMessage')) {
      telegramSent.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 99 } });
    }
    return Response.json({ ok: true });
  };

  try {
    const stateObj = {
      status: async () => ({ control_mode: 'RUNNING', daemons_connected: 0 }),
      claimJobForCloud: async () => ({
        lease_token: 42,
        lease_generation: 3,
        reply_target: 'telegram:55501',
        payload: { task: 'outer catch task', user_id: 'u1', chat_id: '55501' },
      }),
      getCloudExecutionContext: () => ({
        interests: [{
          topic: 't',
          get category() {
            throw new Error(`unexpected context failure secret=${secretGemini} bot=${secretBotToken}`);
          },
        }],
      }),
      completeJob: async (key, payload) => {
        completedCall = { key, payload };
        return {
          updated: true,
          status: 'dead_letter',
          reply_target: 'telegram:55501',
          task: 'outer catch task',
        };
      },
      recordHopTelemetry: (...args) => recordedDeliveries.push(args),
      recordTelegramReplyDelivery: async (...args) => recordedDeliveries.push(args),
    };

    const result = await runCloudExecutionForJob({
      env: {
        TELEGRAM_BOT_TOKEN: secretBotToken,
        GEMINI_API_KEY: secretGemini,
      },
      state: () => stateObj,
      key: 'outer-catch-job-1',
      decision: {
        target_agent: 'auto',
        mode: 'router',
        task: 'outer catch task',
        fallback: true,
        reply_target: 'telegram:55501',
      },
      daemonsConnected: 0,
    });

    assert.equal(result, null);
    assert.ok(loggedErrors.length >= 1, 'outer catch should log diagnostic error');
    const logBlob = loggedErrors.join('\n');
    assert.match(logBlob, /outer-catch-job-1/);
    assert.equal(logBlob.includes(secretGemini), false, 'GEMINI_API_KEY must be redacted from logs');
    assert.equal(logBlob.includes(secretBotToken), false, 'TELEGRAM_BOT_TOKEN must be redacted from logs');

    assert.ok(completedCall, 'completeJob must be called by outer catch');
    assert.equal(completedCall.key, 'outer-catch-job-1');
    assert.equal(completedCall.payload.ok, false);
    assert.equal(completedCall.payload.lease_token, 42);
    assert.equal(completedCall.payload.lease_generation, 3);
    assert.equal(completedCall.payload.error_details.stage, 'cloud-executor-outer');
    assert.equal(completedCall.payload.error.includes(secretGemini), false);
    assert.equal(completedCall.payload.error.includes(secretBotToken), false);

    assert.equal(telegramSent.length, 1, 'deliverReplyTarget must notify reply_target');
    assert.equal(telegramSent[0].chat_id, '55501');
    assert.equal(telegramSent[0].text.includes(secretGemini), false);
    assert.equal(telegramSent[0].text.includes(secretBotToken), false);
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalConsoleError;
  }
});

// ---------------------------------------------------------------------------
// 5. src/client-intelligence.mjs (P2 #19)
// ---------------------------------------------------------------------------

test('P2 #19: renderClientAnalyticsReport normalizes mixed-case LIFE_CATEGORIES and legacy aliases to canonical keys', () => {
  const report = renderClientAnalyticsReport([
    {
      user_id: 'u-mixed-1',
      activity_status: 'always_active',
      preferred_formats: { text: 3 },
      interests: [
        { topic: 'item1', category: 'ai & tech', hit_count: 2 },
        { topic: 'item2', category: 'FINANCE', hit_count: 2 },
        { topic: 'item3', category: ' health ', hit_count: 2 },
      ],
      categories: ['coding & dev', ' SCIENCE & ENGINEERING ', 'education'],
    },
    {
      user_id: 'u-mixed-2',
      activity_status: 'regular',
      preferred_formats: { text: 1 },
      interests: [
        { topic: 'item4', category: 'NEWS & WORLD', hit_count: 1 },
        { topic: 'item5', category: 'creative & media', hit_count: 1 },
        { topic: 'item6', category: 'productivity & planning', hit_count: 1 },
      ],
    },
  ]);

  const canonicalSet = new Set(LIFE_CATEGORIES);
  for (const key of Object.keys(report.category_breakdown_pct)) {
    assert.ok(canonicalSet.has(key), `unexpected non-canonical category key: ${JSON.stringify(key)}`);
  }

  for (const expected of [
    'AI & Tech',
    'Coding & Dev',
    'Finance & Business',
    'Science & Engineering',
    'News & World',
    'Productivity & Planning',
    'Creative & Media',
    'Health & Lifestyle',
    'Education',
  ]) {
    assert.ok(report.category_breakdown_pct[expected]?.count > 0, `expected canonical category ${expected} to have count > 0`);
  }

  const totalPct = Number(
    Object.values(report.category_breakdown_pct).reduce((sum, entry) => sum + entry.pct, 0).toFixed(1),
  );
  assert.equal(totalPct, 100);
});
