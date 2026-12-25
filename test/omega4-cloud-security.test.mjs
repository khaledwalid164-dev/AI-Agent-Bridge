import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') {
      return { url: 'cloudflare-workers-stub:DurableObject', shortCircuit: true };
    }
    if (specifier.endsWith('.sql')) {
      const targetUrl = new URL(specifier, context.parentURL).href;
      return { url: targetUrl, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare-workers-stub:DurableObject') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    if (url.endsWith('.sql')) {
      const filePath = new URL(url);
      const sqlText = readFileSync(filePath, 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(sqlText)};`,
      };
    }
    return nextLoad(url, context);
  },
});

const [{ BridgeState, OAuthState }, { completionReplySummary, deliverReplyTarget, handleIngress }, { sha256Base64Url, sha256Hex }, { CLOUD_ONLY_TARGET_AGENTS, detectFalseSuccessOutput, executeOnCloud, isCloudEligible }, { runCloudExecutionForJob }, { assertPublicUrl, canonicalJsonStringify, redactSensitiveText }] = await Promise.all([
  import('../src/worker.mjs'),
  import('../src/ingress.mjs'),
  import('../src/oauth-mcp.mjs'),
  import('../src/cloud-executor.mjs'),
  import('../src/mcp.mjs'),
  import('../src/security.mjs'),
]);

const ORIGIN = 'https://bridge.test';
const REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect';
const DAEMON_SECRET = 'omega4-daemon-secret-value';
const HMAC_SECRET = 'omega4-independent-hmac-secret-value';
const MASTER_SECRET = 'omega4-master-fixture'; // N134 admin surface
const OWNER_PIN = 'omega4-dedicated-owner-pin';

function makeRealSqlCtx(db, waitUntilTasks) {
  let alarmAt = null;
  let txDepth = 0;
  const execSql = (query, ...params) => {
    const trimmed = String(query).trim();
    const firstWord = trimmed.split(/\s+/)[0]?.toUpperCase() || '';
    const hasReturning = /\bRETURNING\b/i.test(trimmed);
    const looksMultiStatement = trimmed.includes(';') && trimmed.split(';').filter(s => s.trim()).length > 1 && params.length === 0;
    if (looksMultiStatement) {
      db.exec(query);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(query);
    if (firstWord === 'SELECT' || firstWord === 'PRAGMA' || hasReturning) {
      const rows = stmt.all(...params);
      return {
        rowsWritten: hasReturning ? rows.length : 0,
        toArray: () => rows,
      };
    }
    const info = stmt.run(...params);
    return {
      rowsWritten: Number(info.changes ?? 0),
      toArray: () => [],
    };
  };
  return {
    getAlarm: () => alarmAt,
    ctx: {
      waitUntil: promise => { if (promise && typeof promise.then === 'function') waitUntilTasks.push(promise); },
      getWebSockets: () => [],
      storage: {
        sql: { exec: execSql },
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
        async getAlarm() { return alarmAt; },
        async setAlarm(ts) { alarmAt = ts; },
      },
    },
  };
}

function createRealDurableObjectEnv(extraEnv = {}) {
  const db = new DatabaseSync(':memory:');
  const oauthDb = new DatabaseSync(':memory:');
  const waitUntilTasks = [];
  const main = makeRealSqlCtx(db, waitUntilTasks);
  const oauthCtxHolder = makeRealSqlCtx(oauthDb, waitUntilTasks);

  const env = {
    CF_WEBHOOK_SHARED_SECRET: DAEMON_SECRET,
    BRIDGE_MASTER_TOKEN: MASTER_SECRET,
    CF_HMAC_SECRET: HMAC_SECRET,
    CF_OAUTH_OWNER_PIN: OWNER_PIN,
    ...extraEnv,
  };
  const doInstance = new BridgeState(main.ctx, env);
  const oauthInstance = new OAuthState(oauthCtxHolder.ctx, env);
  env.BRIDGE_STATE = { getByName: () => doInstance };
  if (!Object.hasOwn(extraEnv, 'OAUTH_STATE')) env.OAUTH_STATE = { getByName: () => oauthInstance };

  const call = (path, init = {}) => handleIngress(
    new Request(/^https?:\/\//.test(path) ? path : `${ORIGIN}${path}`, init),
    env,
  );
  const postJson = (path, body, headers = {}) => call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  return { db, oauthDb, env, doInstance, oauthInstance, call, postJson, waitUntilTasks, getAlarm: main.getAlarm, close: () => { db.close(); oauthDb.close(); } };
}

function hmacHeaders(body, secret = HMAC_SECRET) {
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`;
  return { 'x-bridge-timestamp': ts, 'x-bridge-signature': sig };
}

async function oauthAuthorizeAndToken(rig, { scope = 'mcp:read mcp:write offline_access', resource = `${ORIGIN}/mcp` } = {}) {
  const reg = await rig.postJson('/oauth/register', { client_name: 'Regression Client', redirect_uris: [REDIRECT_URI] });
  assert.equal(reg.status, 201);
  const { client_id: clientId } = await reg.json();
  const verifier = 'omega4-pkce-verifier-with-sufficient-entropy-0123456789';
  const challenge = await sha256Base64Url(verifier);
  const consentRes = await rig.call(`/oauth/authorize?${new URLSearchParams({
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope,
    resource,
    state: 'state-1',
  })}`);
  assert.equal(consentRes.status, 200);
  const html = await consentRes.text();
  const nonce = html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
  assert.ok(nonce);

  const authRes = await rig.call('/oauth/authorize', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope,
      resource,
      state: 'state-1',
      consent_nonce: nonce,
      pin: OWNER_PIN,
    }),
  });
  assert.equal(authRes.status, 302);
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const tokRes = await rig.postJson('/oauth/token', {
    grant_type: 'authorization_code',
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code,
    code_verifier: verifier,
  });
  assert.equal(tokRes.status, 200);
  return { clientId, ...(await tokRes.json()) };
}

test('A1: dedicated PIN required, daemon secret fallback rejected, and DO rate limit locks out brute force', async () => {
  const missingPin = createRealDurableObjectEnv({ CF_OAUTH_OWNER_PIN: '' });
  const sharedPin = createRealDurableObjectEnv({ CF_OAUTH_OWNER_PIN: DAEMON_SECRET });
  try {
    for (const rig of [missingPin, sharedPin]) {
      const reg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI] });
      const { client_id: clientId } = await reg.json();
      const challenge = await sha256Base64Url('verifier-a1-123456789012345678901234567890');
      const g = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256' })}`);
      const nonce = (await g.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
      const p = await rig.call('/oauth/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', consent_nonce: nonce, pin: DAEMON_SECRET }),
      });
      assert.equal(p.status, 503);
      assert.equal((await p.json()).error, 'auth_misconfigured');
    }
  } finally {
    missingPin.close();
    sharedPin.close();
  }

  const rig = createRealDurableObjectEnv();
  try {
    const reg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI] });
    const { client_id: clientId } = await reg.json();
    const challenge = await sha256Base64Url('verifier-lockout-123456789012345678901234');
    const getConsent = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'lk' })}`);
    let nonce = (await getConsent.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];

    for (let i = 0; i < 5; i += 1) {
      const failRes = await rig.call('/oauth/authorize', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.77' },
        body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 'lk', consent_nonce: nonce, pin: 'wrong-pin' }),
      });
      assert.equal(failRes.status, 403);
      const html = await failRes.text();
      nonce = html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1] || nonce;
    }

    const lockedRes = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '198.51.100.77' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 'lk', consent_nonce: nonce, pin: OWNER_PIN }),
    });
    assert.equal(lockedRes.status, 429);
    assert.ok(Number(lockedRes.headers.get('retry-after')) > 0);
  } finally {
    rig.close();
  }
});

test('A2: consent page emits clickjacking headers, DCR trust warning, and single-use GET->POST binding', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    const reg = await rig.postJson('/oauth/register', { client_name: 'Spoofed Name', redirect_uris: [REDIRECT_URI] });
    const { client_id: clientId } = await reg.json();
    const challenge = await sha256Base64Url('verifier-a2-123456789012345678901234567890');

    const forged = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', pin: OWNER_PIN }),
    });
    assert.equal(forged.status, 403);
    assert.match(await forged.text(), /Authorization session missing/);

    const consent = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's1' })}`);
    assert.equal(consent.status, 200);
    assert.match(consent.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(consent.headers.get('x-frame-options'), 'DENY');
    const html = await consent.text();
    assert.match(html, /Unverified dynamic client registration/);
    assert.match(html, /Redirect Host:.*https:\/\/chatgpt\.com/);
    const nonce = html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];

    const approve = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', consent_nonce: nonce, pin: OWNER_PIN }),
    });
    assert.equal(approve.status, 302);

    const replayApprove = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', consent_nonce: nonce, pin: OWNER_PIN }),
    });
    assert.equal(replayApprove.status, 403);
  } finally {
    rig.close();
  }
});

