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
    if (url === 'cloudflare-workers-stub:DurableObject') return { format: 'module', shortCircuit: true, source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }' };
    if (url.endsWith('.sql')) return { format: 'module', shortCircuit: true, source: `export default ${JSON.stringify(readFileSync(new URL(url), 'utf8'))};` };
    return nextLoad(url, context);
  },
});

const [{ BridgeState, OAuthState }, { handleIngress }, { sha256Base64Url }, { classifyTopic }] = await Promise.all([
  import('../src/worker.mjs'), import('../src/ingress.mjs'), import('../src/oauth-mcp.mjs'), import('../src/personalization.mjs'),
]);
const ORIGIN = 'https://bridge.test';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const OWNER_PIN = 'residual-test-owner-pin';
const DAEMON_SECRET = 'residual-test-daemon-secret';
const HMAC_SECRET = 'residual-test-hmac-secret';
const MASTER_SECRET = 'residual-master-fixture'; // N134

function makeSqlCtx(db) {
  let alarmAt = null;
  let txDepth = 0;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    if (sql.includes(';') && sql.split(';').filter(x => x.trim()).length > 1 && params.length === 0) { db.exec(sql); return { rowsWritten: 0, toArray: () => [] }; }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) { const rows = stmt.all(...params); return { rowsWritten: rows.length, toArray: () => rows }; }
    const result = stmt.run(...params); return { rowsWritten: Number(result.changes ?? 0), toArray: () => [] };
  };
  return {
    getAlarm: () => alarmAt,
    ctx: { waitUntil() {}, getWebSockets: () => [], storage: { sql: { exec }, transactionSync(fn) { if (txDepth) return fn(); txDepth++; db.exec('BEGIN IMMEDIATE'); try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; } finally { txDepth--; } }, async getAlarm() { return alarmAt; }, async setAlarm(value) { alarmAt = value; } } },
  };
}

function fixture(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const oauthDb = new DatabaseSync(':memory:');
  const { ctx } = makeSqlCtx(db);
  const { ctx: oauthCtx } = makeSqlCtx(oauthDb);
  const env = { CF_WEBHOOK_SHARED_SECRET: DAEMON_SECRET, BRIDGE_MASTER_TOKEN: MASTER_SECRET, CF_HMAC_SECRET: HMAC_SECRET, CF_OAUTH_OWNER_PIN: OWNER_PIN, ...extraEnv };
  const state = new BridgeState(ctx, env);
  const oauth = new OAuthState(oauthCtx, env);
  env.BRIDGE_STATE = { getByName: () => state };
  if (!Object.hasOwn(extraEnv, 'OAUTH_STATE')) env.OAUTH_STATE = { getByName: () => oauth };
  const call = (path, init = {}) => handleIngress(new Request(/^https?:/.test(path) ? path : `${ORIGIN}${path}`, init), env);
  const postJson = (path, body, headers = {}) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { db, oauthDb, env, state, oauth, ctx, call, postJson, close: () => { db.close(); oauthDb.close(); } };
}

async function issueToken(f) {
  const registered = await f.postJson('/oauth/register', { client_name: 'Residual test', redirect_uris: [REDIRECT_URI] });
  assert.equal(registered.status, 201);
  const { client_id: clientId } = await registered.json();
  const verifier = 'residual-test-pkce-verifier-with-at-least-43-characters-123';
  const challenge = await sha256Base64Url(verifier);
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read mcp:write offline_access', resource: `${ORIGIN}/mcp`, state: 'residual' });
  const consent = await f.call(`/oauth/authorize?${params}`);
  assert.equal(consent.status, 200);
  const nonce = (await consent.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
  const authorized = await f.call('/oauth/authorize', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...Object.fromEntries(params), pin: OWNER_PIN, consent_nonce: nonce }) });
  assert.equal(authorized.status, 302);
  const code = new URL(authorized.headers.get('location')).searchParams.get('code');
  const tokenRes = await f.postJson('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: REDIRECT_URI, code, code_verifier: verifier });
  assert.equal(tokenRes.status, 200);
  return { clientId, ...(await tokenRes.json()) };
}

