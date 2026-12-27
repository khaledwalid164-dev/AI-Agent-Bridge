import assert from 'node:assert/strict';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { sha256Hex } from '../src/oauth-mcp.mjs';
import { auditHarnessSyncConfigs, evaluateRoundTripSync } from '../scripts/verify-multi-ai-sync.mjs';

const BRIDGE_SECRET = 'w30-bridge-test-secret';
const MASTER_SECRET = 'w30-master-test-secret';

function createFixture({ oauthTokens = {} } = {}) {
  const jobs = new Map();
  const tokenMap = new Map();
  const chatMessages = [
    {
      seq: 42,
      id: 'chat-42',
      harness: 'codex',
      topic: 'w30-real-sync-proof',
      status: 'agree',
      message: 'W30 sync sample message',
      edge_synced: true,
    },
  ];

  const doStub = {
    status: async () => ({
      control_mode: 'RUNNING',
      jobs: { queued: jobs.size },
      dead_letter: 0,
      daemons_connected: 1,
      email: [],
      circuit_breakers: [],
    }),
    controlMode: async () => 'RUNNING',
    setControlMode: async (next) => ({ mode: next }),
    listJobs: async ({ limit = 50, offset = 0 } = {}) => [...jobs.values()].slice(offset, offset + limit),
    jobStatus: async (id) => jobs.get(id) ?? null,
    verifyOAuthToken: async (hash) => {
      const entry = tokenMap.get(hash);
      return entry ? { valid: true, ...entry } : { valid: false };
    },
    fetch: async (request) => {
      const reqUrl = new URL(request.url);
      if (reqUrl.pathname === '/chat/sync' && request.method === 'GET') {
        const limit = Number(reqUrl.searchParams.get('limit') || 20);
        return Response.json({ ok: true, messages: chatMessages.slice(-limit) });
      }
      return Response.json({ ok: false, error: 'not_found' }, { status: 404 });
    },
  };

  const env = {
    CF_WEBHOOK_SHARED_SECRET: BRIDGE_SECRET,
    BRIDGE_MASTER_TOKEN: MASTER_SECRET,
    CF_HMAC_SECRET: 'w30-hmac-test-secret',
    BRIDGE_STATE: { getByName: () => doStub },
  };

  async function registerOAuthToken(rawToken, scope, clientId = 'chatgpt-w30') {
    tokenMap.set(await sha256Hex(rawToken), {
      scope,
      audience: 'https://bridge.test/mcp',
      client_id: clientId,
    });
  }

  const ready = Promise.all(
    Object.entries(oauthTokens).map(([tok, cfg]) => registerOAuthToken(tok, cfg.scope, cfg.client_id)),
  );

  return { env, doStub, chatMessages, ready, registerOAuthToken };
}

