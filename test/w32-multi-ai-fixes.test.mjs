import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { handleIngress } from '../src/ingress.mjs';
import { handleOAuthRequest, sha256Base64Url, sha256Hex } from '../src/oauth-mcp.mjs';
import { readBoundedJsonBody } from '../src/security.mjs';

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'stub:durable-object', shortCircuit: true };
    if (specifier.endsWith('.sql')) return { url: new URL(specifier, context.parentURL).href, shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'stub:durable-object') {
      return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    }
    if (url.endsWith('.sql')) {
      return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    }
    return nextLoad(url, context);
  },
});
const { BridgeState, OAuthState } = await import('../src/worker.mjs');
hooks.deregister();

function sqliteState(t, State, env = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ctx = {
    storage: {
      sql: {
        exec(query, ...params) {
          assert.ok(params.length <= 100, 'Durable Object SQL bind limit');
          if (!params.length && query.split(';').filter(part => part.trim()).length > 1) {
            db.exec(query);
            return { rowsRead: 0, rowsWritten: 0, toArray: () => [] };
          }
          const stmt = db.prepare(query);
          if (stmt.columns().length) {
            const rows = stmt.all(...params);
            return { rowsRead: rows.length, rowsWritten: 0, toArray: () => rows };
          }
          const { changes } = stmt.run(...params);
          return { rowsRead: 0, rowsWritten: Number(changes), toArray: () => [] };
        },
      },
      transactionSync(fn) {
        db.exec('BEGIN');
        try {
          const result = fn();
          db.exec('COMMIT');
          return result;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
  return { db, state: new State(ctx, env) };
}

test('wildcard pulls reach matches beyond the scan window and ACKs preserve gaps', t => {
  const { state, db } = sqliteState(t, BridgeState, { SUBJECT_ROUTER_ENABLED: '1' });
  const insert = db.prepare("INSERT INTO event_log (subject, dedup_key, payload_json, published_at) VALUES (?, ?, '{}', 0)");
  for (let i = 0; i < 1001; i++) insert.run('jobs.bad.extra.done', String(i));
  const first = Number(insert.run('jobs.build.done', 'first').lastInsertRowid);
  for (let i = 0; i < 1001; i++) insert.run('jobs.build.pending', String(i));
  const second = Number(insert.run('jobs.test.done', 'second').lastInsertRowid);
  const scope = { consumer: 'runner', pattern: 'jobs.*.done' };
  const pull = () => state.pullSubject({ ...scope, batch: 1 }).messages.map(row => row.seq);
  const ack = seq => state.resolveSubjectDelivery({ ...scope, seq, action: 'ack' });

  assert.deepEqual(pull(), [first]);
  assert.deepEqual(pull(), [second]);
  assert.equal(ack(second).offset_seq, 0);
  assert.equal(ack(first).offset_seq, second);
  assert.deepEqual(pull(), []);
});

test('subject wildcards respect token positions and require a nonempty trailing match', t => {
  const { state } = sqliteState(t, BridgeState, { SUBJECT_ROUTER_ENABLED: '1' });
  const subjects = ['jobs.build.done', 'jobs.build.done.one', 'jobs.build.done.one.two', 'jobs.build.extra.done.one', 'jobs.x_done.one'];
  for (const subject of subjects) state.publishSubject({ subject, dedupKey: subject });
  const pull = pattern => state.pullSubject({ consumer: pattern, pattern }).messages.map(row => row.subject);
  assert.deepEqual(pull('jobs.*.done.>'), subjects.slice(1, 3));
  assert.deepEqual(pull('jobs.*.done'), subjects.slice(0, 1));
  assert.deepEqual(pull('jobs.x_done.>'), subjects.slice(4));
  assert.deepEqual(pull('jobs.x_done.one'), subjects.slice(4));
  assert.deepEqual(pull('>'), subjects);
});

test('the default-off router returns disabled before accessing storage', () => {
  const disabled = Object.create(BridgeState.prototype);
  disabled.env = {};
  assert.equal(disabled.pullSubject({ consumer: 'runner', pattern: 'jobs.>' }).reason, 'subject_router_disabled');
  assert.equal(disabled.resolveSubjectDelivery({ consumer: 'runner', pattern: 'jobs.>', seq: 1, action: 'ack' }).reason, 'subject_router_disabled');
});

test('wildcard scan fits the Durable Object SQL bind limit for a maximum-length pattern', t => {
  const { state } = sqliteState(t, BridgeState, { SUBJECT_ROUTER_ENABLED: '1' });
  const prefix = 'a.'.repeat(127);
  const { seq } = state.publishSubject({ subject: prefix + 'b', dedupKey: 'long' });
  const scope = { consumer: 'runner', pattern: prefix + '*' };
  assert.equal(state.pullSubject(scope).messages[0].seq, seq);
  assert.equal(state.resolveSubjectDelivery({ ...scope, seq, action: 'ack' }).offset_seq, seq);
});

const origin = 'https://bridge.test';
const audience = `${origin}/mcp`;
const redirectUri = 'https://client.test/callback';
const verifier = 'local-test-verifier-for-authorization-code-exchange';

function mcpRequest(method, id, params) {
  const secret = 'w32-local-mcp-fixture';
  const request = new Request(audience, {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method, id, params }),
  });
  return handleIngress(request, { CF_WEBHOOK_SHARED_SECRET: secret, BRIDGE_STATE: { getByName: () => ({}) } });
}

test('MCP initialization selects only the implemented revision', async () => {
  for (const protocolVersion of ['2025-03-26', '2026-07-28', '2099-01-01', undefined]) {
    const response = await mcpRequest('initialize', 1, { protocolVersion });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.protocolVersion, '2025-03-26');
  }
});

test('legacy MCP ping returns an empty result and notifications return no body', async () => {
  const response = await mcpRequest('ping', 'heartbeat');
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 'heartbeat', result: {} });
  const notification = await mcpRequest('ping');
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  assert.equal((await (await mcpRequest('unknown', 2)).json()).error.code, -32601);
});

