import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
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

const [{ BridgeState }, { handleIngress }, { readDaemonSecret, readMasterToken, readHmacSecret, CREDENTIAL_SURFACES },
  { executeLlmMeshCascade, invokeOpenAiMeshProvider, fetchOpenAlexContext, isMeshProviderCostAllowed, MESH_PROVIDER_CONFIGS },
  { detectFalseSuccessOutput }, { recommendModelForUser }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../scripts/lib/vault-secret.mjs'),
  import('../src/llm-mesh.mjs'),
  import('../src/output-classifier.mjs'),
  import('../src/client-intelligence.mjs'),
]);

const DAEMON = 'secwave-daemon-fixture';
const MASTER = 'secwave-master-fixture';
const HMAC = 'secwave-hmac-fixture';

function fixture(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  let alarmAt = null;
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        if (txDepth) return fn();
        txDepth++; db.exec('BEGIN IMMEDIATE');
        try { const out = fn(); db.exec('COMMIT'); return out; }
        catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; }
      },
      async getAlarm() { return alarmAt; },
      async setAlarm(value) { alarmAt = value; },
    },
  };
  const env = {
    CF_WEBHOOK_SHARED_SECRET: DAEMON, BRIDGE_MASTER_TOKEN: MASTER, CF_HMAC_SECRET: HMAC,
    ...extraEnv,
  };
  const state = new BridgeState(ctx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  const call = (path, init = {}) => handleIngress(new Request(`https://bridge.test${path}`, init), env);
  const postJson = (path, body, headers = {}) => call(path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  return { db, env, state, call, postJson };
}
const bearer = token => ({ authorization: `Bearer ${token}` });

// ---------- N133 credential surfaces ----------
test('N133 resolvers read exactly one surface name each; BRIDGE_SECRET never resolves', () => {
  assert.equal(readDaemonSecret({ env: { CF_WEBHOOK_SHARED_SECRET: 'd1', BRIDGE_MASTER_TOKEN: 'm1' }, platform: 'linux' }), 'd1');
  assert.equal(readDaemonSecret({ env: { BRIDGE_DAEMON_SECRET: 'd2', BRIDGE_SECRET: 'legacy' }, platform: 'linux' }), 'd2');
  assert.equal(readMasterToken({ env: { BRIDGE_MASTER_TOKEN: 'm1', BRIDGE_SECRET: 'legacy', CF_WEBHOOK_SHARED_SECRET: 'd1' }, platform: 'linux' }), 'm1');
  assert.equal(readHmacSecret({ env: { CF_HMAC_SECRET: 'h1', BRIDGE_SECRET: 'legacy' }, platform: 'linux' }), 'h1');
  for (const read of [readDaemonSecret, readMasterToken, readHmacSecret]) {
    assert.throws(() => read({ env: { BRIDGE_SECRET: 'legacy-only' }, platform: 'linux' }), /not set|unavailable/);
  }
  assert.deepEqual(Object.keys(CREDENTIAL_SURFACES).sort(), ['daemon', 'daemon-purpose', 'hmac', 'job-callback', 'master']);
});

test('N133 scripts present the credential of their surface (source-level)', () => {
  const src = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  for (const p of ['scripts/mcp-dynamic-gateway.mjs', 'scripts/self-heal.mjs', 'scripts/bridge-router-core.mjs']) {
    assert.match(src(p), /readDaemonSecret\(/, p);
  }
  // Daemons present split purpose credentials (external-review P0):
  // WS = daemon purpose, /jobs/* = job-callback, never one value.
  for (const p of ['scripts/local-daemon.mjs', 'local/daemon.mjs']) {
    assert.match(src(p), /resolveDaemonCredentials\(|readBridgeCredentials\(/, p);
    assert.doesNotMatch(src(p), /readVaultSecret\('BRIDGE_MASTER_TOKEN'\)/, p);
  }
  assert.doesNotMatch(src('scripts/outlook-instinct-forwarder.mjs'), /env\.BRIDGE_SECRET|env\.CF_WEBHOOK_SHARED_SECRET/);
  assert.doesNotMatch(src('scripts/lib/vault-secret.mjs'), /BRIDGE_MASTER_TOKEN' \? 'BRIDGE_SECRET'/);
  // pending filename must not embed the lease token (N135)
  assert.doesNotMatch(src('scripts/local-daemon.mjs'), /\$\{job\.lease_token[^}]*\}\.pending/);
});

// ---------- N134 route x credential matrix ----------
test('N134 admin routes are master-only; daemon and none are refused', async () => {
  const f = fixture();
  for (const [method, path, body] of [
    ['GET', '/admin/audits', null],
    ['POST', '/admin/purge-jobs', { confirm_all: true }],
    ['POST', '/admin/notion-verification', {}],
  ]) {
    for (const token of [DAEMON, HMAC, null]) {
      const res = body === null
        ? await f.call(path, { headers: token ? bearer(token) : {} })
        : await f.postJson(path, body, token ? bearer(token) : {});
      assert.equal(res.status, 401, `${path} with ${token ? 'wrong credential' : 'none'}`);
    }
    const ok = body === null
      ? await f.call(path, { headers: bearer(MASTER) })
      : await f.postJson(path, body, bearer(MASTER));
    assert.notEqual(ok.status, 401, `${path} with master must pass auth`);
  }
});

test('N134 /ai/complete is daemon-surface with a model allowlist', async () => {
  const models = [];
  const f = fixture({ AI: { run: async model => { models.push(model); return { response: 'ok' }; } } });
  const bad = await f.postJson('/ai/complete', { task: 'hi', model: '@cf/expensive/whatever' }, bearer(DAEMON));
  assert.equal(bad.status, 400);
  assert.equal(models.length, 0);
  const masterTry = await f.postJson('/ai/complete', { task: 'hi' }, bearer(MASTER));
  assert.equal(masterTry.status, 401);
  const ok = await f.postJson('/ai/complete', { task: 'hi' }, bearer(DAEMON));
  assert.equal(ok.status, 200);
  assert.deepEqual(models, ['@cf/meta/llama-3.1-8b-instruct-fast']);
});

test('N134 cloud-callback and email/release refuse the daemon credential, fail closed unconfigured', async () => {
  const f = fixture({ CLOUD_CALLBACK_SECRET: 'callback-fixture' });
  const cbDaemon = await f.postJson('/jobs/cloud-callback', { idempotency_key: 'x', ok: true }, bearer(DAEMON));
  assert.equal(cbDaemon.status, 401);
  const cbMaster = await f.postJson('/jobs/cloud-callback', { idempotency_key: 'x', ok: true }, bearer(MASTER));
  assert.equal(cbMaster.status, 401);
  const relDaemon = await f.postJson('/email/release', { lease_id: 'l1' }, bearer(DAEMON));
  assert.equal(relDaemon.status, 401);
  // HMAC-signed email release passes auth (lease may not exist, but not 401)
  const body = JSON.stringify({ lease_id: 'l1', ok: true, message_id: 'm1' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac('sha256', HMAC).update(`${ts}.${body}`).digest('hex')}`;
  const relHmac = await f.call('/email/release', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-bridge-timestamp': ts, 'x-bridge-signature': sig },
    body,
  });
  assert.notEqual(relHmac.status, 401);
  // Unconfigured HMAC + callback: 503 fail closed even with daemon bearer
  const g = fixture({ CF_HMAC_SECRET: undefined });
  assert.equal((await g.postJson('/email/release', { lease_id: 'l1' }, bearer(DAEMON))).status, 503);
  assert.equal((await g.postJson('/jobs/cloud-callback', { idempotency_key: 'x', ok: true }, bearer(DAEMON))).status, 503);
});

// ---------- N135 lease-token disclosure ----------
test('N135 stale completion/heartbeat/fail never echo expected lease token or generation', async () => {
  const f = fixture();
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('secwave-lease-1', 'test', { task: 't' }, { mode: 'router', task: 't' });
  const claimed = f.state.claimNextJob();
  assert.ok(claimed?.lease_token > 0);
  const stale = f.state.completeJob('secwave-lease-1', { ok: true, output: 'done', provider: 'codex', lease_token: claimed.lease_token + 999 });
  assert.equal(stale.updated, false);
  assert.equal(stale.stale_lease, true);
  assert.equal('expected_lease_token' in stale, false);
  assert.equal('expected_lease_generation' in stale, false);
  assert.equal(JSON.stringify(stale).includes(String(claimed.lease_token)), false);
  const fenced = f.state.completeJob('secwave-lease-1', {
    ok: true, output: 'done', provider: 'codex',
    lease_token: claimed.lease_token, lease_generation: (claimed.lease_generation ?? 0) + 5,
  });
  assert.equal(fenced.stale_lease, true);
  assert.equal(JSON.stringify(fenced).includes(String(claimed.lease_token)), false);
  const failed = f.state.failJob('secwave-lease-1', 'boom', null, false, { lease_token: claimed.lease_token + 999 });
  assert.equal(failed.stale_lease, true);
  assert.equal('expected_lease_token' in failed, false);
});

// ---------- panic anchor + empty error ----------
test('panic anchor: quoted mid-sentence panic is valid JS+SQL; line-start panic invalid JS+SQL', async () => {
  const quoted = 'The crash line was panic: runtime error, fixed in the patch.';
  assert.equal(detectFalseSuccessOutput(quoted).invalid, false);
  assert.equal(detectFalseSuccessOutput('panic: runtime error').invalid, true);
  assert.equal(detectFalseSuccessOutput('summary line\npanic: runtime error').invalid, true);

  const f = fixture();
  const insert = (key, output) => f.db.prepare(
    "INSERT INTO jobs (idempotency_key,status,attempts,payload_json,decision_json,result_json,provider,exit_code,created_at,updated_at) VALUES (?, 'running', 0, '{}', '{}', ?, 'codex', 0, 1, 1)",
  ).run(key, JSON.stringify(output));
  const succeed = key => f.db.prepare("UPDATE jobs SET status='succeeded' WHERE idempotency_key=?").run(key);
  insert('panic-quoted', quoted);
  succeed('panic-quoted'); // must not throw
  insert('panic-start', 'panic: runtime error');
  assert.throws(() => succeed('panic-start'), /FALSE_SUCCESS_REJECTED/);
  insert('panic-newline', 'summary line\npanic: runtime error');
  assert.throws(() => succeed('panic-newline'), /FALSE_SUCCESS_REJECTED/);
  insert('panic-newline-space', 'summary line\n  panic: runtime error');
  assert.throws(() => succeed('panic-newline-space'), /FALSE_SUCCESS_REJECTED/);
  // deep-exam widening: arbitrary indent after newline (SQL backstop)
  insert('panic-deep-indent', 'summary line\n      panic: runtime error');
  assert.throws(() => succeed('panic-deep-indent'), /FALSE_SUCCESS_REJECTED/);
  insert('panic-tab-mix', 'summary line\n \t  panic: runtime error');
  assert.throws(() => succeed('panic-tab-mix'), /FALSE_SUCCESS_REJECTED/);
  insert('panic-quoted-later-line', 'first line\nhe said panic: was the crash, fixed it');
  succeed('panic-quoted-later-line'); // mid-sentence on a later line stays valid
  // end-to-end through completeJob: quoted panic completes
  f.state.setControlMode('RUNNING');
  await f.state.dispatchEvent('panic-e2e', 'test', { task: 't' }, { mode: 'router', task: 't' });
  const claimed = f.state.claimNextJob();
  const done = f.state.completeJob('panic-e2e', { ok: true, output: quoted, provider: 'codex', lease_token: claimed.lease_token });
  assert.equal(done.updated, true);
  assert.equal(done.status, 'succeeded');
});

test('empty error field is success-shaped (documented FP removal); non-empty error rejects', () => {
  assert.equal(detectFalseSuccessOutput('{"error":""}').invalid, false);
  assert.equal(detectFalseSuccessOutput('{"error":"boom"}').invalid, true);
  const claims = readFileSync(new URL('../docs/CLAIMS.md', import.meta.url), 'utf8');
  assert.match(claims, /Empty-error removal/);
  assert.match(claims, /empty_error_field/);
});

// ---------- N136 Telegram .env / excerpt redaction ----------
test('N136 .env document is refused and text/code excerpts are redacted before dispatch', async () => {
  const originalFetch = globalThis.fetch;
  const files = {
    'env-file': { name: '.env', content: 'MY_API_KEY' + '=fixture-env-123\nOTHER=plain\n' },
    'code-file': { name: 'config.py', content: 'api' + '_key = "fixture-code-123"\nprint("hi")\n' },
    'key-file': { name: 'id_rsa', content: '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nfixture\n' },
  };
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.includes('/getFile?')) {
      const id = target.match(/file_id=([^&]+)/)[1];
      return Response.json({ ok: true, result: { file_path: `docs/${files[id].name}`, file_size: files[id].content.length } });
    }
    if (target.includes('/file/bot')) {
      const name = target.match(/docs\/(.+)$/)[1];
      const file = Object.values(files).find(x => x.name === name);
      return new Response(new TextEncoder().encode(file.content));
    }
    return Response.json({ ok: true });
  };
  try {
    const dispatched = [];
    const state = {
      async recordTelegramUserActivity() {},
      async recordCrossChannelActivity() {},
      async upsertClientProfile() {},
      async getClientProfile() { return { first_use_notified_at: Date.now() }; },
      async dispatchEvent(key, channel, payload, decision) {
        dispatched.push({ key, channel, payload, decision });
        return { status: 'queued', deduplicated: false };
      },
      async fetch() { return Response.json({ ok: true }); },
    };
    const env = {
      TELEGRAM_WEBHOOK_SECRET: 'tg-fixture', TELEGRAM_ALLOWED_CHAT_ID: '12345',
      TELEGRAM_BOT_TOKEN: 'bot-fixture', CF_WEBHOOK_SHARED_SECRET: DAEMON,
      BRIDGE_STATE: { getByName: () => state },
    };
    let i = 0;
    for (const [id, file] of Object.entries(files)) {
      i += 1;
      const res = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-fixture' },
        body: JSON.stringify({
          update_id: 900 + i,
          message: {
            message_id: 900 + i, chat: { id: 12345 }, from: { id: 99, first_name: 'Dev' },
            document: { file_id: id, mime_type: 'text/plain', file_name: file.name },
          },
        }),
      }), env, null);
      assert.equal(res.status, 200, id);
    }
    assert.equal(dispatched.length, 3);
    const all = JSON.stringify(dispatched);
    assert.equal(all.includes('fixture-env-123'), false);
    assert.equal(all.includes('fixture-code-123'), false);
    assert.equal(all.includes('BEGIN ' + 'OPENSSH PRIVATE KEY'), false);
    assert.match(dispatched[0].payload.document_excerpt, /Credential file refused/);
    assert.match(dispatched[1].payload.document_excerpt, /REDACTED/);
    assert.match(dispatched[2].payload.document_excerpt, /Credential file refused/);
  } finally { globalThis.fetch = originalFetch; }
});

// ---------- N139 mesh pinning / cost ----------
test('N139 pinned provider failure makes exactly one outbound fetch (no spray)', async () => {
  const hosts = [];
  const env = { ZAI_API_KEY: 'zai-fixture', GROQ_API_KEY: 'groq-fixture', COHERE_API_KEY: 'cohere-fixture' };
  await assert.rejects(executeLlmMeshCascade({
    task: 'hello', env, preferredProviders: ['zai'], max429Retries: 0,
    fetchImpl: async url => { hosts.push(new URL(url).hostname); return new Response('no', { status: 401 }); },
  }), /zai/);
  assert.deepEqual(hosts, ['api.z.ai']);
});

test('N139 widening requires explicit allowFallbackProviders', async () => {
  const hosts = [];
  const env = { ZAI_API_KEY: 'zai-fixture', GROQ_API_KEY: 'groq-fixture' };
  const res = await executeLlmMeshCascade({
    task: 'hello', env, preferredProviders: ['zai'], allowFallbackProviders: true, max429Retries: 0,
    fetchImpl: async url => {
      const host = new URL(url).hostname; hosts.push(host);
      if (host === 'api.z.ai') return new Response('no', { status: 401 });
      return Response.json({ choices: [{ message: { content: 'GROQ_OK' } }] });
    },
  });
  assert.equal(res.provider, 'groq');
  assert.deepEqual(hosts, ['api.z.ai', 'api.groq.com']);
});

test('N139 unknown-cost providers excluded by default, opt-in by name only', async () => {
  assert.equal(MESH_PROVIDER_CONFIGS.cheapllm.costTier, 'unknown');
  assert.equal(isMeshProviderCostAllowed('cheapllm', {}), false);
  assert.equal(isMeshProviderCostAllowed('cheapllm', { MESH_ALLOW_UNKNOWN_COST_PROVIDERS: 'cheapllm' }), true);
  assert.equal(isMeshProviderCostAllowed('zai', {}), true);
  let calls = 0;
  await assert.rejects(invokeOpenAiMeshProvider('cheapllm', {
    task: 'hi', env: { CHEAPLLM_API_KEY: 'fixture' },
    fetchImpl: async () => { calls += 1; return Response.json({ choices: [{ message: { content: 'x' } }] }); },
  }), /unknown cost tier/);
  assert.equal(calls, 0);
  // cascade with only unknown-cost configured: no fetch, $0 error
  await assert.rejects(executeLlmMeshCascade({
    task: 'hi', env: { CHEAPLLM_API_KEY: 'fixture' },
    fetchImpl: async () => { calls += 1; return Response.json({}); },
  }), /unknown cost tier|No configured/);
  assert.equal(calls, 0);
});

test('N139 OpenAlex key travels in header, never URL; response capped', async () => {
  let seenUrl; let seenHeaders;
  const out = await fetchOpenAlexContext({
    query: 'research evidence for sleep', env: { OPENALEX_API_KEY: 'oa-fixture-key' },
    fetchImpl: async (url, init) => {
      seenUrl = String(url); seenHeaders = init.headers;
      return Response.json({ results: [{ title: 'Study', publication_year: 2024, doi: 'https://doi.org/10.1234/x' }] });
    },
  });
  assert.match(out, /Study/);
  assert.equal(seenUrl.includes('oa-fixture-key'), false);
  assert.equal(seenUrl.includes('api_key'), false);
  assert.equal(seenHeaders.authorization, 'Bearer oa-fixture-key');
});

test('N139 recommendation never offers openrouter and preferred_model is not claimed $0', () => {
  const creative = recommendModelForUser({ dominant_category: 'Creative & Media' });
  assert.equal(creative.alternatives.includes('openrouter'), false);
  const preferred = recommendModelForUser({ dominant_category: 'General', preferred_model: 'some-paid-model-x' });
  assert.equal(preferred.cost_tier, 'unknown');
});