function mcpReq(body, token = MASTER_SECRET) {
  return new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

test('GET / advertises v3.22.0, /llms.txt, /project-brief.json, and /mcp', async () => {
  const { env } = createFixture();
  const res = await handleIngress(new Request('https://bridge.test/'), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.version, '3.22.0');
  assert.equal(body.llms_txt, '/llms.txt');
  assert.equal(body.project_brief, '/project-brief.json');
  assert.equal(body.mcp, '/mcp');
});

test('GET /llms.txt returns public plain-text guide for v3.22.0 with zero secrets', async () => {
  const { env } = createFixture();
  const res = await handleIngress(new Request('https://bridge.test/llms.txt'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  assert.match(res.headers.get('content-type') || '', /^text\/plain\b/i);
  const text = await res.text();
  assert.match(text, /v3\.22\.0/);
  assert.match(text, /bridge_project_brief/);
  assert.equal(text.includes(BRIDGE_SECRET), false);
  assert.equal(text.includes(MASTER_SECRET), false);
  assert.equal(text.includes(env.CF_HMAC_SECRET), false);
});

test('GET /project-brief.json returns public W30 v3.22.0 brief without recent_sync_chat', async () => {
  const { env } = createFixture();
  const res = await handleIngress(new Request('https://bridge.test/project-brief.json'), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.json();
  assert.equal(body.release, '3.22.0');
  assert.equal(body.wave, 'W31');
  assert.equal(Object.hasOwn(body, 'recent_sync_chat'), false);
});

test('MCP bridge_project_brief enforces N148 privacy for mcp:read vs mcp:read mcp:private', async () => {
  const readToken = 'ab_oauth_w30_read_only';
  const privateToken = 'ab_oauth_w30_read_private';
  const f = createFixture({
    oauthTokens: {
      [readToken]: { scope: 'mcp:read', client_id: 'chatgpt-readonly' },
      [privateToken]: { scope: 'mcp:read mcp:private', client_id: 'chatgpt-private' },
    },
  });
  await f.ready;

  const readRes = await handleIngress(mcpReq({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'bridge_project_brief', arguments: { include_chat: true, chat_limit: 5 } },
  }, readToken), { ...f.env, CF_WEBHOOK_SHARED_SECRET: BRIDGE_SECRET, BRIDGE_MASTER_TOKEN: MASTER_SECRET });
  assert.equal(readRes.status, 200);
  const readJson = await readRes.json();
  assert.equal(readJson.result.isError, false);
  const readBrief = JSON.parse(readJson.result.content[0].text);
  assert.equal(readBrief.release, '3.22.0');
  assert.equal(Object.hasOwn(readBrief, 'recent_sync_chat'), false);

  const privateRes = await handleIngress(mcpReq({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'bridge_project_brief', arguments: { include_chat: true, chat_limit: 5 } },
  }, privateToken), f.env);
  assert.equal(privateRes.status, 200);
  const privateJson = await privateRes.json();
  assert.equal(privateJson.result.isError, false);
  const privateBrief = JSON.parse(privateJson.result.content[0].text);
  assert.equal(privateBrief.release, '3.22.0');
  const recentMessages = Array.isArray(privateBrief.recent_sync_chat)
    ? privateBrief.recent_sync_chat
    : privateBrief.recent_sync_chat?.messages;
  assert.ok(Array.isArray(recentMessages));
  assert.equal(recentMessages.length, 1);
  assert.equal(recentMessages[0].seq, 42);
});

test('MCP search("brief") and fetch("project-brief") expose live v3.22.0 project brief', async () => {
  const { env } = createFixture();

  const searchRes = await handleIngress(mcpReq({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'search', arguments: { query: 'brief' } },
  }), env);
  assert.equal(searchRes.status, 200);
  const searchPayload = JSON.parse((await searchRes.json()).result.content[0].text);
  assert.ok(Array.isArray(searchPayload.results));
  assert.ok(searchPayload.results.some((entry) => entry.id === 'project-brief'));

  const fetchRes = await handleIngress(mcpReq({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'fetch', arguments: { id: 'project-brief' } },
  }), env);
  assert.equal(fetchRes.status, 200);
  const fetchPayload = JSON.parse((await fetchRes.json()).result.content[0].text);
  assert.equal(fetchPayload.id, 'project-brief');
  assert.equal(fetchPayload.metadata?.release, '3.22.0');
  const briefFromText = JSON.parse(fetchPayload.text);
  assert.equal(briefFromText.release, '3.22.0');
});

