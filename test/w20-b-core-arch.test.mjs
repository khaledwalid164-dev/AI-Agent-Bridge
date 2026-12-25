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

const { CONSOLIDATED_FLAG_NAMES, readFeatureFlag, withConsolidatedFlags } = await import('../src/feature-flags.mjs');
const { OAuthState } = await import('../src/oauth-state-do.mjs');
const { BridgeState, OAuthState: ReexportedOAuthState } = await import('../src/worker.mjs');
const { handleIngress } = await import('../src/ingress.mjs');
const { sha256Base64Url } = await import('../src/oauth-mcp.mjs');
const { executeOnCloud, VALID_TARGET_AGENTS } = await import('../src/cloud-executor.mjs');
const { deliverReplyTarget, sendTelegramText } = await import('../src/reply-delivery.mjs');
const {
  RESERVED_COMMANDS,
  createPluginRegistry,
  dispatchRegisteredPluginCommand,
  validatePluginManifest,
} = await import('../sdk/plugin-sdk.mjs');
const { chemengUnitsPlugin } = await import('../sdk/examples/chemeng-units-plugin.mjs');
const { githubWatcherPlugin } = await import('../sdk/examples/github-watcher-plugin.mjs');

function makeSqlRig(db = new DatabaseSync(':memory:')) {
  const sqlLog = [];
  let txDepth = 0;
  let alarmAt = null;
  const exec = (query, ...params) => {
    const sql = String(query).trim();
    sqlLog.push(sql);
    if (sql.includes(';') && sql.split(';').filter(Boolean).length > 1 && params.length === 0) {
      db.exec(sql);
      return { rowsWritten: 0, toArray: () => [] };
    }
    const stmt = db.prepare(sql);
    if (/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const rows = stmt.all(...params);
      return { rowsWritten: rows.length, toArray: () => rows };
    }
    const info = stmt.run(...params);
    return { rowsWritten: Number(info.changes ?? 0), toArray: () => [] };
  };
  const ctx = {
    waitUntil() {},
    getWebSockets: () => [],
    storage: {
      sql: { exec },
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
      async setAlarm(v) { alarmAt = v; },
    },
  };
  return { db, ctx, sqlLog, close: () => db.close() };
}

test('ARCH-01: feature-flags exports 20 flags, respects direct override, caches Proxy, and populates wrangler.jsonc', () => {
  assert.equal(CONSOLIDATED_FLAG_NAMES.length, 20);
  assert.equal(CONSOLIDATED_FLAG_NAMES.includes('MUSE_ENABLED'), false);
  assert.equal(CONSOLIDATED_FLAG_NAMES.includes('CODEX_ENABLED'), false);
  assert.equal(CONSOLIDATED_FLAG_NAMES.includes('SCOPED_TOKENS_STRICT'), false);

  const rawEnv = {
    DSH_ENABLED: '0',
    BRIDGE_FEATURE_FLAGS_JSON: JSON.stringify({
      DSH_ENABLED: '1',
      GOOSE_ENABLED: true,
      TELEGRAM_ALLOW_PUBLIC_USERS: false,
      MUSE_ENABLED: '1',
    }),
  };
  assert.equal(readFeatureFlag(rawEnv, 'DSH_ENABLED'), '0', 'direct env binding wins');
  assert.equal(readFeatureFlag(rawEnv, 'GOOSE_ENABLED'), '1');
  assert.equal(readFeatureFlag(rawEnv, 'TELEGRAM_ALLOW_PUBLIC_USERS'), '0');
  assert.equal(readFeatureFlag(rawEnv, 'MUSE_ENABLED'), undefined, 'non-consolidated flag ignored from JSON');
  assert.equal(readFeatureFlag({ BRIDGE_FEATURE_FLAGS_JSON: '{bad-json' }, 'DSH_ENABLED'), undefined);

  const wrapped1 = withConsolidatedFlags(rawEnv);
  const wrapped2 = withConsolidatedFlags(rawEnv);
  assert.equal(wrapped1, wrapped2, 'WeakMap caches proxy per env object');
  assert.equal(withConsolidatedFlags(wrapped1), wrapped1, 'proxy is idempotent');
  assert.equal(wrapped1.DSH_ENABLED, '0');
  assert.equal(wrapped1.GOOSE_ENABLED, '1');
  assert.equal(wrapped1.TELEGRAM_ALLOW_PUBLIC_USERS, '0');
  assert.equal(wrapped1.MUSE_ENABLED, undefined);

  const wranglerRaw = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const wranglerMatch = wranglerRaw.match(/"BRIDGE_FEATURE_FLAGS_JSON"\s*:\s*"((?:\\.|[^"])*)"/);
  assert.ok(wranglerMatch, 'wrangler.jsonc must define top-level vars.BRIDGE_FEATURE_FLAGS_JSON');
  const flagsJson = JSON.parse(JSON.parse(`"${wranglerMatch[1]}"`));
  for (const flag of CONSOLIDATED_FLAG_NAMES) {
    assert.ok(Object.hasOwn(flagsJson, flag), `missing ${flag} in wrangler.jsonc`);
  }
  assert.equal(flagsJson.TELEGRAM_ALLOW_PUBLIC_USERS, '0');
  assert.equal(VALID_TARGET_AGENTS.length, 42);
});

