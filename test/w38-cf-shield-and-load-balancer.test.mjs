import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});

const [
  { BridgeState },
  { handleIngress },
  { executeOnCloud },
  {
    WORKERS_AI_DAILY_SOFT_CAP,
    compactMessagesForWorkersAi,
    estimateWorkersAiNeurons,
    reserveWorkersAiNeurons,
  },
  {
    ARABIC_TIER1_PROVIDERS,
    recordProviderDispatch,
    resetProviderLoadBalancerForTest,
    selectBalancedProviderOrder,
  },
  {
    isObviousBotProbe,
    resetBridgeEdgeShieldForTest,
  },
] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/cloud-executor.mjs'),
  import('../src/workers-ai-budget.mjs'),
  import('../src/provider-load-balancer.mjs'),
  import('../src/cf-edge-shield.mjs'),
]);

function createSqliteBridgeState(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const queries = [];
  let rowsReadTotal = 0;
  let txDepth = 0;
  const sql = {
    exec(query, ...params) {
      const q = String(query).trim();
      queries.push(q);
      const hasReturning = /\bRETURNING\b/i.test(q);
      if (q.includes(';') && q.split(';').filter(s => s.trim()).length > 1 && params.length === 0) {
        db.exec(q);
        return { toArray: () => [], rowsRead: 0, rowsWritten: 0, changes: 0 };
      }
      if (/^(SELECT|PRAGMA)\b/i.test(q) || hasReturning) {
        const stmt = db.prepare(q);
        const rows = stmt.all(...params);
        rowsReadTotal += rows.length;
        return { toArray: () => rows, rowsRead: rows.length, rowsWritten: hasReturning ? rows.length : 0, changes: 0 };
      }
      const stmt = db.prepare(q);
      const info = stmt.run(...params);
      return { toArray: () => [], rowsRead: 0, rowsWritten: Number(info.changes ?? 0), changes: Number(info.changes ?? 0) };
    },
  };
  const pending = [];
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        if (txDepth > 0) return fn();
        txDepth += 1;
        db.exec('BEGIN IMMEDIATE');
        try {
          const out = fn();
          db.exec('COMMIT');
          return out;
        } catch (err) {
          try { db.exec('ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth -= 1;
        }
      },
      async get() { return undefined; },
      async put() {},
      async delete() {},
      async list() { return new Map(); },
      async setAlarm() {},
      async getAlarm() { return null; },
      async deleteAlarm() {},
    },
    waitUntil(p) { pending.push(Promise.resolve(p).catch(() => {})); },
    setWebSocketAutoResponse() {},
    getWebSockets() { return []; },
  };
  const env = {
    BRIDGE_MASTER_TOKEN: 'master-fixture-token',
    CF_WEBHOOK_SHARED_SECRET: 'internal-fixture-secret',
    BRIDGE_DAEMON_TOKEN: 'daemon-fixture-token',
    ...extraEnv,
  };
  const state = new BridgeState(ctx, env);
  return {
    state,
    env,
    db,
    queries,
    getRowsRead: () => rowsReadTotal,
    resetMetrics() {
      queries.length = 0;
      rowsReadTotal = 0;
    },
    async close() {
      await Promise.allSettled(pending);
      db.close();
    },
  };
}

test('W38-A1: wrangler.jsonc sets prod and staging head_sampling_rate and WORKERS_AI_DAILY_NEURON_CAP=3500', () => {
  const cfg = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(cfg.observability.logs.head_sampling_rate, 0.05);
  assert.equal(cfg.vars.WORKERS_AI_DAILY_NEURON_CAP, '3500');
  assert.equal(cfg.env.staging.observability.logs.head_sampling_rate, 0.1);
  assert.equal(cfg.env.staging.vars.WORKERS_AI_DAILY_NEURON_CAP, '3500');
  assert.equal(WORKERS_AI_DAILY_SOFT_CAP, 8500);
});