test('A3 & A10: server advertises honest auth methods and private_key_jwt blocks missing or replayed jti', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    const meta = await (await rig.call('/.well-known/oauth-authorization-server')).json();
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none', 'private_key_jwt']);
    assert.equal(meta.revocation_endpoint, `${ORIGIN}/oauth/revoke`);

    const badReg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'client_secret_post' });
    assert.equal(badReg.status, 400);

    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    pubJwk.kid = 'k1';
    const reg = await rig.postJson('/oauth/register', {
      client_name: 'JWT Client',
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: { keys: [pubJwk] },
    });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = await reg.json();
    const verifier = 'verifier-jwt-client-12345678901234567890123456';
    const challenge = await sha256Base64Url(verifier);
    const consent = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 'j' })}`);
    const nonce = (await consent.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
    const authRes = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', state: 'j', consent_nonce: nonce, pin: OWNER_PIN }),
    });
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');

    const noAssertion = await rig.postJson('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: REDIRECT_URI, code, code_verifier: verifier });
    assert.equal(noAssertion.status, 401);

    const b64u = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const signAssertion = async jti => {
      const h = b64u({ alg: 'ES256', typ: 'JWT', kid: 'k1' });
      const p = b64u({ iss: clientId, sub: clientId, aud: ORIGIN, exp: Math.floor(Date.now() / 1000) + 120, jti });
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
      return `${h}.${p}.${Buffer.from(sig).toString('base64url')}`;
    };

    const jwt1 = await signAssertion('unique-jti-1');
    const tok = await rig.postJson('/oauth/token', {
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code,
      code_verifier: verifier,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: jwt1,
    });
    assert.equal(tok.status, 200);
    const issued = await tok.json();

    const replayJti = await rig.postJson('/oauth/token', {
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: issued.refresh_token,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: jwt1,
    });
    assert.equal(replayJti.status, 401);
    assert.match((await replayJti.json()).error_description, /jti replay/);
  } finally {
    rig.close();
  }
});

test('A4 & A9: per-tool MCP scopes, OAuth bridge:control block, and /a2a audience + scope checks', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    assert.equal((await rig.call('/.well-known/oauth-protected-resource/a2a').then(r => r.json())).resource, `${ORIGIN}/a2a`);
    const reg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI] });
    const { client_id: clientId } = await reg.json();
    const challenge = await sha256Base64Url('verifier-a4-123456789012345678901234567890');
    const ctrlForbidden = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read bridge:control' })}`);
    assert.equal(ctrlForbidden.status, 400);
    assert.equal((await ctrlForbidden.json()).error, 'invalid_scope');

    const readTok = await oauthAuthorizeAndToken(rig, { scope: 'mcp:read' });
    const mcpCall = (token, name, args = {}) => rig.postJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { authorization: `Bearer ${token}`, accept: 'application/json' });

    assert.equal((await mcpCall(readTok.access_token, 'bridge_status')).status, 200);
    const writeDenied = await mcpCall(readTok.access_token, 'bridge_dispatch', { idempotency_key: 'ro-1', task: 'should fail' });
    assert.equal(writeDenied.status, 403);
    assert.match(writeDenied.headers.get('www-authenticate'), /error="insufficient_scope"/);
    assert.match(writeDenied.headers.get('www-authenticate'), /scope="mcp:write"/);

    const writeTok = await oauthAuthorizeAndToken(rig, { scope: 'mcp:read mcp:write' });
    const ctrlDenied = await mcpCall(writeTok.access_token, 'bridge_control', { mode: 'PAUSED' });
    assert.equal(ctrlDenied.status, 403);
    assert.match(ctrlDenied.headers.get('www-authenticate'), /scope="bridge:control"/);

    const crossAud = await rig.postJson('/a2a', { jsonrpc: '2.0', id: 1, method: 'tasks/send', params: { id: 'a2a-x', task: 'hi' } }, { authorization: `Bearer ${writeTok.access_token}` });
    assert.equal(crossAud.status, 401);

    const a2aRead = await oauthAuthorizeAndToken(rig, { scope: 'mcp:read', resource: `${ORIGIN}/a2a` });
    const a2aWriteDenied = await rig.postJson('/a2a', { jsonrpc: '2.0', id: 2, method: 'tasks/send', params: { id: 'a2a-read-only', task: 'must not enqueue' } }, { authorization: `Bearer ${a2aRead.access_token}` });
    assert.equal(a2aWriteDenied.status, 403);
    assert.match(a2aWriteDenied.headers.get('www-authenticate'), /oauth-protected-resource\/a2a/);
    const scopeAudits = rig.db.prepare("SELECT COUNT(*) AS count FROM audit_events WHERE event_type='scope_denied' AND source='a2a'").get().count;
    assert.equal(scopeAudits, 1);
  } finally {
    rig.close();
  }
});

test('A5, A6, A7: 1h access TTL, refresh replay revokes whole family, /oauth/revoke, RFC9700 fragments, DCR limits', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    const fragReg = await rig.postJson('/oauth/register', { redirect_uris: [`${REDIRECT_URI}#frag`] });
    assert.equal(fragReg.status, 400);
    assert.equal((await fragReg.json()).error, 'invalid_redirect_uri');

    const tok1 = await oauthAuthorizeAndToken(rig);
    assert.equal(tok1.expires_in, 3600);

    const rot1 = await rig.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: tok1.clientId, refresh_token: tok1.refresh_token, resource: `${ORIGIN}/mcp` });
    assert.equal(rot1.status, 200);
    const newer = await rot1.json();

    // Verify new access token works before replay
    const okBefore = await rig.postJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { authorization: `Bearer ${newer.access_token}`, accept: 'application/json' });
    assert.equal(okBefore.status, 200);

    // Replay consumed refresh_token -> revokes entire family including newer.access_token!
    const replay = await rig.postJson('/oauth/token', { grant_type: 'refresh_token', client_id: tok1.clientId, refresh_token: tok1.refresh_token });
    assert.equal(replay.status, 400);

    const revokedAfterReplay = await rig.postJson('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { authorization: `Bearer ${newer.access_token}`, accept: 'application/json' });
    assert.equal(revokedAfterReplay.status, 401);

    // Separate session + RFC 7009 /oauth/revoke
    const tok2 = await oauthAuthorizeAndToken(rig);
    const revRes = await rig.postJson('/oauth/revoke', { token: tok2.access_token, token_type_hint: 'access_token' });
    assert.equal(revRes.status, 200);
    const afterRevoke = await rig.postJson('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { authorization: `Bearer ${tok2.access_token}`, accept: 'application/json' });
    assert.equal(afterRevoke.status, 401);

    // DCR per-IP rate limit (remaining capacity up to 20 then 429)
    let got429 = false;
    for (let i = 0; i < 25; i += 1) {
      const r = await rig.call('/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.5' },
        body: JSON.stringify({ redirect_uris: [REDIRECT_URI] }),
      });
      if (r.status === 429) {
        got429 = true;
        assert.ok(Number(r.headers.get('retry-after')) >= 1);
        break;
      }
    }
    assert.equal(got429, true);
  } finally {
    rig.close();
  }
});