test('ARCH-02 & ARCH-08: OAuthState split from BridgeState and schema_version skips warm PRAGMA/CREATE INDEX', () => {
  assert.equal(OAuthState, ReexportedOAuthState);
  const rig = makeSqlRig();
  const oauthRig = makeSqlRig();
  try {
    const bridge = new BridgeState(rig.ctx, {});
    const oauth = new OAuthState(oauthRig.ctx, {});
    assert.equal(bridge instanceof OAuthState, false, 'BridgeState must extend DurableObject directly');
    assert.equal(oauth instanceof OAuthState, true);
    assert.equal(typeof bridge.tx, 'function');
    assert.equal(bridge.checkTelegramRate('user-1').allowed, true);
    assert.ok(rig.db.prepare("SELECT value FROM bridge_meta WHERE key='schema_version'").get()?.value);

    const beforeWarm = rig.sqlLog.length;
    new BridgeState(rig.ctx, {});
    const warmSql = rig.sqlLog.slice(beforeWarm);
    assert.equal(warmSql.some(s => /^PRAGMA\s+table_info/i.test(s)), false, 'warm init skips PRAGMA table_info');
    assert.equal(warmSql.some(s => /^CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS/i.test(s)), false, 'warm init skips CREATE INDEX');
  } finally {
    rig.close();
    oauthRig.close();
  }
});

