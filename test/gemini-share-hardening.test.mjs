import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { handleIngress } from '../src/ingress.mjs';
import { handleOAuthRequest, sha256Base64Url } from '../src/oauth-mcp.mjs';
import { classifyDeterministicFailure } from '../src/cloud-executor.mjs';
import { negationCount, negationConflict, numericClaims, numericConflict } from '../src/dual-consensus.mjs';
import { executeLlmMeshCascade } from '../src/llm-mesh.mjs';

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

const { BridgeState } = await import('../src/worker.mjs');

function makeSqliteStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    sql: {
      exec(query, ...params) {
        const sql = String(query).trim();
        if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
          db.exec(sql);
          return { toArray: () => [], rowsWritten: 0 };
        }
        const stmt = db.prepare(query);
        const trimmed = sql.toUpperCase();
        if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || /\bRETURNING\b/i.test(query)) {
          const rows = stmt.all(...params);
          return { toArray: () => rows, rowsWritten: rows.length };
        }
        const res = stmt.run(...params);
        return { toArray: () => [], rowsWritten: Number(res.changes ?? 0) };
      },
    },
    transactionSync: fn => fn(),
  };
}

test('SEC-01: OAuth PIN rate-limit passes global:owner_pin + IP bucket', async () => {
  const seenCheck = [];
  const seenFail = [];
  const seenReset = [];
  const doState = {
    getOAuthClient: async () => ({ client_id: 'c1', client_name: 'Test', redirect_uris: ['https://chatgpt.com/cb'] }),
    claimOAuthConsent: async () => ({ ok: true }),
    checkOAuthPinRateLimit: async buckets => { seenCheck.push(buckets); return { allowed: true }; },
    recordOAuthPinFailure: async buckets => { seenFail.push(buckets); },
    resetOAuthPinFailures: async buckets => { seenReset.push(buckets); },
    consumeOAuthConsent: async () => {},
    createOAuthCode: async () => {},
    recordHopTelemetry: () => {},
  };
  const challenge = await sha256Base64Url('v'.repeat(43));
  const mkReq = (ip, pin) => new Request('https://bridge.test/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': ip },
    body: new URLSearchParams({
      response_type: 'code', client_id: 'c1', redirect_uri: 'https://chatgpt.com/cb',
      code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read',
      decision: 'approve', pin, consent_nonce: 'n1',
    }),
  });
  const env = { CF_OAUTH_OWNER_PIN: '00000000' };
  const bad = await handleOAuthRequest(mkReq('1.2.3.4', 'wrong-pin'), env, () => doState);
  assert.equal(bad.status, 403);
  assert.deepEqual(seenCheck[0], ['global:owner_pin', 'ip:1.2.3.4']);
  assert.deepEqual(seenFail[0], ['global:owner_pin', 'ip:1.2.3.4']);

  const ok = await handleOAuthRequest(mkReq('5.6.7.8', '00000000'), env, () => doState);
  assert.equal(ok.status, 302);
  assert.deepEqual(seenReset[0], ['global:owner_pin', 'ip:5.6.7.8']);
});

test('SEC-08: /webhooks/linear and /webhooks/notion verify HMAC before JSON.parse', async () => {
  const env = { LINEAR_WEBHOOK_SECRET: 'lin-sec', NOTION_WEBHOOK_SECRET: 'not-sec' };
  const ctx = { waitUntil: () => {} };
  const state = () => ({});

  const linRes = await handleIngress(new Request('https://bridge.test/webhooks/linear', {
    method: 'POST',
    headers: { 'linear-signature': 'deadbeef', 'content-type': 'application/json' },
    body: '{malformed-json',
  }), env, ctx, state);
  assert.equal(linRes.status, 401);

  const notRes = await handleIngress(new Request('https://bridge.test/webhooks/notion', {
    method: 'POST',
    headers: { 'x-notion-signature': 'sha256=deadbeef', 'content-type': 'application/json' },
    body: '{malformed-json',
  }), env, ctx, state);
  assert.equal(notRes.status, 401);
});