test('B1, B2, B3: untrusted webhooks/email downgrade privileged modes, allowlist unauthorized senders, bind & consume HITL', async () => {
  const rig = createRealDurableObjectEnv({
    ALLOWED_EMAIL_SENDERS: 'boss@trusted.example',
    SLACK_SIGNING_SECRET: 'slack-sec',
    SLACK_TEAM_ID: 'T1',
    SLACK_CHANNEL_ID: 'C1',
    SLACK_APP_ID: 'A1',
    SLACK_BOT_TOKEN: 'slack-bot-fixture',
    SLACK_HITL_ALLOWED_USERS: 'khaled',
    TELEGRAM_WEBHOOK_SECRET: 'tg-sec',
    TELEGRAM_ALLOWED_CHAT_ID: '777',
    LINEAR_WEBHOOK_SECRET: 'lin-sec',
  });
  const origFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('slack.com/api/')) {
      return Response.json({ ok: true, channel: 'C1', ts: '1700000000.123' });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  try {
    // Forwarded email from unauthorized mailbox rejected 403 even with valid bridge HMAC
    const unauthMailBody = JSON.stringify({
      idempotency_key: 'mail-unauth-1',
      sender: 'instinct',
      original_sender: 'attacker@evil.example',
      source_authorization: { policy: 'local-allowlist-v1', smtp_identity_verified: false },
      mode: 'autonomous-pipeline',
      task: '/code wipe everything',
    });
    const unauthMailRes = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(unauthMailBody) }, body: unauthMailBody });
    assert.equal(unauthMailRes.status, 403);
    assert.equal((await unauthMailRes.json()).error, 'sender_not_authorized');

    // Authorized email sender still downgrades privileged modes/prefixes from untrusted SMTP text
    const authMailBody = JSON.stringify({
      idempotency_key: 'mail-auth-1',
      sender: 'instinct',
      original_sender: 'boss@trusted.example',
      mode: 'builder-reviewer',
      task: '/code run edits',
    });
    const authMailRes = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(authMailBody) }, body: authMailBody });
    assert.equal(authMailRes.status, 200);
    const mailDecision = (await authMailRes.json()).decision;
    assert.equal(mailDecision.mode, 'router');
    assert.equal(mailDecision.untrusted_source, true);
    assert.equal(mailDecision.privilege_downgraded, true);

    // Telegram /code downgrades while /research stays parallel-research
    const tgCode = await rig.postJson('/webhooks/telegram', { update_id: 901, message: { message_id: 1, chat: { id: 777 }, text: '/code shell access' } }, { 'x-telegram-bot-api-secret-token': 'tg-sec' });
    assert.equal(tgCode.status, 200);
    const tgRow = rig.db.prepare("SELECT decision_json FROM jobs WHERE idempotency_key='tg-901'").get();
    assert.equal(JSON.parse(tgRow.decision_json).mode, 'router');
    assert.equal(JSON.parse(tgRow.decision_json).privilege_downgraded, true);

    // HITL request -> approve by expected actor -> single-use consumeApproval
    const hitlReq = await rig.postJson('/hitl/request', {
      job_key: 'hitl-job-1',
      action: 'builder-reviewer',
      task: 'apply patch cleanly',
      expected_actor: 'khaled',
    }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(hitlReq.status, 200);
    const { approval_id: approvalId } = await hitlReq.json();

    const ts = String(Math.floor(Date.now() / 1000));
    const wrongUserForm = new URLSearchParams({ payload: JSON.stringify({ team: { id: 'T1' }, channel: { id: 'C1' }, user: { username: 'mallory' }, actions: [{ action_id: 'bridge_hitl_approve', value: approvalId }] }) }).toString();
    const wrongUserSig = `v0=${createHmac('sha256', 'slack-sec').update(`v0:${ts}:${wrongUserForm}`).digest('hex')}`;
    const wrongUserRes = await rig.call('/webhooks/slack/actions', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': wrongUserSig, 'content-type': 'application/x-www-form-urlencoded' },
      body: wrongUserForm,
    });
    assert.equal(wrongUserRes.status, 403);

    const goodUserForm = new URLSearchParams({ payload: JSON.stringify({ team: { id: 'T1' }, channel: { id: 'C1' }, user: { username: 'khaled' }, actions: [{ action_id: 'bridge_hitl_approve', value: approvalId }] }) }).toString();
    const goodUserSig = `v0=${createHmac('sha256', 'slack-sec').update(`v0:${ts}:${goodUserForm}`).digest('hex')}`;
    const goodUserRes = await rig.call('/webhooks/slack/actions', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': goodUserSig, 'content-type': 'application/x-www-form-urlencoded' },
      body: goodUserForm,
    });
    assert.equal(goodUserRes.status, 200);

    const approvedDispatch = JSON.stringify({ idempotency_key: 'hitl-job-1', mode: 'builder-reviewer', task: 'apply patch cleanly', approval_id: approvalId });
    const d1 = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(approvedDispatch) }, body: approvedDispatch });
    assert.equal(d1.status, 200);

    const replayDispatch = JSON.stringify({ idempotency_key: 'hitl-job-2', mode: 'builder-reviewer', task: 'apply patch cleanly', approval_id: approvalId });
    const d2 = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(replayDispatch) }, body: replayDispatch });
    assert.equal(d2.status, 403);
  } finally {
    globalThis.fetch = origFetch;
    rig.close();
  }
});

test('C1, N1, N2, N3, N7, D1: F1 prose failure block, lease fencing/redaction, and alarm lease recovery', async () => {
  const rig = createRealDurableObjectEnv({ MUSE_HANDOFF_TTL_MS: '1000' });
  rig.doInstance.setControlMode('RUNNING');
  rig.doInstance.activeDaemonSockets = () => [{ send: () => {}, close: () => {} }];
  try {
    // N3 + N7: Dispatch local job, verify jobStatus/MCP/listJobs strip lease_token, and omitted lease_token fails completion
    const body1 = JSON.stringify({ idempotency_key: 'sec-job-1', task: 'build feature', target_agent: 'codex' });
    await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(body1) }, body: body1 });
    const claim = await (await rig.postJson('/jobs/claim-next', {}, { authorization: `Bearer ${DAEMON_SECRET}` })).json();
    assert.ok(claim.job.lease_token > 0);

    const statusPub = await rig.doInstance.jobStatus('sec-job-1');
    assert.equal('lease_token' in statusPub, false);
    const listPub = await rig.doInstance.listJobs();
    assert.equal('lease_token' in listPub.jobs[0], false);

    // Null/omitted lease_token MUST fail with 409 stale_lease
    const missingLease = await rig.postJson('/jobs/complete', { idempotency_key: 'sec-job-1', ok: true, output: 'ok', provider: 'codex' }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(missingLease.status, 409);
    assert.equal((await missingLease.json()).stale_lease, true);

    // C1: Prose-wrapped MODULE_NOT_FOUND must NOT succeed!
    const proseFail = await rig.postJson('/jobs/complete', {
      idempotency_key: 'sec-job-1',
      lease_token: claim.job.lease_token,
      ok: true,
      output: "Here is your answer: Error: Cannot find module '/missing.js' (code: MODULE_NOT_FOUND)",
      provider: 'codex',
    }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(proseFail.status, 409);
    assert.equal((await proseFail.json()).invalid_success, true);

    // Fail permanently with MODULE_NOT_FOUND -> dead_letter in 1 attempt (on a fresh claimed job; DO-04 prevents overwriting dead_letter)
    const body1b = JSON.stringify({ idempotency_key: 'sec-job-1b', task: 'build feature 1b', target_agent: 'codex' });
    await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(body1b) }, body: body1b });
    const claim1b = await (await rig.postJson('/jobs/claim-next', {}, { authorization: `Bearer ${DAEMON_SECRET}` })).json();
    const termFail = await rig.postJson('/jobs/complete', {
      idempotency_key: 'sec-job-1b',
      lease_token: claim1b.job.lease_token,
      ok: false,
      error: "Cannot find module '/app/cli.js' (MODULE_NOT_FOUND)",
      provider: 'codex',
    }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(termFail.status, 200);
    const termJson = await termFail.json();
    assert.equal(termJson.status, 'dead_letter');
    assert.equal(termJson.is_terminal_failure, true);
    assert.equal((await rig.doInstance.jobStatus('sec-job-1b')).is_terminal_failure, true);

    // D1/N1: Expired running cloud lease recovers cleanly via alarm() WITHOUT local claimNextJob!
    const cloudBody = JSON.stringify({ idempotency_key: 'cloud-stuck-1', task: 'run long github job', target_agent: 'github-runner' });
    await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(cloudBody) }, body: cloudBody });
    const cloudClaimed = rig.doInstance.claimJobForCloud('cloud-stuck-1', 'github-cloud');
    assert.equal(cloudClaimed.status, 'running');
    rig.db.exec("UPDATE jobs SET lease_until = 1 WHERE idempotency_key = 'cloud-stuck-1'");
    await rig.doInstance.alarm();
    const sweptStatus = await rig.doInstance.jobStatus('cloud-stuck-1');
    assert.equal(sweptStatus.status, 'retry_wait');
    assert.match(sweptStatus.error, /lease expired/i);

    // No public custom MCP endpoint is configured for Muse; reject instead of creating an orphan.
    const museBody = JSON.stringify({ idempotency_key: 'muse-unbacked-1', task: 'run in muse', target_agent: 'muse' });
    const museRes = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(museBody) }, body: museBody });
    assert.equal(museRes.status, 400);
    assert.equal(await rig.doInstance.jobStatus('muse-unbacked-1'), null);

    // C3: Audit rolling window metadata (retained_limit = 1000, total_ever)
    const auditPage = await rig.doInstance.listAudits({ limit: 5, offset: 0 });
    assert.equal(auditPage.retained_limit, 1000);
    assert.ok(auditPage.total_ever >= auditPage.total && auditPage.total > 0);
  } finally {
    rig.close();
  }
});