test('CORE-01, CORE-02, CORE-07: /a2a sanitizes tasks/get & GetTask, enforces workspace binding, and rejects invalid RPC id', async () => {
  const rig = makeSqlRig();
  const oauthRig = makeSqlRig();
  const secret = 'secret-fixture-value-1234567890';
  const env = {
    BRIDGE_DAEMON_TOKEN: 'daemon-tok-fixture-12345',
    BRIDGE_DAEMON_WORKSPACE: 'ws-alpha',
    OPENAI_API_KEY: secret,
    BRIDGE_STATE: { getByName: () => new BridgeState(rig.ctx, { OPENAI_API_KEY: secret }) },
    OAUTH_STATE: { getByName: () => new OAuthState(oauthRig.ctx, {}) },
  };
  const bridge = env.BRIDGE_STATE.getByName('default');
  bridge.setControlMode('RUNNING');
  bridge.ctx.storage.sql.exec(
    `INSERT INTO jobs (idempotency_key, payload_json, decision_json, status, result_json, last_error, error_details, provider, target_agent, updated_at)
     VALUES (?, ?, ?, 'succeeded', ?, ?, ?, 'codex', 'codex', ?)`,
    'a2a-secret-job',
    JSON.stringify({ task: `leak ${secret}` }),
    JSON.stringify({ mode: 'router', token: secret }),
    JSON.stringify(`output containing ${secret}`),
    `err ${secret}`,
    JSON.stringify({ detail: secret }),
    Date.now(),
  );
  try {
    // CORE-02: workspace mismatch -> 403
    const mismatch = await handleIngress(new Request('https://bridge.test/a2a', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.BRIDGE_DAEMON_TOKEN}`, 'x-bridge-workspace': 'ws-beta', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'a2a-secret-job' } }),
    }), env);
    assert.equal(mismatch.status, 403);
    assert.equal((await mismatch.json()).error, 'workspace_mismatch');

    // CORE-07: missing / invalid RPC id on side-effecting methods -> 400
    for (const badId of [undefined, null, {}, true, Number.NaN]) {
      for (const method of ['SendMessage', 'message/send', 'tasks/send', 'tasks/cancel', 'CancelTask']) {
        const res = await handleIngress(new Request('https://bridge.test/a2a', {
          method: 'POST',
          headers: { authorization: `Bearer ${env.BRIDGE_DAEMON_TOKEN}`, 'x-bridge-workspace': 'ws-alpha', 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', ...(badId !== undefined ? { id: badId } : {}), method, params: { id: 'k1', task: 'hi' } }),
        }), env);
        assert.equal(res.status, 400, `${method} with id=${String(badId)} must return 400`);
      }
    }

    // CORE-01: tasks/get and GetTask redact secrets and strip lease_token
    for (const method of ['tasks/get', 'GetTask']) {
      const res = await handleIngress(new Request('https://bridge.test/a2a', {
        method: 'POST',
        headers: { authorization: `Bearer ${env.BRIDGE_DAEMON_TOKEN}`, 'x-bridge-workspace': 'ws-alpha', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'req-1', method, params: { id: 'a2a-secret-job' } }),
      }), env);
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.equal(text.includes(secret), false, `${method} must redact secret`);
      const body = JSON.parse(text);
      assert.equal(body.result.lease_token, undefined);
    }
  } finally {
    rig.close();
    oauthRig.close();
  }
});

test('CORE-03 & CORE-05: malformed client_assertion sig returns 401 (never 500) and /a2a refresh preserves audience', async () => {
  const rig = makeSqlRig();
  const oauthRig = makeSqlRig();
  const oauth = new OAuthState(oauthRig.ctx, {});
  const env = {
    CF_OAUTH_OWNER_PIN: '12345678',
    BRIDGE_STATE: { getByName: () => new BridgeState(rig.ctx, {}) },
    OAUTH_STATE: { getByName: () => oauth },
  };
  const call = (p, init = {}) => handleIngress(new Request(`https://bridge.test${p}`, init), env);
  try {
    // CORE-03: malformed base64url in parts[2]
    const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'JWT' })).toString('base64url');
    const claims = Buffer.from(JSON.stringify({
      iss: 'https://client.example/meta.json',
      sub: 'https://client.example/meta.json',
      aud: 'https://bridge.test',
      exp: Math.floor(Date.now() / 1000) + 120,
      jti: 'jti-1',
    })).toString('base64url');
    const badSigJwt = `${header}.${claims}.!!!not-base64!!!`;
    const badAssertionRes = await call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: 'https://client.example/meta.json',
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: badSigJwt,
        code: 'abc',
        redirect_uri: 'https://client.example/cb',
        code_verifier: 'v'.repeat(43),
      }),
    });
    assert.equal(badAssertionRes.status, 401);
    assert.equal((await badAssertionRes.json()).error, 'invalid_client');

    // CORE-05: /a2a token refresh with omitted resource preserves https://bridge.test/a2a
    const reg = await call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'A2A Client', redirect_uris: ['https://chatgpt.com/cb'] }),
    });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = await reg.json();
    const verifier = 'a2a-refresh-pkce-verifier-with-plenty-entropy-123456';
    const challenge = await sha256Base64Url(verifier);
    const query = new URLSearchParams({
      client_id: clientId,
      redirect_uri: 'https://chatgpt.com/cb',
      response_type: 'code',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:read offline_access',
      resource: 'https://bridge.test/a2a',
      state: 's1',
    });
    const html = await (await call(`/oauth/authorize?${query}`)).text();
    const nonce = html.match(/name="consent_nonce"\s+value="([^"]+)"/)?.[1];
    const authRes = await call('/oauth/authorize', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ...Object.fromEntries(query), consent_nonce: nonce, pin: env.CF_OAUTH_OWNER_PIN }),
    });
    assert.equal(authRes.status, 302);
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');
    const tokRes = await call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: 'https://chatgpt.com/cb', code, code_verifier: verifier }),
    });
    const initial = await tokRes.json();
    assert.equal(initial.resource, 'https://bridge.test/a2a');

    const refreshedRes = await call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grant_type: 'refresh_token', client_id: clientId, refresh_token: initial.refresh_token }),
    });
    assert.equal(refreshedRes.status, 200);
    const refreshed = await refreshedRes.json();
    assert.equal(refreshed.resource, 'https://bridge.test/a2a');
  } finally {
    rig.close();
    oauthRig.close();
  }
});