test('W38-A1: estimateWorkersAiNeurons calibrates models and enforces hard cap <= 2500 (no deadlock at cap=3500)', async () => {
  assert.equal(estimateWorkersAiNeurons('openai/gpt-oss-120b', { prompt: 'x'.repeat(80) }), 301);
  assert.equal(estimateWorkersAiNeurons('@cf/meta/llama-3.3-70b-instruct-fp8-fast', { prompt: 'x'.repeat(250) }), 242);
  assert.equal(estimateWorkersAiNeurons('@cf/qwen/qwen2.5-coder-32b-instruct', { prompt: 'x'.repeat(320) }), 162);
  assert.equal(estimateWorkersAiNeurons('@cf/black-forest-labs/flux-1-schnell', { prompt: 'x'.repeat(32) }), 382);

  // Huge payload still clamps <= 2500 so cap=3500 never deadlocks at used=0.
  const huge = estimateWorkersAiNeurons('openai/gpt-oss-120b', { prompt: 'a'.repeat(500_000) });
  assert.equal(huge, 2500);
  assert.ok(huge < 3500);

  const fluxHuge = estimateWorkersAiNeurons('@cf/black-forest-labs/flux-1-schnell', { prompt: 'z'.repeat(200_000) });
  assert.equal(fluxHuge, 2500);

  const env = {
    WORKERS_AI_DAILY_NEURON_CAP: '3500',
    AI: { run: async () => ({ response: 'ok' }) },
  };
  const reservation = await reserveWorkersAiNeurons({
    env,
    model: 'openai/gpt-oss-120b',
    input: { prompt: 'a'.repeat(500_000) },
    now: Date.UTC(2026, 11, 30, 12, 0, 0),
  });
  assert.equal(reservation.allowed, true);
  assert.equal(reservation.estimated, 2500);
  assert.equal(reservation.remaining, 1000);
});

test('W38-A1: compactMessagesForWorkersAi trims system <=1500, user <=3000, keeps recent turns within maxChars', () => {
  assert.deepEqual(compactMessagesForWorkersAi(null), []);
  assert.deepEqual(compactMessagesForWorkersAi([]), []);
  assert.deepEqual(compactMessagesForWorkersAi('not-an-array'), []);

  const messages = [
    { role: 'system', content: 'S'.repeat(2200) },
    { role: 'user', content: 'OLD_1 ' + 'a'.repeat(1800) },
    { role: 'assistant', content: 'MID_1 ' + 'b'.repeat(900) },
    { role: 'user', content: 'RECENT_2 ' + 'c'.repeat(500) },
    { role: 'assistant', content: 'RECENT_3 ' + 'd'.repeat(500) },
    { role: 'user', content: 'LATEST ' + 'U'.repeat(4500) },
  ];
  const compacted = compactMessagesForWorkersAi(messages, 6000);
  const totalChars = compacted.reduce((sum, m) => sum + m.content.length, 0);
  assert.ok(totalChars <= 6000, `expected <= 6000 chars, got ${totalChars}`);
  assert.equal(compacted[0].role, 'system');
  assert.equal(compacted[0].content.length, 1500);
  assert.equal(compacted.at(-1).role, 'user');
  assert.equal(compacted.at(-1).content.length, 3000);
  assert.ok(compacted.at(-1).content.startsWith('LATEST '));
  assert.ok(compacted.some(m => m.content.startsWith('RECENT_3 ')));
  assert.ok(compacted.some(m => m.content.startsWith('RECENT_2 ')));
  assert.ok(!compacted.some(m => m.content.startsWith('OLD_1 ')));
});

test('W38-A1: executeCloudCouncil skips workers-ai when Gemini and mesh providers exist (0 CF neurons)', async () => {
  resetProviderLoadBalancerForTest();
  let aiCalls = 0;
  const mockFetch = async url => {
    const u = String(url);
    if (u.includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'Gemini solid architectural draft.' }] } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.groq.com')) {
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Groq solid complementary draft.' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const res = await executeOnCloud({
    env: {
      GEMINI_API_KEY: 'gem-fixture',
      GROQ_API_KEY: 'groq-fixture',
      AI: { run: async () => { aiCalls += 1; return { response: 'should not run' }; } },
    },
    job: { task: 'Design a resilient cache layer', mode: 'council', target_agent: 'llm-mesh', fallback: true },
    fetchImpl: mockFetch,
  });
  assert.equal(aiCalls, 0);
  assert.equal(res.provider, 'cloud-council');
  assert.ok(!res.contributors.includes('workers-ai'));
  assert.ok(res.contributors.includes('gemini'));
});