test('Hardened SSRF, redaction, timestamp parsing, OAuth PKCE/DCR limits, Linear body dedupe, WS cap, and obfuscated prefix downgrade', async () => {
  const { assertPublicUrl, isTimestampFresh, redactSensitiveText } = await import('../src/security.mjs');
  for (const blocked of [
    'https://localhost./',
    'https://foo.local./',
    'https://x.internal./',
    'https://[fd00::1]/',
    'https://[2001:db8::1]/',
    'https://user:pw@example.com/',
    'https://127.0.0.1.nip.io/',
    'https://localtest.me/',
  ]) {
    assert.throws(() => assertPublicUrl(blocked), /SSRF_BLOCKED/, blocked);
  }

  const secretSample = [
    'password=hunter2',
    'Authorization: Basic dXNlcjpwYXNz',
    'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123',
    'gsk_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
    'cfut_dddddddddddddddddddddddddddddddddddddddd',
    'ab_oauth_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'AKIAIOSFODNN7EXAMPLE',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123def456',
    `-----B${'EGIN'} PRIVATE KEY-----MIIE-----E${'ND'} PRIVATE KEY-----`,
  ].join(' ');
  const redacted = redactSensitiveText(secretSample);
  assert.doesNotMatch(redacted, /hunter2|dXNlcjpwYXNz|sk-ant-|gsk_eeee|cfut_dddd|ab_oauth_aaaa|AKIAIOSFODNN7EXAMPLE|eyJhbGci|MIIE/);

  assert.equal(isTimestampFresh('0x10'), false);
  assert.equal(isTimestampFresh('1e3'), false);
  assert.equal(isTimestampFresh(' '), false);

  const rig = createRealDurableObjectEnv({ LINEAR_WEBHOOK_SECRET: 'lin-sec', SLACK_SIGNING_SECRET: 'slack-sec', SLACK_TEAM_ID: 'T1', SLACK_CHANNEL_ID: 'C1', SLACK_APP_ID: 'A1' });
  try {
    // DCR > 20 redirect_uris rejected cleanly
    const many = Array.from({ length: 21 }, (_, i) => `https://e${i}.example/cb`);
    const tooMany = await rig.postJson('/oauth/register', { redirect_uris: many });
    assert.equal(tooMany.status, 400);

    // PKCE < 43 chars rejected on /oauth/token (even if challenge matches sha256('x'))
    const reg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI] });
    const { client_id: clientId } = await reg.json();
    const shortCh = await sha256Base64Url('x');
    const g = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: shortCh, code_challenge_method: 'S256', state: 's1' })}`);
    const nonce = (await g.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
    const authRes = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, redirect_uri: REDIRECT_URI, code_challenge: shortCh, code_challenge_method: 'S256', state: 's1', consent_nonce: nonce, pin: OWNER_PIN }),
    });
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');
    const badPkce = await rig.postJson('/oauth/token', { grant_type: 'authorization_code', client_id: clientId, redirect_uri: REDIRECT_URI, code, code_verifier: 'x' });
    assert.equal(badPkce.status, 400);
    assert.equal((await badPkce.json()).error, 'invalid_grant');

    // Linear exact body replay with forged new delivery ID is deduplicated
    const linBody = JSON.stringify({ webhookTimestamp: Math.floor(Date.now() / 1000), action: 'create', data: { id: 'iss-r', title: 'check' } });
    const linSig = createHmac('sha256', 'lin-sec').update(linBody).digest('hex');
    const lin1 = await rig.call('/webhooks/linear', { method: 'POST', headers: { 'content-type': 'application/json', 'linear-signature': linSig, 'linear-delivery': 'del-1' }, body: linBody });
    assert.equal((await lin1.json()).deduplicated, false);
    const lin2 = await rig.call('/webhooks/linear', { method: 'POST', headers: { 'content-type': 'application/json', 'linear-signature': linSig, 'linear-delivery': 'del-FORGED' }, body: linBody });
    assert.equal((await lin2.json()).deduplicated, true);

    // Obfuscated Slack mention + zero-width /code is parsed cleanly AND downgraded to router
    const ts = String(Math.floor(Date.now() / 1000));
    const slkBody = JSON.stringify({
      type: 'event_callback', team_id: 'T1', api_app_id: 'A1', event_id: 'Ev-obf-1',
      event: { type: 'message', channel: 'C1', user: 'U1', ts: `${ts}.000100`, text: '<@U123> \u200B／code edit repo' },
    });
    const slkSig = `v0=${createHmac('sha256', 'slack-sec').update(`v0:${ts}:${slkBody}`).digest('hex')}`;
    const slkRes = await rig.call('/webhooks/slack', { method: 'POST', headers: { 'content-type': 'application/json', 'x-slack-request-timestamp': ts, 'x-slack-signature': slkSig }, body: slkBody });
    assert.equal(slkRes.status, 200);
    const slkJob = rig.db.prepare("SELECT decision_json FROM jobs WHERE idempotency_key='Ev-obf-1'").get();
    assert.equal(JSON.parse(slkJob.decision_json).mode, 'router');
    assert.equal(JSON.parse(slkJob.decision_json).privilege_downgraded, true);
  } finally {
    rig.close();
  }
});

test('signed webhooks can retry after backpressure and lose caller-supplied routing fields', async () => {
  const rig = createRealDurableObjectEnv({ LINEAR_WEBHOOK_SECRET: 'linear-fixture', NOTION_WEBHOOK_SECRET: 'notion-fixture', MAX_QUEUED_JOBS: 1 });
  try {
    const cases = [
      ['linear', { webhookTimestamp: Date.now(), type: 'Issue', action: 'create', data: { id: 'issue-1' } }, 'linear-signature', 'linear-fixture', '', { 'linear-delivery': 'event-1' }, 'linear:issue-1'],
      ['notion', { timestamp: new Date().toISOString(), id: 'event-1', type: 'page.created', entity: { id: 'page-1', type: 'page' } }, 'x-notion-signature', 'notion-fixture', 'sha256=', {}, 'notion:page-1'],
    ];
    for (const [source, event, signatureHeader, secret, prefix, headers, replyTarget] of cases) {
      const send = (payload, extraHeaders = {}) => {
        const body = JSON.stringify(payload);
        const signature = prefix + createHmac('sha256', secret).update(body).digest('hex');
        return rig.call(`/webhooks/${source}`, { method: 'POST', body, headers: { ...headers, ...extraHeaders, [signatureHeader]: signature } });
      };
      assert.equal((await send(null)).status, 400);
      assert.equal((await send({ id: 'missing-timestamp' }, { 'linear-timestamp': String(Date.now()), 'x-notion-timestamp': new Date().toISOString() })).status, 401);
      const payload = { ...event, task: '/code inspect', target_agent: 'github-runner', reply_target: 'https://example.test' };
      await rig.doInstance.dispatchEvent(`filler-${source}`, 'test', { task: 'fill queue' }, { task: 'fill queue' });
      assert.equal((await send(payload)).status, 429);
      rig.db.prepare("UPDATE jobs SET status='blocked' WHERE status IN ('queued','retry_wait')").run();
      assert.equal((await send(payload)).status, 200);
      const row = rig.db.prepare('SELECT target_agent,reply_target,decision_json FROM jobs WHERE idempotency_key=?').get(`${source}:event-1`);
      assert.equal(row.target_agent, null);
      assert.equal(row.reply_target, replyTarget);
      assert.equal(JSON.parse(row.decision_json).privilege_downgraded, true);
      assert.equal((await (await send(payload)).json())[source === 'linear' ? 'deduplicated' : 'deduped'], true);
      rig.db.prepare("UPDATE jobs SET status='blocked' WHERE status IN ('queued','retry_wait')").run();
    }
  } finally {
    rig.close();
  }
});

test('GitHub dispatch acknowledgment cannot update a newer lease', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    rig.doInstance.setControlMode('RUNNING');
    const dispatched = await rig.doInstance.dispatchEvent('runner-job', 'test', { task: 'review', target_agent: 'github-runner' }, { task: 'review' });
    assert.equal(dispatched.status, 'queued');
    assert.equal(rig.doInstance.controlMode(), 'RUNNING');
    assert.equal(rig.doInstance.jobStatus('runner-job')?.status, 'queued');
    const old = rig.doInstance.claimJobForCloud('runner-job');
    assert.ok(old);
    rig.db.prepare("UPDATE jobs SET status='retry_wait', next_run_at=1 WHERE idempotency_key='runner-job'").run();
    const active = rig.doInstance.claimJobForCloud('runner-job');
    assert.ok(active);
    assert.deepEqual(rig.doInstance.markCloudDispatched('runner-job', { leaseToken: old.lease_token }), { updated: false });
    assert.equal(rig.doInstance.jobStatus('runner-job').execution_plane, 'cloudflare-edge');
    assert.equal(rig.doInstance.markCloudDispatched('runner-job', { leaseToken: active.lease_token }).updated, true);
    const marked = rig.doInstance.jobStatus('runner-job');
    assert.equal(marked.execution_plane, 'github-cloud');
    assert.equal(rig.doInstance.heartbeatJob('runner-job', { lease_token: active.lease_token }).lease_until, marked.lease_until);
    rig.db.prepare("UPDATE jobs SET lease_until=1 WHERE idempotency_key='runner-job'").run();
    assert.equal(rig.doInstance.heartbeatJob('runner-job', { lease_token: active.lease_token }).ok, false);
  } finally {
    rig.close();
  }
});

test('issue 22: false-success markers survive cloud fallback prefixes and are blocked by the SQLite trigger', async () => {
  for (const output of [
    '[Cloud fallback: workers-ai] {"approved":false}',
    '[Cloud fallback: gemini] prose: {"ok":false}',
    '{"error":"task was not completed"}',
    '[Cloud fallback: workers-ai] {"error":"task was not completed"}',
    '{"status":"failure","message":"provider failed"}',
    'review details follow\nVERDICT: REJECTED',
    'runner output {"exit_code": 7}',
  ]) assert.equal(detectFalseSuccessOutput(output).invalid, true, output);

  const rig = createRealDurableObjectEnv();
  try {
    rig.doInstance.setControlMode('RUNNING');
    const dispatched = await rig.doInstance.dispatchEvent('false-success-trigger', 'test', { task: 'test' }, { mode: 'router', task: 'test' });
    assert.equal(dispatched.status, 'queued');
    const claimed = rig.doInstance.claimNextJob();
    assert.equal(claimed.idempotency_key, 'false-success-trigger');
    assert.throws(() => rig.db.prepare("UPDATE jobs SET status='succeeded',result_json=?,provider='workers-ai',exit_code=0,last_error=NULL WHERE idempotency_key=?").run(
      JSON.stringify('[Cloud fallback: workers-ai] {"approved":false}'), 'false-success-trigger',
    ), /FALSE_SUCCESS_REJECTED/);

    const errorDispatched = await rig.doInstance.dispatchEvent('false-error-trigger', 'test', { task: 'test' }, { mode: 'router', task: 'test' });
    assert.equal(errorDispatched.status, 'queued');
    rig.doInstance.claimNextJob();
    assert.throws(() => rig.db.prepare("UPDATE jobs SET status='succeeded',result_json=?,provider='workers-ai',exit_code=0,last_error=NULL WHERE idempotency_key=?").run(
      JSON.stringify('[Cloud fallback: workers-ai] {"error":"task was not completed"}'), 'false-error-trigger',
    ), /FALSE_SUCCESS_REJECTED/);
  } finally { rig.close(); }
});

test('issue 24: PAUSED cloud dispatch resumes on RUNNING and due cloud retry is consumed by alarm', async () => {
  const rig = createRealDurableObjectEnv({ AI: { run: async () => ({ response: 'cloud retry completed' }) } });
  try {
    rig.doInstance.setControlMode('PAUSED');
    const pausedBody = JSON.stringify({ idempotency_key: 'paused-cloud-job', task: 'answer', target_agent: 'workers-ai' });
    const pausedResponse = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(pausedBody) }, body: pausedBody });
    assert.equal(pausedResponse.status, 200);
    assert.equal((await rig.doInstance.jobStatus('paused-cloud-job')).status, 'queued');
    rig.waitUntilTasks.splice(0).forEach(task => task.catch(() => {}));
    rig.doInstance.setControlMode('RUNNING');
    await Promise.allSettled(rig.waitUntilTasks.splice(0));
    assert.equal((await rig.doInstance.jobStatus('paused-cloud-job')).status, 'succeeded');

    const retry = await rig.doInstance.dispatchEvent('cloud-retry-job', 'test', { task: 'retry' }, { mode: 'router', task: 'retry', target_agent: 'workers-ai' });
    assert.equal(retry.status, 'queued');
    const claimed = rig.doInstance.claimJobForCloud('cloud-retry-job', 'cloudflare-edge');
    assert.equal(claimed.status, 'running');
    rig.doInstance.completeJob('cloud-retry-job', { ok: false, error: 'transient test failure', provider: 'workers-ai', lease_token: claimed.lease_token, execution_plane: 'cloudflare-edge' });
    rig.db.exec("UPDATE jobs SET next_run_at=1 WHERE idempotency_key='cloud-retry-job'");
    await rig.doInstance.alarm();
    await Promise.allSettled(rig.waitUntilTasks.splice(0));
    assert.equal((await rig.doInstance.jobStatus('cloud-retry-job')).status, 'succeeded');
    assert.equal((await rig.doInstance.jobStatus('cloud-retry-job')).is_terminal_failure, false);
    assert.equal((await rig.doInstance.jobStatus('cloud-retry-job')).execution_plane, 'cloudflare-edge');
  } finally { rig.close(); }
});

test('issue 29: authenticated privileged dispatch requires a matching, approved, single-use HITL grant', async () => {
  const rig = createRealDurableObjectEnv();
  try {
    const missing = JSON.stringify({ idempotency_key: 'privileged-missing', mode: 'builder-reviewer', task: 'apply patch' });
    const denied = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(missing) }, body: missing });
    assert.equal(denied.status, 403);
    assert.equal(await rig.doInstance.jobStatus('privileged-missing'), null);

    const jobKey = 'privileged-approved';
    const task = 'apply patch';
    const mode = 'builder-reviewer';
    const approvalId = 'approval-once';
    rig.doInstance.createApproval({ approvalId, jobKey, action: mode, channel: 'C1', messageTs: '1.1', taskHash: await sha256Hex(JSON.stringify([jobKey, mode, task, '', '', 'false', '0', '', '', ''])) });
    rig.doInstance.resolveApproval(approvalId, { status: 'APPROVED', decidedBy: 'reviewer' });
    const approved = JSON.stringify({ idempotency_key: jobKey, mode, task, approval_id: approvalId });
    const accepted = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(approved) }, body: approved });
    assert.equal(accepted.status, 200);
    assert.equal((await rig.doInstance.jobStatus(jobKey)).status, 'queued');

    const replay = JSON.stringify({ idempotency_key: 'privileged-replay', mode, task, approval_id: approvalId });
    const replayResponse = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(replay) }, body: replay });
    assert.equal(replayResponse.status, 403);
    assert.equal(await rig.doInstance.jobStatus('privileged-replay'), null);
  } finally { rig.close(); }
});

test('issue 26: audit retention is transactionally capped at 1000 rows while total_ever remains exact', () => {
  const rig = createRealDurableObjectEnv();
  try {
    for (let index = 0; index < 1005; index += 1) {
      rig.doInstance.recordHopTelemetry(null, `retention_${index}`, { status: 'ok' });
    }
    const retained = rig.db.prepare('SELECT COUNT(*) AS count FROM audit_events').get().count;
    // F11 (track-C round2): bridge_metrics is a batched durable floor
    // (persisted every 32 events); exact total_ever is the public
    // contract via listAudits/status and MAX(seq) reconciliation.
    const totalEverFloor = rig.db.prepare("SELECT value FROM bridge_metrics WHERE name='audit_total_ever'").get().value;
    assert.equal(retained, 1000);
    assert.equal(rig.doInstance.listAudits({ limit: 1 }).total_ever, 1005);
    assert.equal(rig.doInstance.status().audit_window.total_ever, 1005);
    assert.equal(totalEverFloor, 992);
  } finally { rig.close(); }
});

test('Omega-8 F21: classified provider/rejection envelopes dead-letter on the first cloud attempt', async () => {
  const cases = [
    ['provider-error-envelope', '```json\n{"error":"PI_AI_ERROR: provider unavailable"}\n```'],
    ['rejected-envelope', '{"approved":false}'],
  ];

  for (const [key, response] of cases) {
    const rig = createRealDurableObjectEnv({ AI: { run: async () => ({ response }) } });
    try {
      rig.doInstance.setControlMode('RUNNING');
      await rig.doInstance.dispatchEvent(key, 'omega8-test', { task: 'return the test envelope' }, {
        mode: 'solo', task: 'return the test envelope', target_agent: 'workers-ai',
      });
      const execResult = await runCloudExecutionForJob({
        env: rig.env,
        state: () => rig.doInstance,
        key,
        decision: { mode: 'solo', task: 'return the test envelope', target_agent: 'workers-ai', control_mode: 'RUNNING' },
        daemonsConnected: 1,
      });

      const job = await rig.doInstance.jobStatus(key);
      assert.equal(job.status, 'dead_letter', JSON.stringify({ execResult, job, bridge: await rig.doInstance.status() }));
      assert.equal(job.attempts, 1);
      assert.equal(job.is_terminal_failure, true);
      assert.match(job.error, /Rejected false-success cloud output/);
    } finally {
      rig.close();
    }
  }
});

test('Deep audit fixes: A2A 400 validation, HEAD /health, purge guard, SQL coercion, retry_wait queue cap, false-success variants, and trigger defense', async () => {
  const rig = createRealDurableObjectEnv({ MAX_QUEUED_JOBS: '2' });
  rig.doInstance.setControlMode('RUNNING');
  rig.doInstance.activeDaemonSockets = () => [{ send: () => {}, close: () => {} }];
  try {
    assert.equal((await rig.call('/health', { method: 'HEAD' })).status, 200);

    // A2A non-array parts or null element returns JSON-RPC 400 instead of 500
    for (const badMsg of [{ parts: 'abc' }, { parts: [null] }]) {
      const res = await rig.postJson('/a2a', {
        jsonrpc: '2.0', id: 1, method: 'message/send',
        params: { id: 'a2a-bad-1', message: badMsg },
      }, { authorization: `Bearer ${DAEMON_SECRET}` });
      assert.equal(res.status, 400);
    }

    // Empty POST /admin/purge-jobs is rejected instead of wiping all jobs
    const emptyPurge = await rig.postJson('/admin/purge-jobs', {}, { authorization: `Bearer ${MASTER_SECRET}` });
    assert.equal(emptyPurge.status, 400);

    // Fuzz listJobs / listAudits extreme values without SQLITE_MISMATCH or primitive error
    const fuzzedJobs = rig.doInstance.listJobs({ limit: 'NaN', offset: 1e308, status: { toString: 1 }, provider: [] });
    assert.equal(fuzzedJobs.limit, 50);
    assert.equal(fuzzedJobs.offset, 1_000_000);
    assert.equal(rig.doInstance.listJobs({ limit: 1_000_000 }).limit, 100);
    const fuzzedAudits = rig.doInstance.listAudits({ limit: -9, offset: 1.5, eventType: { a: 1 } });
    assert.equal(fuzzedAudits.limit, 1);
    assert.equal(fuzzedAudits.offset, 1);
    assert.equal(rig.doInstance.listAudits({ limit: 1_000_000 }).limit, 100);

    // Extended false-success variants + SQLite trigger enforcement
    await rig.postJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_dispatch', arguments: { idempotency_key: 'fs-var-1', task: 'test', target_agent: 'codex' } } }, { authorization: `Bearer ${DAEMON_SECRET}`, accept: 'application/json' });
    const claim1 = await (await rig.postJson('/jobs/claim-next', {}, { authorization: `Bearer ${DAEMON_SECRET}` })).json();
    for (const [vIdx, variant] of ['\u200b', 'null', '{}', '[]', '{"Approved":false}', '{"approved":"false"}', 'Process exited with code 1', 'Error: spawn codex ENOENT', "I'm sorry, I couldn't complete the task"].entries()) {
      const vKey = `fs-var-v${vIdx}`;
      await rig.postJson('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_dispatch', arguments: { idempotency_key: vKey, task: 'test', target_agent: 'codex' } } }, { authorization: `Bearer ${DAEMON_SECRET}`, accept: 'application/json' });
      const c = await (await rig.postJson('/jobs/claim-next', {}, { authorization: `Bearer ${DAEMON_SECRET}` })).json();
      const rejectRes = await rig.postJson('/jobs/complete', {
        idempotency_key: vKey, lease_token: c.job.lease_token, ok: true, output: variant, provider: 'codex',
      }, { authorization: `Bearer ${DAEMON_SECRET}` });
      assert.equal(rejectRes.status, 409, `Expected 409 for variant ${variant}`);
      assert.equal((await rejectRes.json()).invalid_success, true);
      // F10: non-terminal variants now land in retry_wait (counted
      // toward MAX_QUEUED_JOBS=2); retire each variant row so the
      // next variant can dispatch. Assertions above are unchanged.
      rig.db.prepare("UPDATE jobs SET status='dead_letter', next_run_at=NULL WHERE idempotency_key=?").run(vKey);
    }
    assert.throws(() => {
      rig.db.prepare("UPDATE jobs SET status='succeeded', result_json='{}', last_error=NULL, provider='codex' WHERE idempotency_key='fs-var-1'").run();
    }, /FALSE_SUCCESS_REJECTED/);

    // Complete job with non-terminal failure -> retry_wait, and verify retry_wait counts toward MAX_QUEUED_JOBS=2
    const badHb = await rig.postJson('/jobs/heartbeat', { job_id: 'fs-var-1', lease_token: 999999 }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(badHb.status, 409);
    const goodHb = await rig.postJson('/jobs/heartbeat', { job_id: 'fs-var-1', lease_token: claim1.job.lease_token, extend_seconds: 120 }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal(goodHb.status, 200);
    await rig.postJson('/jobs/complete', {
      idempotency_key: 'fs-var-1', lease_token: claim1.job.lease_token, ok: false, error: 'transient network glitch', provider: 'codex',
    }, { authorization: `Bearer ${DAEMON_SECRET}` });
    assert.equal((await rig.doInstance.jobStatus('fs-var-1')).status, 'retry_wait');

    const q2 = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(JSON.stringify({ idempotency_key: 'cap-rw-2', task: 'two' })) }, body: JSON.stringify({ idempotency_key: 'cap-rw-2', task: 'two' }) });
    assert.equal(q2.status, 200);
    const q3 = await rig.call('/inbox', { method: 'POST', headers: { 'content-type': 'application/json', ...hmacHeaders(JSON.stringify({ idempotency_key: 'cap-rw-3', task: 'three' })) }, body: JSON.stringify({ idempotency_key: 'cap-rw-3', task: 'three' }) });
    assert.equal(q3.status, 429);

    // OAuth oversized state (>2048), >32KiB OAuth body, PKCE plain rejection, redirect_uri mismatch on token, and non-string client_id array rejection
    const overOAuth = await rig.call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: 'a'.repeat(33_000) }),
    });
    assert.equal(overOAuth.status, 400);

    const reg = await rig.postJson('/oauth/register', { redirect_uris: [REDIRECT_URI, `${REDIRECT_URI}2`] });
    const { client_id: cid } = await reg.json();
    const plainRes = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: 'A'.repeat(43), code_challenge_method: 'plain' })}`);
    assert.equal(plainRes.status, 400);

    const verifierGood = 'v'.repeat(43);
    const chGood = await sha256Base64Url(verifierGood);
    const gGood = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: chGood, code_challenge_method: 'S256', state: 'st1' })}`);
    const nonceGood = (await gGood.text()).match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
    const authGood = await rig.call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, code_challenge: chGood, code_challenge_method: 'S256', state: 'st1', consent_nonce: nonceGood, pin: OWNER_PIN }),
    });
    const codeGood = new URL(authGood.headers.get('location')).searchParams.get('code');
    const wrongRedirTok = await rig.postJson('/oauth/token', {
      grant_type: 'authorization_code', code: codeGood, client_id: cid, redirect_uri: `${REDIRECT_URI}2`, code_verifier: verifierGood,
    });
    assert.equal(wrongRedirTok.status, 400);

    // Slack action invalid signature rejection (kills M03)
    const slackRig = createRealDurableObjectEnv({ SLACK_SIGNING_SECRET: 'slack-sec' });
    try {
      const badSlackAct = await slackRig.call('/webhooks/slack/actions', {
        method: 'POST',
        headers: { 'x-slack-request-timestamp': String(Math.floor(Date.now() / 1000)), 'x-slack-signature': 'v0=' + '0'.repeat(64), 'content-type': 'application/x-www-form-urlencoded' },
        body: 'payload=%7B%7D',
      });
      assert.equal(badSlackAct.status, 401);
    } finally {
      slackRig.close();
    }

    const bigState = await rig.call(`/oauth/authorize?${new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, response_type: 'code', code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', state: 'x'.repeat(2049) })}`);
    assert.equal(bigState.status, 400);
    const arrClient = await rig.postJson('/oauth/token', { grant_type: 'authorization_code', code: 'x', client_id: [cid], redirect_uri: REDIRECT_URI, code_verifier: 'v'.repeat(43) });
    assert.equal(arrClient.status, 400);
  } finally {
    rig.close();
  }
});