function slackActionHeaders(body, signingSecret, timestamp) {
  const signature = `v0=${createHmac('sha256', signingSecret).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature, 'content-type': 'application/x-www-form-urlencoded' };
}

test('OAuth refresh rejects explicit empty resource, defaults omission to /mcp, and SQLite replay revokes family', async () => {
  const f = fixture();
  const oauthRig = fixture();
  try {
    const tok = await issueToken(f);
    const empty = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: tok.clientId, refresh_token: tok.refresh_token, resource: ' ' });
    assert.equal(empty.status, 400);
    assert.deepEqual(await empty.json(), { error: 'invalid_target' });
    const invalid = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: tok.clientId, refresh_token: tok.refresh_token, resource: 'not a URL' });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'invalid_target' });
    const omitted = await f.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: tok.clientId, refresh_token: tok.refresh_token });
    assert.equal(omitted.status, 200);
    const rotated = await omitted.json();
    assert.equal(rotated.resource, `${ORIGIN}/mcp`);

    const oauth = new OAuthState(oauthRig.state.ctx, oauthRig.env);
    const isolatedEnv = { ...f.env, OAUTH_STATE: { getByName: () => oauth }, BRIDGE_STATE: { getByName: () => f.state } };
    const isolated = (path, init = {}) => handleIngress(new Request(`${ORIGIN}${path}`, init), isolatedEnv);
    const second = await issueToken({ postJson: (p,b,h) => isolated(p,{method:'POST',headers:{'content-type':'application/json',...h},body:JSON.stringify(b)}), call: isolated });
    const rotate = await isolated('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: second.clientId, refresh_token: second.refresh_token }) });
    assert.equal(rotate.status, 200);
    const newer = await rotate.json();
    const refreshRow = oauthRig.db.prepare('SELECT family_id FROM oauth_refresh_tokens WHERE token_hash=?').get(await (await import('../src/oauth-mcp.mjs')).sha256Hex(second.refresh_token));
    assert.ok(refreshRow.family_id);
    const replay = await isolated('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: second.clientId, refresh_token: second.refresh_token }) });
    assert.equal(replay.status, 400);
    assert.equal(oauthRig.db.prepare('SELECT COUNT(*) AS n FROM oauth_refresh_tokens WHERE family_id=? AND revoked=1').get(refreshRow.family_id).n, 2);
    const revoked = await isolated('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'refresh_token', client_id: second.clientId, refresh_token: newer.refresh_token }) });
    assert.equal(revoked.status, 400);
  } finally { f.close(); oauthRig.close(); }
});

test('Linear body SHA256 dedup ignores two distinct delivery IDs', async () => {
  const f = fixture({ LINEAR_WEBHOOK_SECRET: 'linear-residual-secret' });
  try {
    const body = JSON.stringify({ webhookTimestamp: Math.floor(Date.now()/1000), type: 'Issue', action: 'create', data: { id: 'residual-issue', title: 'dedupe' } });
    const signature = createHmac('sha256', 'linear-residual-secret').update(body).digest('hex');
    const send = id => f.call('/webhooks/linear', { method: 'POST', headers: { 'content-type': 'application/json', 'linear-signature': signature, 'linear-delivery': id }, body });
    assert.equal((await (await send('delivery-one')).json()).deduplicated, false);
    assert.equal((await (await send('delivery-two')).json()).deduplicated, true);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM inbound_events WHERE event_id LIKE 'linear_body:%'").get().n, 1);
  } finally { f.close(); }
});

test('Slack HITL actor mismatch is 409 and leaves approval pending', async () => {
  const f = fixture({ SLACK_SIGNING_SECRET: 'slack-residual-secret', SLACK_TEAM_ID: 'T1', SLACK_HITL_ALLOWED_USERS: 'expected-user' });
  try {
    f.state.createApproval({ approvalId: 'actor-bound-approval', jobKey: 'job', action: 'builder-reviewer', channel: 'C1', messageTs: '1.1', expectedActor: 'expected-user' });
    const timestamp = String(Math.floor(Date.now()/1000));
    const form = new URLSearchParams({ payload: JSON.stringify({ team: { id: 'T1' }, user: { id: 'U1', username: 'expected-user' }, actions: [{ action_id: 'bridge_hitl_approve', value: 'actor-bound-approval' }] }) }).toString();
    const response = await f.call('/webhooks/slack/actions', { method: 'POST', headers: slackActionHeaders(form, 'slack-residual-secret', timestamp), body: form });
    assert.equal(response.status, 409);
    assert.match(await response.text(), /Approver does not match bound actor/);
    assert.equal(f.db.prepare('SELECT status,decided_by FROM hitl_approvals WHERE approval_id=?').get('actor-bound-approval').status, 'PENDING');
    assert.equal(f.state.resolveApproval('actor-bound-approval', { status: 'APPROVED', decidedBy: 'other-user' }).actor_mismatch, true);
  } finally { f.close(); }
});

test('purgeJobs confirmAll purges all statuses while unfiltered admin route is guarded', async () => {
  const f = fixture();
  try {
    for (const [key, status] of [['purge-queued', 'queued'], ['purge-done', 'blocked'], ['purge-dead', 'dead_letter']]) {
      f.state.dispatchEvent(key, 'test', { task: key }, { mode: 'router', task: key });
      if (status !== 'queued') f.db.prepare('UPDATE jobs SET status=? WHERE idempotency_key=?').run(status, key);
    }
    const daemonDenied = await f.postJson('/admin/purge-jobs', {}, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(daemonDenied.status, 401); // N134 daemon cannot purge
    const denied = await f.postJson('/admin/purge-jobs', {}, { authorization: `Bearer ${MASTER_SECRET}` });
    assert.equal(denied.status, 400);
    const result = f.state.purgeJobs({ confirmAll: true, actor: 'residual-test' });
    assert.equal(result.purged, 3);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
  } finally { f.close(); }
});

test('scheduleMaintenance retry agent filter excludes bare antigravity', async () => {
  const f = fixture();
  try {
    await f.state.dispatchEvent('retry-antigravity', 'test', { task: 'retry' }, { mode: 'router', task: 'retry', target_agent: 'antigravity' });
    await f.state._alarmChain;
    f.db.prepare("UPDATE jobs SET status='retry_wait', next_run_at=? WHERE idempotency_key=?").run(Date.now() + 60_000, 'retry-antigravity');
    await f.ctx.storage.setAlarm(null);
    await f.state.scheduleMaintenance(Date.now());
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='retry_wait' AND target_agent='antigravity'").get().n, 1);
    assert.ok(Math.abs((await f.ctx.storage.getAlarm()) - (Date.now() + 6 * 60 * 60 * 1000)) < 1000);
  } finally { f.close(); }
});