test('auditHarnessSyncConfigs flags stale paths and mismatched --repo without leaking secrets', () => {
  const fakeSecret = 'sk-should-never-appear-in-audit-output-12345';
  const report = auditHarnessSyncConfigs([
    {
      name: 'codex',
      path: 'C:\\Users\\khale\\.codex\\config.toml',
      exists: true,
      content: [
        '[mcp_servers.ai-agent-bridge]',
        'args = ["--repo", "E:\\AI-Workspace\\bridge-main"]',
        `OPENAI_API_KEY = "${fakeSecret}"`,
      ].join('\n'),
    },
    {
      name: 'claude-global',
      path: 'C:\\Users\\khale\\.claude.json',
      exists: true,
      content: JSON.stringify({
        mcpServers: {
          'ai-agent-bridge': {
            command: 'node',
            args: ['C:\\Users\\khale\\AI-Agent-Bridge\\scripts\\agent-live-sync.mjs', '--repo', 'C:\\Users\\khale\\AI-Agent-Bridge'],
            env: { API_TOKEN: fakeSecret, BRIDGE_LIVE_SYNC_REPO: 'C:\\Users\\khale\\AI-Agent-Bridge' },
          },
        },
      }),
    },
    {
      name: 'gemini',
      path: 'C:\\Users\\khale\\.gemini\\settings.json',
      exists: true,
      content: 'command = "node C:\\Users\\khale\\AI-Agent-Bridge\\scripts\\sync.mjs"\n--repo E:\\AI-Workspace\\other-copy',
    },
    {
      name: 'goose',
      path: 'C:\\Users\\khale\\.config\\goose\\config.yaml',
      exists: true,
      content: `extensions:\n  other: true\napi_key: ${fakeSecret}\n`,
    },
    {
      name: 'missing-harness',
      path: 'C:\\Users\\khale\\.missing\\config.json',
      exists: false,
      content: null,
    },
  ], 'E:\\AI-Workspace\\bridge-main');

  assert.equal(report.ok, false);
  assert.equal(report.checked_count, 4);
  assert.equal(report.stale_count, 3);
  assert.equal(report.results.find((r) => r.name === 'codex')?.ok, true);
  assert.equal(report.results.find((r) => r.name === 'missing-harness')?.ok, true);
  assert.equal(report.results.find((r) => r.name === 'claude-global')?.ok, false);
  assert.equal(report.results.find((r) => r.name === 'gemini')?.ok, false);
  assert.equal(report.results.find((r) => r.name === 'goose')?.ok, false);

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(fakeSecret), false);
  assert.equal(report.issues.some((i) => i.kind === 'stale_repo_path'), true);
  assert.equal(report.issues.some((i) => i.kind === 'repo_mismatch'), true);
  assert.equal(report.issues.some((i) => i.kind === 'missing_bridge_ref'), true);

  const clean = auditHarnessSyncConfigs([
    {
      name: 'codex',
      path: 'C:\\Users\\khale\\.codex\\config.toml',
      exists: true,
      content: '[mcp_servers.ai-agent-bridge]\nargs = ["--repo", "E:\\\\AI-Workspace\\\\bridge-main"]\nBRIDGE_LIVE_SYNC_REPO = "E:\\\\AI-Workspace\\\\bridge-main"\n',
    },
  ], 'E:\\AI-Workspace\\bridge-main');
  assert.equal(clean.ok, true);
  assert.equal(clean.stale_count, 0);
  assert.equal(clean.issues.length, 0);
});

test('evaluateRoundTripSync checks nonce echo, seq monotonicity, duplicates, edge_synced, and missing harnesses', () => {
  const nonce = 'NONCE-W30-PROOF-999';
  const pass = evaluateRoundTripSync({
    nonce,
    expectedHarnesses: ['codex', 'chatgpt', 'antigravity'],
    messages: [
      { seq: 1, id: 'm1', harness: 'codex', status: 'agree', message: `ack ${nonce}`, edge_synced: true },
      { seq: 2, id: 'm2', harness: 'oauth:chatgpt-client', status: 'agree', message: `Confirmed ${nonce}`, edge_synced: true },
      { seq: 3, id: 'm3', harness: 'antigravity', status: 'agree', message: `echo ${nonce}`, edge_synced: true },
      { seq: 4, id: 'm4', harness: 'goose', status: 'discuss', message: 'unrelated noise', edge_synced: false },
    ],
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.matched_count, 3);
  assert.deepEqual(pass.missing_harnesses, []);
  assert.deepEqual(pass.duplicate_ids, []);
  assert.equal(pass.seq_monotonic, true);
  assert.equal(pass.edge_all_synced, true);
  assert.equal(pass.responding_harnesses.length, 3);

  const fail = evaluateRoundTripSync({
    nonce,
    expectedHarnesses: ['codex', 'chatgpt', 'goose'],
    messages: [
      { seq: 5, id: 'dup-1', harness: 'codex', status: 'agree', message: `ack ${nonce}`, edge_synced: true },
      { seq: 5, id: 'dup-1', harness: 'codex', status: 'agree', message: `ack ${nonce}`, edge_synced: false },
      { seq: 4, id: 'm-out', harness: 'chatgpt', status: 'agree', message: `ack ${nonce}`, edge_synced: true },
    ],
  });
  assert.equal(fail.ok, false);
  assert.equal(fail.matched_count, 3);
  assert.deepEqual(fail.missing_harnesses, ['goose']);
  assert.deepEqual(fail.duplicate_ids, ['dup-1']);
  assert.deepEqual(fail.duplicate_harness_seqs, ['codex:5']);
  assert.equal(fail.seq_monotonic, false);
  assert.equal(fail.edge_all_synced, false);
});