test('F-01/F-02: structured_verdict_partial is terminal in cloud-executor and mcp', () => {
  const detFromOutput = classifyDeterministicFailure({
    output: JSON.stringify({ verdict_version: 1, status: 'partial', summary: 'half done' }),
  });
  assert.deepEqual(detFromOutput, { deterministic: true, code: 'SCHEMA_REJECTION' });

  const detFromReason = classifyDeterministicFailure({
    error: 'Rejected false-success cloud output (structured_verdict_partial)',
  });
  assert.deepEqual(detFromReason, { deterministic: true, code: 'SCHEMA_REJECTION' });

  const mcpSrc = readFileSync(new URL('../src/mcp.mjs', import.meta.url), 'utf8');
  assert.match(mcpSrc, /'structured_verdict_partial'/);
});

test('failJob enforces lease_generation and lease_token before retry_wait already_failed', async () => {
  const storage = makeSqliteStorage();
  const bs = new BridgeState({ storage, waitUntil: () => {}, getWebSockets: () => [] }, {});
  bs.setControlMode('RUNNING', 'test');
  const key = 'job-retry-wait-fence';
  await bs.dispatchEvent(key, 'test', { task: 'test-fence' }, { mode: 'ops' });
  const claimed = bs.claimNextJob({ leaseMs: 60_000 });
  assert.ok(claimed?.lease_token);
  const firstFail = bs.failJob(key, 'transient error', null, false, {
    lease_generation: claimed.lease_generation,
    lease_token: claimed.lease_token,
  });
  assert.equal(firstFail.status, 'retry_wait');

  const staleGen = bs.failJob(key, 'err', null, false, {
    lease_generation: claimed.lease_generation - 1,
    lease_token: claimed.lease_token,
  });
  assert.equal(staleGen.fenced, true);
  assert.equal(staleGen.already_failed, undefined);

  const staleTok = bs.failJob(key, 'err', null, false, {
    lease_generation: claimed.lease_generation,
    lease_token: Number(claimed.lease_token) + 999,
  });
  assert.equal(staleTok.stale_lease, true);
  assert.equal(staleTok.already_failed, undefined);

  const sameHolder = bs.failJob(key, 'err', null, false, {
    lease_generation: claimed.lease_generation,
    lease_token: claimed.lease_token,
  });
  assert.equal(sameHolder.already_failed, true);
  assert.equal(sameHolder.status, 'retry_wait');
});

test('dual-consensus handles Arabic [وفبل] negation prefixes and compound units', () => {
  assert.equal(negationCount('النظام آمن ولا يوجد خطر'), 1);
  assert.equal(negationCount('فليس من الممكن ولن يعمل ولم يكتمل'), 3);
  assert.equal(negationConflict('الصمام آمن', 'الصمام آمن ولا يعمل'), false);
  assert.equal(negationConflict('يعمل الصمام', 'ولا يعمل الصمام'), true);

  const kj = numericClaims('ΔH = 100 kJ/mol at 298 K');
  assert.equal(kj.length, 2);
  assert.equal(kj[0].dimension, 'molar_energy');
  assert.equal(kj[1].dimension, 'temperature');
  assert.equal(numericConflict('100 kJ/mol', '100 K'), true);

  const kcal = numericClaims('23.9 kcal/mol');
  assert.equal(kcal[0].dimension, 'molar_energy');
  const flow = numericClaims('10 kg/h and 5 m3/h');
  assert.equal(flow[0].dimension, 'mass_flow');
  assert.equal(flow[1].dimension, 'volumetric_flow');
});

test('llm-mesh filters configured $0 providers before half-open probe selection', async () => {
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls++;
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: 'ok' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const now = Date.now();
  // Unconfigured provider (nvidia) has an earlier cooldown_until than configured (groq);
  // if unconfigured providers were not filtered first, nvidia would steal the half_open_probe slot.
  const healthMap = {
    nvidia: { cooldown_until: now + 10_000, consecutive_failures: 1 },
    groq: { cooldown_until: now + 30_000, consecutive_failures: 1 },
  };
  const res = await executeLlmMeshCascade({
    task: 'ping',
    env: { GROQ_API_KEY: 'test-groq-key' },
    healthMap,
    fetchImpl,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(res.provider, 'groq');
  assert.equal(res.output, 'ok');
});

test('cloud-agent-runner.yml uses explicit python3 env allowlist', () => {
  const wf = readFileSync(new URL('../.github/workflows/cloud-agent-runner.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /\.\.\.chemEnv\s*\}\s*=\s*process\.env/);
  for (const key of ['PATH', 'HOME', 'LANG', 'PYTHONPATH', 'CHEM_TOOL', 'CHEM_ARGS_JSON']) {
    assert.ok(wf.includes(`'${key}'`), `Expected ${key} in python3 allowlist`);
  }
});