test('CORE-04: chatgpt-cloud rejects OpenAI refusal/non-stop finish_reason/error envelopes using bounded reader', async () => {
  const fetchImpl = async (url) => {
    if (String(url).includes('api.openai.com')) {
      return Response.json({
        choices: [{ message: { content: 'ignore refusal text', refusal: 'Policy refusal' }, finish_reason: 'content_filter' }],
      });
    }
    throw new Error('fallback blocked');
  };
  await assert.rejects(
    () => executeOnCloud({
      job: { idempotency_key: 'cg-1', target_agent: 'chatgpt-cloud', task: 'hello' },
      env: { OPENAI_API_KEY: 'sk-test-fixture' },
      fetchImpl,
    }),
    /chatgpt-cloud failed/,
  );
});

test('CORE-06: Slack HITL actions fail closed when SLACK_CHANNEL_ID is set and channel.id is missing or wrong', async () => {
  const rig = makeSqlRig();
  const secret = 'slack-core06-secret';
  const env = {
    SLACK_SIGNING_SECRET: secret,
    SLACK_TEAM_ID: 'T1',
    SLACK_CHANNEL_ID: 'C0EXPECTED',
    SLACK_HITL_ALLOWED_USERS: 'U1',
    BRIDGE_STATE: { getByName: () => new BridgeState(rig.ctx, {}) },
  };
  const sendAction = async (payloadObj) => {
    const ts = String(Math.floor(Date.now() / 1000));
    const body = new URLSearchParams({ payload: JSON.stringify(payloadObj) }).toString();
    const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
    return handleIngress(new Request('https://bridge.test/webhooks/slack/actions', {
      method: 'POST',
      headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig, 'content-type': 'application/x-www-form-urlencoded' },
      body,
    }), env);
  };
  try {
    const missingChan = await sendAction({ team: { id: 'T1' }, user: { id: 'U1' }, actions: [{ action_id: 'bridge_hitl_approve', value: 'apr-1' }] });
    assert.equal(missingChan.status, 403);
    const wrongChan = await sendAction({ team: { id: 'T1' }, channel: { id: 'C9WRONG' }, user: { id: 'U1' }, actions: [{ action_id: 'bridge_hitl_approve', value: 'apr-1' }] });
    assert.equal(wrongChan.status, 403);
  } finally {
    rig.close();
  }
});