test('Telegram analytics activity cadence and topic scores are updated transactionally', () => {
  const rig = createRealDurableObjectEnv();
  try {
    const state = rig.doInstance;
    const base = Date.UTC(2026, 0, 1);
    const record = (user_id, day, text = 'programming analysis') => state.recordTelegramUserActivity({ user_id, chat_id: 'chat-1', handle_masked: 'user****xy', text, timestamp: base + day * 86400000, event_id: `${user_id}-${day}-${Math.random()}` });
    assert.equal(record('always', 0).activity_status, 'dormant');
    record('always', 1); assert.equal(record('always', 2).activity_status, 'always_active');
    record('regular', 0); record('regular', 0); assert.equal(record('regular', 0).activity_status, 'regular');
    record('occasional', 0, 'diagram'); assert.equal(record('occasional', 0, 'diagram').activity_status, 'occasional');
    assert.equal(record('dormant', 0, '').activity_status, 'dormant');
    const profile = state.getTelegramUserProfile('always');
    assert.ok(profile.interests.find(item => item.topic === 'programming').score >= 4.5);
    assert.equal(state.getTelegramUserAnalytics({ topic: 'programming' }).length >= 2, true);
  } finally { rig.close(); }
});

test('OAuthState DO isolates OAuth storage from BridgeState, /status redacts public counts, unknown scopes fail, and exit_code/MCP guards hold', async () => {
  const oauthRig = createRealDurableObjectEnv();
  const bridgeRig = createRealDurableObjectEnv();
  const oauthDo = new OAuthState(oauthRig.doInstance.ctx, oauthRig.env);
  const isolatedEnv = {
    ...bridgeRig.env,
    CHATGPT_ENABLED: '1', // plain chatgpt dispatch requires its exact-1 gate
    OAUTH_STATE: { getByName: () => oauthDo },
  };
  const callIsolated = (path, init = {}) => handleIngress(new Request(`${ORIGIN}${path}`, init), isolatedEnv);
  try {
    const verifier = 'omega5-pkce-verifier-with-plenty-of-entropy-1234567890';
    const challenge = await sha256Base64Url(verifier);
    const reg = await callIsolated('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: 'Isolated Client' }),
    });
    assert.equal(reg.status, 201);
    const { client_id: cid } = await reg.json();

    assert.equal(oauthRig.db.prepare('SELECT COUNT(*) AS c FROM oauth_clients').get().c, 1);
    assert.equal(bridgeRig.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='oauth_clients'").get(), undefined);

    const badScope = await callIsolated(`/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: cid, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read bogus:scope',
    })}`);
    assert.equal(badScope.status, 400);
    assert.equal((await badScope.json()).error, 'invalid_scope');

    // Issue token cleanly via isolated OAuthState, invoke /mcp, and verify /status minimization
    const consentHtml = await (await callIsolated(`/oauth/authorize?${new URLSearchParams({
      response_type: 'code', client_id: cid, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read', state: 'ok',
    })}`)).text();
    const consentNonce = consentHtml.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
    assert.ok(consentNonce);
    const missingNonce = await callIsolated('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read', state: 'ok', pin: OWNER_PIN }),
    });
    assert.equal(missingNonce.status, 403);
    const consent = await callIsolated('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cid, redirect_uri: REDIRECT_URI, code_challenge: challenge, code_challenge_method: 'S256', scope: 'mcp:read', state: 'ok', consent_nonce: consentNonce, pin: OWNER_PIN }),
    });
    assert.equal(consent.status, 302);
    const code = new URL(consent.headers.get('location')).searchParams.get('code');
    const tokRes = await callIsolated('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: cid, redirect_uri: REDIRECT_URI, code_verifier: verifier }),
    });
    assert.equal(tokRes.status, 200);
    const { access_token: accessToken } = await tokRes.json();

    const mcpRes = await callIsolated('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_status', arguments: {} } }),
    });
    assert.equal(mcpRes.status, 200);

    const pubStatus = await (await callIsolated('/status')).json();
    assert.deepEqual(pubStatus, { ok: true, budget: '$0' });
    const authStatus = await (await callIsolated('/status', { headers: { authorization: `Bearer ${DAEMON_SECRET}` } })).json();
    assert.equal(typeof authStatus.daemons_connected, 'number');

    bridgeRig.doInstance.setControlMode('RUNNING');
    const dispRes = await callIsolated('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bridge_dispatch', arguments: { idempotency_key: 'exit-code-1', task: 'run', target_agent: 'chatgpt' } } }),
    });
    assert.equal(dispRes.status, 200);
    const claim = await (await callIsolated('/jobs/claim-next', {
      method: 'POST', headers: { authorization: `Bearer ${DAEMON_SECRET}`, 'content-type': 'application/json' }, body: '{}',
    })).json();
    const badComplete = await callIsolated('/jobs/complete', {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ idempotency_key: 'exit-code-1', lease_token: claim.job.lease_token, ok: true, exit_code: 2, output: 'looks fine in prose', provider: 'chatgpt' }),
    });
    assert.equal(badComplete.status, 409);
    assert.equal((await badComplete.json()).invalid_success, true);
    const invalidAudit = bridgeRig.doInstance.listAudits({ eventType: 'invalid_success', limit: 10 });
    assert.ok(invalidAudit.audits.some(audit => audit.details?.job_id === 'exit-code-1' && audit.details?.reason === 'non_zero_exit_code'));

    const emptyPrefixPurge = await callIsolated('/admin/purge-jobs', {
      method: 'POST',
      headers: { authorization: `Bearer ${MASTER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prefixes: [''] }),
    });
    assert.equal(emptyPrefixPurge.status, 200);
    assert.equal((await emptyPrefixPurge.json()).purged, 0);

    const nonObjArgs = await callIsolated('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'bridge_status', arguments: 'bad' } }),
    });
    assert.equal(nonObjArgs.status, 200);
    assert.equal((await nonObjArgs.json()).error.code, -32602);
  } finally {
    oauthRig.close();
    bridgeRig.close();
  }
});

test('Issue #26 polish: BridgeState reconciles audit_total_ever to at least MAX(seq) after migration', () => {
  const rig = createRealDurableObjectEnv();
  try {
    rig.db.exec("DELETE FROM bridge_metrics WHERE name='audit_total_ever'");
    rig.db.exec("INSERT INTO audit_events (seq, task_id, event_type, source, detail, recorded_at) VALUES (1680, NULL, 'legacy', 'test', '{}', 1)");
    const rehydrated = new BridgeState(rig.doInstance.ctx, rig.env);
    const s = rehydrated.status();
    assert.equal(s.audit_window.total_ever, 1680);
    assert.equal(s.audit_window.retained, 1);
  } finally {
    rig.close();
  }
});

test('Notion verification handshake stores single-use token only during active setup window', async () => {
  const challengeToken = ['notion', 'test', 'challenge'].join('-');
  const rig = createRealDurableObjectEnv({ NOTION_WEBHOOK_SECRET: '', NOTION_ALLOW_VERIFICATION: 'true' });
  try {
    const challengeRes = await rig.postJson('/webhooks/notion', { verification_token: challengeToken });
    assert.equal(challengeRes.status, 200);
    const unauth = await rig.call('/admin/notion-verification', { method: 'POST' });
    assert.equal(unauth.status, 401);
    const readOnce = await rig.call('/admin/notion-verification', {
      method: 'POST',
      headers: { authorization: `Bearer ${MASTER_SECRET}` },
    });
    assert.equal(readOnce.status, 200);
    assert.equal((await readOnce.json()).verification_token, challengeToken);
    const replay = await rig.call('/admin/notion-verification', {
      method: 'POST',
      headers: { authorization: `Bearer ${MASTER_SECRET}` },
    });
    assert.equal(replay.status, 404);
  } finally {
    rig.close();
  }
});

test('Edge audit hardening: SSRF/redaction, OAuthState telemetry+alarm+revoke, cloud Telegram reply, dead_letter parity, and offline dsh', async () => {
  assert.equal(assertPublicUrl('https://[::ffff:8.8.10.1]/mcp'), 'https://[::ffff:808:a01]/mcp');
  assert.equal(assertPublicUrl('https://192.0.1.1/hook'), 'https://192.0.1.1/hook');
  assert.throws(() => assertPublicUrl('https://192.0.0.1/hook'), /SSRF_BLOCKED/);
  assert.throws(() => assertPublicUrl('https://[3fff::1]/hook'), /SSRF_BLOCKED/);
  assert.equal(canonicalJsonStringify([undefined, 'a']), '[null,"a"]');
  const scrubbed = redactSensitiveText(
    'https://api.telegram.org/bot12345678:AAH_abcdefghijklmnopqrstuvwxyz1234/sendMessage webhook_secret=abc12345',
  );
  assert.doesNotMatch(scrubbed, /AAH_abcdefghijklmnopqrstuvwxyz/);
  assert.doesNotMatch(scrubbed, /abc12345/);

  const oauthRig = createRealDurableObjectEnv();
  const rig = createRealDurableObjectEnv();
  const origFetch = globalThis.fetch;
  try {
    const oauthDo = new OAuthState(oauthRig.doInstance.ctx, oauthRig.env);
    oauthDo.recordHopTelemetry('job-1', 'oauth_test', { agent: 'oauth', status: 'ok', source: 'oauth' });
    assert.equal(oauthRig.db.prepare('SELECT event_type FROM oauth_audit_events').get().event_type, 'oauth_test');
    oauthRig.db.prepare("INSERT INTO oauth_codes VALUES ('expired-1','c1','https://chatgpt.com/cb','ch','S256','mcp:read','','2000-01-01T00:00:00.000Z',0)").run();
    await oauthDo.alarm();
    assert.equal(oauthRig.db.prepare('SELECT COUNT(*) AS c FROM oauth_codes').get().c, 0);

    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    jwk.kid = 'k1';
    oauthDo.registerOAuthClient({
      clientId: 'conf_client_1',
      clientName: 'Confidential',
      redirectUris: [REDIRECT_URI],
      tokenEndpointAuthMethod: 'private_key_jwt',
      jwks: { keys: [jwk] },
    });
    const tokenHash = await sha256Hex('ab_oauth_secret_123');
    oauthDo.storeOAuthToken({
      tokenHash,
      clientId: 'conf_client_1',
      scope: 'mcp:read',
      audience: `${ORIGIN}/mcp`,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const revRes = await handleIngress(new Request(`${ORIGIN}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'ab_oauth_secret_123' }),
    }), { ...oauthRig.env, OAUTH_STATE: { getByName: () => oauthDo }, BRIDGE_STATE: { getByName: () => oauthRig.doInstance } });
    assert.equal(revRes.status, 401);

    assert.ok(completionReplySummary({ ok: true, output: 'LINE '.repeat(200) }, 'telegram:99', []).length > 900);
    const missed = await deliverReplyTarget({
      env: { SLACK_BOT_TOKEN: 'xoxb-test' },
      replyTarget: 'telegram:99',
      idempotencyKey: 'tg-miss',
      taskSummary: 'task',
      resultSummary: 'done',
      ok: true,
      provider: 'zai',
    });
    assert.equal(missed.error, 'missing_token');

    const sent = [];
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: { message_id: 1 } });
    };
    rig.doInstance.setControlMode('RUNNING');
    await rig.doInstance.dispatchEvent('cloud-tg-1', 'telegram', { task: 'Reply hi', reply_target: 'telegram:555' }, { mode: 'router', task: 'Reply hi', target_agent: 'workers-ai', reply_target: 'telegram:555' });
    const execOut = await runCloudExecutionForJob({
      env: { ...rig.env, TELEGRAM_BOT_TOKEN: '123456:ABCdefghijklmnopqrstuvwxyz12345', AI: { run: async () => ({ response: 'CLOUD-REPLY-OK' }) } },
      state: () => rig.doInstance,
      key: 'cloud-tg-1',
      decision: { mode: 'router', target_agent: 'workers-ai', task: 'Reply hi', reply_target: 'telegram:555', control_mode: 'RUNNING' },
      daemonsConnected: 1,
    });
    assert.equal(sent.length, 1, JSON.stringify({ execOut, job: rig.doInstance.jobStatus('cloud-tg-1') }));
    assert.match(sent[0].body.text, /CLOUD-REPLY-OK/);

    await rig.doInstance.dispatchEvent('dead-3', 'inbox', { task: 'x' }, { mode: 'router', task: 'x' });
    for (let i = 0; i < 3; i += 1) {
      rig.db.prepare("UPDATE jobs SET next_run_at=0 WHERE idempotency_key='dead-3' AND status='retry_wait'").run();
      const c = rig.doInstance.claimJobForCloud('dead-3');
      const res = rig.doInstance.completeJob('dead-3', { ok: false, error: 'transient', provider: 'codex', lease_token: c.lease_token });
      if (i === 2) assert.equal(res.is_terminal_failure, true);
    }
    assert.equal(rig.doInstance.jobStatus('dead-3').is_terminal_failure, true);

    assert.ok(CLOUD_ONLY_TARGET_AGENTS.includes('gemini-api'));
    assert.equal(isCloudEligible({ targetAgent: 'codex', daemonsConnected: 0, env: {} }), false);
    assert.equal(isCloudEligible({ targetAgent: 'dsh', daemonsConnected: 0, env: { ZAI_API_KEY: 'zai-key' } }), true);
    const dshOffline = await executeOnCloud({
      env: { ZAI_API_KEY: 'zai-key' },
      job: { idempotency_key: 'dsh-off', target_agent: 'dsh', task: 'Say hi' },
      daemonsConnected: 0,
      fetchImpl: async () => Response.json({ choices: [{ message: { content: 'MESH-OFFLINE-DSH' } }] }),
    });
    assert.equal(dshOffline.provider, 'zai');
    assert.match(dshOffline.output, /local DSH runtime was offline/);

    assert.equal((await handleIngress(new Request(`${ORIGIN}/webhooks/linear`, { method: 'POST', body: '{}' }), {})).status, 503);
    assert.equal((await handleIngress(new Request(`${ORIGIN}/hitl/request`, {
      method: 'POST',
      headers: { authorization: `Bearer ${DAEMON_SECRET}`, 'content-type': 'application/json' },
      body: 'null',
    }), { ...rig.env, SLACK_BOT_TOKEN: 'xoxb-1' })).status, 400);

    // Final audit regression checks: ISATAP IPv6 SSRF, short PIN redaction, cross-client JTI, /oauth/token CORS, and non-string output 409
    assert.throws(() => assertPublicUrl('https://[::5efe:169.254.169.254]/hook'), /SSRF_BLOCKED/);
    assert.throws(() => assertPublicUrl('https://[::200:5efe:127.0.0.1]/hook'), /SSRF_BLOCKED/);
    assert.equal(redactSensitiveText('pin 4321 owner_pin=9876 code_verifier=verif_secret', ['4321']), 'pin [REDACTED] pin=[REDACTED] code_verifier=[REDACTED]');

    const linBody = JSON.stringify({ type: 'Comment', action: 'create', data: { id: 'cmt-1', issueId: 'ISS-42', body: 'Check comment' }, webhookTimestamp: Date.now() });
    const linEnc = new TextEncoder();
    const linKey = await crypto.subtle.importKey('raw', linEnc.encode('lin-sec'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const linSig = [...new Uint8Array(await crypto.subtle.sign('HMAC', linKey, linEnc.encode(linBody)))].map(b => b.toString(16).padStart(2, '0')).join('');
    const waited = [];
    const linRes = await handleIngress(new Request(`${ORIGIN}/webhooks/linear`, {
      method: 'POST',
      headers: { 'linear-delivery': 'deliv-cmt-1', 'linear-signature': linSig, 'content-type': 'application/json' },
      body: linBody,
    }), { ...rig.env, LINEAR_WEBHOOK_SECRET: 'lin-sec' }, { waitUntil: p => waited.push(p) });
    assert.equal(linRes.status, 200);
    assert.equal(rig.doInstance.jobStatus('linear:deliv-cmt-1').reply_target, 'linear:ISS-42');
    await Promise.allSettled(waited);

    assert.equal(oauthDo.consumeOAuthJti({ jti: 'shared-jti', clientId: 'client-a', expiresAt: Date.now() + 60_000 }).ok, true);
    assert.equal(oauthDo.consumeOAuthJti({ jti: 'shared-jti', clientId: 'client-b', expiresAt: Date.now() + 60_000 }).ok, true);
    assert.equal(oauthDo.consumeOAuthJti({ jti: 'shared-jti', clientId: 'client-a', expiresAt: Date.now() + 60_000 }).ok, false);

    const tokenErr = await handleIngress(new Request(`${ORIGIN}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code: 'x', client_id: 'c', redirect_uri: REDIRECT_URI, code_verifier: 'short' }),
    }), { ...oauthRig.env, OAUTH_STATE: { getByName: () => oauthDo }, BRIDGE_STATE: { getByName: () => rig.doInstance } });
    assert.equal(tokenErr.status, 400);
    assert.equal(tokenErr.headers.get('access-control-allow-origin'), '*');

    await rig.doInstance.dispatchEvent('non-str-1', 'inbox', { task: 'x' }, { mode: 'router', task: 'x' });
    const cNonStr = rig.doInstance.claimJobForCloud('non-str-1');
    const nonStrComplete = rig.doInstance.completeJob('non-str-1', { ok: true, output: { approved: false }, provider: 'codex', lease_token: cNonStr.lease_token });
    assert.equal(nonStrComplete.updated, false);
    assert.equal(nonStrComplete.invalid_success, true);
    assert.equal(nonStrComplete.reason, 'non_string_output');

    // OMEGA-15 N131: {"error":""} is success-shaped — empty error must not
    // be rejected as a false success (former empty_error_field FP).
    const cEmptyErr = rig.doInstance.completeJob('non-str-1', { ok: true, output: '{"error":""}', provider: 'codex', lease_token: cNonStr.lease_token });
    assert.equal(cEmptyErr.updated, true);
    assert.equal(cEmptyErr.status, 'succeeded');
  } finally {
    globalThis.fetch = origFetch;
    oauthRig.close();
    rig.close();
  }
});
