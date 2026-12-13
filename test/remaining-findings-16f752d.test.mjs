// Remaining-findings wave on main 16f752d: verdict partial/reject/job
// binding, OAuth SEC01/02/03/04, strict failJob lease, WS subprotocol
// auth, GAS header-only signature. $0, synthetic fixtures only.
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

const { BridgeState, verifyPreCommitJobOutcome } = await import('../src/worker.mjs');
const { structuredVerdictGate } = await import('../src/verdict.mjs');
const { handleOAuthRequest, sha256Hex } = await import('../src/oauth-mcp.mjs');
const { handleIngress } = await import('../src/ingress.mjs');

function createRig() {
  const db = new DatabaseSync(':memory:');
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql); return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows };
    }
    const result = stmt.run(...params);
    return { rowsWritten: Number(result.changes || 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {}, getWebSockets: () => [],
    storage: {
      sql: { exec },
      transactionSync(fn) {
        db.exec('SAVEPOINT t');
        try { const r = fn(); db.exec('RELEASE t'); return r; }
        catch (e) { db.exec('ROLLBACK TO t'); db.exec('RELEASE t'); throw e; }
      },
      async getAlarm() { return null; }, async setAlarm() {},
    },
  };
  return { db, state: new BridgeState(ctx, {}) };
}

test('verdict: partial never success, privileged reject fails, job replay mismatches', () => {
  const partial = JSON.stringify({ verdict_version: 1, status: 'partial', evidence: [{ kind: 'file', ref: 'a.md' }] });
  assert.equal(structuredVerdictGate(partial), 'structured_verdict_partial');
  assert.equal(verifyPreCommitJobOutcome(partial, {}).invalid, true);
  assert.equal(structuredVerdictGate('{"approved":false}', { mode: 'builder-reviewer' }), 'structured_verdict_rejected');
  assert.equal(structuredVerdictGate('{"verdict":"rejected"}', { mode: 'autonomous-pipeline' }), 'structured_verdict_rejected');
  const replay = JSON.stringify({ verdict_version: 1, job_id: 'job-a', agent: 'codex', status: 'succeeded', evidence: [{ kind: 'test', ref: '1/1' }] });
  assert.equal(verifyPreCommitJobOutcome(replay, { expectedAgent: 'codex', expectedJobId: 'job-b' }).reason, 'structured_verdict_job_mismatch');
  assert.equal(verifyPreCommitJobOutcome(replay, { expectedAgent: 'codex', expectedJobId: 'job-a' }).invalid, false);
});

test('failJob: strict running job requires lease_token, holder still succeeds', async () => {
  const { db, state } = createRig();
  try {
    state.setControlMode('RUNNING');
    await state.dispatchEvent('strict-fail-1', 'test', { task: 't' }, { mode: 'router', task: 't', target_agent: 'codex' });
    const claimed = state.claimNextJob({ targetAgent: 'codex', legacyFenceMode: false });
    const omitted = state.failJob('strict-fail-1', 'boom', null, false, { lease_generation: claimed.lease_generation });
    assert.equal(omitted.updated, false);
    assert.equal(omitted.stale_lease, true);
    assert.equal(state.jobStatus('strict-fail-1').status, 'running');
    const ok = state.failJob('strict-fail-1', 'boom', null, false, { lease_token: claimed.lease_token, lease_generation: claimed.lease_generation });
    assert.equal(ok.status, 'retry_wait');
  } finally { db.close(); }
});

test('OAuth SEC02+SEC03: unresolvable CIMD without assertion fails closed, fetch cached', async () => {
  let fetches = 0;
  const env = { CIMD_FETCH: async () => { fetches += 1; return new Response('nope', { status: 500 }); } };
  const state = { getOAuthClient: async () => null };
  const call = () => handleOAuthRequest(new Request('https://bridge.test/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ grant_type: 'authorization_code', code: 'x', client_id: 'https://client.example/metadata.json', redirect_uri: 'https://client.example/cb', code_verifier: 'v'.repeat(50) }),
  }), env, () => state);
  const first = await call();
  assert.equal(first.status, 401);
  assert.match((await first.json()).error_description, /could not be resolved/);
  const second = await call();
  assert.equal(second.status, 401);
  assert.equal(fetches, 1, 'negative CIMD result cached (single-flight/TTL)');
});

test('OAuth SEC01: PIN bucket is IP-primary, client rotation cannot reset it', () => {
  const src = readFileSync(new URL('../src/oauth-mcp.mjs', import.meta.url), 'utf8');
  assert.match(src, /const bucket = getClientRateBucket\(request\); \/\/ SEC01/);
  assert.doesNotMatch(src, /getClientRateBucket\(request\)\}:\$\{clientId\}/);
});

test('MCP SEC04: mcp:read alone cannot call private tools', async () => {
  const token = 'ab_oauth_readonly_fixture';
  const state = {
    verifyOAuthToken: async hash => hash === await sha256Hex(token)
      ? { valid: true, scope: 'mcp:read', audience: 'https://bridge.test/mcp' } : { valid: false },
    fetch: async () => Response.json({ ok: true }),
  };
  const env = { BRIDGE_STATE: { getByName: () => state } };
  const call = name => handleIngress(new Request('https://bridge.test/mcp', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }),
  }), env);
  const denied = await call('bridge_chat_read');
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get('www-authenticate'), /scope="mcp:private"/);
});

test('WS daemon: subprotocol credential accepted, wrong credential rejected', async () => {
  const env = {
    CF_WEBHOOK_SHARED_SECRET: 'ws-fixture-secret',
    BRIDGE_STATE: { getByName: () => ({ fetch: async () => new Response('ws-ok') }) },
  };
  const proto = `bridge-daemon-v1, bridge-daemon-auth.${Buffer.from('ws-fixture-secret').toString('base64url')}`;
  const ok = await handleIngress(new Request('https://bridge.test/ws/daemon', { headers: { upgrade: 'websocket', 'sec-websocket-protocol': proto } }), env);
  assert.equal(ok.status, 200);
  const bad = await handleIngress(new Request('https://bridge.test/ws/daemon', {
    headers: { upgrade: 'websocket', 'sec-websocket-protocol': `bridge-daemon-v1, bridge-daemon-auth.${Buffer.from('wrong').toString('base64url')}` },
  }), env);
  assert.equal(bad.status, 401);
});

test('GAS: signature headers only, no query-param fallback', () => {
  const src = readFileSync(new URL('../scripts/gmail-instinct-apps-script.gs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /params\.(ts|sig|timestamp|signature)/);
  assert.match(src, /Header-only/);
});