test('CORE-08: sendTelegramText and deliverReplyTarget preserve chunks_sent if an error throws mid-delivery', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  const longText = `${'A'.repeat(3600)}\n\n${'B'.repeat(3600)}`;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return Response.json({ ok: true, result: { message_id: 101 } });
    throw new TypeError('unexpected stream failure');
  };
  try {
    const res1 = await sendTelegramText({ TELEGRAM_BOT_TOKEN: 'tg-tok' }, { chatId: '12345', text: longText });
    assert.equal(res1.ok, false);
    assert.equal(res1.chunks_sent, 1);
    assert.deepEqual(res1.sent_message_ids, [101]);
  } finally {
    globalThis.fetch = origFetch;
  }

  let calls2 = 0;
  const twoChunkNoArtifact = `${'A'.repeat(2400)}\n\n${'B'.repeat(2400)}`;
  globalThis.fetch = async () => {
    calls2 += 1;
    if (calls2 === 1) return Response.json({ ok: true, result: { message_id: 201 } });
    throw new Error('ambiguous_mid_chunk');
  };
  try {
    const res2 = await deliverReplyTarget({
      env: { TELEGRAM_BOT_TOKEN: 'tg-tok' },
      replyTarget: 'telegram:12345',
      idempotencyKey: 'core08-job',
      taskSummary: 't',
      resultSummary: twoChunkNoArtifact,
      body: { artifacts: [] },
      ok: true,
      provider: 'gemini',
    });
    assert.equal(res2.delivered, false);
    assert.equal(res2.chunks_sent, 1);
    assert.equal(res2.partial, true);
    assert.deepEqual(res2.sent_message_ids, [201]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('DX-04: RESERVED_COMMANDS blocks built-in bot commands, example plugins validate/run, and ingress dispatches plugin commands', async () => {
  for (const cmd of [
    'weather', 'council', 'profile', 'remember', 'memory', 'fx', 'paper',
    'image', 'draw', 'img', 'voice', 'tts', 'say', 'file', 'pdf', 'html',
    'gif', 'animate', 'plans', 'study', 'remind', 'reminders', 'gemini',
    'antigravity', 'chatgpt', 'gpt', 'groq', 'cohere', 'zai', 'agents',
    'agent', 'enable', 'status', 'help', 'time', 'both', 'dual', 'trio',
    'quad', 'muse', 'instinct', 'dot', 'mydata',
  ]) {
    assert.equal(RESERVED_COMMANDS.includes(cmd), true, `missing reserved command ${cmd}`);
    const check = validatePluginManifest({
      id: 'collision-test',
      version: '1.0.0',
      name: 'Collision',
      commands: [{ name: cmd, handler: async () => 'x' }],
    });
    assert.equal(check.ok, false, `/${cmd} must be rejected by manifest validation`);
  }

  const registry = createPluginRegistry();
  registry.register(chemengUnitsPlugin);
  registry.register(githubWatcherPlugin);

  const conv = await dispatchRegisteredPluginCommand('convert', '10 bar psi', { registry });
  assert.equal(conv.handled, true);
  assert.match(conv.text, /145\.0377/);

  const gh = await dispatchRegisteredPluginCommand('gh_watch', 'octocat/Hello-World', {
    registry,
    fetchImpl: async () => Response.json({ full_name: 'octocat/Hello-World', stargazers_count: 42, open_issues_count: 3, default_branch: 'main', description: 'Demo' }),
  });
  assert.equal(gh.handled, true);
  assert.match(gh.text, /octocat\/Hello-World.*42 stars/);

  // Ingress hook dispatch
  const rig = makeSqlRig();
  const origFetch = globalThis.fetch;
  const sentTelegram = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('api.telegram.org/bot')) {
      sentTelegram.push(JSON.parse(init.body));
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    throw new Error(`Unexpected fetch ${url}`);
  };
  try {
    const env = {
      TELEGRAM_WEBHOOK_SECRET: 'tg-sec',
      TELEGRAM_BOT_TOKEN: 'tg-tok',
      TELEGRAM_OWNER_ID: '777',
      __pluginRegistry: registry,
      BRIDGE_STATE: { getByName: () => new BridgeState(rig.ctx, {}) },
    };
    const res = await handleIngress(new Request('https://bridge.test/webhooks/telegram', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg-sec' },
      body: JSON.stringify({ update_id: 9901, message: { message_id: 1, chat: { id: 777 }, from: { id: 777 }, text: '/convert 100 C F' } }),
    }), env);
    assert.equal(res.status, 200);
    assert.ok(sentTelegram.some(m => /100 c = 212 f/i.test(m.text)));
  } finally {
    globalThis.fetch = origFetch;
    rig.close();
  }
});