test('W38-A1: load balancer spreads 100 calls evenly (<45% max), yields at >=85% soft RPM, preserves pinned/half-open, prioritizes Arabic tier-1', () => {
  resetProviderLoadBalancerForTest();
  const baseNow = Date.UTC(2026, 11, 30, 12, 0, 0);
  const peers = ['groq', 'zai', 'cohere', 'ovhcloud'];
  const counts = Object.fromEntries(peers.map(p => [p, 0]));
  for (let i = 0; i < 100; i += 1) {
    const sel = selectBalancedProviderOrder(peers, {
      now: baseNow + i * 50,
      random: () => ((i * 37) % 100) / 100,
    });
    assert.equal(sel.balanced, true);
    const chosen = sel.order[0];
    counts[chosen] += 1;
    recordProviderDispatch(chosen, { now: baseNow + i * 50, ok: true, latencyMs: 300 });
  }
  const maxShare = Math.max(...Object.values(counts));
  assert.ok(maxShare < 45, `expected max single provider < 45/100, got ${JSON.stringify(counts)}`);

  // Soft-RPM backpressure: provider >= 85% of softRpm yields immediately.
  resetProviderLoadBalancerForTest();
  for (let i = 0; i < 21; i += 1) {
    recordProviderDispatch('groq', { now: baseNow + i * 10, ok: true, latencyMs: 100 }); // 21/24 = 87.5% >= 85%
  }
  const yielded = selectBalancedProviderOrder(['groq', 'zai'], { now: baseNow + 500, random: () => 0 });
  assert.equal(yielded.order[0], 'zai');

  // Pinned order stays strictly untouched.
  const pinned = selectBalancedProviderOrder(['groq', 'zai', 'cohere'], { now: baseNow + 500, pinned: true });
  assert.equal(pinned.balanced, false);
  assert.deepEqual(pinned.order, ['groq', 'zai', 'cohere']);

  // Half-open probe stays strictly single-probe untouched.
  const halfOpen = selectBalancedProviderOrder(['groq', 'zai'], {
    now: baseNow,
    healthMap: {
      groq: { cooldown_until: baseNow + 20_000 },
      zai: { cooldown_until: baseNow + 10_000 },
    },
  });
  assert.equal(halfOpen.balanced, false);
  assert.equal(halfOpen.half_open_probe, 'zai');
  assert.deepEqual(halfOpen.order, ['zai']);

  // Arabic tier-1 priority over kilo/llm7/nvidia-nim even if non-tier-1 has 0 load.
  resetProviderLoadBalancerForTest();
  const arSel = selectBalancedProviderOrder(['kilo', 'llm7', 'nvidia-nim', 'groq', 'gemini'], {
    now: baseNow,
    userLang: 'ar',
    random: () => 0,
  });
  assert.ok(ARABIC_TIER1_PROVIDERS.includes(arSel.order[0]));
  assert.ok(ARABIC_TIER1_PROVIDERS.includes(arSel.order[1]));
  assert.ok(!ARABIC_TIER1_PROVIDERS.includes(arSel.order[2]));
});

test('W38-A3: obvious bot probes return 404 before waking DO (state getByName calls = 0)', async () => {
  resetBridgeEdgeShieldForTest();
  let doWakes = 0;
  const env = {
    BRIDGE_STATE: {
      getByName() {
        doWakes += 1;
        throw new Error('DO must not wake for bot probes');
      },
    },
  };
  const probes = [
    '/.env',
    '/.env.local',
    '/.git/config',
    '/wp-admin/index.php',
    '/wp-login.php',
    '/xmlrpc.php',
    '/phpmyadmin/index.php',
    '/cgi-bin/test.cgi',
    '/admin.php',
    '/shell.php',
    '/config.php',
    '/backup.bak',
    '/dump.sql',
    '/test.asp',
    '/login.aspx',
    '/index.jsp',
  ];
  for (const p of probes) {
    assert.equal(isObviousBotProbe(p), true, `expected bot probe: ${p}`);
    const res = await handleIngress(new Request(`https://bridge.test${p}`), env);
    assert.equal(res.status, 404, `expected 404 for ${p}`);
  }
  assert.equal(doWakes, 0);
  assert.equal(isObviousBotProbe('/health'), false);
  assert.equal(isObviousBotProbe('/llms.txt'), false);
  assert.equal(isObviousBotProbe('/.well-known/agent-card.json'), false);
  assert.equal(isObviousBotProbe('/webhooks/slack'), false);
});

test('W38-A3: public metadata routes hit edge cache while /, /health, /version, /robots.txt stay no-store', async () => {
  resetBridgeEdgeShieldForTest();
  const store = new Map();
  const prevCaches = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(req) {
        const saved = store.get(req.url);
        return saved ? saved.clone() : undefined;
      },
      async put(req, res) {
        store.set(req.url, res.clone());
      },
    },
  };
  try {
    const env = { CF_VERSION_METADATA: { id: 'ver-w38' } };
    for (const path of ['/.well-known/agent-card.json', '/llms.txt']) {
      const first = await handleIngress(new Request(`https://bridge.test${path}`), env);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('X-Bridge-Edge-Cache'), 'MISS');
      const second = await handleIngress(new Request(`https://bridge.test${path}`), env);
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('X-Bridge-Edge-Cache'), 'HIT');
      assert.match(second.headers.get('cache-control') || '', /public, max-age=300/);
    }
    for (const path of ['/', '/health', '/version', '/robots.txt']) {
      const res = await handleIngress(new Request(`https://bridge.test${path}`), env);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('X-Bridge-Edge-Cache'), null);
      assert.equal(res.headers.get('cache-control'), 'no-store', `expected no-store on ${path}`);
    }
  } finally {
    globalThis.caches = prevCaches;
  }
});