async function tokenFixture(t, code) {
  const { db, state } = sqliteState(t, OAuthState);
  const codeHash = await sha256Hex(code);
  const clientId = 'w32-local-client';
  state.registerOAuthClient({ clientId, clientName: 'W32 test', redirectUris: [redirectUri] });
  state.createOAuthCode({
    code: codeHash, clientId, redirectUri, codeChallenge: await sha256Base64Url(verifier),
    scope: 'mcp:read', audience, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  function exchange(extra, { bom = '', form = false } = {}) {
    const params = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier, ...extra };
    return handleOAuthRequest(new Request(`${origin}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json' },
      body: bom + (form ? new URLSearchParams(params).toString() : JSON.stringify(params)),
    }), {}, () => state);
  }
  return { db, exchange, used: () => db.prepare('SELECT used FROM oauth_codes WHERE code=?').get(codeHash).used };
}

test('OAuth resource mismatch leaves the code unused and allows a matching retry', async t => {
  const { db, exchange, used } = await tokenFixture(t, 'w32-mismatch');
  for (const [resource, error] of [
    [`${origin}/a2a`, 'invalid_target'], ['', 'invalid_target'], ['/mcp', 'invalid_target'],
    [`${audience}#`, 'invalid_target'], [null, 'invalid_request'],
  ]) {
    const response = await exchange({ resource });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, error);
    assert.equal(used(), 0);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM oauth_tokens').get().n, 0);
  const response = await exchange({ resource: `${audience}/` }, { form: true });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).resource, audience);
  assert.equal(used(), 1);
});

test('OAuth JSON token exchange strips the leading BOM and preserves the stored audience when omitted', async t => {
  const { exchange, used } = await tokenFixture(t, 'w32-bom');
  const response = await exchange({}, { bom: '\uFEFF' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).resource, audience);
  assert.equal(used(), 1);
});

test('bounded JSON accepts a split leading UTF-8 BOM and still counts its bytes', async () => {
  const expected = { text: 'inside\uFEFFtext' };
  const bytes = new TextEncoder().encode('\uFEFF' + JSON.stringify(expected));
  const stream = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.subarray(0, 1));
      controller.enqueue(bytes.subarray(1, 2));
      controller.enqueue(bytes.subarray(2));
      controller.close();
    },
  }));
  assert.deepEqual(await readBoundedJsonBody(stream(), bytes.length), expected);
  await assert.rejects(readBoundedJsonBody(stream(), bytes.length - 1), { code: 'PAYLOAD_TOO_LARGE' });
});