test('W38-A3: daemon /status passes { light: true } to state().status()', async () => {
  resetBridgeEdgeShieldForTest();
  const calls = [];
  const env = {
    BRIDGE_DAEMON_TOKEN: 'daemon-fixture-token',
    BRIDGE_STATE: {
      getByName() {
        return {
          async status(opts) {
            calls.push(opts);
            return { control_mode: 'RUNNING', daemons_connected: 1, jobs: { queued: 0 }, dead_letter: 0, health: { state: 'ok' } };
          },
        };
      },
    },
  };
  const res = await handleIngress(new Request('https://bridge.test/status', {
    headers: { authorization: 'Bearer daemon-fixture-token' },
  }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(calls, [{ light: true }]);
});

test('W38-A3: BridgeState ctor uses 1 combined bridge_meta SELECT and /chat/sync GET serves 304 in 0 SQLite reads until postLiveChat', async () => {
  const rig = createSqliteBridgeState();
  try {
    const metaSelects = rig.queries.filter(q => /SELECT\s+key,\s*value\s+FROM\s+bridge_meta\s+WHERE\s+key\s+IN/i.test(q));
    assert.equal(metaSelects.length, 1, `expected 1 combined bridge_meta SELECT, got ${metaSelects.length}: ${JSON.stringify(metaSelects)}`);
    assert.match(metaSelects[0], /quota_backoff_until/);
    assert.match(metaSelects[0], /migrations_applied/);

    const authHeaders = { authorization: 'Bearer internal-fixture-secret' };
    const first = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: authHeaders,
    }));
    assert.equal(first.status, 200);
    const etag1 = first.headers.get('etag');
    assert.ok(etag1 && etag1.startsWith('W/"cs:'));

    rig.resetMetrics();
    const second = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: { ...authHeaders, 'if-none-match': etag1 },
    }));
    assert.equal(second.status, 304);
    assert.equal(second.headers.get('etag'), etag1);
    assert.equal(rig.getRowsRead(), 0, `expected 0 SQLite rows read on 304, got ${rig.getRowsRead()} (${rig.queries.join(' | ')})`);
    assert.equal(rig.queries.length, 0, `expected 0 SQLite queries on 304, got ${rig.queries.join(' | ')}`);

    // New message advances _liveChatHeadSeq -> old ETag returns 200 with new ETag.
    const postRes = await rig.state.fetch(new Request('https://bridge-state/chat/sync', {
      method: 'POST',
      headers: { ...authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'w38-msg-1', harness: 'codex', topic: 'general', message: 'hello wave 38' }),
    }));
    assert.equal(postRes.status, 200);

    const third = await rig.state.fetch(new Request('https://bridge-state/chat/sync?mode=catchup&limit=50&since_seq=0', {
      headers: { ...authHeaders, 'if-none-match': etag1 },
    }));
    assert.equal(third.status, 200);
    const etag2 = third.headers.get('etag');
    assert.notEqual(etag2, etag1);
    const body3 = await third.json();
    assert.equal(body3.messages.length, 1);
    assert.equal(body3.messages[0].id, 'w38-msg-1');

    // Prune resets _liveChatHeadSeq cleanly so next request recomputes from SQLite.
    rig.state.pruneExpired(Date.now());
    assert.equal(rig.state._liveChatHeadSeq, null);
  } finally {
    await rig.close();
  }
});

test('W38-A3: isolate rate limit throttles unknown 404 probes without ever blocking /webhooks/slack', async () => {
  resetBridgeEdgeShieldForTest();
  const env = {
    BRIDGE_FORCE_RATE_LIMIT: '1',
    BRIDGE_STATE: {
      getByName() {
        return {
          async recordSlackEvent() {},
        };
      },
    },
  };
  const ipHeaders = { 'cf-connecting-ip': '203.0.113.42' };
  let saw429 = false;
  for (let i = 0; i < 65; i += 1) {
    const res = await handleIngress(new Request(`https://bridge.test/nonexistent-${i}`, { headers: ipHeaders }), env);
    if (res.status === 429) saw429 = true;
  }
  assert.equal(saw429, true, 'expected unknown 404 path to hit isolate rate limit');

  const webhookRes = await handleIngress(new Request('https://bridge.test/webhooks/slack', {
    method: 'POST',
    headers: { ...ipHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }), env);
  // Returns 503 (Slack unconfigured), NOT 429 rate-limited!
  assert.equal(webhookRes.status, 503);
});
